'use strict';

/*
 * Value codec shared by the recorder and the replayer. It runs inside the
 * sandbox, so it has no dependencies.
 *
 * Encoded values are plain JSON. Recorded data is treated as untrusted: decode()
 * accepts only the shapes listed here, never evaluates text, and only resolves
 * functions from a fixed allow-list.
 */

const LIMITS = Object.freeze({ depth: 12, nodes: 5000, string: 16 * 1024, bytes: 64 * 1024 });

const GLOBAL_FUNCTIONS = Object.freeze([
  'encodeURIComponent',
  'decodeURIComponent',
  'encodeURI',
  'decodeURI',
  'String',
  'Number',
  'Boolean',
  'parseInt',
  'parseFloat',
  'escape',
  'unescape',
]);

const TYPED_ARRAYS = Object.freeze([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]);

class Unsupported extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const tagOf = (value) => Object.prototype.toString.call(value).slice(8, -1);

/** True for object literals and Object.create(null), including ones from another vm realm. */
function isPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function digest(text) {
  const crypto = require('node:crypto');
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * @param {unknown} value
 * @param {object} [options]
 * @param {'args'|'result'} [options.mode] "args" must be reconstructible; "result" is only compared.
 * @param {(value: any) => number|string|undefined} [options.refOf] id of a value the library created earlier
 */
function encode(value, options = {}) {
  const lossy = options.mode === 'result';
  const refOf = options.refOf || (() => undefined);
  // Shared with encodeError, or an error that refers to itself would never end.
  const seen = options.seen || new Set();
  let nodes = 0;
  let cut = false;

  const fail = (reason, placeholder) => {
    if (reason === 'too_large' || reason === 'too_deep') cut = true;
    if (lossy) return placeholder;
    throw new Unsupported(reason);
  };

  function visit(v, depth) {
    if (++nodes > LIMITS.nodes) return fail('too_large', { $: 'truncated' });
    if (v === null) return null;
    switch (typeof v) {
      case 'boolean':
        return v;
      case 'string':
        if (v.length <= LIMITS.string) return v;
        return fail('string_too_large', { $: 'digest', length: v.length, sha256: digest(v) });
      case 'number':
        if (Number.isFinite(v) && !Object.is(v, -0)) return v;
        return { $: 'number', v: Object.is(v, -0) ? '-0' : String(v) };
      case 'undefined':
        return { $: 'undefined' };
      case 'bigint':
        return { $: 'bigint', v: v.toString() };
      case 'symbol': {
        const key = Symbol.keyFor(v);
        if (key !== undefined) return { $: 'symbol', v: key };
        return fail('symbol', { $: 'symbol', v: String(v.description) });
      }
      case 'function': {
        const name = GLOBAL_FUNCTIONS.find((n) => globalThis[n] === v);
        if (name) return { $: 'global', name };
        const ref = refOf(v);
        if (ref !== undefined) return { $: 'ref', id: ref };
        return fail('function', { $: 'function', arity: v.length });
      }
      default:
        return visitObject(v, depth);
    }
  }

  function visitObject(v, depth) {
    const ref = refOf(v);
    if (ref !== undefined && !lossy) return { $: 'ref', id: ref };
    if (depth > LIMITS.depth) return fail('too_deep', { $: 'truncated' });
    if (seen.has(v)) return fail('cycle', { $: 'cycle' });
    seen.add(v);
    try {
      return visitContainer(v, depth + 1);
    } finally {
      seen.delete(v);
    }
  }

  function visitContainer(v, depth) {
    if (Array.isArray(v)) {
      if (v.length > LIMITS.nodes) return fail('too_large', { $: 'truncated', length: v.length });
      const out = [];
      for (let i = 0; i < v.length; i++) out.push(visit(v[i], depth));
      return out;
    }
    const tag = tagOf(v);
    if (tag === 'Date') {
      const time = v.getTime();
      return { $: 'date', v: Number.isNaN(time) ? 'invalid' : new Date(time).toISOString() };
    }
    if (tag === 'RegExp') return { $: 'regexp', source: v.source, flags: v.flags };
    if (tag === 'Map' && typeof v.entries === 'function') {
      return { $: 'map', v: [...v.entries()].map(([k, x]) => [visit(k, depth), visit(x, depth)]) };
    }
    if (tag === 'Set' && typeof v.values === 'function') {
      return { $: 'set', v: [...v.values()].map((x) => visit(x, depth)) };
    }
    if (tag === 'ArrayBuffer') return bytes('ArrayBuffer', Buffer.from(v));
    if (ArrayBuffer.isView(v)) {
      const type = Buffer.isBuffer(v) ? 'Buffer' : tag;
      if (type !== 'Buffer' && !TYPED_ARRAYS.includes(type))
        return fail('view', { $: 'opaque', kind: tag });
      return bytes(type, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
    }
    if (tag === 'URL') return { $: 'url', v: String(v.href) };
    if (tag === 'URLSearchParams') return { $: 'searchparams', v: String(v) };
    if (tag === 'Error' || v instanceof Error) return encodeError(v, seen);
    if (tag === 'Promise' || typeof v.then === 'function')
      return fail('promise', { $: 'opaque', kind: 'thenable' });
    if (isPlainObject(v)) return plain(v, depth);
    if (!lossy) throw new Unsupported('class_instance');
    const name =
      v.constructor && typeof v.constructor.name === 'string' ? v.constructor.name : 'object';
    // Which properties are getters, so that one that was a field is not thought gone.
    const getters = [];
    for (
      let p = Object.getPrototypeOf(v);
      p && p !== Object.prototype;
      p = Object.getPrototypeOf(p)
    ) {
      for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) {
        if (d.get) getters.push(key);
      }
    }
    const out = { $: 'instance', class: name, e: entries(v, depth) };
    if (getters.length) out.p = getters;
    return out;
  }

  function bytes(type, buffer) {
    if (buffer.length > LIMITS.bytes) {
      return fail('bytes_too_large', {
        $: 'digest',
        length: buffer.length,
        sha256: digest(buffer),
      });
    }
    return { $: 'bytes', type, v: buffer.toString('base64') };
  }

  function entries(v, depth) {
    const keys = Object.keys(v);
    if (keys.length > LIMITS.nodes) return fail('too_large', []);
    const out = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      // Never invoke getters: they can have side effects.
      if (descriptor && !('value' in descriptor)) {
        out.push([key, fail('accessor', { $: 'accessor' })]);
      } else {
        out.push([key, visit(v[key], depth)]);
      }
    }
    return out;
  }

  function plain(v, depth) {
    if (!lossy && Object.getOwnPropertySymbols(v).length > 0) throw new Unsupported('symbol_key');
    const out = { $: 'object', e: entries(v, depth) };
    if (Object.getPrototypeOf(v) === null) out.bare = true;
    return out;
  }

  const encoded = visit(value, 0);
  if (!cut || !lossy) return encoded;
  try {
    const bytes = require('node:v8').serialize(value);
    return { $: 'large', sha256: digest(bytes) };
  } catch {
    return encoded;
  }
}

