/**
 * Audio Pipeline - Electron Main Process Entry Point
 *
 * Initializes the Electron application, creates the main window,
 * and sets up IPC handlers for communication with the renderer process.
 */

import * as path from 'path';
import { app, BrowserWindow, ipcMain, dialog, safeStorage } from 'electron';
import { IPC_CHANNELS, SUPPORTED_EXTENSIONS } from '../shared/types';
import type { ProcessingResult, ProgressUpdate, ReviewApplyRequest } from '../shared/types';
import { scanDirectoryForAudioFiles } from './utils/fileScanner';
import { readAudioFile } from './services/audioReader';
import { BatchProcessor } from './services/batchProcessor';
import { Logger } from './services/logger';
import { SettingsManager, type SecretCodec } from './services/settingsManager';
import { PersistentCacheDatabase } from './services/persistentCache';
import { writeTagsAndRename, type WriteTagsInput } from './services/tagWriter';
import { verifyWrittenFile } from './services/metadataValidator';
import {
  fetchAlbumArt,
  fetchAlbumArtFromAudioDB,
  fetchAlbumArtFromDeezer,
  fetchAlbumArtFromUrl,
  searchCAAByNames,
  DeezerRateLimiter,
  AudioDBRateLimiter,
  type AlbumArtResult,
} from './services/albumArtFetcher';
import { evaluateArtworkCandidate, verifyEmbeddedArtwork } from './services/artworkValidator';
import { fetchLyrics } from './services/lyricsFetcher';
import { GeniusRateLimiter } from './services/geniusFetcher';
import { buildFallbackSearchCandidates, ItunesRateLimiter, searchItunes } from './services/itunesFetcher';

const REVIEW_LYRICS_CONFIDENCE = 0.74;
const REVIEW_ARTWORK_CONFIDENCE = 0.88;

function cleanLyricsSearchTitle(title: string): string {
  return title
    .replace(/\s*\([^)]*\bfrom\b[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*\bfrom\b[^\]]*\]/gi, '')
    .replace(/\s*\([^)]*remix[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*remix[^\]]*\]/gi, '')
    .replace(/^.+?\s+-\s+(?=.+)/, '')
    .replace(/\s+in the live lounge$/i, '')
    .trim();
}

function cleanLyricsSearchArtist(artist: string): string {
  return artist.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '').trim();
}

