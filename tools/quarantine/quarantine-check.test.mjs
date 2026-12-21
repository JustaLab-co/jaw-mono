import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { check, retriesIn, skipsIn } from './quarantine-check.mjs';

test('a skip still reads as one', () => {
  assert.deepEqual(skipsIn("it.skip('a', () => {});\ndescribe.skip(`b`, () => {});"), ['a', 'b']);
});

test('a parameterized skip, it or describe, each or for, reads as a skip with its title', () => {
  assert.deepEqual(skipsIn("it.skip.each([1])('a %s', (n) => {});"), ['a %s']);
  assert.deepEqual(skipsIn("describe.skip.each([[1, 2]])('b', () => {});"), ['b']);
  assert.deepEqual(skipsIn("test.skip.for([{ n: (1) }])('c', () => {});"), ['c']);
  assert.deepEqual(skipsIn("it.each([1])('d %s', (n) => {});"), []);
});

test('skip-like text inside a string literal is not a skip', () => {
  assert.deepEqual(skipsIn(`const s = "it.skip('x')";\nconst t = \`describe.skip("y")\`;`), []);
  assert.deepEqual(skipsIn(`const s = "it.skip('x')";\nit.skip('real', () => {});`), ['real']);
});

test('a title with an escaped quote reads as at run time', () => {
  assert.deepEqual(skipsIn("it.skip('don\\'t', () => {});"), ["don't"]);
});

test('in a .tsx file a generic function type is not a tag, so a commented skip after it stays a comment', () => {
  const source = "type F = <T>(x: T) => T;\n// it.skip('old', () => {});\nit('live', () => {});\n";
  assert.deepEqual(skipsIn(source, { jsx: true }), []);
  assert.deepEqual(skipsIn("interface I { f: <T>(x: T) => T }\n// it.skip('old')\n", { jsx: true }), []);
  assert.deepEqual(skipsIn("const a = <T>(x: T) => x;\n// it.skip('old')\n", { jsx: true }), []);
});

test('Playwright retries, a --retries flag and retry options in project.json or nx.json are flagged', () => {
  assert.deepEqual(retriesIn('playwright.config.ts', 'export default { retries: 2 };'), ['retries: 2']);
  assert.deepEqual(retriesIn('playwright.config.ts', 'export default { retries: 0 };'), []);
  assert.deepEqual(retriesIn('package.json', '{"scripts":{"e2e":"playwright test --retries=2"}}'), ['--retries 2']);
  assert.deepEqual(retriesIn('apps/web/project.json', '{"targets":{"e2e":{"options":{"retries":2}}}}'), ['retries: 2']);
  assert.deepEqual(retriesIn('nx.json', '{"targetDefaults":{"test":{"options":{"retry":3}}}}'), ['retry: 3']);
  assert.deepEqual(retriesIn('nx.json', '{"targetDefaults":{"test":{"options":{"retry":0}}}}'), []);
});

test('a vitest retry and a package.json --retry are still flagged', () => {
  assert.deepEqual(retriesIn('vitest.config.ts', 'export default { test: { retry: 2 } };'), ['retry: 2']);
  assert.deepEqual(retriesIn('package.json', '{"scripts":{"t":"vitest --retry 3"}}'), ['--retry 3']);
});

test('JSX text that starts with a parenthesis is still text, so a quote in it hides nothing', () => {
  assert.deepEqual(skipsIn("render(<p>(don't)</p>); it.skip('real', () => {});", { jsx: true }), ['real']);
  assert.deepEqual(skipsIn("const f = <T>(x: T): T => x;\n// it.skip('old')\n", { jsx: true }), []);
});

test('an x-prefixed skip with an each or for table reads as a skip with its title', () => {
  assert.deepEqual(skipsIn("xit.each([1])('x %s', (n) => {});"), ['x %s']);
  assert.deepEqual(skipsIn("xdescribe.each([1])('y', () => {});"), ['y']);
  assert.deepEqual(skipsIn("xtest.for([1])('z', () => {});"), ['z']);
});

test('a skip with a tagged template table or a deeply nested table reads as a skip', () => {
  assert.deepEqual(skipsIn("it.skip.each`a | b ${1}`('t $a', () => {});"), ['t $a']);
  assert.deepEqual(skipsIn("it.skip.each([[f(g(h(i(1))))]])('deep', () => {});"), ['deep']);
  assert.deepEqual(skipsIn("xit.each`a\n${1}`('u', () => {});"), ['u']);
});

test('only a positive or true retry in project.json or nx.json is flagged, and a retry flag in its commands is', () => {
  assert.deepEqual(retriesIn('nx.json', '{"targetDefaults":{"e2e":{"options":{"retry":false}}}}'), []);
  assert.deepEqual(retriesIn('nx.json', '{"targetDefaults":{"e2e":{"options":{"retries":{"count":2}}}}}'), []);
  assert.deepEqual(retriesIn('nx.json', '{"targetDefaults":{"e2e":{"options":{"retry":true}}}}'), ['retry: true']);
  assert.deepEqual(retriesIn('apps/web/project.json', '{"targets":{"t":{"options":{"retries":"2"}}}}'), ['retries: 2']);
  assert.deepEqual(
    retriesIn('apps/web/project.json', '{"targets":{"t":{"options":{"command":"vitest run --retry 3"}}}}'),
    ['--retry 3']
  );
});

test('a Playwright config with a dashed name and a describe.configure retry in a spec are flagged', () => {
  assert.deepEqual(retriesIn('playwright-ct.config.ts', 'export default { retries: 2 };'), ['retries: 2']);
  assert.deepEqual(retriesIn('e2e/playwright.e2e.config.ts', 'export default { retries: 1 };'), ['retries: 1']);
  assert.deepEqual(retriesIn('e2e/app.spec.ts', 'test.describe.configure({ mode: "serial", retries: 2 });'), [
    'configure({ retries: 2 })',
  ]);
  assert.deepEqual(retriesIn('e2e/app.spec.ts', 'test.describe.configure({ retries: 0 });'), []);
  assert.deepEqual(retriesIn('e2e/app.spec.ts', "const s = 'test.describe.configure({ retries: 2 })';"), []);
});

