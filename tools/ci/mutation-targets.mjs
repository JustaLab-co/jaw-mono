// Prints, comma separated, the source files of one project that .github/risky-paths
// covers, relative to the project root, for `stryker run --mutate`. Test files and
// test helpers are left out. An optional shard `i/n` keeps every n-th file, so a
// large project can run as n jobs. With MUTATION_BASE set to a commit, only the
// files the branch changed since it left that commit count, and no file is not an
// error: tools/verify/mutate-changed.sh uses it to skip a project the branch does
// not reach.
// Usage: node tools/ci/mutation-targets.mjs <project-root> [i/n]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const NOT_SOURCE = /\.(test|spec)\.tsx?$|\.test-utils\.ts$|\/fixtures\//;

// `**` crosses slashes, `*` stays inside one path segment.
const toRegex = (glob) =>
  new RegExp(
    '^' +
      glob
        .split('**')
        .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
        .join('.*') +
      '$'
  );

const [arg, shard = '1/1'] = process.argv.slice(2);
if (!arg) {
  console.error('usage: mutation-targets.mjs <project-root> [i/n]');
  process.exit(2);
}
const [index, count] = shard.split('/').map(Number);
// `./apps/x/` and `apps/x` name the same project, and the globs below are
// matched against `apps/x/src/`.
const root = posix.normalize(arg).replace(/\/+$/, '');

const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const globs = readFileSync(join(top, '.github/risky-paths'), 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l.startsWith(`${root}/src/`))
  .map(toRegex);
const base = process.env.MUTATION_BASE;
const list = base
  ? ['diff', '--name-only', '--diff-filter=AMR', `${base}...HEAD`, '--', `${root}/src`]
  : ['ls-files', `${root}/src`];
const files = execFileSync('git', list, { cwd: top, encoding: 'utf8' })
  .split('\n')
  .filter((f) => /\.tsx?$/.test(f) && !NOT_SOURCE.test(f) && globs.some((re) => re.test(f)))
  .filter((_, i) => i % count === index - 1)
  // --mutate reads globs, and a Next.js route folder such as [id] is a
  // character class there. [[] matches a literal bracket.
  .map((f) => f.slice(root.length + 1).replaceAll('[', '[[]'));

if (files.length) console.log(files.join(','));
else if (!base) {
  console.error(`No risky source files under ${root}/src for shard ${shard}.`);
  process.exit(1);
}