/** Properties of an error that differ from one run to the next. */
const PER_RUN = /time|stamp|duration|elapsed|trace|request_?id|correlation|^(id|at|date)$/i;

function encodeError(error, seen = new Set([error])) {
  if (error === null || typeof error !== 'object') {
    return { $: 'thrown', v: encode(error, { mode: 'result' }) };
  }
  const out = {
    $: 'error',
    name: String(error.name ?? 'Error'),
    message: String(error.message ?? '').slice(0, LIMITS.string),
  };
  if (typeof error.code === 'string' || typeof error.code === 'number')
    out.code = String(error.code);
  // What HTTP clients and servers branch on.
  const status = error.statusCode ?? error.status;
  if (typeof status === 'number') out.status = status;
  // Libraries report what went wrong in properties of their own, such as "details".
  const own = Object.keys(error).filter(
    (key) =>
      !['name', 'message', 'code', 'status', 'statusCode', 'stack', 'cause'].includes(key) &&
      !PER_RUN.test(key),
  );
  const extra = [];
  for (const key of own.sort().slice(0, 20)) {
    const d = Object.getOwnPropertyDescriptor(error, key);
    if (d && 'value' in d) extra.push([key, encode(d.value, { mode: 'result', seen })]);
  }
  if (extra.length) out.e = extra;
  return out;
}