test('a skipped table with type arguments reads as a skip', () => {
  assert.deepEqual(skipsIn("it.skip.each<[string, number]>([['a', 1]])('t', () => {});"), ['t']);
  assert.deepEqual(skipsIn("it.skip.each<[(n: number) => void]>([[f]])('arrow', () => {});"), ['arrow']);
});

test('only a describe.configure call is read for retries, to the end of its object', () => {
  assert.deepEqual(retriesIn('src/api.test.ts', 'retryClient.configure({ retries: 3 });'), []);
  assert.deepEqual(retriesIn('e2e/app.spec.ts', 'test.describe.configure({ use: { x: 1 }, retries: 2 });'), [
    'configure({ retries: 2 })',
  ]);
});

test('an Nx retries option set from an interpolation or a string count is flagged', () => {
  assert.deepEqual(retriesIn('nx.json', '{"targetDefaults":{"e2e":{"options":{"retries":"{args.retries}"}}}}'), [
    'retries: {args.retries}',
  ]);
  assert.deepEqual(retriesIn('apps/web/project.json', '{"targets":{"t":{"options":{"retries":"0"}}}}'), []);
  assert.deepEqual(retriesIn('apps/web/project.json', '{"targets":{"t":{"options":{"retry":"false"}}}}'), []);
});

test('JSX text in parentheses is text, and a paren in a string does not end type parameters', () => {
  assert.deepEqual(skipsIn("const el = <p>(note): don't</p>; it.skip('e', () => {});"), ['e']);
  assert.deepEqual(skipsIn("const f = <T>(x = ')') => x; // it.skip('old')\n"), []);
  assert.deepEqual(skipsIn("const f = <T>(x = ')'): T => x; // it.skip('old')\n"), []);
});

test('a retry flag in a project.json args array is flagged', () => {
  assert.deepEqual(retriesIn('apps/web/project.json', '{"targets":{"e2e":{"options":{"args":["--retry", "3"]}}}}'), [
    '--retry 3',
  ]);
  assert.deepEqual(
    retriesIn('apps/web/project.json', '{"targets":{"e2e":{"options":{"args":["--retries","0"]}}}}'),
    []
  );
});

test('a regex with a quote or a brace inside a template cell does not hide the skips after it', () => {
  for (const cell of ['/"/g', "/'/g", '/\\//g', '/{/g']) {
    assert.deepEqual(
      skipsIn(`const s = \`\${v.replace(${cell}, '')}\`;\nit.skip('after', () => {});`),
      ['after'],
      cell
    );
  }
});

test('a generic arrow whose parameters hold a quote in a comment or regex stays a generic', () => {
  assert.deepEqual(skipsIn("const f = <T>(\n  x: T, // don't\n) => x;\n// it.skip('old')\n", { jsx: true }), []);
  assert.deepEqual(skipsIn("const f = <T>(x = /'/): T => x;\n// it.skip('old')\n", { jsx: true }), []);
});

test('<T>(x): T => x is type parameters in a .ts file and a syntax error in a .jsx or .tsx file', () => {
  const source = "const sortRows = <Row>(rows: Row[]): Row[] => rows;\n// it.skip('old')\nconst el = <Row>x</Row>;\n";
  assert.deepEqual(skipsIn(source, { jsx: true, ts: false }), []);
  assert.deepEqual(skipsIn(source, { jsx: true }), []);
  assert.equal(unread('a.test.jsx', source).length, 1);
  assert.equal(unread('a.test.tsx', source).length, 1);
  assert.deepEqual(unread('a.test.ts', source.replace('<Row>x</Row>', '1')), []);
});

test('JSX text after (a): stays text when an arrow follows the element on its line', () => {
  const source = "render(<p>(a): src/*.ts</p>, () => {});\nit.skip('hidden', () => {});\n/* x */\n";
  assert.deepEqual(skipsIn(source, { jsx: true }), ['hidden']);
});

test('an arrow inside the children of a tag does not make it a generic', () => {
  const source = "const e = <p>(a): {f(() => 1)} src/*.ts</p>;\nit.skip('hidden', () => {});\n/** doc */";
  assert.deepEqual(skipsIn(source, { jsx: true }), ['hidden']);
});

test('a call signature with no arrow after it stays type parameters', () => {
  assert.deepEqual(skipsIn("interface F { <T>(x: T): T; }\n// it.skip('old')\n", { jsx: true }), []);
});

test('in a .js or .jsx file, JSX text that starts with an arrow stays text when its closing tag follows', () => {
  const source = "const e = <p>(a) => src/*.ts</p>;\nit.skip('hidden', () => {});\n/* x */\n";
  assert.deepEqual(skipsIn(source, { jsx: true, ts: false }), ['hidden']);
});

test('a generic function type stays type parameters when its name closes a tag in a later statement', () => {
  const lost =
    "type Render = <Row>(row: Row) => string;\nconst ok = a < b;\nconst s = `it's`;\nit.skip('lost', () => {});\nconst el = <Row>hi</Row>;\n";
  assert.deepEqual(skipsIn(lost, { jsx: true }), ['lost']);
  const commented =
    "type R = <Item>(x: Item) => string;\n// it.skip('commented', () => {});\nconst a = <Item>x</Item>;\n";
  assert.deepEqual(skipsIn(commented, { jsx: true }), []);
  const noSemicolon =
    "type R = <Item>(x: Item) => string\n// it.skip('commented', () => {})\nconst a = <Item>x</Item>\n";
  assert.deepEqual(skipsIn(noSemicolon, { jsx: true }), []);
  const sameLine = "type R = <Item>(x: Item) => string; /* it.skip('commented') */ const a = <Item>x</Item>;\n";
  assert.deepEqual(skipsIn(sameLine, { jsx: true }), []);
});