function expandedLyricsSearchArtist(artist: string): string {
  return artist
    .replace(/\s+(feat\.?|ft\.?|featuring)\s+/i, ' ')
    .replace(/[,&]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildLyricsSearchCandidates(
  artist: string,
  title: string,
  artistDisplay: string,
): Array<{ artist: string; title: string }> {
  const candidates = [
    { artist, title },
    { artist: cleanLyricsSearchArtist(artistDisplay), title },
    { artist: expandedLyricsSearchArtist(artistDisplay), title },
    { artist: cleanLyricsSearchArtist(artistDisplay), title: cleanLyricsSearchTitle(title) },
    { artist: expandedLyricsSearchArtist(artistDisplay), title: cleanLyricsSearchTitle(title) },
  ];
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (!candidate.artist || !candidate.title) return false;
    const key = `${candidate.artist.toLowerCase()}|${candidate.title.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

let mainWindow: BrowserWindow | null = null;
let currentBatchProcessor: BatchProcessor | null = null;
let logger: Logger | null = null;
let settingsManager: SettingsManager | null = null;

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 800,
    height: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
    title: 'Audio Pipeline',
  });

  // Load the renderer HTML file
  void mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Initialize logger
async function initializeLogger(): Promise<void> {
  logger = new Logger();
  await logger.initialize();
}

// Initialize settings manager
async function initializeSettings(): Promise<void> {
  settingsManager = new SettingsManager({ secretCodec: createSafeStorageCodec() });
  await settingsManager.initialize();
}

function createSafeStorageCodec(): SecretCodec | undefined {
  if (!safeStorage.isEncryptionAvailable()) {
    logger?.warn('Electron safeStorage encryption is not available; settings secrets remain plaintext');
    return undefined;
  }

  return {
    encrypt: (value: string): string =>
      `enc:v1:${safeStorage.encryptString(value).toString('base64')}`,
    decrypt: (value: string): string => {
      const encoded = value.startsWith('enc:v1:') ? value.slice('enc:v1:'.length) : value;
      return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
    },
  };
}

function getPersistentCacheStats(): {
  fingerprints: number;
  metadata: number;
  lyrics: number;
  totalEntries: number;
  sizeBytes: number;
  isPersistent: boolean;
} {
  const db = new PersistentCacheDatabase();
  try {
    db.initialize();
    return {
      ...db.getStats(),
      sizeBytes: db.getDatabaseSize(),
      isPersistent: true,
    };
  } finally {
    db.close();
  }
}

function clearPersistentCache(): void {
  const db = new PersistentCacheDatabase();
  try {
    db.initialize();
    db.clearAll();
  } finally {
    db.close();
  }
}

async function fetchReviewLyrics(
  artist: string,
  title: string,
  artistDisplay: string,
): Promise<{ lyrics: string | null; source: string | null; confidence: number | null }> {
  const settings = settingsManager?.get();
  if (!settings?.fetchLyrics) {
    return { lyrics: null, source: null, confidence: null };
  }

  let result = null;
  for (const candidate of buildLyricsSearchCandidates(artist, title, artistDisplay)) {
    result = await fetchLyrics(candidate.artist, candidate.title, {
        geniusAccessToken: settings.useGenius ? settings.geniusAccessToken : undefined,
        geniusRateLimiter: new GeniusRateLimiter(),
        skipGenius: !settings.useGenius,
      });
    if (result) break;
  }

  if (!result || (result.confidence ?? (result.validated ? 1 : 0)) < REVIEW_LYRICS_CONFIDENCE) {
    return { lyrics: null, source: null, confidence: result?.confidence ?? null };
  }

  return {
    lyrics: result.lyrics,
    source: result.source,
    confidence: result.confidence ?? null,
  };
}

async function fetchReviewArtwork(
  metadata: NonNullable<ReviewApplyRequest['reviewItem']['proposedMetadata']>,
  artistDisplay: string,
  metadataSource: string | undefined,
): Promise<{ artwork: AlbumArtResult | null; source: string | null; confidence: number | null; notes: string[] }> {
  const context = {
    artist: metadata.artist,
    artistDisplay,
    title: metadata.title,
    album: metadata.album,
    metadataSource,
  };
  const deezerLimiter = new DeezerRateLimiter();
  const audioDbLimiter = new AudioDBRateLimiter();
  const itunesLimiter = new ItunesRateLimiter();
  const candidates: Array<{ source: Parameters<typeof evaluateArtworkCandidate>[0]['source']; artwork: AlbumArtResult | null }> = [];

  if (metadata.releaseId) {
    candidates.push({ source: 'caa-direct', artwork: await fetchAlbumArt(metadata.releaseId) });
  }

  candidates.push({
    source: 'deezer',
    artwork: await fetchAlbumArtFromDeezer(
      metadata.artist,
      metadata.title,
      metadata.album ?? null,
      deezerLimiter,
    ),
  });

  if (metadata.album) {
    candidates.push({
      source: 'audiodb',
      artwork: await fetchAlbumArtFromAudioDB(metadata.artist, metadata.album, audioDbLimiter),
    });
  }

  if (!metadata.releaseId && metadata.album) {
    const releaseId = await searchCAAByNames(metadata.artist, metadata.album);
    if (releaseId) {
      candidates.push({ source: 'caa-search', artwork: await fetchAlbumArt(releaseId) });
    }
  }

  for (const candidate of buildFallbackSearchCandidates({
    title: metadata.title,
    artist: metadata.artist,
  })) {
    const itunesResult = await searchItunes(candidate, itunesLimiter);
    if (itunesResult?.artworkUrl) {
      candidates.push({
        source: 'itunes-artwork',
        artwork: await fetchAlbumArtFromUrl(itunesResult.artworkUrl),
      });
      break;
    }
  }

  let best: ReturnType<typeof evaluateArtworkCandidate> | null = null;
  for (const candidate of candidates) {
    if (!candidate.artwork) continue;
    const assessment = evaluateArtworkCandidate(
      { source: candidate.source, artwork: candidate.artwork },
      context,
    );
    if (assessment.accepted && (!best || assessment.score > best.score)) {
      best = assessment;
    }
  }

  if (!best || best.confidence < REVIEW_ARTWORK_CONFIDENCE) {
    return {
      artwork: null,
      source: null,
      confidence: best?.confidence ?? null,
      notes: best ? [...best.reasons, ...best.issues] : ['No review artwork source passed validation.'],
    };
  }

  return {
    artwork: best.candidate.artwork,
    source: best.candidate.source,
    confidence: best.confidence,
    notes: [...best.reasons, ...best.issues],
  };
}

async function applyReviewDecision(request: ReviewApplyRequest): Promise<ProcessingResult> {
  let originalMetadata: ProcessingResult['originalMetadata'] = null;
  try {
    originalMetadata = await readAudioFile(request.originalPath);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      originalPath: request.originalPath,
      newPath: null,
      status: 'error',
      error: `Review decision failed: ${message}`,
      failedStep: 'reading',
      originalMetadata: null,
      correctedMetadata: null,
      reviewItems: [request.reviewItem],
    };
  }

  const metadata = request.reviewItem.proposedMetadata;

  if (request.action === 'skip' || !metadata) {
    return {
      originalPath: request.originalPath,
      newPath: null,
      status: 'skipped',
      error: 'Skipped by user during review',
      originalMetadata,
      correctedMetadata: null,
      reviewItems: null,
    };
  }

  const artistDisplay =
    request.reviewItem.proposedArtistDisplay ??
    (metadata.featuredArtists.length > 0
      ? `${metadata.artist} feat. ${metadata.featuredArtists.join(', ')}`
      : metadata.artist);
  const lyricsResult = await fetchReviewLyrics(metadata.artist, metadata.title, artistDisplay);

  const writeInput: WriteTagsInput = {
    title: metadata.title,
    artist: artistDisplay,
    album: metadata.album ?? undefined,
    year: metadata.year ?? undefined,
    genre: metadata.genres.length > 0 ? metadata.genres : undefined,
    albumArtist: metadata.artist,
    lyrics: lyricsResult.lyrics ?? undefined,
  };
  let reviewArtworkSource: string | null = null;
  let reviewArtworkScore: number | null = null;
  let reviewArtworkNotes: string[] = [];

  if (request.action === 'apply_proposed') {
    const proposedArtwork = request.reviewItem.artworkOptions?.find((option) => option.id === 'proposed');
    if (proposedArtwork?.dataBase64) {
      writeInput.albumArt = {
        data: Buffer.from(proposedArtwork.dataBase64, 'base64'),
        mimeType: proposedArtwork.mimeType,
      };
      reviewArtworkSource = proposedArtwork.source;
      reviewArtworkScore = proposedArtwork.confidence;
    } else {
      const artworkResult = await fetchReviewArtwork(
        metadata,
        artistDisplay,
        request.reviewItem.metadataSource,
      );
      if (artworkResult.artwork) {
        writeInput.albumArt = artworkResult.artwork;
        reviewArtworkSource = artworkResult.source;
        reviewArtworkScore = artworkResult.confidence;
      }
      reviewArtworkNotes = artworkResult.notes;
    }
  }

  const writeResult = writeTagsAndRename(
    request.originalPath,
    writeInput,
    {
      overwriteAll: true,
      backupBeforeWrite: true,
    },
    {
      outputDir: settingsManager?.get().outputFolder ?? null,
    },
  );

  if (!writeResult.success) {
    return {
      originalPath: request.originalPath,
      newPath: null,
      status: 'error',
      error: writeResult.error,
      failedStep: 'writing_tags',
      originalMetadata,
      correctedMetadata: null,
      reviewItems: null,
    };
  }

  const targetPath = writeResult.newPath ?? request.originalPath;
  const verification = await verifyWrittenFile(targetPath, {
    title: metadata.title,
    artist: artistDisplay,
    album: metadata.album ?? undefined,
    year: metadata.year ?? undefined,
    albumArtist: metadata.artist,
    lyrics: lyricsResult.lyrics ?? undefined,
  });

  if (!verification.passed) {
    return {
      originalPath: request.originalPath,
      newPath: writeResult.newPath,
      status: 'error',
      error: `Post-review write verification failed: ${verification.mismatches.join('; ')}`,
      failedStep: 'writing_tags',
      originalMetadata,
      correctedMetadata: verification.actualMetadata,
      reviewItems: null,
    };
  }

  if (writeInput.albumArt) {
    const artworkVerification = await verifyEmbeddedArtwork(targetPath);
    if (!artworkVerification.passed) {
      return {
        originalPath: request.originalPath,
        newPath: writeResult.newPath,
        status: 'error',
        error: `Review artwork verification failed: ${artworkVerification.mismatches.join('; ')}`,
        failedStep: 'writing_tags',
        originalMetadata,
        correctedMetadata: verification.actualMetadata,
        reviewItems: null,
      };
    }
  }

  return {
    originalPath: request.originalPath,
    newPath: writeResult.newPath,
    status: 'completed',
    error: null,
    originalMetadata,
    correctedMetadata: verification.actualMetadata,
    metadataSource: request.reviewItem.metadataSource ?? null,
    accuracyScore: request.reviewItem.confidence,
    artworkSource: reviewArtworkSource,
    artworkScore: reviewArtworkScore,
    lyricsSource: lyricsResult.source,
    lyricsScore: lyricsResult.confidence,
    reviewItems: null,
    validationNotes: [
      ...(request.reviewItem.notes ?? []),
      ...reviewArtworkNotes,
      lyricsResult.lyrics
        ? `Lyrics written from ${lyricsResult.source ?? 'lyrics source'}.`
        : 'Lyrics were left unchanged because no lyrics source passed validation.',
      writeResult.backupPath ? `Backup created: ${writeResult.backupPath}` : 'Backup was requested before review write.',
    ],
  };
}

// ─── IPC Handlers ──────────────────────────────────────────────────────────

// File selection: opens native file picker for audio files (multi-select)
ipcMain.handle(IPC_CHANNELS.SELECT_FILES, async () => {
  if (!mainWindow) return [];

  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: 'Audio Files',
        extensions: SUPPORTED_EXTENSIONS.map((ext) => ext.slice(1)), // Remove dot prefix
      },
    ],
  });

  return result.canceled ? [] : result.filePaths;
});

// Folder selection: opens folder picker and scans for audio files recursively
ipcMain.handle(IPC_CHANNELS.SELECT_FOLDER, async () => {
  if (!mainWindow) return [];

  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return [];
  }

  return scanDirectoryForAudioFiles(result.filePaths[0]);
});

// Get metadata for a single audio file (for display in file list)
ipcMain.handle(IPC_CHANNELS.GET_FILE_METADATA, async (_event, filePath: string) => {
  try {
    const metadata = await readAudioFile(filePath);
    return {
      title: metadata.title,
      artist: metadata.artist,
      fileSize: metadata.fileSize,
    };
  } catch {
    return null;
  }
});

// Start batch processing
ipcMain.handle(IPC_CHANNELS.START_PROCESSING, async (_event, filePaths: string[]) => {
  if (!mainWindow) return;
  if (currentBatchProcessor?.isRunning()) return;

  // Get current settings for batch processor
  const currentSettings = settingsManager?.get();

  currentBatchProcessor = new BatchProcessor({
    logger: logger ?? undefined,
    concurrency: currentSettings?.concurrency,
    acoustIdApiKey: currentSettings?.acoustIdApiKey,
    settings: currentSettings,
    onProgress: (update: ProgressUpdate): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.PROGRESS_UPDATE, update);
      }
    },
    onFileComplete: (result: ProcessingResult): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.FILE_COMPLETE, result);
      }
    },
  });

  try {
    const results = await currentBatchProcessor.process(filePaths);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.PROCESSING_COMPLETE, results);
    }
  } catch (error) {
    if (logger) {
      logger.logError(error);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.PROCESSING_COMPLETE, []);
    }
  } finally {
    // Close persistent cache database to release SQLite resources
    currentBatchProcessor?.close();
    currentBatchProcessor = null;
  }
});

// Cancel processing
ipcMain.handle(IPC_CHANNELS.CANCEL_PROCESSING, () => {
  if (currentBatchProcessor?.isRunning()) {
    currentBatchProcessor.cancel();
  }
});

// Get error log entries from the Logger
ipcMain.handle(IPC_CHANNELS.GET_ERRORS, (_event, limit?: number) => {
  if (!logger) return [];
  return logger.getErrors(limit);
});

// Export error log to a user-selected file
ipcMain.handle(IPC_CHANNELS.EXPORT_ERROR_LOG, async () => {
  if (!mainWindow || !logger) return null;

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Error Log',
    defaultPath: 'audio-pipeline-errors.log',
    filters: [
      { name: 'Log Files', extensions: ['log', 'txt'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });

  if (result.canceled || !result.filePath) {
    return null;
  }

  const success = await logger.exportLog(result.filePath);
  return success ? result.filePath : null;
});

// Get application settings
ipcMain.handle(IPC_CHANNELS.GET_SETTINGS, () => {
  if (!settingsManager) return null;
  return settingsManager.get();
});

// Save application settings (partial update)
ipcMain.handle(
  IPC_CHANNELS.SAVE_SETTINGS,
  async (_event, updates: Partial<import('../shared/types').AppSettings>) => {
    if (!settingsManager) return null;
    return settingsManager.save(updates);
  },
);

// Select output folder via native folder picker
ipcMain.handle(IPC_CHANNELS.SELECT_OUTPUT_FOLDER, async () => {
  if (!mainWindow) return null;

  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Select Output Folder',
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return result.filePaths[0];
});

// Get cache statistics
ipcMain.handle(IPC_CHANNELS.GET_CACHE_STATS, () => {
  if (!currentBatchProcessor) {
    if (settingsManager?.get().usePersistentCache) {
      return getPersistentCacheStats();
    }

    return {
      fingerprints: 0,
      metadata: 0,
      lyrics: 0,
      totalEntries: 0,
      sizeBytes: 0,
      isPersistent: false,
    };
  }
  return currentBatchProcessor.getCacheStats();
});

// Clear all caches
ipcMain.handle(IPC_CHANNELS.CLEAR_CACHE, () => {
  if (currentBatchProcessor) {
    currentBatchProcessor.clearCache();
  } else if (settingsManager?.get().usePersistentCache) {
    clearPersistentCache();
  }
  logger?.info('Cache cleared via user request');
});

ipcMain.handle(
  IPC_CHANNELS.APPLY_REVIEW_DECISION,
  async (_event, request: ReviewApplyRequest) => applyReviewDecision(request),
);

// ─── App Lifecycle ──────────────────────────────────────────────────────────

void app.whenReady().then(async () => {
  await initializeLogger();
  await initializeSettings();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  // Close persistent cache database if open
  if (currentBatchProcessor) {
    currentBatchProcessor.close();
  }
});
