import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cacheRoot } from '../util/safefs.js';

/**
 * The sandbox user needs an /etc/passwd entry, or os.userInfo() throws. The
 * host's account list stays hidden. The file lives in the cache so that nothing
 * piles up in the temporary directory.
 */
export function passwdFile(uid: number, gid: number): string {
  // Kept beside it: without one, "localhost" does not resolve when there is no network.
  writeOnce('hosts', '127.0.0.1 localhost\n::1 localhost ip6-localhost\n');
  return writeOnce(`passwd-${uid}-${gid}`, `sandbox:x:${uid}:${gid}::/tmp:/bin/sh\n`);
}

function writeOnce(name: string, content: string): string {
  const dir = path.join(cacheRoot(), 'etc');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  // Never replace a good file: Docker Desktop fails to mount one that was swapped
  // out from under it.
  try {
    if (readFileSync(file, 'utf8') === content) return file;
  } catch {}
  // Renamed into place, so another run never mounts a half-written file.
  const temporary = `${file}.${process.pid}`;
  writeFileSync(temporary, content);
  renameSync(temporary, file);
  return file;
}