test('in a .js or .jsx file, JSX text after (a) => stays text across lines and past a ;', () => {
  const tail = "\nit.skip('hidden', () => {});\n/* x */\n";
  const js = { jsx: true, ts: false };
  assert.deepEqual(skipsIn('const e = <p>(a) => b\n  src/*.ts\n</p>;' + tail, js), ['hidden']);
  assert.deepEqual(skipsIn('const e = <p>(a) => see; src/*.ts</p>;' + tail, js), ['hidden']);
  assert.deepEqual(skipsIn('const e = <p>(a) => b &amp; src/*.ts</p>;' + tail, js), ['hidden']);
});

test('a call signature or annotation in a type stays type parameters when its name closes a tag later', () => {
  const later = "\nconst ok = a < b;\nconst s = `it's`;\nit.skip('lost', () => {});\nconst el = <Row>hi</Row>;\n";
  assert.deepEqual(skipsIn('type F = { <Row>(row: Row): string };' + later, { jsx: true }), ['lost']);
  assert.deepEqual(skipsIn('interface F {\n  <Row>(row: Row): string;\n}' + later, { jsx: true }), ['lost']);
  assert.deepEqual(skipsIn('const f: <Row>(row: Row) => string = g;' + later, { jsx: true }), ['lost']);
  assert.deepEqual(skipsIn("const e = ok ? null : <Row>(a) => b</Row>;\n// it.skip('old')\n", { jsx: true }), []);
});

test('in a .tsx file, a generic function type anywhere in a type stays type parameters when its name closes a tag later', () => {
  const later = "\nconst ok = a < b;\nconst s = `it's`;\nit.skip('lost', () => {});\nconst el = <Row>hi</Row>;\n";
  const types = [
    'type R =\n  // maps a row\n  <Row>(x: Row) => string;',
    'type F = A | <Row>(row: Row) => string;',
    'type M = Map<string, <Row>(r: Row) => void>;',
    'type N = { a: { <Row>(r: Row): string } };',
    'type G<T extends A<B>> = <Row>(row: Row) => string;',
    'type P = (<Row>(x: Row) => string)[];',
  ];
  for (const type of types) assert.deepEqual(skipsIn(type + later, { jsx: true }), ['lost'], type);
});

test('in a .tsx file, JSX text after (a): stays text after a ternary, a property, a comment or a mention of interface', () => {
  const tail = "\nit.skip('hidden', () => {});\n/* x */\n";
  const elements = [
    'const e = ok ? null : <p>(a): src/*.ts\n</p>;',
    'const o = { label: <p>(a): b &amp; src/*.ts</p> };',
    'render();\n// Usage:\n<p>(a): see; src/*.ts</p>;',
    '// implements interface Props\nfunction f() {\n  return [1, <p>(a): see; src/*.ts</p>];\n}',
  ];
  for (const element of elements) assert.deepEqual(skipsIn(element + tail, { jsx: true }), ['hidden'], element);
});

test('a .js or .jsx test file is read without type parameters and a .tsx one with them', () => {
  const titles = (path, source) =>
    check({ [path]: source }, [], { max: 3, today: '2026-01-01' }).map((f) => f.message.split('"')[1]);
  const text = "const e = <p>(a) => src/*.ts</p>;\nit.skip('hidden', () => {});\n/* x */\n";
  assert.deepEqual(titles('a.test.jsx', text), ['hidden']);
  assert.deepEqual(titles('a.test.js', text), ['hidden']);
  const type = "type F = <Row>(r: Row) => string;\n// it.skip('old', () => {});\nconst el = <Row>x</Row>;\n";
  assert.deepEqual(titles('a.test.tsx', type), []);
});

test('in a .tsx file, a brace or arrow inside an expression or a nested tag keeps JSX text after (a): a tag', () => {
  const tail = "\nit.skip('hidden', () => {});\n/* x */\n";
  const elements = [
    "const e = <p>(a): use {'}'} src/*.ts</p>;",
    'const e = <p>(a): b {/* } */} src/*.ts</p>;',
    'const e = <p>(a): <a title="a => b">x</a> src/*.ts</p>;',
    'const e = <p>(a): <b>x</b> {y} src/*.ts</p>;',
  ];
  for (const element of elements) assert.deepEqual(skipsIn(element + tail, { jsx: true }), ['hidden'], element);
  const later = "\nconst ok = a < b;\nconst s = `it's`;\nit.skip('lost', () => {});\nconst el = <Row>hi</Row>;\n";
  for (const type of ['type F = { <Row>(r: Row): Promise<Row> };', 'type F = { <Row>(r: Row): { a: Row } };'])
    assert.deepEqual(skipsIn(type + later, { jsx: true }), ['lost'], type);
});

const OPTIONS = { max: 3, today: '2026-12-09' };

// The skips in source, or an error when the scan runs past the limit. Only vm can stop a loop that never yields.
const SCAN_LIMIT_MS = 2000;
const sandbox = vm.createContext({});
const callScan = new vm.Script('scan()');
function skipsInTime(source, options) {
  sandbox.scan = () => skipsIn(source, options);
  return callScan.runInContext(sandbox, { timeout: SCAN_LIMIT_MS });
}

test('a brace or an attribute quote with no close in JSX text after (a): does not hang the scan', () => {
  for (const shape of ['const x = <p>(a): {', '<p>(a): <a title="x', '<p>(a): <a b={x'])
    assert.deepEqual(skipsInTime(`it.skip('before', () => {});\n${shape}\n`, { jsx: true }), ['before'], shape);
});

test('a comment or an apostrophe after a < in a call signature hangs nothing and hides nothing', () => {
  const type = 'type Cmp = {\n  <T>(a: T, b: T): number; // <0 when a doesn\'t sort first\n};\nconst s = "x";\n';
  assert.deepEqual(skipsInTime(`${type}it.skip('after', () => {});`, { jsx: true }), ['after']);
});

