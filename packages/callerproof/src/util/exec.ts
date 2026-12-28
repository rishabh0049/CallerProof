import { spawn } from 'node:child_process';
import { deferCleanup } from './cleanup.js';

export interface ExecOptions {
  cwd?: string;
  /** The complete environment. Nothing is inherited implicitly. */
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** Keeps the start and the end of a stream: errors usually sit at one of them. */
class Capture {
  private head: Buffer[] = [];
  private tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private dropped = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    const half = this.limit / 2;
    if (this.headBytes < half) {
      this.head.push(chunk);
      this.headBytes += chunk.length;
      return;
    }
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tail.length > 1 && this.tailBytes > half) {
      const removed = this.tail.shift() as Buffer;
      this.tailBytes -= removed.length;
      this.dropped += removed.length;
    }
  }

  text(): string {
    const marker = this.dropped ? `\n… ${this.dropped} bytes omitted …\n` : '';
    return `${Buffer.concat(this.head).toString('utf8')}${marker}${Buffer.concat(this.tail).toString('utf8')}`;
  }
}

/** Run a program with an argument vector. There is never a shell. */
export function exec(
  command: string,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const { cwd, env, timeoutMs = 10 * 60_000, maxOutputBytes = 4 * 1024 * 1024, signal } = options;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env ?? { PATH: process.env.PATH ?? '' },
      // Its own process group, so that a timeout also stops grandchildren.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = new Capture(maxOutputBytes);
    const stderr = new Capture(maxOutputBytes);
    let timedOut = false;

    const kill = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const settled = deferCleanup(kill);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      settled();
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      reject(error);
    });
    // 'exit' fires before 'close'; a grandchild may still hold the pipes open.
    child.on('exit', () => setTimeout(kill, 500).unref());
    child.on('close', (code) => {
      settled();
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve({
        code,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}
