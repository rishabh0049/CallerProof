'use strict';

/*
 * Recorder. Instrumented copies of a library's entry files call into this module
 * while a consumer's own tests run.
 *
 * Rules it must never break:
 *   1. Behaviour is unchanged: the original function gets the original arguments
 *      and its result or error is passed through.
 *   2. A failure inside the recorder is swallowed, never thrown into the caller.
 *   3. Only arguments that can be rebuilt exactly are recorded.
 */

const codec = require('./codec.cjs');

const STATE = Symbol.for('callerproof.recorder');
const MAX_CALLS_PER_EXPORT = 100;
const MAX_CALLS = 2000;
// Room kept, past the first calls, for ones that differ in shape from all before.
const MAX_NEW_SHAPES_PER_EXPORT = 200;
const MAX_MEMBER_DEPTH = 3;
const FUNCTION_INTERNALS = new Set([
  'prototype',
  'constructor',
  'name',
  'length',
  'caller',
  'arguments',
  'call',
  'apply',
  'bind',
]);

/** Load a builtin even when the test runner has mocked it. */
function builtin(name) {
  if (typeof process.getBuiltinModule === 'function') return process.getBuiltinModule(name);
  return require(name);
}

function createState() {
  const fs = builtin('node:fs');
  const path = builtin('node:path');
  let threadId = 0;
  try {
    threadId = builtin('node:worker_threads').threadId;
  } catch {}
  return {
    fs,
    path,
    suffix: `${process.pid}-${threadId}-${Math.random().toString(36).slice(2, 8)}`,
    depth: 0,
    seq: 0,
    total: 0,
    seen: new Set(),
    shapes: new Set(),
    makers: new Set(), // calls that hand back an object whose use must be followed
    perExport: new Map(),
    skipped: new Map(),
    refs: new WeakMap(), // library-created object -> id of the record that made it
    origins: new WeakMap(), // library-created object -> export path that made it
    returned: new WeakMap(), // returned function -> the recording one handed out
    given: new WeakSet(), // functions the consumer passed in, which are its own
    unwrapped: new WeakMap(), // wrapper -> original
    wrapped: new WeakMap(), // original -> wrapper per export path
    patched: new WeakSet(),
    file: undefined,
  };
}

function state() {
  if (!globalThis[STATE]) globalThis[STATE] = createState();
  return globalThis[STATE];
}

function write(config, record) {
  try {
    const s = state();
    if (!s.file) {
      s.fs.mkdirSync(config.outDir, { recursive: true });
      s.file = s.path.join(config.outDir, `calls-${s.suffix}.jsonl`);
    }
    s.fs.appendFileSync(s.file, `${JSON.stringify(record)}\n`);
  } catch {}
}

function skip(config, exportName, reason) {
  const s = state();
  const key = `${exportName}\u0000${reason}`;
  const count = s.skipped.get(key) || 0;
  s.skipped.set(key, count + 1);
  // One line per export and reason keeps the file small; the host counts lines.
  if (count === 0) write(config, { kind: 'skip', entry: config.entry, path: exportName, reason });
}

const unwrap = (value) => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  return state().unwrapped.get(value) ?? value;
};

const refOf = (value) => state().refs.get(value);

/** True when this consumer file is an ES module, so it loads the library with `import`. */
function isModuleFile(file) {
  if (/\.m[jt]s$/.test(file)) return true;
  if (/\.c[jt]s$/.test(file)) return false;
  const s = state();
  for (let dir = s.path.dirname(file); ; dir = s.path.dirname(dir)) {
    try {
      return (
        JSON.parse(s.fs.readFileSync(s.path.join(dir, 'package.json'), 'utf8')).type === 'module'
      );
    } catch {}
    if (s.path.dirname(dir) === dir) return false;
  }
}

