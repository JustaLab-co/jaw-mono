// tsc copies `import './styles.css'` into the declarations, but the build
// ships the stylesheet as dist/index.css and no types for it. The line is
// blanked rather than removed so the declaration maps keep their positions.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CSS_IMPORT = /^import\s+['"][^'"]+\.css['"];?$/gm;

for (const file of readdirSync('dist', { recursive: true })) {
  if (!file.endsWith('.d.ts')) continue;
  const path = join('dist', file);
  const source = readFileSync(path, 'utf8');
  const stripped = source.replace(CSS_IMPORT, '');
  if (stripped !== source) writeFileSync(path, stripped);
}
