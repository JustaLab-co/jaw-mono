#!/usr/bin/env node
// from ci-checks@cca68ba quarantine/quarantine-check.mjs
// Keeps skipped tests visible. Every test skipped outright must have an entry
// in quarantine.json with an issue, an owner and a deadline, and the list has
// a cap. Test retries must stay off, so a flaky test fails instead of passing
// on its second try. Findings warn, or fail the job with --mode block.
//
// Only unconditional skips count: it.skip('name'), test.fixme('name'),
// xit('name'), and node:test's { skip: true } or { skip: 'reason' }. A skip
// behind a condition (skipIf, test.skip(cond, reason), cond ? describe :
// describe.skip) is how a suite opts out of an environment, not a quarantine.
//
// Run from the repo root.
// Usage: node quarantine-check.mjs [--file quarantine.json] [--max 3] [--mode warn|block] [--today YYYY-MM-DD]
// Exit: 0 no blocking finding, 1 a finding with --mode block, 2 the script broke.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// a.test.ts, a.spec.ts, Nest's a.e2e-spec.ts, anything under __tests__, and
// node:test's defaults: a_test.js, test-a.js, test.js and anything under test/.
const TEST_FILE =
  /([._-](test|spec)\.[cm]?[jt]sx?|(^|\/)(test-[^/]*|test)\.[cm]?[jt]sx?|(^|\/)(__tests__|test)\/.*\.[cm]?[jt]sx?)$/;
