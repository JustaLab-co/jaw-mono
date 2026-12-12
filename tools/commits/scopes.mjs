#!/usr/bin/env node
// Prints the scope-enum list of a commitlint config, one scope per line, so
// the commits and PR title workflows read the allowed scopes from
// commitlint.config.mjs instead of keeping lists of their own.
// Usage: node scopes.mjs <commitlint.config.mjs>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { default: config } = await import(pathToFileURL(path.resolve(process.argv[2])));
console.log((config.rules?.['scope-enum']?.[2] ?? []).join('\n'));
