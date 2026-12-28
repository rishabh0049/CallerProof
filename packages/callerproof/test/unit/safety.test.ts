/** Guards around data that comes from third-party code, and around the sandbox. */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assertPackageName, isSafeGitUrl, parseConfig } from '../../src/config/config.js';
import { bwrapArgs, findNode } from '../../src/sandbox/bwrap.js';
import { dockerArgs } from '../../src/sandbox/docker.js';
import { assertMountable } from '../../src/sandbox/sandbox.js';
import { deferCleanup, runCleanups } from '../../src/util/cleanup.js';
import { exec } from '../../src/util/exec.js';
import { containsSecret, redact } from '../../src/util/redact.js';
import {
  copySource,
  createTempRoot,
  isExcluded,
  readUntrusted,
  removeTempRoot,
  removeTree,
  removeUntrusted,
  writeUntrusted,
} from '../../src/util/safefs.js';
import { clean, mdBlock, mdCode, mdText, slug } from '../../src/util/sanitize.js';

const scratch = () => mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));

describe('reading what sandboxed code wrote', () => {
  it('will not follow a symlink, read a pipe or read past the limit', async () => {
    const root = scratch();
    const outside = path.join(scratch(), 'secret');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, path.join(root, 'link'));
    mkdirSync(path.join(root, 'sub'));
    symlinkSync(path.dirname(outside), path.join(root, 'sub', 'dir'));
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    writeFileSync(path.join(root, 'big'), 'x'.repeat(100));
    writeFileSync(path.join(root, 'ok'), 'fine');

    expect(await readUntrusted(root, 'link')).toBeUndefined();
    expect(await readUntrusted(root, 'sub/dir/secret')).toBeUndefined();
    expect(await readUntrusted(root, '../../etc/hostname')).toBeUndefined();
    expect(await readUntrusted(root, 'pipe')).toBeUndefined();
    expect(await readUntrusted(root, 'big', { maxBytes: 10 })).toBeUndefined();
    expect(await readUntrusted(root, 'ok')).toBe('fine');
  });

  it('leaves secrets and escaping links behind when copying a project', async () => {
    const source = scratch();
    const outside = path.join(scratch(), 'id_rsa');
    writeFileSync(outside, 'key');
    for (const file of ['index.js', '.env', '.env.local', '.env.example', '.npmrc', 'env.json']) {
      writeFileSync(path.join(source, file), 'x');
    }
    mkdirSync(path.join(source, 'node_modules'));
    symlinkSync(outside, path.join(source, 'steal'));
    symlinkSync('index.js', path.join(source, 'alias.js'));
    const destination = path.join(scratch(), 'copy');
    await copySource(source, destination);
    const has = (file: string) => existsSync(path.join(destination, file));
    expect(['index.js', '.env.example', 'alias.js'].filter(has)).toHaveLength(3);
    expect(
      ['.env', '.env.local', '.npmrc', 'env.json', 'node_modules', 'steal'].filter(has),
    ).toEqual([]);
  });

  it('excludes credential files by name', () => {
    for (const name of ['.env', '.env.production', '.netrc', '.npmrc', 'env.json', '.git']) {
      expect(isExcluded(name)).toBe(true);
    }
    expect(isExcluded('.env.example')).toBe(false);
    expect(isExcluded('environment.ts')).toBe(false);
  });

  it('only deletes what it created', async () => {
    const root = await createTempRoot();
    await expect(removeTree(root, root)).rejects.toThrow();
    await expect(removeTree(root, path.join(root, '..'))).rejects.toThrow();
    expect(() => removeTempRoot(scratch())).toThrow();
    removeTempRoot(root);
    expect(existsSync(root)).toBe(false);
  });
});