/** First stack frame that belongs to the consumer, as "file:line". */
function callerLocation(config) {
  const lines = String(new Error().stack).split('\n').slice(1);
  for (const line of lines) {
    // Inside Node itself, such as its module loader.
    if (/(?:\(|\bat (?:async )?)node:[^():]*\/[^():]*:\d+:\d+/.test(line))
      return { internal: true };
    if (line.includes('(eval at ')) continue;
    // A directory name may itself contain brackets, as route groups do.
    const match = line.match(/(?:\(|\bat (?:async )?)((?:file:\/\/)?\/.+?):(\d+):\d+\)?\s*$/);
    if (!match) continue;
    const file = match[1].replace(/^file:\/\//, '');
    if (file.includes('/__callerproof__/') || file === __filename) continue;
    if (file.startsWith(`${config.libDir}/`)) return { internal: true };
    const root = `${config.root}/`;
    return { file, at: `${file.startsWith(root) ? file.slice(root.length) : file}:${match[2]}` };
  }
  return {};
}

const snapshotOf = (args) =>
  args.map((arg) => codec.canonical(codec.encode(arg, { mode: 'result' })));

/** What kind of call this is: option names and value types, without the values. */
function shapeOf(value, depth) {
  if (value === null || typeof value !== 'object') return typeof value;
  if (depth >= 3) return 'deep';
  if (Array.isArray(value))
    return [...new Set(value.map((v) => JSON.stringify(shapeOf(v, depth + 1))))];
  if (value.$ !== 'object') return String(value.$);
  return value.e.map(([name, item]) => [name, shapeOf(item, depth + 1)]);
}

/** A function handed to the library may be handed back, and must come back unchanged. */
function noteGiven(args) {
  const { given } = state();
  for (const arg of args) {
    if (typeof arg === 'function') given.add(arg);
    else if (arg !== null && typeof arg === 'object') {
      for (const d of Object.values(Object.getOwnPropertyDescriptors(arg))) {
        if (typeof d.value === 'function') given.add(d.value);
      }
    }
  }
}

/** Encode a call before it runs. Returns undefined when it must not be recorded. */
function prepare(config, call) {
  const s = state();
  const exportName = call.path.join('.') || '(default)';
  try {
    if (s.total >= MAX_CALLS) {
      skip(config, exportName, 'capped');
      return undefined;
    }
    if (call.self === 'custom') {
      skip(config, exportName, 'custom_this');
      return undefined;
    }
    const args = call.args.map((arg) => codec.encode(arg, { mode: 'args', refOf }));
    // Taken before the call, in the same encoding used afterwards, to spot mutation.
    const snapshot = snapshotOf(call.args);
    // Only stateless calls are de-duplicated. Constructors and methods are all
    // kept, in order, so that an instance can be rebuilt exactly on replay.
    const key =
      call.kind === 'call'
        ? codec.canonical([config.entry, call.path, call.self, args])
        : undefined;
    // A repeat adds nothing, unless it returns a new object to follow. Checked
    // before the stack is read, which is the costly part.
    if (key !== undefined && s.seen.has(key) && !s.makers.has(key)) return undefined;
    const used = s.perExport.get(exportName) || 0;
    const shape = codec.canonical([call.path, args.map((arg) => shapeOf(arg, 0))]);
    if (
      used >= MAX_CALLS_PER_EXPORT &&
      (s.shapes.has(shape) || used >= MAX_CALLS_PER_EXPORT + MAX_NEW_SHAPES_PER_EXPORT)
    ) {
      skip(config, exportName, 'capped');
      return undefined;
    }
    const caller = callerLocation(config);
    if (caller.internal) return undefined;
    const via =
      config.format === 'cjs' && caller.file && isModuleFile(caller.file) ? 'import' : undefined;
    if (key !== undefined) s.seen.add(key);
    s.shapes.add(shape);
    s.perExport.set(exportName, used + 1);
    s.total++;
    return {
      id: `${s.suffix}:${++s.seq}`,
      entry: config.entry,
      format: config.format,
      kind: call.kind,
      path: call.path,
      args,
      self: call.self,
      ref: call.ref,
      at: caller.at,
      via,
      snapshot,
      key,
    };
  } catch (error) {
    skip(config, exportName, error instanceof codec.Unsupported ? error.reason : 'encode_error');
    return undefined;
  }
}

function finish(config, pre, type, value, liveArgs, receiver) {
  if (!pre) return;
  try {
    let encoded;
    if (type === 'throw' || type === 'reject') encoded = codec.encodeError(value);
    else if (receiver !== undefined && value === receiver) encoded = { $: 'self' };
    else encoded = codec.encode(value, { mode: 'result' });
    const { snapshot, key, ...record } = pre;
    record.outcome = { type, value: encoded };
    if (liveArgs) {
      const after = liveArgs.map((arg) => codec.encode(arg, { mode: 'result' }));
      if (after.some((arg, i) => codec.canonical(arg) !== snapshot[i])) record.argsAfter = after;
    }
    write(config, record);
  } catch {
    skip(config, pre.path.join('.') || '(default)', 'result_error');
  }
}

let coreClasses;

/** Classes that belong to the platform rather than to the library. */
function isPlatformPrototype(proto) {
  const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
  if (typeof ctor !== 'function') return false;
  if (/\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(ctor))) return true;
  if (globalThis[ctor.name] === ctor) return true;
  if (!coreClasses) {
    const events = builtin('node:events');
    const stream = builtin('node:stream');
    coreClasses = new Set([
      events.EventEmitter ?? events,
      stream.Stream ?? stream,
      stream.Readable,
      stream.Writable,
      stream.Duplex,
      stream.Transform,
      stream.PassThrough,
    ]);
  }
  return coreClasses.has(ctor);
}

function isClassLike(fn) {
  if (/^class[\s{]/.test(Function.prototype.toString.call(fn))) return true;
  const proto = fn.prototype;
  return Boolean(proto) && Object.getOwnPropertyNames(proto).some((name) => name !== 'constructor');
}

/**
 * A call that hands back a function (a template, a matcher, a compiled validator)
 * is only tested by calling it, so the caller gets one that records.
 */
function follow(config, fn, pre) {
  const s = state();
  try {
    if (pre.path.length >= 4 || s.unwrapped.has(fn) || s.given.has(fn) || isClassLike(fn))
      return fn;
    if (/\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(fn))) return fn;
    if (pre.key !== undefined) s.makers.add(pre.key);
    const known = s.returned.get(fn);
    if (known) return known;
    const path = [...pre.path, '()'];
    const proxy = new Proxy(fn, {
      // A proxy would otherwise print as "[native code]".
      get(target, property, receiver) {
        if (property === 'toString' && !Object.hasOwn(target, 'toString'))
          return () => Function.prototype.toString.call(target);
        return Reflect.get(target, property, receiver);
      },
      apply(target, thisArg, args) {
        const self = unwrap(thisArg);
        const realArgs = args.map(unwrap);
        if (s.depth > 0) return Reflect.apply(target, self, realArgs);
        const call = { kind: 'method', path, args: realArgs, self: 'instance', ref: pre.id };
        return observe(config, call, () => Reflect.apply(target, self, realArgs));
      },
    });
    s.returned.set(fn, proxy);
    s.unwrapped.set(proxy, fn);
    s.refs.set(proxy, pre.id);
    return proxy;
  } catch {
    return fn;
  }
}

/** A client made as `{ get() {}, set() {} }` has its methods on the object itself. */
function patchOwnMethods(config, object, path) {
  const s = state();
  let patched = false;
  for (const name of Object.getOwnPropertyNames(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, name);
    if (!descriptor || typeof descriptor.value !== 'function' || !descriptor.writable) continue;
    // `x.constructor = Big` carries statics that a wrapper would lose.
    if (name === 'constructor' || isClassLike(descriptor.value)) continue;
    if (/\[native code\]\s*\}$/.test(Function.prototype.toString.call(descriptor.value))) continue;
    Object.defineProperty(object, name, {
      ...descriptor,
      value: methodRecorder(config, descriptor.value, [...path, name]),
    });
    patched = true;
  }
  if (patched) s.patched.add(object);
}

