#!/usr/bin/env node
// from ci-checks@568210c quarantine/quarantine-check.mjs
// Keeps skipped tests visible. Every test skipped outright must have an entry
// in quarantine.json with an issue, an owner and a deadline, and the list has
// a cap. Test retries must stay off, so a flaky test fails instead of passing
// on its second try. Findings warn, or fail the job with --mode block.
//
// Only unconditional skips count: it.skip('name'), test.fixme('name'),
// xit('name'), node:test's { skip: true } or { skip: 'reason' }, and
// Playwright's test.skip() or test.skip(true, reason) in a body, keyed by the
// title of the test or describe around it. A skip with no title to read, such
// as it.skip(name, fn) or a bare test.skip() at the top, is keyed as "*" for
// its file. A skip behind a condition (skipIf, test.skip(cond, reason), cond ?
// describe : describe.skip, if (cond) test.skip()), in a catch or another
// callback, or after an early return is how a suite opts out of an
// environment, not a quarantine.
//
// Run from the repo root. Needs the typescript package next to this file or in
// a folder above it; workflows/quarantine.yml installs it.
// Usage: node quarantine-check.mjs [--file quarantine.json] [--max 3] [--mode warn|block] [--today YYYY-MM-DD]
// Exit: 0 no blocking finding, 1 a finding with --mode block, 2 the script broke.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

// a.test.ts, a.spec.ts, Nest's a.e2e-spec.ts, anything under __tests__, and
// node:test's defaults: a_test.js, test-a.js, test.js and anything under test/.
const TEST_FILE =
  /([._-](test|spec)\.[cm]?[jt]sx?|(^|\/)(test-[^/]*|test)\.[cm]?[jt]sx?|(^|\/)(__tests__|test)\/.*\.[cm]?[jt]sx?)$/;
