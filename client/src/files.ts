import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(path, 'utf8');
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
}

export async function ensureNew(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`Output already exists: ${path}`);
}

export async function writeNew(path: string, contents: string | Uint8Array) {
  const directory = await mkdtemp(join(dirname(resolve(path)), '.cuekeeper-'));
  try {
    const staged = join(directory, 'output');
    await writeFile(staged, contents, { mode: 0o600 });
    // link publishes the whole file and fails if another writer created the destination.
    await link(staged, path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}


let temporaryCounter = 0;

async function syncDirectory(directory: string) {
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is best effort; the rename is still atomic without it.
  }
}

/** Write a file in one rename so a crash leaves either the old or the new content. */
export async function writeFileAtomic(path: string, data: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${temporaryCounter++}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await rename(temporary, path);
  await syncDirectory(dirname(path));
}