// vitest.config.ts, vitest.e2e.config.mts, vitest.workspace.ts, vite.config.js.
const VITEST_CONFIG = /(^|\/)vite(st)?\.[\w.-]+\.[cm]?[jt]s$/;
const SOURCE = /\.[cm]?[jt]sx?$/;
const hasJsx = (path) => !/\.[cm]?ts$/.test(path);
const TITLE = String.raw`(['"\x60])((?:\\.|(?!\1)[^\\])*)\1`;
const SKIPS = [
  new RegExp(String.raw`\b(?:it|test|describe|suite)(?:\.\w+)*?\.(?:skip|fixme)\(\s*${TITLE}`, 'g'),
  new RegExp(String.raw`\bx(?:it|describe|test)\(\s*${TITLE}`, 'g'),
  new RegExp(
    String.raw`\b(?:it|test|describe|suite)\(\s*${TITLE}\s*,\s*\{(?:[^{}]|\{[^{}]*\})*?\bskip\s*:\s*(?:true\b|['"\x60])`,
    'g'
  ),
];
// A slash after one of these opens a regex literal, not a division. A brace
// is left out, since in TSX it more often closes an attribute (<A b={x} />).
// After >, as in an arrow or a closing tag, a slash is never a division.
const REGEX_BEFORE = /[(,=:[&|?{;>]/;
// In a .tsx file, <T,> and <T extends U> open the type parameters of a
// generic arrow, never a tag. A prop named extends is followed by =, > or />,
// with maybe a comment before it. Each comment ends at its first */ or at
// the end of its line, so a run of slashes reads only one way.
const TYPE_PARAMS = /<\s*[\w$]+\s*(,|extends\b(?!(?:\s|\/\*(?:(?!\*\/)[\s\S])*\*\/|\/\/[^\n]*(?=\n|$))*(?:[=>]|\/>)))/y;
// Type arguments of a tag come right after its name (<Select<Opt> />).
const TAG_TYPES = /(?<=<[\w$.]+)</y;
// An element given as a prop value (icon=<B />) is a tag of its own.
const PROP_ELEMENT = /(?<==\s*)</y;
const KEYWORDS_BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'case',
  'void',
  'await',
  'in',
  'of',
  'throw',
  'delete',
  'yield',
  'else',
  'do',
  'default',
  'instanceof',
]);
const ISSUE =
  /^https:\/\/(github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+|linear\.app\/[\w-]+\/issue\/[A-Z]+-\d+)([/#]\S*)?$/;

// Whether a slash after this code opens a regex literal. A ! opens one
// as a unary not (!/a/.test(s)), but not as a TypeScript non-null assertion
// right after a name or a bracket (total! / count).
function regexStarts(code) {
  let i = code.length - 1;
  while (i >= 0 && /\s/.test(code[i])) i--;
  const last = code[i] ?? '(';
  if (last === '!') return !/[\w$)\]]/.test(code[i - 1] ?? '');
  // The longest keyword has 10 letters, so 11 characters tell a keyword from
  // the end of a longer name. After a dot it is a property (units.in / 2).
  const word = code.slice(Math.max(0, i - 10), i + 1).match(/[\w$]*$/)[0];
  const isKeyword = KEYWORDS_BEFORE_REGEX.has(word) && code[i - word.length] !== '.';
  return isKeyword || REGEX_BEFORE.test(last);
}

// The source with comments removed and strings and regex literals kept, so a
// test that was commented out is not read as skipped. A quote with no match
// opens a string only to the end of its line. With blank, what is inside each
// literal becomes spaces, so braces and keys in it are not read as code.
//
// With jsx, a < where an expression starts opens a JSX element, as it does for
// Babel and TypeScript in a .tsx file, and the text between its tags is read
// as text: <p>src/*.ts</p> holds no comment and <p>Don't</p> no string. A .ts
// file has no JSX, so <T>(x: T) => x there is a generic.
export function withoutComments(source, { blank = false, jsx = true } = {}) {
  let out = '';
  // The output with literals kept, so both modes read slashes the same way
  // and their offsets stay aligned.
  let kept = '';
  const emit = (text) => {
    out += text;
    kept += text;
  };
  const literal = (text) => {
    kept += text;
    if (!blank) return text;
    const closed = text.length > 1 && text.at(-1) === text[0];
    return text[0] + text.slice(1, closed ? -1 : undefined).replace(/[^\n]/g, ' ') + (closed ? text[0] : '');
  };
  // Open JSX around the scan, innermost last: 'tag' inside <a ...>, 'text'
  // between tags, 'close' inside </a>, 'types' inside the type arguments of a
  // tag (<Select<Opt> />), and a number for the open braces of a
  // {expression}, which is code.
  const jsxStack = [];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const inJsx = jsxStack.at(-1);
    if (inJsx === 'text') {
      if (c === '{') jsxStack.push(0);
      else if (source.startsWith('</', i)) jsxStack.splice(-1, 1, 'close');
      else if (c === '<') jsxStack.push('tag');
      emit(c);
    } else if (inJsx === 'tag' || inJsx === 'close' || inJsx === 'types') {
      if (c === '"' || c === "'") {
        const end = source.indexOf(c, i + 1);
        const stop = end === -1 ? source.length : end;
        out += literal(source.slice(i, stop + 1));
        i = stop;
        continue;
      }
      // A comment between props, as in code.
      if (source.startsWith('//', i)) {
        const newline = source.indexOf('\n', i);
        if (newline === -1) break;
        i = newline - 1;
        continue;
      }
      if (source.startsWith('/*', i)) {
        const end = source.indexOf('*/', i + 2);
        if (end === -1) break;
        i = end + 1;
        continue;
      }
      TAG_TYPES.lastIndex = i;
      PROP_ELEMENT.lastIndex = i;
      if (inJsx === 'types') {
        if (c === '<') jsxStack.push('types');
        else if (c === '>' && source[i - 1] !== '=') jsxStack.pop();
      } else if (c === '<' && TAG_TYPES.test(source)) jsxStack.push('types');
      else if (PROP_ELEMENT.test(source)) jsxStack.push('tag');
      else if (c === '{') jsxStack.push(0);
      else if (source.startsWith('/>', i)) {
        jsxStack.pop();
        emit('/>');
        i++;
        continue;
      } else if (c === '>') {
        jsxStack.pop();
        if (inJsx === 'tag') jsxStack.push('text');
      }
      emit(c);
    } else if (c === '"' || c === "'" || c === '`') {
      let end = i + 1;
      while (end < source.length && source[end] !== c && (c === '`' || source[end] !== '\n')) {
        end += source[end] === '\\' ? 2 : 1;
      }
      out += literal(source.slice(i, end + 1));
      i = end;
    } else if (c === '/' && regexStarts(kept) && !/[/*]/.test(source[i + 1])) {
      let end = i + 1;
      for (
        let inClass = false;
        end < source.length && source[end] !== '\n' && (inClass || source[end] !== '/');
        end++
      ) {
        if (source[end] === '\\') end++;
        else if (source[end] === '[') inClass = true;
        else if (source[end] === ']') inClass = false;
      }
      out += literal(source.slice(i, end + 1));
      i = end;
    } else if (source.startsWith('//', i)) {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline - 1;
    } else if (source.startsWith('/*', i)) {
      // Glued to an escape, as in a regex read as a division (/^\/*/), or to a
      // word with no */ after it, it is likely not a comment, so unless it
      // closes on its line it ends there.
      const end = source.indexOf('*/', i + 2);
      const newline = source.indexOf('\n', i);
      const glued = source[i - 1] === '\\' || (/\w/.test(source[i - 1] ?? '') && end === -1);
      if (glued && newline !== -1 && (end === -1 || end > newline)) {
        i = newline - 1;
        continue;
      }
      if (end === -1) break;
      i = end + 1;
    } else {
      TYPE_PARAMS.lastIndex = i;
      if (jsx && c === '<' && regexStarts(kept) && !TYPE_PARAMS.test(source)) jsxStack.push('tag');
      else if (typeof inJsx === 'number' && c === '{') jsxStack[jsxStack.length - 1]++;
      else if (typeof inJsx === 'number' && c === '}') {
        if (inJsx === 0) jsxStack.pop();
        else jsxStack[jsxStack.length - 1]--;
      }
      emit(c);
    }
  }
  return out;
}

