// from ci-checks@d220c53 lint/no-swallowed-errors.mjs
// Flags code that drops an error without a trace: a `.catch` handler that
// returns undefined, null or an empty array, and a catch block or `.catch`
// handler with nothing in it. An empty block that holds a comment passes,
// like core no-empty: the comment is the reason a reviewer can read.
//
// Flat config: add `noSwallowedErrors` to the config array. It is its own
// rule, ci-checks/no-swallowed-errors, so it does not replace a repo's
// no-restricted-syntax entry and keeps its own severity.
//
// eslintrc: spread `swallowedErrorSelectors` into a no-restricted-syntax
// entry and keep core no-empty on for the empty catch block.

const catchHandler =
  "CallExpression[callee.property.name='catch'] > :matches(ArrowFunctionExpression, FunctionExpression)";

const hides = (value) =>
  `A .catch that returns ${value} hides the failure. Log it, rethrow it, or return a value the caller can tell apart.`;

export const swallowedErrorSelectors = [
  { selector: `${catchHandler}[body.type='Identifier'][body.name='undefined']`, message: hides('undefined') },
  { selector: `${catchHandler}[body.raw='null']`, message: hides('null') },
  { selector: `${catchHandler}[body.type='ArrayExpression'][body.elements.length=0]`, message: hides('[]') },
];

// The plugin rule looks through TypeScript casts, as in
// `.catch(() => null as unknown as Price)`. The selectors above cannot.
const casts = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion']);
const uncast = (node) => (casts.has(node.type) ? uncast(node.expression) : node);

const swallowedValue = (node) => {
  if (node.name === 'undefined') return 'undefined';
  if (node.raw === 'null') return 'null';
  if (node.type === 'ArrayExpression' && node.elements.length === 0) return '[]';
};

const EMPTY = 'An empty catch drops the error. Handle it, or say why it is safe to ignore in a comment.';

const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow catch handlers that drop the error without a trace' },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    const reportIfEmpty = (node, block) => {
      if (block.body.length > 0 || sourceCode.getCommentsInside(block).length > 0) return;
      context.report({ node, message: EMPTY });
    };
    return {
      CatchClause: (node) => reportIfEmpty(node, node.body),
      [catchHandler]: (node) => {
        if (node.body.type === 'BlockStatement') return reportIfEmpty(node, node.body);
        const value = swallowedValue(uncast(node.body));
        if (value) context.report({ node, message: hides(value) });
      },
    };
  },
};

// Starts as a warning; switch to 'error' once the repo's existing hits are fixed.
export const noSwallowedErrors = {
  plugins: { 'ci-checks': { rules: { 'no-swallowed-errors': rule } } },
  rules: { 'ci-checks/no-swallowed-errors': 'warn' },
};