/**
 * Remember an object the library handed out, so later calls on it can be replayed.
 * A factory may return instances of a class that is never exported.
 */
function track(config, value, pre) {
  if (typeof value === 'function') {
    // Past the limits, the function still has to be the one handed out before.
    return pre ? follow(config, value, pre) : (state().returned.get(value) ?? value);
  }
  if (!pre || value === null || typeof value !== 'object') return value;
  const s = state();
  try {
    const proto = Object.getPrototypeOf(value);
    const plain = proto === null || Object.getPrototypeOf(proto) === null;
    const path = pre.path.slice(0, 3);
    if (plain) {
      if (!s.patched.has(value)) patchOwnMethods(config, value, path);
    } else if (!isPlatformPrototype(proto) && typeof value.then !== 'function') {
      if (!s.patched.has(proto)) patchPrototypes(config, proto, path);
      if (!s.patched.has(value)) patchOwnMethods(config, value, path);
    }
    if (!s.patched.has(plain ? value : proto)) return value;
    if (!s.refs.has(value)) {
      s.refs.set(value, pre.id);
      s.origins.set(value, path);
    }
    if (pre.key !== undefined) s.makers.add(pre.key);
  } catch {}
  return value;
}

/** Run one call with recording around it. */
function observe(config, call, invoke) {
  const s = state();
  try {
    noteGiven(call.args);
  } catch {}
  const pre = prepare(config, call);
  let result;
  s.depth++;
  try {
    result = invoke();
  } catch (error) {
    s.depth--;
    finish(config, pre, 'throw', error, call.args);
    throw error;
  }
  s.depth--;
  if (pre && result !== null && typeof result === 'object' && isNativePromise(result)) {
    const derived = result.then(
      (value) => {
        const handed = track(config, value, pre);
        finish(config, pre, 'resolve', value, call.args);
        return handed;
      },
      (error) => {
        finish(config, pre, 'reject', error, call.args);
        throw error;
      },
    );
    try {
      for (const name of Object.getOwnPropertyNames(result)) {
        Object.defineProperty(derived, name, Object.getOwnPropertyDescriptor(result, name));
      }
    } catch {}
    return derived;
  }
  const handed = track(config, result, pre);
  finish(config, pre, 'return', result, call.args, call.receiver);
  return handed;
}

