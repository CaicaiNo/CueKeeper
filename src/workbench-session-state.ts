import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readJson } from './files.js';
import { writeFileAtomic } from './server-store.js';

const stateVersion = 1;

/** The app shell's remembered session lives beside the other user state. */
export function defaultSessionStatePath() {
  return join(homedir(), '.cuekeeper', 'workbench-session.json');
}

/**
 * The run directory or flow file the workbench last opened. A missing, stale
 * or malformed file is not an error: the caller falls back to its default.
 */
export async function readWorkbenchSession(path: string): Promise<string | undefined> {
  try {
    const document = await readJson(path);
    if (!document || typeof document !== 'object' || Array.isArray(document)) return undefined;
    const record = document as Record<string, unknown>;
    if (record.version !== stateVersion ||
        typeof record.session !== 'string' || !isAbsolute(record.session)) return undefined;
    return record.session;
  } catch {
    return undefined;
  }
}

/** Remember the exact file or directory so a restart reopens the same flow. */
export async function writeWorkbenchSession(path: string, session: string): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify({ version: stateVersion, session }, null, 2)}\n`);
}