test('type arguments or a comment in a nested tag keep JSX text after (a): text', () => {
  const tail = "\nit.skip('hidden', () => {});\n/* x */\n";
  for (const tag of ["<Select<Opt> v='a'/>", '<a /* a > b */ href="x">l</a>', '<a // a > b\n href="x">l</a>'])
    assert.deepEqual(skipsIn(`const e = <p>(a): ${tag} src/*.ts</p>;${tail}`, { jsx: true }), ['hidden'], tag);
});

const unread = (file, source) =>
  check({ [file]: source }, [], OPTIONS).flatMap(
    (f) => f.message.match(/could not be read.*?(?=\. Fix|\.$)/)?.[0] ?? []
  );

test('a file with a syntax error is reported with the line of the first one', () => {
  assert.deepEqual(unread('a.test.ts', "it('a', () => {});\nit('b', () => {\n"), [
    "could not be read past line 3: '}' expected",
  ]);
  assert.deepEqual(unread('a.test.ts', "x /* open\nit.skip('b')"), ["could not be read past line 2: '*/' expected"]);
  assert.deepEqual(unread('vitest.config.ts', 'export default { test: { retry: 0 }'), [
    "could not be read past line 1: '}' expected",
  ]);
  assert.deepEqual(unread('src/setup.ts', 'jest.retryTimes(0'), ["could not be read past line 1: ')' expected"]);
  assert.deepEqual(unread('src/a.ts', 'const a = ;'), [], 'a file that can hold no skip or retry is not read');
  const both = check({ 'a.test.ts': "it.skip('found', () => {});\nconst a = ;" }, [], OPTIONS);
  assert.equal(both.length, 2, 'the skips before the error are still reported');
});

test('a file nested too deep is reported, and the files after it are still read', () => {
  const files = { 'deep.test.ts': '('.repeat(50_000), 'b.test.ts': "it.skip('b', () => {});" };
  const messages = check(files, [], OPTIONS).map((f) => f.message);
  assert.equal(messages[0], 'The file could not be read: its code is nested too deep.');
  assert.match(messages[1], /^"b" is skipped/);
  assert.equal(messages.length, 2);
});

test('types in a .js or .jsx file and a > or } in JSX text are not syntax errors', () => {
  const typed = [
    "const a: string = 'x';",
    'function f(a: number, b?: string): void {}',
    'type A = { a: number };',
    'const b: ?string = null;',
    'const f = <T,>(x: T) => x;',
    "import type { A } from 'a';",
    'const e = <p>(a) => b } c</p>;',
  ];
  for (const source of typed)
    for (const file of ['a.test.js', 'a.test.jsx']) assert.deepEqual(unread(file, source), [], source);
  const flow = 'type A = {| a: number |};\nconst x = (y: any);';
  assert.deepEqual(
    unread('a.test.js', `/**\n * @flow\n */\n${flow}`),
    [],
    'types only Flow has, in a file marked @flow'
  );
  assert.equal(unread('a.test.js', flow).length, 1, 'and in one that is not');
});

