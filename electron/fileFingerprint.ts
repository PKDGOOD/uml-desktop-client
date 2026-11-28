import { createHash } from 'node:crypto';
import nodeFs from 'node:fs/promises';

// =============================================================================
// Saved-file fingerprints (A06.05)
//
// A fingerprint records which file (device + inode) held which bytes (size +
// SHA-256) when the app last read or wrote it. Before saving over a file the
// app compares the file on disk with that record. Modification times are not
// used: they can be coarse, change on close, or be set back by other tools.
// =============================================================================

export interface FileFingerprint {
  dev: string;
  ino: string;
  size: number;
  sha256: string;
}

export type ExternalChange = 'modified' | 'deleted' | 'replaced';

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** Fingerprint of bytes that are known to be in the file identified by `stats`. */
export function fingerprintOf(stats: { dev: bigint; ino: bigint }, data: string | Uint8Array): FileFingerprint {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return { dev: String(stats.dev), ino: String(stats.ino), size: bytes.length, sha256: sha256(bytes) };
}

/**
 * Reads a file through one handle, so identity and contents belong to the same
 * file even if it is replaced meanwhile. Returns null when it does not exist.
 * Files larger than `maxBytes` are fingerprinted by identity and size only.
 */
export async function readWithFingerprint(
  filePath: string, maxBytes: number, fs: Pick<typeof nodeFs, 'open'> = nodeFs,
): Promise<{ fingerprint: FileFingerprint; content: Buffer | null } | null> {
  let handle: nodeFs.FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (stats.size > BigInt(maxBytes)) {
      return { fingerprint: { dev: String(stats.dev), ino: String(stats.ino), size: Number(stats.size), sha256: '' }, content: null };
    }
    const content = await handle.readFile();
    return { fingerprint: fingerprintOf(stats, content), content };
  } finally {
    await handle.close();
  }
}

/** How the file on disk differs from the saved fingerprint, or null if it is the same file and bytes. */
export function externalChange(saved: FileFingerprint, current: FileFingerprint | null): ExternalChange | null {
  if (!current) return 'deleted';
  // Some file systems report no inode (0); then only the contents can be compared.
  const identityKnown = saved.ino !== '0' && current.ino !== '0';
  if (identityKnown && (saved.dev !== current.dev || saved.ino !== current.ino)) return 'replaced';
  if (saved.size !== current.size || saved.sha256 !== current.sha256) return 'modified';
  return null;
}
