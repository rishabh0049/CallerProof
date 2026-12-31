'use strict';

/*
 * Replayer. Runs recorded calls against whatever version of the library is
 * installed next to it, inside the sandbox.
 *
 * Usage: node replay.cjs <input.json> <output.jsonl>
 *
 * Records may come from shared memory, so they are untrusted. A record can only
 * name an export of the library under test and carry data arguments: it cannot
 * load another module, walk into prototypes or reach a code evaluator.
 */

const fs = require('node:fs');
const { isBuiltin } = require('node:module');
const { Worker } = require('node:worker_threads');
const codec = require('./codec.cjs');

const CALL_TIMEOUT_MS = 5000;
/** For a call that blocks the event loop, which no in-process timer can interrupt. */
const HANG_TIMEOUT_MS = CALL_TIMEOUT_MS * 2;
const FORBIDDEN_SEGMENTS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'caller',
  'callee',
  'arguments',
]);

const EVALUATORS = new Set([
  // biome-ignore lint/security/noGlobalEval: listed so that it can be refused
  eval,
  Function,
  Object.getPrototypeOf(async () => {}).constructor,
  Object.getPrototypeOf(function* () {}).constructor,
  Object.getPrototypeOf(async function* () {}).constructor,
]);

class Unavailable extends Error {}

function isAllowedEntry(entry, library) {
  if (typeof entry !== 'string') return false;
  // A built-in of the same name would be loaded instead of the package.
  if (isBuiltin(library)) return false;
  if (entry !== library && !entry.startsWith(`${library}/`)) return false;
  // import() reads an entry as a URL, where "%2e%2e", backslashes and stray
  // whitespace can all mean "..". Only plain names are let through.
  return entry
    .split('/')
    .every((part) => /^[\w.@~+$-]+$/.test(part) && !['.', '..', 'node_modules'].includes(part));
}

function lookup(object, segment) {
  if (typeof segment !== 'string' || FORBIDDEN_SEGMENTS.has(segment)) {
    throw new Unavailable('forbidden_path');
  }
  let owner = object;
  while (owner && owner !== Object.prototype && owner !== Function.prototype) {
    if (Object.hasOwn(owner, segment)) return object[segment];
    owner = Object.getPrototypeOf(owner);
  }
  return { missing: MISSING };
}

const MISSING = Symbol('missing');
const isMissing = (value) =>
  Boolean(value) && typeof value === 'object' && value.missing === MISSING;

async function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('call timed out'), { callerproofTimeout: true })),
      CALL_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/*
 * Watches from another thread. When one call does not come back it says which,
 * then kills the process so that the rest can be replayed in a new one.
 */
const WATCHDOG = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { writeSync } = require('node:fs');
  let timer;
  parentPort.on('message', (id) => {
    clearTimeout(timer);
    if (id === null) return;
    timer = setTimeout(() => {
      writeSync(workerData.fd, '\\n' + JSON.stringify({ id, hung: true }) + '\\n');
      process.kill(process.pid, 'SIGKILL');
    }, workerData.timeout);
  });
