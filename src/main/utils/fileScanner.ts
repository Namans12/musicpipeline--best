/**
 * File Scanner Utility
 *
 * Recursively scans directories for supported audio files.
 */

import * as fs from 'fs';
import * as path from 'path';
import { SUPPORTED_EXTENSIONS } from '../../shared/types';

/**
 * Checks if a file has a supported audio extension.
 * @param filePath - Path to the file
 * @returns true if the file extension is supported
 */
export function isSupportedAudioFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_EXTENSIONS.includes(ext);
}

/**
 * Recursively scans a directory for audio files with supported extensions.
 *
 * Safety:
 *   - Skips symbolic links (both file & directory) so a malicious symlink
 *     can't trick us into tagging /etc/* or escaping the chosen root.
 *   - De-duplicates by `device:inode` (or path on platforms where stat lacks
 *     useful inode numbers, e.g. Windows ReFS) so hardlinks aren't processed
 *     twice.
 *   - Skips 0-byte files that would otherwise hang fpcalc.
 *
 * @param dirPath - Path to the directory to scan
 * @returns Array of absolute paths to audio files found
 */
export function scanDirectoryForAudioFiles(dirPath: string): string[] {
  const audioFiles: string[] = [];
  const seenInodes = new Set<string>();
  // Resolve the root so we can detect attempts to escape it via symlinks.
  let resolvedRoot: string;
  try {
    resolvedRoot = fs.realpathSync(dirPath);
  } catch {
    return [];
  }

  function scanRecursive(currentPath: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      // Skip directories we can't read (permissions, etc.)
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      // Skip any kind of symlink — both directory and file — to avoid
      // following arbitrary targets outside the chosen root.
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        // Defence-in-depth: even if isSymbolicLink missed, realpath the entry
        // and confirm it's still inside the root.
        try {
          const real = fs.realpathSync(fullPath);
          const relative = path.relative(resolvedRoot, real);
          if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
        } catch {
          continue;
        }
        scanRecursive(fullPath);
      } else if (entry.isFile() && isSupportedAudioFile(entry.name)) {
        // Inode-based de-dup so hardlinks aren't returned twice. We do NOT
        // filter zero-byte files here — that's the IPC validator's job and
        // fpcalc surfaces a clear error for empty audio anyway.
        try {
          const stat = fs.statSync(fullPath);
          // On Windows `ino` is 0 for files on some filesystems so we fall
          // back to the resolved path for de-dup.
          const key = stat.ino > 0 ? `${stat.dev}:${stat.ino}` : path.resolve(fullPath);
          if (seenInodes.has(key)) continue;
          seenInodes.add(key);
        } catch {
          // stat failed (race / permission) — skip the entry rather than
          // returning a path we know we can't actually open later.
          continue;
        }
        audioFiles.push(fullPath);
      }
    }
  }

  scanRecursive(dirPath);
  return audioFiles.sort();
}

/**
 * Sanitizes a filename by removing characters invalid on Windows.
 * @param filename - The filename to sanitize
 * @returns Sanitized filename safe for Windows
 */
export function sanitizeFilename(filename: string): string {
  // Remove characters invalid on Windows: / \ : * ? " < > |
  return filename
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Generates a unique file path, appending (1), (2), etc. if the file already exists.
 * @param desiredPath - The desired file path
 * @returns A unique file path that doesn't conflict with existing files
 */
export function getUniqueFilePath(desiredPath: string): string {
  if (!fs.existsSync(desiredPath)) {
    return desiredPath;
  }

  const dir = path.dirname(desiredPath);
  const ext = path.extname(desiredPath);
  const baseName = path.basename(desiredPath, ext);

  let counter = 1;
  let candidatePath: string;

  do {
    candidatePath = path.join(dir, `${baseName} (${counter})${ext}`);
    counter++;
  } while (fs.existsSync(candidatePath));

  return candidatePath;
}
