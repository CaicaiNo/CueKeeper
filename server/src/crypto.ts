import { createHash } from 'node:crypto';

/** Upload protocol fixed chunk size. */
export const uploadChunkBytes = 8_388_608;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