function isNativePromise(value) {
  return Object.prototype.toString.call(value) === '[object Promise]';
}

/** Record calls to methods of the library's classes. */
function patchPrototypes(config, start, path) {
  const s = state();
  let proto = start;
  while (
    proto &&
    proto !== Object.prototype &&
    Object.getPrototypeOf(proto) !== null &&
    !isPlatformPrototype(proto)
  ) {
    if (!s.patched.has(proto)) {
      s.patched.add(proto);
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor') continue;
        const descriptor = Object.getOwnPropertyDescriptor(proto, name);
        if (!descriptor || typeof descriptor.value !== 'function' || !descriptor.writable) continue;
        Object.defineProperty(proto, name, {
          ...descriptor,
          value: methodRecorder(config, descriptor.value, [...path, name]),
        });
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
}

function methodRecorder(config, original, path) {
  function recorded(...args) {
    const s = state();
    const ref = s.refs.get(this);
    const self = unwrap(this);
    const realArgs = args.map(unwrap);
    if (ref === undefined || s.depth > 0) return Reflect.apply(original, self, realArgs);
    const origin = s.origins.get(this);
    const call = {
      kind: 'method',
      path: origin ? [...origin, path[path.length - 1]] : path,
      args: realArgs,
      self: 'instance',
      ref,
      receiver: self,
    };
    return observe(config, call, () => Reflect.apply(original, self, realArgs));
  }
  Object.defineProperty(recorded, 'name', { value: original.name, configurable: true });
  Object.defineProperty(recorded, 'length', { value: original.length, configurable: true });
  state().unwrapped.set(recorded, original);
  return recorded;
}

function canReplace(descriptor) {
  // A proxy must return the exact value of a frozen data property.
  return !(descriptor && !descriptor.configurable && descriptor.writable === false);
}

const wrapperAt = (original, path) => state().wrapped.get(original)?.get(path.join('.'));

function rememberWrapper(original, path, wrapper) {
  const { wrapped } = state();
  if (!wrapped.has(original)) wrapped.set(original, new Map());
  wrapped.get(original).set(path.join('.'), wrapper);
}

function holds(object, name, value) {
  try {
    return name !== undefined && object !== null && typeof object === 'object'
      ? object[name] === value
      : false;
  } catch {
    return false;
  }
}

/** A method that a class instance gets from its prototype. */
function inheritedMethod(object, name) {
  let proto = Object.getPrototypeOf(object);
  while (proto && proto !== Object.prototype && !isPlatformPrototype(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor) return typeof descriptor.value === 'function' && name !== 'constructor';
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function wrapFunction(config, fn, path, parent) {
  const s = state();
  // Per path, so that `lib.parse` is recorded as such even when it is `lib` itself.
  const existing = wrapperAt(fn, path);
  if (existing) return existing;
  if (s.unwrapped.has(fn)) return fn;
  const isClass = /^class[\s{]/.test(Function.prototype.toString.call(fn));
  const hasMethods =
    fn.prototype && Object.getOwnPropertyNames(fn.prototype).some((n) => n !== 'constructor');
  if (isClass || hasMethods) {
    try {
      patchPrototypes(config, fn.prototype, path);
    } catch {}
  }
  const proxy = new Proxy(fn, {
    apply(target, thisArg, args) {
      const realThis = unwrap(thisArg);
      const realArgs = args.map(unwrap);
      if (state().depth > 0) return Reflect.apply(target, realThis, realArgs);
      const self =
        thisArg === undefined || thisArg === null || thisArg === globalThis
          ? 'none'
          : parent && (thisArg === parent.wrapper() || thisArg === parent.original)
            ? 'parent'
            : // `import * as x` calls through a copy of the namespace holding the wrapper.
              holds(thisArg, path.at(-1), proxy)
              ? parent
                ? 'parent'
                : 'none'
              : parent
                ? 'custom'
                : 'none';
      return observe(config, { kind: 'call', path, args: realArgs, self }, () =>
        Reflect.apply(target, realThis, realArgs),
      );
    },
    construct(target, args, newTarget) {
      const realArgs = args.map(unwrap);
      const subclassed = newTarget !== proxy;
      const realNewTarget = subclassed ? newTarget : target;
      if (state().depth > 0 || subclassed)
        return Reflect.construct(target, realArgs, realNewTarget);
      return observe(config, { kind: 'construct', path, args: realArgs, self: 'none' }, () =>
        Reflect.construct(target, realArgs, realNewTarget),
      );
    },
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver === proxy ? target : receiver);
      if (typeof property !== 'string' || FUNCTION_INTERNALS.has(property)) return value;
      if (path.length >= MAX_MEMBER_DEPTH) return value;
      const descriptor = Object.getOwnPropertyDescriptor(target, property);
      if (!descriptor || !canReplace(descriptor)) return value;
      return wrapMember(config, value, [...path, property], {
        original: target,
        wrapper: () => proxy,
      });
    },
  });
  rememberWrapper(fn, path, proxy);
  s.unwrapped.set(proxy, fn);
  return proxy;
}

function wrapObject(config, object, path) {
  const s = state();
  const existing = wrapperAt(object, path);
  if (existing) return existing;
  const parent = { original: object, wrapper: () => proxy };
  const proxy = new Proxy(object, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof property !== 'string' || property === '__proto__') return value;
      const descriptor = Object.getOwnPropertyDescriptor(target, property);
      // An exported instance (`module.exports = new Client()`) has its methods on the class.
      if (!descriptor && typeof value === 'function' && inheritedMethod(target, property))
        return wrapMember(config, value, [...path, property], parent);
      if (!descriptor || !canReplace(descriptor)) return value;
      return wrapMember(config, value, [...path, property], parent);
    },
  });
  rememberWrapper(object, path, proxy);
  s.unwrapped.set(proxy, object);
  return proxy;
}

