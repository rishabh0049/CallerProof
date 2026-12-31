/**
 * Best-effort secret redaction for anything that leaves the machine or is
 * persisted: logs, reports, shared memory and model prompts.
 */

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    '[private-key]',
  ],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[aws-access-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, '[github-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, '[github-token]'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, '[npm-token]'],
  [/\b[sr]k_live_[A-Za-z0-9]{16,}/g, '[stripe-key]'],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, '[huggingface-token]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, '[gitlab-token]'],
  [/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g, '[slack-webhook]'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, '[anthropic-key]'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, '[api-key]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[google-key]'],
  [/\bmko_tkn_[A-Za-z0-9_-]{8,}/g, '[meko-key]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[slack-token]'],
  // Bounded repeats: with open ones, crafted input takes quadratic time.
  [/\beyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,}/g, '[jwt]'],
  // user:password@ in a URL
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/:@]{0,256}:[^\s/@]{1,512}@/gi, '$1[credentials]@'],
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[token]'],
  [
    /\b((?:api[_-]?key|secret|token|passwd|password|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
    '$1[redacted]',
  ],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Redact every string inside a JSON-compatible value. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactDeep(item)]),
    ) as T;
  }
  return value;
}

/**
 * Matches the end of a name, so "refreshToken" and "x-api-key" count. A bare
 * "...token" does not: "nextToken" is usually a place in a list or a parser.
 */
const SECRET_KEY =
  /(?:password|passwd|pwd|secret|api[_-]?key|authorization|private[_-]?key|access[_-]?key|(?:access|refresh|auth|bearer|session|api|id)[_-]?token)$|^token$/i;

/**
 * True when an encoded value looks like it carries a credential: a known token
 * format, or a string stored under a key such as "password".
 */
export function containsSecret(value: unknown): boolean {
  if (typeof value === 'string') return redact(value) !== value;
  if (Array.isArray(value)) {
    const [key, item] = value;
    if (value.length === 2 && typeof key === 'string' && typeof item === 'string') {
      if (SECRET_KEY.test(key) && item.length >= 8) return true;
    }
    return value.some(containsSecret);
  }
  return value !== null && typeof value === 'object' && Object.values(value).some(containsSecret);
}
