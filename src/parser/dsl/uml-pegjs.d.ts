// Types for grammar modules compiled by build/peggyGrammar.ts.
declare module '*.pegjs' {
  export interface Location {
    line: number;
    column: number;
    offset: number;
  }
  export class SyntaxError extends Error {
    location: { start: Location; end: Location };
    expected: Array<{ type: string; description?: string; text?: string }> | null;
    found: string | null;
  }
  export const StartRules: string[];
  export function parse(input: string, options?: { startRule?: string }): unknown;
}