function wrapMember(config, value, path, parent) {
  try {
    if (typeof value === 'function') return wrapFunction(config, value, path, parent);
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      path.length < MAX_MEMBER_DEPTH
    ) {
      const proto = Object.getPrototypeOf(value);
      const plain = proto === null || Object.getPrototypeOf(proto) === null;
      // The export itself, or one named export, may be a ready-made instance.
      if (
        plain ||
        (path.length <= 1 && !isPlatformPrototype(proto) && typeof value.then !== 'function')
      )
        return wrapObject(config, value, path);
    }
    recordRead(config, path, value);
  } catch {}
  return value;
}

/** `imported` marks a value the consumer's source imports by name. */
function recordRead(config, path, value, imported = false) {
  const s = state();
  if (s.depth > 0 || s.total >= MAX_CALLS) return;
  const key = codec.canonical(['read', config.entry, path]);
  if (s.seen.has(key)) return;
  const caller = imported ? {} : callerLocation(config);
  if (caller.internal) return;
  s.seen.add(key);
  s.total++;
  write(config, {
    id: `${s.suffix}:${++s.seq}`,
    entry: config.entry,
    format: config.format,
    via: config.format === 'cjs' && caller.file && isModuleFile(caller.file) ? 'import' : undefined,
    kind: 'read',
    path,
    args: [],
    self: 'none',
    at: caller.at,
    outcome: { type: 'return', value: codec.encode(value, { mode: 'result' }) },
  });
}

