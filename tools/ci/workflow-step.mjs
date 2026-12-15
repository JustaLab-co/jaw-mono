import fs from 'node:fs';

// The run script of a named step in a workflow file, read as text so tests
// need no YAML parser. Takes both `run: cmd` and a `run: |` block.
export function stepScript(file, name) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  const run = lines.findIndex((l, i) => i > start && l.trim().startsWith('run: '));
  if (start < 0 || run < 0) throw new Error(`No "${name}" step with a run script in ${file}.`);
  const inline = lines[run].trim().slice('run: '.length);
  if (inline !== '|') return inline;
  const indent = lines[run + 1].search(/\S/);
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}
