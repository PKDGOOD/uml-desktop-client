// Compiles Peggy grammars (*.pegjs) to ES modules while Vite or Vitest builds the
// app (A09.01). The shipped bundle contains only the generated parser: Peggy
// itself and the grammar source never reach the runtime, and nothing calls
// `peggy.generate` (which evaluates code) in the app.
import path from 'node:path';
import peggy from 'peggy';
import type { Plugin } from 'vite';

/** Generate the parser module source for one grammar. Pure and deterministic. */
export function compileGrammar(grammar: string, grammarSource: string): string {
  return peggy.generate(grammar, {
    output: 'source',
    format: 'es',
    // A path relative to the repository keeps the output identical on every machine.
    grammarSource: grammarSource.split(path.sep).join('/'),
  });
}

export function peggyGrammar(root: string): Plugin {
  return {
    name: 'uml-peggy-grammar',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0];
      if (!file.endsWith('.pegjs') || id.includes('?')) return null;
      return { code: compileGrammar(code, path.relative(root, file)), map: null };
    },
  };
}