// vitest.config.ts, vitest.e2e.config.mts, vitest.workspace.ts, vite.config.js.
const VITEST_CONFIG = /(^|\/)vite(st)?\.[\w.-]+\.[cm]?[jt]s$/;
const SOURCE = /\.[cm]?[jt]sx?$/;
// playwright.config.ts, playwright.e2e.config.ts, playwright-ct.config.ts.
const PLAYWRIGHT_CONFIG = /(^|\/)playwright[.-][\w.-]*config\.[cm]?[jt]s$/;
const NX_CONFIG = /(^|\/)(project|nx)\.json$/;
const hasJsx = (path) => !/\.[cm]?ts$/.test(path);
const isTs = (path) => /\.[cm]?tsx?$/.test(path);
const BLOCKS = new Set(['it', 'test', 'describe', 'suite']);
const X_BLOCKS = new Set(['xit', 'xdescribe', 'xtest']);
// A skip in one of these runs with the body around it. Neither is a test, so
// its title never keys a skip.
const HOOK = /^(?:before|after)(?:Each|All)$/;
const isStepOrHook = (name) => name === 'step' || HOOK.test(name);
// Errors the parser reads on past: a > or a } in JSX text, which Babel
// accepts, and the octal numbers and escapes and leading zeros that scripts
// allow, as in chmod(p, 0755).
const JSX_TEXT = new Set([1381, 1382]);
const READ_PAST = new Set([...JSX_TEXT, 1121, 1487, 1488, 1489]);
const ISSUE =
  /^https:\/\/(github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+|linear\.app\/[\w-]+\/issue\/[A-Z]+-\d+)([/#]\S*)?$/;

// The syntax tree of a source, read as its extension says. The parser recovers
// from broken code, so a half-written file still gives a tree.
function parse(source, { jsx = true, ts: typed = true } = {}) {
  const jsxKind = typed ? ts.ScriptKind.TSX : ts.ScriptKind.JSX;
  const kind = jsx ? jsxKind : ts.ScriptKind.TS;
  const read = (text) => ts.createSourceFile('source', text, ts.ScriptTarget.Latest, true, kind);
  let root = read(source);
  if (typed) return root;
  // The parser has no HTML comments, which scripts allow: <!-- anywhere and
  // --> at the start of a line run to its end. Blank each one it stops at and
  // read the source again.
  for (let text = source; ; ) {
    const starts = root.parseDiagnostics
      .filter(({ code }) => !JSX_TEXT.has(code))
      .map(({ start }) => htmlCommentAt(text, start))
      .filter((at) => at !== -1);
    if (starts.length === 0) return root;
    for (const start of starts) {
      const end = lineEnd(text, start);
      text = text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
    }
    root = read(text);
  }
}

// Where an HTML comment starts, if the parser stopped at one: at the <!--, or
// at the > of a --> that only spaces come before on its line. Else -1.
function htmlCommentAt(text, at) {
  if (text.startsWith('<!--', at)) return at;
  const start = Math.max(...LINE_ENDS.map((end) => text.lastIndexOf(end, at))) + 1;
  return /^[ \t]*-->$/.test(text.slice(start, at + 1)) ? at - 2 : -1;
}

const LINE_ENDS = ['\n', '\r', '\u2028', '\u2029'];

// Where the line that holds a position ends.
const lineEnd = (text, at) =>
  Math.min(...LINE_ENDS.map((end) => text.indexOf(end, at)).filter((i) => i !== -1), text.length);

const optionsOf = (path) => ({ jsx: hasJsx(path), ts: isTs(path) });

// Whether a file can hold a skip or a retry, so most sources are not parsed.
const isRead = (path, source) =>
  [TEST_FILE, VITEST_CONFIG, PLAYWRIGHT_CONFIG].some((name) => name.test(path)) ||
  (SOURCE.test(path) && source.includes('retryTimes'));

// The first syntax error of a source as "line 3: '}' expected", or null. What
// follows one may be read wrong, so a skip there can be missed. A file marked
// @flow gives none, since the parser rejects types that only Flow has.
// parseDiagnostics is not in the public types, but it is the only list without
// the errors for TypeScript syntax in a .js file.
function syntaxError(path, source) {
  const header = ts.getLeadingCommentRanges(source, 0) ?? [];
  if (!isTs(path) && header.some(({ pos, end }) => source.slice(pos, end).includes('@flow'))) return null;
  const root = parse(source, optionsOf(path));
  const error = root.parseDiagnostics.find(({ code }) => !READ_PAST.has(code));
  if (!error) return null;
  const { line } = root.getLineAndCharacterOfPosition(error.start);
  return `line ${line + 1}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ').replace(/\.$/, '')}`;
}

// A node and every node under it, in source order. A stack and not a call
// per level, since a long chain like a.then().then() nests one level a link.
function nodesIn(node) {
  const found = [];
  for (const stack = [node]; stack.length > 0; ) {
    const next = stack.pop();
    found.push(next);
    const children = [];
    ts.forEachChild(next, (child) => void children.push(child));
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found;
}

// The names of a callee: ['test', 'describe', 'skip'] for test.describe.skip.
function namesOf(node) {
  if (ts.isIdentifier(node)) return [node.text];
  return ts.isPropertyAccessExpression(node) ? [...namesOf(node.expression), node.name.text] : [];
}

// The names a call runs, from the test function or hook on and without its .each or
// .for table: t.test('title') gives ['test'], it.skip.each([1])('title') gives
// ['it', 'skip']. Empty when it calls neither.
function calleeOf(call) {
  const table = ts.isCallExpression(call.expression) ? call.expression.expression : call.expression.tag;
  const names = namesOf(table ?? call.expression);
  if (table && !/^(?:each|for)$/.test(names.pop())) return [];
  const start = names.findIndex((name) => BLOCKS.has(name) || X_BLOCKS.has(name) || HOOK.test(name));
  return start === -1 ? [] : names.slice(start);
}

// A string title as it reads at run time, or null when it is an expression.
function titleOf(node) {
  if (!node) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  return ts.isTemplateExpression(node) ? node.getText().slice(1, -1) : null;
}

const isProperty = (node, name) => ts.isPropertyAssignment(node) && node.name.text === name;

// The title of every unconditional skip in one test file, or * for one with no
// title to read.
export function skipsIn(source, options) {
  return nodesIn(parse(source, options))
    .filter(ts.isCallExpression)
    .flatMap((call) => skipOf(call) ?? []);
}

function skipOf(call) {
  const names = calleeOf(call);
  const [first, second] = call.arguments;
  const title = titleOf(first);
  if (!X_BLOCKS.has(names[0]) && !/^(?:skip|fixme)$/.test(names.at(-1)))
    return BLOCKS.has(names[0]) && skipOption(second) ? (title ?? '*') : null;
  if (title !== null) return title;
  if (!first || first.kind === ts.SyntaxKind.TrueKeyword) return bareSkip(call);
  // No runner takes a string as a body, so a string second argument is the
  // reason of Playwright's test.skip(cond, reason), on any name it is imported as.
  if (!second || titleOf(second) !== null) return null;
  // test.skip(cond, reason) reads like test.skip(name, fn), so there the second
  // argument must be a body or options, or a third must follow.
  const maybeCondition = /^test\.(?:skip|fixme)$/.test(names.join('.')) && call.arguments.length === 2;
  return maybeCondition && !isBody(second) && !ts.isObjectLiteralExpression(second) ? null : '*';
}

const isBody = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

// What a bare skip always skips: the title of the test or describe around it,
// or * with none to read. Null when the skip may not run: after an earlier
// return, or in anything but the statements of a body, a try or finally block,
// a step or a hook.
function bareSkip(call) {
  for (let node = call, up = call.parent; ; node = up, up = up.parent) {
    if (ts.isSourceFile(up)) return '*';
    if (ts.isBlock(up)) {
      if (up.statements.slice(0, up.statements.indexOf(node)).some(returns)) return null;
    } else if (ts.isCallExpression(up)) {
      const names = calleeOf(up);
      if (names.length === 0 || !isBody(node)) return null;
      if (!isStepOrHook(names.at(-1))) return titleOf(up.arguments[0]) ?? '*';
    } else if (!runsWith(up, node)) return null;
  }
}

// Whether node runs each time the node up around it does.
function runsWith(up, node) {
  if (ts.isTryStatement(up)) return node !== up.catchClause;
  // A function runs only as the body of a call; one that is only created or
  // returned never does.
  if (isBody(up)) return ts.isCallExpression(up.parent) && up.parent.arguments.includes(up);
  return (
    ts.isExpressionStatement(up) ||
    ts.isReturnStatement(up) ||
    ts.isAwaitExpression(up) ||
    ts.isVoidExpression(up) ||
    ts.isParenthesizedExpression(up)
  );
}

// Whether a statement can return from the function around it. A stack, as in
// nodesIn, and functions inside it are not entered.
function returns(node) {
  for (const stack = [node]; stack.length > 0; ) {
    const next = stack.pop();
    if (ts.isReturnStatement(next)) return true;
    if (!ts.isFunctionLike(next)) ts.forEachChild(next, (child) => void stack.push(child));
  }
  return false;
}

// Whether a test's options hold { skip: true } or { skip: 'reason' }.
function skipOption(options) {
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  const value = options.properties.find((property) => isProperty(property, 'skip'))?.initializer;
  return value !== undefined && (value.kind === ts.SyntaxKind.TrueKeyword || titleOf(value) !== null);
}

// Every value set for key at or under node, other than 0. A shorthand { retry }
// holds a variable, so it counts as set.
function valuesOf(key, node) {
  const shorthand = (child) => ts.isShorthandPropertyAssignment(child) && child.name.text === key;
  return nodesIn(node)
    .filter((child) => isProperty(child, key) || shorthand(child))
    .map((child) => (shorthand(child) ? child.name : child.initializer).getText())
    .filter((value) => Number(value) !== 0);
}

// A retry count set to anything but 0, in Vitest config, a jest.retryTimes
// call, a test's own options, a --retry or --retries flag in package.json scripts or project.json
// commands, retries in a Playwright config or a describe.configure call, or a
// retry or retries option in project.json or nx.json.
export function retriesIn(path, source) {
  const found = [];
  const nodes = isRead(path, source) ? nodesIn(parse(source, optionsOf(path))) : [];
  if (VITEST_CONFIG.test(path)) {
    for (const block of nodes.filter((node) => isProperty(node, 'test') && !inTestBlock(node)))
      found.push(...valuesOf('retry', block).map((value) => `retry: ${value}`));
  }
  if (PLAYWRIGHT_CONFIG.test(path)) found.push(...valuesOf('retries', nodes[0]).map((value) => `retries: ${value}`));
  for (const call of nodes.filter(ts.isCallExpression)) {
    const names = namesOf(call.expression).join('.');
    const [first] = call.arguments;
    if (!first) continue;
    if (names === 'jest.retryTimes' && Number(first.getText()) !== 0) found.push(`jest.retryTimes(${first.getText()})`);
    const callee = calleeOf(call);
    if (TEST_FILE.test(path) && BLOCKS.has(callee[0]) && !/^(?:configure|use|step)$/.test(callee.at(-1))) {
      for (const options of call.arguments.slice(1).filter(ts.isObjectLiteralExpression))
        found.push(...valuesOf('retry', options).map((value) => `retry: ${value}`));
    }
    if (TEST_FILE.test(path) && /\bdescribe\b.*\.configure$/.test(names))
      found.push(...valuesOf('retries', first).map((value) => `configure({ retries: ${value} })`));
  }
  if (path.endsWith('package.json') || NX_CONFIG.test(path)) {
    // The count may follow the flag in a string or as the next item of an args array.
    for (const [, flag, value] of source.matchAll(/(--retry|--retries)(?:[= ]+|"\s*,\s*")(\d+)/g))
      if (Number(value) !== 0) found.push(`${flag} ${value}`);
  }
  // True, a count above 0 or a string that may forward one ("{args.retries}")
  // retries; false, 0 or an object of options does not.
  if (NX_CONFIG.test(path)) {
    for (const [, key, raw] of source.matchAll(/"(retry|retries)"\s*:\s*(true\b|\d+|"[^"]*")/g)) {
      const value = raw.replace(/^"|"$/g, '');
      const forwarded = raw.startsWith('"') && !/^(?:\d+|false|)$/.test(value);
      if (value === 'true' || Number(value) > 0 || forwarded) found.push(`${key}: ${value}`);
    }
  }
  return found;
}

// Whether a test: { ... } is inside another one, as in an inline project. The
// outer one is read whole, so this one is not read again.
function inTestBlock(node) {
  for (let up = node.parent; up; up = up.parent) if (isProperty(up, 'test')) return true;
  return false;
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
  const readFile = (path, source) => {
    const error = isRead(path, source) ? syntaxError(path, source) : null;
    if (error)
      findings.push({
        file: path,
        message: `The file could not be read past ${error}. Fix it, or a skip after it can be missed.`,
      });
    if (TEST_FILE.test(path)) {
      for (const test of skipsIn(source, optionsOf(path))) {
        if (skipped.has(`${path}\0${test}`)) continue;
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
  };
  for (const [path, source] of Object.entries(files)) {
    try {
      readFile(path, source);
    } catch (error) {
      // The parser calls itself for each level of nesting.
      if (!(error instanceof RangeError)) throw error;
      findings.push({ file: path, message: 'The file could not be read: its code is nested too deep.' });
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
      .filter((p) => (SOURCE.test(p) || p.endsWith('package.json') || NX_CONFIG.test(p)) && fs.existsSync(p))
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