// The title of every unconditional skip in one test file, as it reads at
// run time: it.skip('don\\'t') gives don't.
export function skipsIn(source, { jsx = true } = {}) {
  const code = withoutComments(source, { jsx });
  return SKIPS.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[2].replace(/\\(.)/g, '$1')));
}

// The start and end of each outermost test: { ... } object of a Vite or
// Vitest config, braces balanced. A block inside one already found, as in an
// inline project, is part of it and not returned again.
function testBlocks(code) {
  const blocks = [];
  let end = 0;
  for (const match of code.matchAll(/\btest\s*:\s*\{/g)) {
    if (match.index < end) continue;
    end = match.index + match[0].length;
    for (let depth = 1; depth > 0 && end < code.length; end++) depth += { '{': 1, '}': -1 }[code[end]] ?? 0;
    blocks.push([match.index, end]);
  }
  return blocks;
}

// A retry count set to anything but 0, in Vitest config, a jest.retryTimes
// call or a --retry flag in package.json scripts.
export function retriesIn(path, source) {
  const found = [];
  const add = (pattern, label) => {
    for (const [, value] of code.matchAll(pattern)) if (Number(value) !== 0) found.push(label(value));
  };
  const code = SOURCE.test(path) ? withoutComments(source, { jsx: hasJsx(path) }) : source;
  // The blanked text finds the blocks and the value's bounds, a literal taken
  // whole; the value itself is read at the same offsets in the code.
  if (VITEST_CONFIG.test(path)) {
    const blanked = withoutComments(source, { blank: true, jsx: hasJsx(path) });
    for (const [start, end] of testBlocks(blanked)) {
      for (const match of blanked
        .slice(start, end)
        .matchAll(/\bretry\s*:\s*((?:'[^'\n]*'|"[^"\n]*"|`[^`]*`|[^,}\s])+)/dg)) {
        const [from, to] = match.indices[1];
        const value = code.slice(start + from, start + to);
        if (Number(value) !== 0) found.push(`retry: ${value}`);
      }
    }
  }
  // The label is built in pieces so this file does not match its own pattern.
  if (SOURCE.test(path)) add(/\bjest\.retryTimes\(\s*([^,)\s]+)/g, (v) => 'jest.retryTimes' + `(${v})`);
  if (path.endsWith('package.json')) add(/--retry[= ]+(\d+)/g, (v) => `--retry ${v}`);
  return found;
}

// Five business days after today, Saturday and Sunday skipped.
export function defaultDeadline(today) {
  const day = new Date(`${today}T00:00:00Z`);
  for (let left = 5; left > 0; ) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (day.getUTCDay() % 6 !== 0) left -= 1;
  }
  return day.toISOString().slice(0, 10);
}

// A real calendar day: 2026-02-30 and 2026-99-99 are not.
function isDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text ?? '')) return false;
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

