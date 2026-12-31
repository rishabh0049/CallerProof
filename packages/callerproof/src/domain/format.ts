/**
 * Turn encoded values back into JavaScript source for humans and for
 * reproduction scripts. Every string is emitted through JSON.stringify and every
 * identifier is validated, because the values come from third-party code.
 */

import { codec } from './codec.js';
import type { CallRecord, Divergence, Encoded, Outcome } from './types.js';

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const literal = (value: unknown) => JSON.stringify(String(value));

type Tagged = { $: string; [key: string]: unknown };

/** `refs` maps a record id to the variable that holds its result. */
export function toSource(value: Encoded, refs: ReadonlyMap<string, string> = new Map()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => toSource(item, refs)).join(', ')}]`;
  const tagged = value as Tagged;
  const next = (item: unknown) => toSource(item as Encoded, refs);
  switch (tagged.$) {
    case 'undefined':
      return 'undefined';
    case 'number':
      return ['NaN', 'Infinity', '-Infinity', '-0'].includes(tagged.v as string)
        ? (tagged.v as string)
        : 'NaN';
    case 'bigint':
      return /^-?\d+$/.test(String(tagged.v)) ? `${tagged.v}n` : 'undefined';
    case 'symbol':
      return `Symbol.for(${literal(tagged.v)})`;
    case 'global':
      return codec.GLOBAL_FUNCTIONS.includes(tagged.name as string)
        ? (tagged.name as string)
        : 'undefined';
    case 'ref':
      return refs.get(String(tagged.id)) ?? 'undefined';
    case 'date':
      return `new Date(${tagged.v === 'invalid' ? 'NaN' : literal(tagged.v)})`;
    case 'regexp':
      return `new RegExp(${literal(tagged.source)}, ${literal(tagged.flags)})`;
    case 'map':
      return `new Map(${next(tagged.v)})`;
    case 'set':
      return `new Set(${next(tagged.v)})`;
    case 'url':
      return `new URL(${literal(tagged.v)})`;
    case 'searchparams':
      return `new URLSearchParams(${literal(tagged.v)})`;
    case 'bytes': {
      const buffer = `Buffer.from(${literal(tagged.v)}, 'base64')`;
      if (tagged.type === 'Buffer') return buffer;
      return tagged.type === 'ArrayBuffer'
        ? `new Uint8Array(${buffer}).buffer`
        : /^[A-Za-z0-9]+Array$/.test(String(tagged.type))
          ? `new ${tagged.type}(new Uint8Array(${buffer}).buffer)`
          : buffer;
    }
    case 'error':
      return `new Error(${literal(tagged.message)})`;
    case 'object':
    case 'instance': {
      const entries = (tagged.e as Array<[string, Encoded]> | undefined) ?? [];
      const body = entries
        .map(([key, item]) => {
          // A computed key keeps "__proto__" an ordinary property.
          const name =
            key === '__proto__' ? '["__proto__"]' : IDENTIFIER.test(key) ? key : literal(key);
          return `${name}: ${next(item)}`;
        })
        .join(', ');
      const object = body ? `{ ${body} }` : '{}';
      return tagged.$ === 'instance' ? `/* ${safeComment(tagged.class)} */ ${object}` : object;
    }
    case 'function':
      return '/* function */ undefined';
    case 'self':
      return '/* itself */ undefined';
    case 'large':
      return `/* a large value, sha256 ${safeComment(tagged.sha256)} */ undefined`;
    case 'unstable':
      return '/* differs from run to run */ undefined';
    case 'digest':
      return `/* ${Number(tagged.length) || 0} characters, sha256 ${safeComment(tagged.sha256)} */ undefined`;
    default:
      return `/* ${safeComment(tagged.$)} */ undefined`;
  }
}

const safeComment = (value: unknown) =>
  String(value)
    .replace(/[^A-Za-z0-9 _.$-]/g, '')
    .slice(0, 80);

function accessor(base: string, segment: string): string {
  return IDENTIFIER.test(segment) ? `${base}.${segment}` : `${base}[${literal(segment)}]`;
}

export function exportName(path: readonly string[]): string {
  return path.length === 0 ? '(default)' : path.join('.').replaceAll('.()', '()');
}

/** The call as the consumer would write it, for reports. */
export function describeCall(call: CallRecord, library: string): string {
  const name = call.path.length
    ? call.path.reduce((base, segment) => accessor(base, segment), library)
    : library;
  if (call.kind === 'read') return name;
  const args = call.args.map((arg) => toSource(arg)).join(', ');
  if (call.kind === 'construct') return `new ${name}(${args})`;
  // Calling what an earlier call returned.
  if (call.path.at(-1) === '()') return `${exportName(call.path.slice(0, -1))}(…)(${args})`;
  if (call.kind === 'method') {
    const owner = call.path.slice(0, -1).join('.') || 'instance';
    return `<${owner}>.${call.path.at(-1)}(${args})`;
  }
  return `${name}(${args})`;
}

export function describeOutcome(outcome: Outcome): string {
  switch (outcome.type) {
    case 'return':
      return `returns ${toSource(outcome.value ?? { $: 'undefined' })}`;
    case 'resolve':
      return `resolves to ${toSource(outcome.value ?? { $: 'undefined' })}`;
    case 'throw':
    case 'reject': {
      const error = outcome.value as Tagged | undefined;
      const verb = outcome.type === 'throw' ? 'throws' : 'rejects with';
      return error?.$ === 'error'
        ? `${verb} ${String(error.name)}: ${String(error.message)}`
        : `${verb} a non-error value`;
    }
    case 'missing':
      return 'no longer exists';
    case 'timeout':
      return 'never settles';
    case 'crash':
      return 'crashes the process';
    case 'load_error': {
      const error = outcome.value as Tagged | undefined;
      return `cannot be loaded: ${String(error?.message ?? 'unknown error')}`;
    }
  }
}

/** Both sides of a change, in words. */
export function describeChange(change: Divergence): { before: string; after: string } {
  const side = (outcome: Outcome, args: Encoded[] | undefined) => {
    const text = describeOutcome(outcome);
    if (change.kind !== 'mutation_changed') return text;
    // Without this the two sides of a mutation change would read the same.
    const left = args
      ? `leaves the arguments as (${args.map((arg) => toSource(arg)).join(', ')})`
      : 'leaves the arguments as they were';
    return `${text} and ${left}`;
  };
  return focus(
    side(change.before, change.argsAfter?.before),
    side(change.after, change.argsAfter?.after),
  );
}

/** Reports cut long values short, which must not cut off the difference. */
function focus(before: string, after: string): { before: string; after: string } {
  const HEAD = 24;
  const CONTEXT = 40;
  let same = 0;
  while (same < before.length && before[same] === after[same]) same++;
  if (same <= HEAD + CONTEXT * 2) return { before, after };
  let from = same - CONTEXT;
  // Not between the halves of a surrogate pair.
  if (/[\udc00-\udfff]/.test(before[from] ?? '')) from--;
  const skip = (text: string) => `${text.slice(0, HEAD)}…${text.slice(from)}`;
  return { before: skip(before), after: skip(after) };
}

/**
 * A standalone script that asserts the old behaviour. `history` lists the
 * records needed to rebuild the instance a method is called on, oldest first.
 */
export function reproScript(call: CallRecord, history: readonly CallRecord[]): string | undefined {
  const lines = ["const assert = require('node:assert/strict');"];
  const entries = new Map<string, string>();
  const refs = new Map<string, string>();

  const moduleFor = (record: CallRecord) => {
    const key = `${record.format}:${record.via ?? ''}:${record.entry}`;
    let name = entries.get(key);
    if (!name) {
      name = entries.size === 0 ? 'lib' : `lib${entries.size + 1}`;
      entries.set(key, name);
      lines.push(
        record.format === 'esm'
          ? `const ${name} = await import(${literal(record.entry)});`
          : record.via === 'import'
            ? `const ${name} = await import(${literal(record.entry)}).then((m) => m.default ?? m);`
            : `const ${name} = require(${literal(record.entry)});`,
      );
    }
    return name;
  };

  const expression = (record: CallRecord): string | undefined => {
    const args = record.args.map((arg) => toSource(arg, refs)).join(', ');
    if (record.kind === 'method') {
      const instance = record.ref === undefined ? undefined : refs.get(record.ref);
      const name = record.path.at(-1);
      if (name === '()') return instance && `${instance}(${args})`;
      return instance && name ? `${accessor(instance, name)}(${args})` : undefined;
    }
    const target = record.path.reduce(
      (base, segment) => accessor(base, segment),
      moduleFor(record),
    );
    if (record.kind === 'read') return target;
    return record.kind === 'construct' ? `new (${target})(${args})` : `${target}(${args})`;
  };

  for (const [index, record] of history.entries()) {
    const source = expression(record);
    if (!source) return undefined;
    const name = `step${index + 1}`;
    refs.set(record.id, name);
    lines.push(`const ${name} = ${record.outcome.type === 'resolve' ? 'await ' : ''}${source};`);
  }

  const source = expression(call);
  if (!source) return undefined;
  const { type, value } = call.outcome;
  if (type === 'throw' || type === 'reject') {
    const error = value as Tagged | undefined;
    const expected =
      error?.$ === 'error'
        ? `{ name: ${literal(error.name)}, message: ${literal(error.message)} }`
        : undefined;
    const method = type === 'throw' ? 'assert.throws' : 'await assert.rejects';
    lines.push(`${method}(() => ${source}${expected ? `, ${expected}` : ''});`);
  } else {
    lines.push(`const actual = ${type === 'resolve' ? 'await ' : ''}${source};`);
    const comparable = isLiteral(value);
    if (comparable)
      lines.push(`assert.deepStrictEqual(actual, ${toSource(value ?? { $: 'undefined' }, refs)});`);
    else lines.push("assert.ok(actual !== undefined, 'the call should still succeed');");
  }
  return `(async () => {\n${lines.map((line) => `  ${line}`).join('\n')}\n})().catch((error) => {\n  console.error(error.message);\n  process.exit(1);\n});\n`;
}

/** True when deepStrictEqual against the printed literal is meaningful. */
function isLiteral(value: Encoded | undefined): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every(isLiteral);
  const tagged = value as Tagged;
  if (tagged.$ === 'object') {
    return (
      !tagged.bare && (tagged.e as Array<[string, Encoded]>).every(([, item]) => isLiteral(item))
    );
  }
  return ['undefined', 'number', 'bigint', 'date', 'regexp', 'map', 'set'].includes(tagged.$);
}
