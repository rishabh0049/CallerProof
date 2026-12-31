/**
 * Escaping for text that originates in third-party code: test names, error
 * messages, argument values and model output.
 */

// C0/C1 controls except tab and newline, plus bidirectional overrides.
const CONTROL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;

/** Strip terminal escape sequences and invisible control characters. */
export function clean(text: string): string {
  return text.replace(ANSI, '').replace(CONTROL, '');
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function oneLine(text: string, max = 200): string {
  return truncate(clean(text).replace(/\s+/g, ' ').trim(), max);
}

/** Inline markdown code span that cannot be broken out of. */
export function mdCode(text: string, max = 200): string {
  const value = oneLine(text, max);
  if (value === '') return '` `';
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

/** Fenced block that cannot be closed early by its content. */
export function mdBlock(text: string, language = ''): string {
  const value = clean(text);
  const longest = Math.max(2, ...[...value.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${value}\n${fence}`;
}

/** Plain prose: no links, images, HTML, headings, tables or @mentions. */
export function mdText(text: string, max = 400): string {
  return (
    oneLine(text, max)
      .replace(/\\/g, '\\\\')
      // Otherwise "&commat;name" renders as a mention.
      .replace(/&/g, '&amp;')
      .replace(/[`*_[\]<>()#|!~$]/g, '\\$&')
      .replace(/:\/\//g, ':\u2060//')
      .replace(/www\./gi, 'www\u2060.')
      .replace(/@/g, '@\u2060')
  );
}

/** A table cell holding a code span; pipes would split the row. */
export function mdCell(text: string, max = 120): string {
  // Backslashes already before a pipe would cancel the escape.
  return mdCode(text, max).replace(/\\*\|/g, '\\|');
}

/** Turn an arbitrary name into a safe single path segment. */
export function slug(name: string): string {
  const safe = name.replace(/^@/, '').replace(/[^A-Za-z0-9._-]+/g, '-');
  // Trimmed by hand: a pattern anchored at the end backtracks on long input.
  const edge = (index: number) => safe[index] === '.' || safe[index] === '-';
  let start = 0;
  let end = safe.length;
  while (start < end && edge(start)) start++;
  while (end > start && edge(end - 1)) end--;
  return safe.slice(start, end).slice(0, 100) || 'unnamed';
}