test('nesting too deep for the stack is reported by file in every extension, and the other files are still read', (t) => {
  const inputs = {
    'tag-800': 'const e = <p>(a): {'.repeat(800),
    'tag-3000': 'const e = <p>(a): {'.repeat(3000),
    'nested-tag-3000': `const e = ${'<p>(a): {'.repeat(3000)}`,
    'cell-1500': '`${'.repeat(1500),
    'cell-2000': '`${'.repeat(2000),
    'cell-3000': '`${'.repeat(3000),
  };
  const deep = Object.entries(inputs).flatMap(([name, source]) =>
    ['js', 'jsx', 'cjs', 'mjs', 'ts', 'tsx', 'cts', 'mts'].map((ext) => [`${name}.test.${ext}`, source])
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  for (const [file, source] of [...deep, ['z.test.ts', "it.skip('z', () => {});"]])
    fs.writeFileSync(path.join(root, file), source);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  const script = fileURLToPath(new URL('./quarantine-check.mjs', import.meta.url));
  const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
  for (const [mode, level, exit] of [
    ['warn', 'warning', 0],
    ['block', 'error', 1],
  ]) {
    const { status, stdout, stderr } = spawnSync('node', [script, '--mode', mode], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    assert.equal(status, exit, stderr);
    for (const [file] of deep)
      assert.ok(
        stdout.includes(`::${level} file=${file},title=Quarantine::The file could not be read`),
        `${mode} ${file}`
      );
    assert.ok(stdout.includes(`::${level} file=z.test.ts,title=Quarantine::"z" is skipped`), mode);
  }
});

const messages = (files, entries) => check(files, entries, OPTIONS).map((f) => f.message);
const inTest = (body) => skipsIn(`test('t', async () => { ${body} });`, { jsx: false });

test('given a bare or always true skip inside a test or describe body, when scanned, then it gives the enclosing title', () => {
  const source = `
    test('login', async ({ page }) => {
      test.fixme();
    });
    test('two', () => { test.skip(true, 'broken on CI'); });
    test.describe('suite', () => {
      test.skip();
      test('inner', () => {});
    });
  `;
  assert.deepEqual(skipsIn(source).sort(), ['login', 'suite', 'two']);
});

test('given a bare skip outside any titled block or a skip with a variable title, when scanned, then it is keyed as *', () => {
  assert.deepEqual(skipsIn("test.skip();\ntest('kept', () => {});"), ['*']);
  assert.deepEqual(skipsIn('it.skip(name, () => {});'), ['*']);
  assert.deepEqual(skipsIn('test.skip(caseName, async ({ page }) => {});'), ['*']);
  assert.deepEqual(skipsIn('describe.skip(title, function () {});'), ['*']);
  assert.deepEqual(skipsIn("test.skip(isMobile, 'no touch');"), []);
});

test('given two skips keyed as * in one file, when checked, then the file asks for one entry', () => {
  const findings = check({ 'a.test.ts': 'it.skip(one, () => {});\nit.skip(two, () => {});' }, [], {
    max: 3,
    today: '2026-12-15',
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /^"\*" is skipped with no quarantine entry/);
  assert.deepEqual(
    check(
      { 'a.test.ts': 'it.skip(one, () => {});' },
      [
        {
          file: 'a.test.ts',
          test: '*',
          issue: 'https://github.com/acme/app/issues/3',
          owner: 'jane',
          deadline: '2026-12-20',
        },
      ],
      { max: 3, today: '2026-12-15' }
    ),
    []
  );
});

test('given a retry in a test or describe options object, when scanned, then a nonzero one is flagged', () => {
  assert.deepEqual(retriesIn('a.test.ts', "it('flaky', { retry: 3 }, () => {});"), ['retry: 3']);
  assert.deepEqual(retriesIn('a.test.ts', "describe('s', { timeout: 5, retry: 2 }, () => {});"), ['retry: 2']);
  assert.deepEqual(retriesIn('a.test.ts', "it('steady', { retry: 0 }, () => {});"), []);
  assert.deepEqual(retriesIn('a.test.ts', "const opts = 'it(\\'x\\', { retry: 3 }, f)';"), []);
});

test('JSX text in parentheses followed by : is still text when its closing tag follows', () => {
  assert.deepEqual(skipsIn("const el = <p>(a): don't</p>; it.skip('e', () => {});", { jsx: true }), ['e']);
  assert.deepEqual(skipsIn("const el = <b>(note): src/*.ts</b>; it.skip('f', () => {});", { jsx: true }), ['f']);
  assert.deepEqual(skipsIn("const f = <T>(x: T): T => x; const g = <b>t</b>;\n// it.skip('old')\n", { jsx: true }), []);
});

test('only a describe.configure call with retries is flagged, not another configure', () => {
  assert.deepEqual(retriesIn('src/api.test.ts', 'httpClient.configure({ retries: 3 });'), []);
  assert.deepEqual(retriesIn('e2e/app.spec.ts', 'describe.configure({ retries: 1 });'), ['configure({ retries: 1 })']);
});

test('a Playwright retries key inside a string is not a setting', () => {
  assert.deepEqual(retriesIn('playwright.config.ts', 'export default { timeout: "retries: 3", retries: 0 };'), []);
  assert.deepEqual(retriesIn('playwright.config.ts', 'export default { retries: process.env.CI ? 2 : 0 };'), [
    'retries: process.env.CI ? 2 : 0',
  ]);
});

test('a describe.configure retry after a nested object is flagged', () => {
  assert.deepEqual(retriesIn('e2e/app.spec.ts', 'test.describe.configure({ timeout: f({a:1}), retries: 2 });'), [
    'configure({ retries: 2 })',
  ]);
});

test('a tagged template table holding a nested template literal ends where it should', () => {
  assert.deepEqual(skipsIn("it.skip.each`a | b\n${`x`}`('nested', () => {});"), ['nested']);
  assert.deepEqual(skipsIn("it.skip.each`a\n${`x${`y`}`}`('deeper', () => {});"), ['deeper']);
});

test('braces, quotes and backticks inside strings or comments in a table cell do not move the end of the table', () => {
  assert.deepEqual(skipsIn("it.skip.each`a\n${'{'}`('t1', () => {});"), ['t1']);
  assert.deepEqual(skipsIn('it.skip.each`a\n${"}"}`(\'t2\', () => {});'), ['t2']);
  assert.deepEqual(skipsIn("it.skip.each`a\n${'\\'{'}`('t3', () => {});"), ['t3']);
  assert.deepEqual(skipsIn("it.skip.each`a\n${f(/* { */ 1)}`('t4', () => {});"), ['t4']);
  assert.deepEqual(skipsIn("it.skip.each`a\n${`{`}`('t5', () => {});"), ['t5']);
  assert.deepEqual(skipsIn("it.skip.each`a\n${'`'}`('t6', () => {});"), ['t6']);
});

test('a bare skip under an if, && or ? is a condition, not a quarantine', () => {
  assert.deepEqual(
    skipsIn("test('login', async ({ browserName }) => { if (browserName === 'webkit') test.skip(); });"),
    []
  );
  const hook =
    "test.describe('s', () => {\n  test.beforeEach(({ browserName }) => {\n    if (browserName === 'webkit') {\n      test.skip();\n    }\n  });\n  test('a', () => {});\n});";
  assert.deepEqual(skipsIn(hook), []);
  assert.deepEqual(skipsIn("test('m', ({ isMobile }) => { isMobile && test.skip(); });"), []);
  assert.deepEqual(skipsIn("test('n', ({ isMobile }) => { isMobile ? test.skip() : go(); });"), []);
  assert.deepEqual(skipsIn("test('x', () => { setup(); test.skip(); });"), ['x']);
});

test('a skip whose title is any expression, with a body or options after it, is keyed as *', () => {
  assert.deepEqual(skipsIn('it.skip(name, fn);'), ['*']);
  assert.deepEqual(skipsIn('it.skip(cases[0].name, () => {});'), ['*']);
  assert.deepEqual(skipsIn('it.skip(String(n), () => {});'), ['*']);
  assert.deepEqual(skipsIn('it.skip(name, { timeout: 5 }, () => {});'), ['*']);
  assert.deepEqual(skipsIn('test.skip(isMobile, reason);'), []);
  assert.deepEqual(skipsIn("test.skip(browserName === 'webkit', (process.env.CI ? 'flaky on CI' : 'slow'));"), []);
  assert.deepEqual(skipsIn("test.skip(isKind<A, B>(page), 'not this kind');", { jsx: false }), []);
  assert.deepEqual(skipsIn('test.skip(name, (x) => {});'), ['*']);
  assert.deepEqual(skipsIn("test.skip(name, { tag: '@slow' }, runIt);"), ['*']);
  assert.deepEqual(skipsIn('test.fixme(name, {}, fixtures.run);'), ['*']);
  assert.deepEqual(skipsIn('test.skip(name, details, runIt);'), ['*']);
  assert.deepEqual(skipsIn('test.skip(name, async ({ page }): Promise<Map<string, number>> => {});', { jsx: false }), [
    '*',
  ]);
  assert.deepEqual(skipsIn('test.skip(name, <T,>(x: T) => {});'), ['*']);
  assert.deepEqual(skipsIn('test.skip(name, <T>(x: T) => {});', { jsx: false }), ['*']);
  assert.deepEqual(skipsIn('test.skip(a < b, c > d);', { jsx: false }), []);
  assert.deepEqual(skipsIn("test.skip(isKind<(a) => b, C>(page), 'reason');", { jsx: false }), []);
  assert.deepEqual(skipsIn('it.skip(cases[i<n ? 0 : 1].name, () => {});', { jsx: false }), ['*']);
});

test('a bare skip inside a test whose title is an expression is keyed as *, not by the describe around it', () => {
  assert.deepEqual(skipsIn("describe('outer', () => { test(name, () => { test.skip(); }); });"), ['*']);
  assert.deepEqual(skipsIn("describe('outer', () => { test('inner', () => { test.skip(); }); });"), ['inner']);
});

test('a retry option after any title, or after the test body, is flagged', () => {
  assert.deepEqual(retriesIn('a.test.ts', 'it(name, { retry: 3 }, fn);'), ['retry: 3']);
  assert.deepEqual(retriesIn('a.test.ts', "it('x', fn, { retry: 3 });"), ['retry: 3']);
  assert.deepEqual(retriesIn('a.test.ts', "it('x', () => { const o = { retry: 2 }; });"), []);
});

test('a bare skip inside a step or a titled hook is keyed by the test or describe around it', () => {
  assert.deepEqual(
    skipsIn("test('checkout', async () => { await test.step('pay', async () => { test.skip(); }); });"),
    ['checkout']
  );
  assert.deepEqual(skipsIn("test.describe('s', () => { test.beforeEach('setup', () => { test.skip(); }); });"), ['s']);
});

test('a bare skip inside an each or for block is keyed by that block title', () => {
  assert.deepEqual(skipsIn("describe('outer', () => { describe.each([1])('inner %s', () => { test.skip(); }); });"), [
    'inner %s',
  ]);
  assert.deepEqual(skipsIn("test.for([1])('case %s', () => { test.skip(); });"), ['case %s']);
});

test('a paren inside a string does not end the parameters after <T>', () => {
  assert.deepEqual(skipsIn("const f = <T>(x = ')') => x; // it.skip('old')\n"), []);
  assert.deepEqual(skipsIn("const f = <T>(x = ')'): T => x; // it.skip('old')\n"), []);
});

test('a regex literal inside a template cell does not hide the skips after it', () => {
  for (const cell of ['/"/g', "/'/g", '/\\//g', '/{/g']) {
    assert.deepEqual(
      skipsIn(`const s = \`\${v.replace(${cell}, '')}\`;\nit.skip('after', () => {});`),
      ['after'],
      cell
    );
  }
});

test('JSX text with an apostrophe or a URL inside a template cell does not hide the skips after it', () => {
  assert.deepEqual(skipsIn("const s = `${<p>Don't</p>}`;\nit.skip('after', () => {});", { jsx: true }), ['after']);
  assert.deepEqual(skipsIn("const s = `${<a>see http://x</a>}`;\nit.skip('after', () => {});", { jsx: true }), [
    'after',
  ]);
});

test('after any shape the scan cannot read, the next lines still read right', () => {
  const shapes = [
    "`${v.replace(/\"/g, '')}`",
    "`${v.replace(/'/g, '')}`",
    "`${v.replace(/\\//g, '')}`",
    "`${s.replace(/{/g, '')}`",
    "`${<p>Don't</p>}`",
    '`${<a>see http://x</a>}`',
    "`${'{'}`",
    '`${"}"}`',
    "`${'`'}`",
    '`${f(/* { */ 1)}`',
    '`${`{`}`',
    '`a\n${`x${`y`}`}`',
    "<p>(note): don't</p>",
    '<b>(note): src/*.ts</b>',
    "<T,>(x = ')') => x",
    "<T,>(x = /'/): T => x",
    '<Row,>(rows: Row[]): Row[] => rows',
  ];
  const after = (shape) => `const s = ${shape};\n// it.skip('old', () => {});\nit.skip('after', () => {});\n`;
  for (const shape of shapes) {
    assert.deepEqual(skipsIn(after(shape), { jsx: true }), ['after'], shape);
  }
  for (const shape of ["<T>(x = ')') => x", "<T>(x = /'/): T => x", '<Row>(rows: Row[]): Row[] => rows']) {
    assert.deepEqual(skipsIn(after(shape), { jsx: false }), ['after'], shape);
    assert.equal(unread('a.test.tsx', after(shape)).length, 1, 'TypeScript rejects it in a .tsx file');
  }
});

test('JSX text after (a): with an arrow inside the element stays text', () => {
  const source = "const el = <p>(a): {xs.map((x) => x)} see src/*.ts</p>;\nit.skip('mid', () => {});\n// closes */\n";
  assert.deepEqual(skipsIn(source, { jsx: true }), ['mid']);
});

test('a generic call signature in a type stays type parameters when no closing tag follows', () => {
  const source = "type F = { <T>(x: T): T };\n// it.skip('old')\nit('live', function () {});\n";
  assert.deepEqual(skipsIn(source, { jsx: true }), []);
  assert.deepEqual(skipsIn("interface F { <T>(x: T): T; }\n// it.skip('old')\n", { jsx: true }), []);
  assert.deepEqual(
    skipsIn("const e = <p>(a): {f(() => 1)} src/*.ts</p>;\nit.skip('hidden', () => {});\n/** doc */", { jsx: true }),
    ['hidden']
  );
});

test('a file with an unclosed template cell is reported as not read', () => {
  assert.equal(unread('a.test.ts', "const s = `a \\` ${ {b` + 1;\nit.skip('after', () => {});").length, 1);
});

test('a < glued to a name in one argument is not closed by a > in another, so the comma between them splits', () => {
  const body = '() => { expect(a>b).toBe(true); }';
  assert.deepEqual(skipsIn(`it.skip(cases[i<n ? 0 : 1].name, ${body});`, { jsx: false }), ['*']);
  assert.deepEqual(retriesIn('a.test.ts', `test(cases[i<n ? 0 : 1].name, { retry: 2 }, ${body});`), ['retry: 2']);
});

test('an unclosed < leaves the type arguments that do close whole', () => {
  assert.deepEqual(skipsIn("test.skip(isKind<A, B>(page) && n<max, 'reason');", { jsx: false }), []);
});

test('a type assertion as the second argument is a reason, not a generic body', () => {
  assert.deepEqual(skipsIn('test.skip(isCI, <string>reason);', { jsx: false }), []);
  assert.deepEqual(skipsIn('test.skip(name, <T>(x: T) => {});', { jsx: false }), ['*']);
});

test('a bare skip in a catch block is a runtime opt-out', () => {
  assert.deepEqual(inTest('try { await ping(); } catch { test.skip(); }'), []);
  assert.deepEqual(inTest("try { await ping(); } catch (error) { log(error); test.skip(true, 'service down'); }"), []);
});

test('a bare skip in a .catch or another callback is a runtime opt-out', () => {
  assert.deepEqual(inTest('await ping().catch(() => test.skip());'), []);
  assert.deepEqual(inTest("await ping().catch((e) => { test.skip(true, 'service down'); });"), []);
  assert.deepEqual(inTest('server.on("close", function () { test.skip(); });'), []);
});

test('a bare skip after an early return guard is a runtime opt-out', () => {
  assert.deepEqual(inTest("if (await up()) return; test.skip(true, 'service down');"), []);
  assert.deepEqual(inTest('if (await up()) { return; } test.skip();'), []);
  assert.deepEqual(inTest('if (await up()) return\n test.skip()'), []);
  assert.deepEqual(inTest('try { await ping(); return; } catch (e) { log(e); } test.skip();'), []);
  assert.deepEqual(inTest('for await (const s of services) { if (s.up) return; } test.skip();'), []);
});

test('a bare skip after a long call chain is reported, and so are the skips before it', () => {
  const source = `it.skip('x', fn);\ntest('t', async () => {\n  p${'.then(f)'.repeat(3000)};\n  test.skip();\n});`;
  assert.deepEqual(skipsIn(source), ['x', 't']);
  const messages = check({ 'a.test.ts': source }, [], OPTIONS).map((f) => f.message);
  assert.deepEqual(
    messages.map((m) => m.match(/^"(\w)" is skipped/)?.[1]),
    ['x', 't']
  );
});

test('a bare skip returned under an if, or in a step or hook under one, is a runtime opt-out', () => {
  assert.deepEqual(inTest('if (down) return test.skip();'), []);
  assert.deepEqual(inTest("if (down) { await test.step('s', async () => { test.skip(); }); }"), []);
  assert.deepEqual(skipsIn("test.describe('d', () => { if (CI) test.beforeEach(() => { test.skip(); }); });"), []);
});

test('a bare skip that always runs in a test body is reported, whatever comes before it', () => {
  const bodies = [
    'test.skip();',
    "test.skip(true, 'broken');",
    'return test.skip();',
    'await test.skip();',
    'if (a) { go(); } test.skip();',
    'try { await ping(); } catch { log(); } test.skip();',
    'try { test.skip(); } finally { close(); }',
    'const ids = rows.map((row) => { return row.id; }); test.skip();',
    'const ids = rows.map(function (row) { if (row) { return row.id; } }); test.skip();',
    'function id(row): string { return row.id; } test.skip();',
    'gen.return(); test.skip();',
  ];
  for (const body of bodies) assert.deepEqual(inTest(body), ['t'], body);
  assert.deepEqual(skipsIn("test('t', () => test.skip());"), ['t']);
  assert.deepEqual(skipsIn("test('t', function () { test.skip(); });"), ['t']);
  assert.deepEqual(skipsIn("test('t', { tag: '@slow' }, async ({ page }) => { test.skip(); });"), ['t']);
  assert.deepEqual(skipsIn('describe.each([1])(name, () => { test.skip(); });'), ['*']);
  assert.deepEqual(skipsIn('for (const n of names) { test(n, () => { test.skip(); }); }'), ['*']);
  assert.deepEqual(skipsIn('test.beforeEach(() => { test.skip(); });'), ['*']);
});

test('elements nested in JSX text after (a): and nested template cells are scanned in time', () => {
  const depth = 60;
  for (const [open, close] of [
    ['<p>(a): {', '}</p>'],
    ['<p>(a): <a b={', '}></a></p>'],
  ]) {
    skipsInTime(open.repeat(depth), { jsx: true });
    const closed = `const e = ${open.repeat(depth)}x${close.repeat(depth)};\nit.skip('after', () => {});`;
    assert.deepEqual(skipsInTime(closed, { jsx: true }), ['after'], open);
  }
  skipsInTime('`${'.repeat(depth), { jsx: true });
});

test('<T,> and <T extends U> are type parameters in a .js or .jsx file too, and a prop named extends is still in a tag', () => {
  const js = { jsx: true, ts: false };
  const tail = "\n// it.skip('old', () => {});\nit.skip('a', () => {});";
  for (const params of ['<T,>', '<T, U>', '<T extends U>', '<T extends /* c */ U>'])
    assert.deepEqual(skipsIn(`const f = ${params}(x: T) => x;${tail}`, js), ['a'], params);
  for (const tag of ['<T extends={x}>', '<T extends>', '<T extends ={x}>', '<T extends /* c */>'])
    assert.deepEqual(skipsIn(`const e = ${tag}src/*.ts</T>;${tail}\n/* x */`, js), ['a'], tag);
  assert.deepEqual(skipsIn(`const e = <T extends/>;\nconst p = <p>src/*.ts</p>;${tail}\n/* x */`, js), ['a']);
});

test('words and brackets in JSX text are not read as code around a bare skip', () => {
  assert.deepEqual(skipsIn("test('a', () => { const el = <p>Press to return</p>; test.skip(); })"), ['a']);
  assert.deepEqual(skipsIn("test('a', async () => { await mount(<p>Step (1</p>); test.skip(); })"), ['a']);
});

test('a return in a helper with an object return type is not an early return of the test', () => {
  assert.deepEqual(inTest('function f(): { a: number } { return { a: 1 }; } test.skip();'), ['t']);
});

test('a bare skip in a plain block counts, and one in a callback named step of another object does not', () => {
  assert.deepEqual(inTest('{ test.skip(); }'), ['t']);
  assert.deepEqual(inTest('wizard.step(() => test.skip());'), []);
});

test('a skip or a skip option with a title that is an expression is keyed as *', () => {
  assert.deepEqual(skipsIn('it.skip.each(cases)(name, fn);'), ['*']);
  assert.deepEqual(skipsIn('test(name, { skip: true }, fn);'), ['*']);
});

test('octal numbers and escapes, leading zeros and HTML comments that scripts allow are not syntax errors', () => {
  const sloppy = ['fs.chmodSync(p, 0755);', 'const a = 08;', "const s = '\\8';", "const s = '\\08';"];
  for (const source of sloppy)
    for (const file of ['a.test.js', 'a.test.cjs', 'a.test.ts'])
      assert.deepEqual(unread(file, source), [], `${file}: ${source}`);
  for (const source of ['<!-- old\nx();', 'x(); <!-- old\ny();', 'x();\n  --> old\ny();'])
    for (const file of ['a.test.js', 'a.test.cjs', 'a.test.jsx'])
      assert.deepEqual(unread(file, source), [], `${file}: ${source}`);
  const js = { jsx: true, ts: false };
  assert.deepEqual(skipsIn("<!-- it.skip('gone')\nit.skip('b')", js), ['b'], 'an HTML comment hides its skip');
  assert.deepEqual(skipsIn("x();\n--> it.skip('gone')\nit.skip('b')", js), ['b'], 'and so does a --> line');
  assert.deepEqual(skipsIn("it.skip('<!-- x', () => {});\nit.skip('b')", js), ['<!-- x', 'b'], 'not in a string');
  assert.equal(unread('a.test.ts', '<!-- old\nx();').length, 1, 'TypeScript has no HTML comments');
});

test('an HTML comment ends at any line terminator', () => {
  const js = { jsx: true, ts: false };
  for (const end of ['\r', '\r\n', '\u2028', '\u2029']) {
    const lines = ['<!-- c', "it.skip('a')", "it.skip('b')"];
    assert.deepEqual(skipsIn(lines.join(end), js), ['a', 'b'], `after <!--, ${JSON.stringify(end)}`);
    assert.deepEqual(
      skipsIn(['x();', '--> c', ...lines.slice(1)].join(end), js),
      ['a', 'b'],
      `after -->, ${JSON.stringify(end)}`
    );
  }
});

test('a line of JSX text that starts with --> is text, not an HTML comment', () => {
  const source = "render(<p>\n  --> next</p>);\nit.skip('b', () => {});";
  for (const file of ['a.test.jsx', 'a.test.js', 'a.test.tsx']) {
    assert.deepEqual(unread(file, source), [], file);
    assert.deepEqual(skipsIn(source, { jsx: true, ts: file.endsWith('.tsx') }), ['b'], file);
  }
});

test('a node with more children than a call takes arguments is read whole', () => {
  const source = `const a = [${'0,'.repeat(150_000)}];\nit.skip('b', () => {});`;
  assert.deepEqual(unread('a.test.ts', source), []);
  assert.deepEqual(skipsIn(source, { jsx: false, ts: true }), ['b']);
});

test('a long chain of calls or terms is read whole, and its skips are reported', () => {
  const chain = `p${'.then(f)'.repeat(5000)};\nit.skip('a', () => {});`;
  const sum = `const s = ${"'a' + ".repeat(20_000)}'a';\nit.skip('b', () => {});`;
  assert.deepEqual(
    messages({ 'a.test.ts': chain, 'b.test.js': sum }, []).map((m) => m.slice(0, 15)),
    ['"a" is skipped ', '"b" is skipped ']
  );
});

test('a skip with a reason as its second argument is conditional, whatever the test object is called', () => {
  assert.deepEqual(skipsIn("it.skip(isMobile, 'no touch');"), []);
  assert.deepEqual(skipsIn('it.fixme(isMobile, `no touch on ${os}`);'), []);
  assert.deepEqual(skipsIn('it.skip(name, fn);'), ['*'], 'a body is still a test');
});

test('a bare skip in a function that is only created or returned does not run', () => {
  assert.deepEqual(inTest('(async () => { test.skip(); });'), []);
  assert.deepEqual(inTest('return () => test.skip();'), []);
  assert.deepEqual(inTest('() => test.skip();'), []);
  assert.deepEqual(inTest('await test.step("s", async () => { test.skip(); });'), ['t'], 'a step body still runs');
});

test('a retry option in shorthand is flagged', () => {
  assert.deepEqual(retriesIn('a.test.ts', "it('x', { retry }, () => {});"), ['retry: retry']);
  assert.deepEqual(retriesIn('a.test.ts', "it('x', () => {}, { timeout, retry });"), ['retry: retry']);
});
