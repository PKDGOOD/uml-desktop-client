import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// =============================================================================
// Atomic file replacement (A06.03)
//
// 1. Write the complete contents to a new temporary file in the target's
//    directory (same file system, so the rename below cannot become a copy).
// 2. fsync the temporary file, so its data is on disk before it gets the name.
// 3. Rename it over the target. Readers see the old file or the new one, never
//    a partial one. Windows sharing violations are retried briefly.
// 4. fsync the directory (POSIX), so the rename itself survives power loss.
//
// Any failure before the rename (permission, full disk, interrupted write,
// failed flush) removes the temporary file and leaves the original untouched.
// A process that is killed mid-write can leave a `*.tmp` file next to the
// target; the original is still intact and the leftover is never read.
// See docs/architecture.md, "Atomic replacement".
// =============================================================================

/** The file system calls atomicWrite makes; tests inject failures here. */
export interface AtomicWriteFs {
  open: typeof nodeFs.open;
  stat: typeof nodeFs.stat;
  rename: typeof nodeFs.rename;
  rm: typeof nodeFs.rm;
}

export interface AtomicWriteOptions {
  fs?: AtomicWriteFs;
  platform?: NodeJS.Platform;
  /** Waits between Windows rename retries (ms). */
  renameRetryDelays?: readonly number[];
}

const WINDOWS_RENAME_RETRY = ['EPERM', 'EACCES', 'EBUSY'];
const DEFAULT_RETRY_DELAYS = [10, 50, 100, 250, 500];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Replace a file only after its complete contents have been written and flushed.
 * Returns the identity of the written file (a rename keeps device and inode),
 * taken from the temporary file before the rename, so no other file can be
 * measured by mistake (A06.05).
 */
export async function atomicWrite(
  filePath: string, data: string | Buffer, options: AtomicWriteOptions = {},
): Promise<{ dev: bigint; ino: bigint }> {
  const fs = options.fs ?? nodeFs;
  const platform = options.platform ?? process.platform;
  const temporary = `${filePath}.${randomUUID()}.tmp`;

  // Keep the permission bits of the file being replaced (POSIX).
  let mode = 0o666;
  try {
    mode = (await fs.stat(filePath)).mode & 0o7777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  let renamed = false;
  let identity: { dev: bigint; ino: bigint };
  try {
    const handle = await fs.open(temporary, 'wx', mode);
    try {
      await handle.writeFile(data);
      await handle.sync();
      const stats = await handle.stat({ bigint: true });
      identity = { dev: stats.dev, ino: stats.ino };
    } finally {
      await handle.close();
    }
    await renameWithRetry(fs, temporary, filePath, platform, options.renameRetryDelays ?? DEFAULT_RETRY_DELAYS);
    renamed = true;
  } finally {
    if (!renamed) await fs.rm(temporary, { force: true }).catch(() => {});
  }
  await syncDirectory(fs, path.dirname(filePath), platform);
  return identity;
}

async function renameWithRetry(
  fs: AtomicWriteFs, from: string, to: string, platform: NodeJS.Platform, delays: readonly number[],
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      // Antivirus and indexers briefly lock files on Windows.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (platform !== 'win32' || !WINDOWS_RENAME_RETRY.includes(code) || attempt >= delays.length) throw error;
      await sleep(delays[attempt]);
    }
  }
}

/** Flushes the directory entry after a rename. Windows cannot open directories this way. */
async function syncDirectory(fs: AtomicWriteFs, directory: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') return;
  let handle: nodeFs.FileHandle | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch {
    // Some file systems refuse fsync on a directory; the file data itself is already flushed.
  } finally {
    await handle?.close().catch(() => {});
  }
}
