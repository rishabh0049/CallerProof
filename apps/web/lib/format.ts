import { clean } from 'callerproof/ledger';

/**
 * For text that came from third-party code. React escapes markup; this removes
 * control and bidirectional characters that could still misrepresent it.
 */
export function safe(text: string, max = 2000): string {
  const value = clean(text);
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

const DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
  timeZoneName: 'short',
});

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'unknown' : DATE.format(date);
}

const STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60],
];

const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

export function ago(iso: string, now = Date.now()): string {
  const elapsed = Math.round((new Date(iso).getTime() - now) / 1000);
  if (Number.isNaN(elapsed)) return 'unknown';
  for (const [unit, size] of STEPS) {
    if (Math.abs(elapsed) >= size) return RELATIVE.format(Math.trunc(elapsed / size), unit);
  }
  return 'just now';
}

/** Search parameters may repeat; only the first value counts. */
export function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
