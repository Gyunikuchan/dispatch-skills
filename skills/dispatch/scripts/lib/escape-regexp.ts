// NOTE: Node 22 has no `RegExp.escape`.
export const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

// NOTE: Node 22 (V8 12.4) rejects duplicate named groups, even across alternatives, so a pattern that is used twice loses its names.
export const unnamedSource = (pattern: RegExp) =>
  pattern.source.replaceAll(/\(\?<[A-Za-z]\w*>/gu, "(");