`;

async function main() {
  const [inputPath, outputPath] = process.argv.slice(2);
  const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const { library, records } = input;
  const skipIds = new Set(input.skip || []);
  const out = fs.openSync(outputPath, 'w');
  const emit = (line) => fs.writeSync(out, `${JSON.stringify(line)}\n`);

  const modules = new Map();
  const load = async (entry, format, via) => {
    if (!isAllowedEntry(entry, library)) throw new Unavailable('forbidden_entry');
    const imported = format === 'cjs' && via === 'import';
    const key = `${format}:${imported}:${entry}`;
    if (!modules.has(key)) {
      modules.set(key, format === 'esm' || imported ? await import(entry) : require(entry));
    }
    return modules.get(key);
  };

  const live = new Map(); // record id -> value returned by the library
  const refOf = (value) => {
    for (const [id, held] of live) if (held === value) return id;
    return undefined;
  };
  const ref = (id) => {
    if (!live.has(id)) throw new Unavailable('missing_ref');
    return live.get(id);
  };

  process.on('unhandledRejection', () => {});

  const watchdog = new Worker(WATCHDOG, {
    eval: true,
    workerData: { fd: out, timeout: HANG_TIMEOUT_MS },
  });
  watchdog.unref();

  for (const record of records) {
    if (skipIds.has(record.id)) continue;
    emit({ id: record.id, started: true });
    watchdog.postMessage(record.id);
    try {
      const result = await run(record, { load, ref, refOf, live });
      emit({ id: record.id, ...result });
    } catch (error) {
      const reason =
        error instanceof Unavailable || error instanceof codec.Unsupported
          ? error.message
          : 'replay_error';
      emit({ id: record.id, unavailable: reason });
    }
    watchdog.postMessage(null);
  }
  emit({ done: true });
  fs.closeSync(out);
  process.exit(0);
}

async function run(record, context) {
  let module;
  try {
    module = await context.load(record.entry, record.format, record.via);
  } catch (error) {
    if (error instanceof Unavailable) throw error;
    return { outcome: { type: 'load_error', value: codec.encodeError(error) } };
  }

  if (!Array.isArray(record.path) || record.path.length > 4)
    throw new Unavailable('forbidden_path');

  if (record.kind === 'method') {
    const instance = context.ref(record.ref);
    const name = record.path[record.path.length - 1];
    // "()" calls the function that an earlier call returned.
    const method = name === '()' ? instance : lookup(instance, name);
    if (isMissing(method) || typeof method !== 'function') return { outcome: { type: 'missing' } };
    if (EVALUATORS.has(method)) throw new Unavailable('forbidden_path');
    return call(method, name === '()' ? undefined : instance, record, context);
  }

  // What `import x from` gives the consumer; a named import comes from the namespace.
  if (record.via === 'import' && module.default !== undefined) {
    const [first] = record.path;
    if (first === undefined || first in Object(module.default) || !(first in module))
      module = module.default;
  }

  let parent;
  let target = module;
  for (const segment of record.path) {
    parent = target;
    if (target === null || target === undefined) return { outcome: { type: 'missing' } };
    try {
      target = lookup(target, segment);
    } catch (error) {
      if (error instanceof Unavailable) throw error;
      // An export turned into a getter that throws is behaviour, not a replay problem.
      return { outcome: { type: 'throw', value: codec.encodeError(error) } };
    }
    if (isMissing(target)) return { outcome: { type: 'missing' } };
  }

  if (record.kind === 'read') {
    return { outcome: { type: 'return', value: codec.encode(target, { mode: 'result' }) } };
  }
  if (typeof target !== 'function') return { outcome: { type: 'missing' } };
  if (EVALUATORS.has(target)) throw new Unavailable('forbidden_path');
  return call(target, record.self === 'parent' ? parent : undefined, record, context);
}

async function call(fn, self, record, context) {
  const args = record.args.map((arg) => codec.decode(arg, { ref: context.ref }));
  const before = args.map((arg) => codec.canonical(codec.encode(arg, { mode: 'result' })));
  let outcome;
  let value;
  try {
    value =
      record.kind === 'construct' ? Reflect.construct(fn, args) : Reflect.apply(fn, self, args);
    let type = 'return';
    if (
      value !== null &&
      typeof value === 'object' &&
      Object.prototype.toString.call(value) === '[object Promise]'
    ) {
      type = 'resolve';
      try {
        value = await withTimeout(value);
      } catch (error) {
        // A promise may reject with anything, undefined included.
        if (error?.callerproofTimeout) return { outcome: { type: 'timeout' } };
        type = 'reject';
        value = error;
      }
    }
    if (type !== 'reject' && value !== null && ['object', 'function'].includes(typeof value))
      context.live.set(record.id, value);
    let encoded;
    if (type === 'reject') encoded = codec.encodeError(value);
    else if (record.kind === 'method' && self !== undefined && value === self)
      encoded = { $: 'self' };
    else encoded = codec.encode(value, { mode: 'result' });
    outcome = { type, value: encoded };
  } catch (error) {
    outcome = { type: 'throw', value: codec.encodeError(error) };
  }
  const after = args.map((arg) => codec.encode(arg, { mode: 'result' }));
  const mutated = after.some((arg, i) => codec.canonical(arg) !== before[i]);
  return mutated ? { outcome, argsAfter: after } : { outcome };
}

main().catch((error) => {
  process.stderr.write(`[replay] ${error?.stack ? error.stack : error}\n`);
  process.exit(70);
});