function entryProblem(entry, today) {
  if (typeof entry.file !== 'string' || typeof entry.test !== 'string') return 'needs "file" and "test".';
  if (!ISSUE.test(entry.issue ?? '')) return `"issue" must be a GitHub or Linear issue URL, got "${entry.issue}".`;
  if (!/^[a-z\d-]+$/i.test(entry.owner ?? '')) return `"owner" must be a GitHub login, got "${entry.owner}".`;
  if (!isDate(entry.deadline)) return `"deadline" must be a YYYY-MM-DD date, got "${entry.deadline}".`;
  if (entry.deadline < today) return `expired on ${entry.deadline}: fix the test or delete it, then remove the entry.`;
  return null;
}

// Every finding for a repo, from its files as { path: source } and its
// quarantine list.
export function check(files, entries, { max, today }) {
  const findings = [];
  const isObject = (entry) => typeof entry === 'object' && entry !== null;
  entries.forEach((entry, i) => {
    if (!isObject(entry))
      findings.push({ file: null, message: `Quarantine entry ${i} must be an object, got ${JSON.stringify(entry)}.` });
  });
  const objects = entries.filter(isObject);
  const listed = new Set(objects.map((e) => `${e.file}\0${e.test}`));
  const skipped = new Set();
  for (const [path, source] of Object.entries(files)) {
    if (TEST_FILE.test(path)) {
      for (const test of skipsIn(source, { jsx: hasJsx(path) })) {
        skipped.add(`${path}\0${test}`);
        if (listed.has(`${path}\0${test}`)) continue;
        const entry = { file: path, test, issue: '<issue url>', owner: '<login>', deadline: defaultDeadline(today) };
        findings.push({
          file: path,
          message: `"${test}" is skipped with no quarantine entry. Add ${JSON.stringify(entry)}`,
        });
      }
    }
    for (const retry of retriesIn(path, source)) {
      findings.push({ file: path, message: `${retry} retries failing tests, which hides flakes. Set it to 0.` });
    }
  }
  for (const entry of objects) {
    const problem = entryProblem(entry, today);
    const name = `Quarantine entry "${entry.test}" in ${entry.file}`;
    if (problem) findings.push({ file: null, message: `${name}: ${problem}` });
    else if (!skipped.has(`${entry.file}\0${entry.test}`))
      findings.push({ file: null, message: `${name} matches no skipped test. Remove it.` });
  }
  if (entries.length > max)
    findings.push({ file: null, message: `${entries.length} tests are quarantined; the cap is ${max}.` });
  return findings;
}

const escape = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (text) => escape(text).replace(/:/g, '%3A').replace(/,/g, '%2C');

function main() {
  const { values } = parseArgs({
    options: {
      file: { type: 'string', default: 'quarantine.json' },
      max: { type: 'string', default: '3' },
      mode: { type: 'string', default: 'warn' },
      today: { type: 'string', default: new Date().toISOString().slice(0, 10) },
    },
  });
  if (values.mode !== 'warn' && values.mode !== 'block')
    throw new Error(`--mode must be warn or block, got ${values.mode}.`);
  if (!/^\d+$/.test(values.max)) throw new Error(`--max must be a whole number, got ${values.max}.`);
  if (!isDate(values.today)) throw new Error(`--today must be YYYY-MM-DD, got ${values.today}.`);

  const entries = fs.existsSync(values.file) ? JSON.parse(fs.readFileSync(values.file, 'utf8')) : [];
  if (!Array.isArray(entries)) throw new Error(`${values.file} must hold a JSON array of entries.`);
  const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 }).split('\0');
  const files = Object.fromEntries(
    paths
      .filter((p) => (SOURCE.test(p) || p.endsWith('package.json')) && fs.existsSync(p))
      .map((p) => [p, fs.readFileSync(p, 'utf8')])
  );

  const findings = check(files, entries, { max: Number(values.max), today: values.today });
  const level = values.mode === 'block' ? 'error' : 'warning';
  for (const { file, message } of findings) {
    const properties = [file && `file=${escapeProperty(file)}`, 'title=Quarantine'].filter(Boolean).join(',');
    console.log(`::${level} ${properties}::${escape(message)}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY && findings.length > 0) {
    const rows = findings.map(({ message }) => `| ${message.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')} |`);
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      ['### Quarantine', '', '| Finding |', '|---|', ...rows, ''].join('\n')
    );
  }
  console.log(`${entries.length} quarantined, ${findings.length} findings.`);
  return findings.length > 0 && values.mode === 'block' ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`quarantine-check: ${error.message}`);
    process.exitCode = 2;
  }
}