/**
 * Rebuild a live value from its encoded form.
 *
 * @param {any} encoded
 * @param {object} [context]
 * @param {(id: number|string) => any} [context.ref]
 */
function decode(encoded, context = {}, depth = 0) {
  if (depth > LIMITS.depth + 2) throw new Unsupported('too_deep');
  if (encoded === null || typeof encoded === 'boolean' || typeof encoded === 'string')
    return encoded;
  if (typeof encoded === 'number') return encoded;
  if (Array.isArray(encoded)) return encoded.map((x) => decode(x, context, depth + 1));
  if (typeof encoded !== 'object') throw new Unsupported('invalid');
  const next = (x) => decode(x, context, depth + 1);
  switch (encoded.$) {
    case 'undefined':
      return undefined;
    case 'number': {
      const table = { NaN: NaN, Infinity: Infinity, '-Infinity': -Infinity, '-0': -0 };
      if (!Object.hasOwn(table, encoded.v)) throw new Unsupported('invalid');
      return table[encoded.v];
    }
    case 'bigint':
      return BigInt(encoded.v);
    case 'symbol':
      return Symbol.for(String(encoded.v));
    case 'global':
      if (!GLOBAL_FUNCTIONS.includes(encoded.name)) throw new Unsupported('invalid_global');
      return globalThis[encoded.name];
    case 'ref': {
      if (!context.ref) throw new Unsupported('missing_ref');
      return context.ref(encoded.id);
    }
    case 'date':
      return new Date(encoded.v === 'invalid' ? NaN : encoded.v);
    case 'regexp':
      return new RegExp(String(encoded.source), String(encoded.flags));
    case 'map':
      return new Map(encoded.v.map(([k, v]) => [next(k), next(v)]));
    case 'set':
      return new Set(encoded.v.map(next));
    case 'bytes': {
      const buffer = Buffer.from(String(encoded.v), 'base64');
      if (encoded.type === 'Buffer') return buffer;
      const copy = new Uint8Array(buffer).buffer;
      if (encoded.type === 'ArrayBuffer') return copy;
      if (!TYPED_ARRAYS.includes(encoded.type)) throw new Unsupported('invalid');
      return new globalThis[encoded.type](copy);
    }
    case 'url':
      return new URL(String(encoded.v));
    case 'searchparams':
      return new URLSearchParams(String(encoded.v));
    case 'error': {
      const error = new Error(String(encoded.message));
      error.name = String(encoded.name);
      if (encoded.code !== undefined) error.code = encoded.code;
      return error;
    }
    case 'object': {
      const out = encoded.bare ? Object.create(null) : {};
      for (const [key, value] of encoded.e) {
        // defineProperty keeps a "__proto__" key an ordinary property instead of
        // replacing the object's prototype.
        Object.defineProperty(out, String(key), {
          value: next(value),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    default:
      throw new Unsupported('invalid');
  }
}

/**
 * Canonical text used for equality. Object key order is ignored; array order is not.
 */
function canonical(encoded) {
  if (encoded === null || typeof encoded !== 'object') return JSON.stringify(encoded);
  if (Array.isArray(encoded)) return `[${encoded.map(canonical).join(',')}]`;
  if ((encoded.$ === 'object' || encoded.$ === 'instance') && Array.isArray(encoded.e)) {
    // Of a class instance, the name is often minified and "_x" or "$x" is private.
    const kept =
      encoded.$ === 'instance' ? encoded.e.filter(([k]) => !/^[_$]/.test(k)) : [...encoded.e];
    const sorted = kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const body = sorted.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',');
    return `{${encoded.$}:${encoded.bare ? 'bare' : ''}:${body}}`;
  }
  const keys = Object.keys(encoded).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(encoded[k])}`).join(',')}}`;
}

module.exports = { LIMITS, GLOBAL_FUNCTIONS, Unsupported, encode, encodeError, decode, canonical };