describe('secrets', () => {
  // Assembled at run time so that secret scanners do not mistake fixtures for leaks.
  const samples = [
    ['ghp', '_', 'a'.repeat(36)].join(''),
    ['AKIA', 'ABCDEFGHIJKLMNOP'].join(''),
    ['sk-ant', '-api03-', 'a'.repeat(40)].join(''),
    ['mko_tkn', '_', 'a'.repeat(32)].join(''),
    ['eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxIn0.', 'c2lnbmF0dXJl'].join(''),
    ['postgres://user:', 'hunter22', '@db.example.com/app'].join(''),
  ];

  it.each(samples)('redacts and detects %#', (secret) => {
    expect(redact(`value ${secret} end`)).not.toContain(secret);
    expect(containsSecret({ $: 'object', e: [['x', secret]] })).toBe(true);
  });

  it('treats a long value under a credential key as a secret', () => {
    expect(containsSecret({ $: 'object', e: [['password', 'correct-horse']] })).toBe(true);
    expect(containsSecret({ $: 'object', e: [['name', 'correct-horse']] })).toBe(false);
  });

  it('leaves ordinary values alone', () => {
    expect(containsSecret(['session=abc123; Path=/', { $: 'undefined' }])).toBe(false);
  });
});

describe('text from third parties', () => {
  it('loses terminal escapes and invisible characters', () => {
    expect(clean('\u001b[31mred\u001b[0m\u001b]0;title\u0007\u202egnp.exe\u0000')).toBe(
      'redgnp.exe',
    );
  });

  it('cannot mention, link or add structure in a markdown comment', () => {
    const hostile = '# h\n@team [x](http://evil.example) <img src=x> | a `code` www.evil.example';
    const out = mdText(hostile);
    expect(out).not.toMatch(/(^|[^\\])@[a-z]/);
    expect(out).not.toContain('://');
    expect(out).not.toMatch(/(^|[^\\])[<>[\]|`]/);
    expect(out).not.toContain('\n');
    expect(out).not.toContain('www.');
  });

  it('stays inside its code span or block whatever it contains', () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('`', 'a', '\n', ' ') }), (text) => {
        const block = mdBlock(text);
        const fence = block.slice(0, block.indexOf('\n'));
        expect(block.slice(fence.length, -fence.length)).not.toContain(fence);
        const span = mdCode(text);
        const ticks = (span.match(/^`+/) as RegExpMatchArray)[0];
        expect(span.slice(ticks.length, -ticks.length)).not.toMatch(
          new RegExp(`(^|[^\`])${ticks}([^\`]|$)`),
        );
      }),
    );
  });

  it('cannot turn a name into a path', () => {
    fc.assert(
      fc.property(fc.string(), (name) => {
        expect(slug(name)).toMatch(/^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/);
      }),
    );
    expect(slug('../../etc/passwd')).toBe('etc-passwd');
  });
});

describe('configuration', () => {
  const consumer = { name: 'a', source: { path: '.' } };

  it('accepts only https git URLs without credentials', () => {
    expect(isSafeGitUrl('https://github.com/o/r.git')).toBe(true);
    for (const url of [
      'http://github.com/o/r',
      'ssh://git@github.com/o/r',
      'git@github.com:o/r',
      'file:///etc',
      'ext::sh -c id',
      '--upload-pack=touch /tmp/x',
      ['https://user:', 'pw', '@github.com/o/r'].join(''),
    ]) {
      expect(isSafeGitUrl(url)).toBe(false);
    }
  });

  it.each([
    ['an unknown key', { extra: 1 }],
    ['the host sandbox', { sandbox: { kind: 'host' } }],
    ['a command as a string', { consumers: [{ ...consumer, test: 'npm test' }] }],
    ['a duplicate consumer', { consumers: [consumer, consumer] }],
    [
      'a directory above the repository',
      { consumers: [{ name: 'a', source: { git: 'https://x.dev/r', dir: '../x' } }] },
    ],
    [
      'a ref that looks like a flag',
      { consumers: [{ name: 'a', source: { git: 'https://x.dev/r', ref: '--force' } }] },
    ],
    ['an image that looks like a flag', { sandbox: { image: '--privileged' } }],
    ['a plain http registry', { sandbox: { registry: 'http://r.example' } }],
    ['a consumer name with a newline', { consumers: [{ ...consumer, name: 'a\nb' }] }],
  ])('rejects %s', (_name, input) => {
    expect(() => parseConfig(input)).toThrow('Invalid');
  });

  it('rejects names that are not packages, or are built-ins', () => {
    for (const name of ['../x', 'a b', '-rf', 'FS', 'fs', 'node:fs', 'a;b']) {
      expect(() => assertPackageName(name)).toThrow();
    }
    expect(assertPackageName('@scope/name')).toBe('@scope/name');
  });
});

describe('sandbox command lines', () => {
  const spec = { workspace: '/tmp/ws', command: ['node', 'x.js'], network: false };
  const limits = { memoryMb: 512, cpus: 1, timeoutMs: 1000, image: 'node:24', uid: 0, gid: 0 };

  it('locks a container down', () => {
    const args = dockerArgs(spec, limits, 'n').join(' ');
    expect(args).toContain('--network none');
    expect(args).toContain('--cap-drop ALL');
    expect(args).toContain('no-new-privileges');
    expect(args).toContain('--read-only');
    expect(args).toContain('--pids-limit');
    expect(args).toContain('--memory 512m');
    // Even a root user on the host does not become root inside.
    expect(args).toContain('--user 1000:1000');
    expect(args).not.toContain('--privileged');
    expect(args).not.toContain('docker.sock');
  });

  it('names the container user, read-only', () => {
    const args = dockerArgs(spec, { ...limits, passwd: '/c/passwd' }, 'n').join(' ');
    expect(args).toContain('source=/c/passwd,target=/etc/passwd,readonly');
    expect(dockerArgs(spec, limits, 'n').join(' ')).not.toContain('/etc/passwd');
  });

  it('mounts the workspace read-only for replays', () => {
    const args = dockerArgs({ ...spec, readOnly: true, writable: ['io'] }, limits, 'n').join(' ');
    expect(args).toContain('source=/tmp/ws,target=/work,readonly');
    expect(args).toContain('source=/tmp/ws/io,target=/work/io ');
    expect(() => dockerArgs({ ...spec, workspace: '/tmp/a,dst=/' }, limits, 'n')).toThrow('comma');
  });

  it('mounts Node and npm themselves, never the directory around them', () => {
    // A layout like ~/bin/node, where the install prefix is the home directory.
    const home = scratch();
    mkdirSync(path.join(home, 'bin'));
    mkdirSync(path.join(home, 'lib/node_modules/npm/bin'), { recursive: true });
    writeFileSync(path.join(home, 'bin/node'), '');
    writeFileSync(path.join(home, 'lib/node_modules/npm/bin/npm-cli.js'), '');
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(home, 'bin/npm'));
    const node = findNode(path.join(home, 'bin/node'));
    expect(node.npm?.endsWith('lib/node_modules/npm')).toBe(true);
    const args = bwrapArgs(spec, node, '/p');
    const sources = args.filter((_, i) => args[i - 1]?.endsWith('bind'));
    expect(sources).not.toContain(node.binary.replace('/bin/node', ''));
    expect(sources).toContain(node.binary);
  });

  it('gives bubblewrap no network, no capabilities and no inherited environment', () => {
    const args = bwrapArgs(spec, { binary: '/opt/n/node' }, '/tmp/passwd').join(' ');
    expect(args).toContain('--unshare-all');
    expect(args).not.toContain('--share-net');
    expect(args).toContain('--clearenv');
    expect(args).toContain('--cap-drop ALL');
    expect(args).not.toContain('resolv.conf');
    expect(args).not.toContain('/home');
    expect(bwrapArgs({ ...spec, network: true }, { binary: '/opt/n/node' }, '/p')).toContain(
      '--share-net',
    );
  });
});

