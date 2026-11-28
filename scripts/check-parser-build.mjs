// A09.01: the parser is compiled from the grammar at build time.
// Checks that compiling is deterministic and, when a build exists, that the
// app bundle carries only the generated parser: no Peggy compiler, no grammar
// source. Run after `npm run build:app`; pass --source-only to skip the bundle.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import peggy from 'peggy';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const grammarFile = 'src/parser/dsl/uml.pegjs';
const grammar = await fs.readFile(path.join(root, grammarFile), 'utf8');
// Same options as build/peggyGrammar.ts.
const compile = () => peggy.generate(grammar, { output: 'source', format: 'es', grammarSource: grammarFile });
const first = compile();
if (first !== compile()) throw new Error('Parser generation is not deterministic');

const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
if (pkg.dependencies?.peggy) throw new Error('peggy must be a build-time (dev) dependency');

if (process.argv.includes('--source-only')) {
  console.log('Parser generation is deterministic.');
  process.exit(0);
}

const assets = path.join(root, 'dist', 'assets');
const scripts = (await fs.readdir(assets).catch(() => {
  throw new Error('No dist/assets: run `npm run build:app` first or pass --source-only');
})).filter((name) => name.endsWith('.js'));
// A string only Peggy's compiler holds, and a line only the grammar source holds.
const forbidden = ['Possible infinite loop when parsing', 'S "required space"'];
for (const name of scripts) {
  const text = await fs.readFile(path.join(assets, name), 'utf8');
  for (const marker of forbidden) {
    if (text.includes(marker)) throw new Error(`${name} contains grammar compiler or source text: ${marker}`);
  }
}
console.log(`Parser generation is deterministic; ${scripts.length} bundle script(s) carry no Peggy compiler or grammar source.`);
