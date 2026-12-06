import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { isSensitiveFileName } from './sensitiveFiles';

/**
 * The only files whose contents the scanner itself reads. Everything else
 * is listed by name and size only.
 */
export const SCANNER_READABLE_FILES = /^(package\.json|tsconfig(\..+)?\.json|\.gitignore)$/;

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/**
 * Read a small allow-listed file without following symlinks. Returns null
 * if its name is not allowed (or looks secret), or if it is missing, not a
 * regular file, larger than `maxBytes` or unreadable.
 */
export async function readSmallTextFile(
  absolutePath: string,
  maxBytes: number,
  allowedNames: RegExp = SCANNER_READABLE_FILES,
): Promise<string | null> {
  const name = path.basename(absolutePath);
  if (!allowedNames.test(name) || isSensitiveFileName(name)) {
    return null;
  }
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(absolutePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