/** Plain copy of an ES module namespace whose properties record as they are read. */
function wrapNamespace(config, namespace) {
  const out = Object.create(null);
  for (const key of Object.keys(namespace)) {
    const value = namespace[key];
    out[key] = wrapMember(config, value, [key], undefined);
    // An imported constant is read through a live binding that nothing can
    // intercept, so it is noted as the module loads. (Objects and functions are
    // followed as they are used.)
    const constant = Array.isArray(value) || value === null || typeof value !== 'object';
    if (constant && typeof value !== 'function' && config.reads?.includes(key)) {
      try {
        recordRead(config, [key], value, true);
      } catch {}
    }
  }
  return out;
}

/**
 * @param {any} exportsValue module.exports (CommonJS) or a module namespace (ESM)
 * @param {{entry: string, format: 'cjs'|'esm', outDir: string, libDir: string, root: string}} config
 */
function instrument(exportsValue, config) {
  try {
    write(config, {
      kind: 'load',
      entry: config.entry,
      format: config.format,
      exports:
        exportsValue && (typeof exportsValue === 'object' || typeof exportsValue === 'function')
          ? Object.keys(exportsValue).slice(0, 500)
          : [],
    });
    if (config.format === 'esm') return wrapNamespace(config, exportsValue);
    if (typeof exportsValue === 'function')
      return wrapFunction(config, exportsValue, [], undefined);
    if (exportsValue && typeof exportsValue === 'object') {
      // A frozen exports object cannot be proxied faithfully; leave it alone.
      if (Object.isFrozen(exportsValue)) {
        skip(config, '(module)', 'frozen_exports');
        return exportsValue;
      }
      return wrapObject(config, exportsValue, []);
    }
    return exportsValue;
  } catch {
    return exportsValue;
  }
}

/**
 * Replaces `module.exports` from in here: an assignment in the library's own file
 * would hide its re-exports from Node's static scan and break named ESM imports.
 */
function install(module, config) {
  module.exports = instrument(module.exports, config);
}

module.exports = { instrument, install };