describe('writing where sandboxed code has been', () => {
  const victim = () => {
    const dir = scratch();
    writeFileSync(path.join(dir, 'file'), 'ORIGINAL');
    return { dir, file: path.join(dir, 'file') };
  };

  it('replaces a planted link instead of writing through it', async () => {
    const outside = victim();
    const root = scratch();
    symlinkSync(outside.file, path.join(root, 'input.json'));
    await writeUntrusted(root, 'input.json', 'payload');
    expect(readFileSync(outside.file, 'utf8')).toBe('ORIGINAL');
    expect(lstatSync(path.join(root, 'input.json')).isFile()).toBe(true);
    expect(readFileSync(path.join(root, 'input.json'), 'utf8')).toBe('payload');
  });

  it('replaces a planted directory link on the way there', async () => {
    const outside = victim();
    const root = scratch();
    symlinkSync(outside.dir, path.join(root, 'io'));
    await writeUntrusted(root, 'io/file', 'payload');
    expect(readFileSync(outside.file, 'utf8')).toBe('ORIGINAL');
    expect(lstatSync(path.join(root, 'io')).isDirectory()).toBe(true);
  });

  it('is not stopped or stalled by a pipe or a directory in the way', async () => {
    const root = scratch();
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    mkdirSync(path.join(root, 'dir'));
    await writeUntrusted(root, 'pipe', 'a');
    await writeUntrusted(root, 'dir', 'b');
    expect(readFileSync(path.join(root, 'pipe'), 'utf8')).toBe('a');
    expect(readFileSync(path.join(root, 'dir'), 'utf8')).toBe('b');
  });

  it('lets parallel checks create the same directory', async () => {
    const root = scratch();
    const names = Array.from({ length: 50 }, (_, i) => `io/deeper/${i}`);
    await Promise.all(names.map((name) => writeUntrusted(root, name, name)));
    expect(readdirSync(path.join(root, 'io/deeper'))).toHaveLength(50);
  });

  it('refuses paths that leave the workspace or name it', async () => {
    const root = scratch();
    await expect(writeUntrusted(root, '../escape', 'x')).rejects.toThrow('outside');
    await expect(writeUntrusted(root, 'a/../../escape', 'x')).rejects.toThrow('outside');
    await expect(removeUntrusted(root, '.')).rejects.toThrow('from inside');
  });

  it('will not mount a directory that is really a link to somewhere else', () => {
    const root = scratch();
    mkdirSync(path.join(root, 'io'));
    const spec = { workspace: root, command: ['true'], network: false };
    expect(() => assertMountable({ ...spec, writable: ['io'] })).not.toThrow();
    symlinkSync(victim().dir, path.join(root, 'linked'));
    for (const writable of [['linked'], ['missing']]) {
      expect(() => assertMountable({ ...spec, writable })).toThrow('Refusing to mount');
    }
  });

  it('drops a chain of links that only leaves the tree once followed', async () => {
    const from = scratch();
    symlinkSync('.', path.join(from, 'self'));
    symlinkSync('self/..', path.join(from, 'up'));
    writeFileSync(path.join(from, 'kept'), 'x');
    symlinkSync('kept', path.join(from, 'alias'));
    const to = path.join(scratch(), 'copy');
    await copySource(from, to);
    expect(readdirSync(to).sort()).toEqual(['alias', 'kept', 'self']);
  });
});

describe('interruption', () => {
  it('stops running children and runs the newest task first', async () => {
    const order: string[] = [];
    deferCleanup(() => order.push('workspace'));
    const child = exec('sleep', ['30']);
    deferCleanup(() => order.push('container'));
    const withdrawn = deferCleanup(() => order.push('withdrawn'));
    withdrawn();
    runCleanups();
    expect((await child).code).not.toBe(0);
    expect(order).toEqual(['container', 'workspace']);
  });
});
