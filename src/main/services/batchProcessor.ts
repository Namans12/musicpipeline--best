/**
 * Batch Processing Service with Concurrency Control
 *
 * Processes large audio libraries efficiently with configurable concurrency.
 * Orchestrates the full pipeline: fingerprint -> metadata -> lyrics -> write tags -> rename.
 * Respects API rate limits (AcoustID: 3/sec, MusicBrainz: 1/sec) using a shared
 * queue system to ensure limits are never exceeded even under concurrency.
 *
 * Key design decisions:
 * - Token bucket rate limiting for shared API access across concurrent workers
 * - Configurable concurrency (1-10, default: 5)
 * - Graceful cancellation (finishes current file, then stops)
 * - Per-file error isolation (one failure doesn't stop the batch)
 * - Progress callbacks for UI integration
 * - Memory-efficient: processes files as a stream, not all at once
 */

import * as path from 'path';
import * as fs from 'fs';
import {
  ProcessingResult,
  ProgressUpdate,
  FingerprintResult,
  AppSettings,
  DEFAULT_SETTINGS,
  MusicBrainzMetadata,
  ReviewItem,
  ReviewArtworkOption,
} from '../../shared/types';
import { readAudioFile } from './audioReader';
import {
  fingerprintFile,
  FingerprintCache,
  RateLimiter,
  FingerprinterOptions,
} from './fingerprinter';
import {
  fetchBestMetadata,
  MetadataCache,
  MusicBrainzRateLimiter,
  MetadataFetcherOptions,
} from './metadataFetcher';
import { fetchLyrics, LyricsCache, LyricsFetcherOptions } from './lyricsFetcher';
import { writeTagsAndRename, WriteTagsInput, WriteTagsOptions, RenameOptions } from './tagWriter';
import { Logger } from './logger';
import { wrapError } from './errors';
import {
  fetchAlbumArt,
  fetchAlbumArtFromUrl,
  fetchAlbumArtFromDeezer,
  fetchAlbumArtFromAudioDB,
  searchCAAByNames,
  FifoRateLimiter,
  AlbumArtResult,
} from './albumArtFetcher';
import {
  searchItunes,
  extractSearchTerms,
  ItunesRateLimiter,
  buildFallbackSearchCandidates,
} from './itunesFetcher';
import {
  searchSpotify,
  SpotifyRateLimiter,
  SpotifyTokenManager,
  SpotifySearchTerms,
} from './spotifyFetcher';
import { searchDeezerMetadata } from './deezerFetcher';
import { searchYouTubeMusicMetadata } from './youtubeMusicFetcher';
import { GeniusRateLimiter } from './geniusFetcher';
import {
  PersistentCacheDatabase,
  PersistentFingerprintCache,
  PersistentMetadataCache,
  PersistentLyricsCache,
} from './persistentCache';
import {
  CandidateAssessment,
  MetadataCandidate,
  evaluateMetadataCandidate,
  verifyWrittenFile,
} from './metadataValidator';
import {
  ArtworkAssessment,
  ArtworkSource,
  assessExistingEmbeddedArtwork,
  evaluateArtworkCandidate,
  verifyEmbeddedArtwork,
} from './artworkValidator';

// ─── Interfaces ──────────────────────────────────────────────────────────────

/** Options for the batch processor */
export interface BatchProcessorOptions {
  /** Number of files to process concurrently (1-10, default: 5) */
  concurrency?: number;
  /** AcoustID API key (required for fingerprinting) */
  acoustIdApiKey?: string;
  /** Path to fpcalc binary */
  fpcalcPath?: string;
  /** Application settings */
  settings?: AppSettings;
  /** Logger instance for structured logging */
  logger?: Logger;
  /** Callback for progress updates */
  onProgress?: (update: ProgressUpdate) => void;
  /** Callback for individual file completion */
  onFileComplete?: (result: ProcessingResult) => void;
  /** Options for fingerprinter service (for testing) */
  fingerprinterOptions?: FingerprinterOptions;
  /** Options for metadata fetcher service (for testing) */
  metadataFetcherOptions?: MetadataFetcherOptions;
  /** Options for lyrics fetcher service (for testing) */
  lyricsFetcherOptions?: LyricsFetcherOptions;
  /** Options for tag writer */
  writeTagsOptions?: WriteTagsOptions;
  /** Options for file renaming */
  renameOptions?: RenameOptions;
}

/** Internal state for tracking batch progress */
interface BatchState {
  totalFiles: number;
  processedFiles: number;
  successCount: number;
  errorCount: number;
  skippedCount: number;
  reviewCount: number;
  currentFiles: Set<string>;
  startTime: number;
  cancelled: boolean;
}

const AUTO_METADATA_CONFIDENCE = 0.4;
const AUTO_LYRICS_CONFIDENCE = 0.4;
const AUTO_ARTWORK_CONFIDENCE = 0.4;
const ARTWORK_AUTO_GAP = 0.04;
const EXCELLENT_ARTWORK_CONFIDENCE = 0.8;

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
  displayArtist: string,
): Array<{ artist: string; title: string }> {
  const candidates = [
    { artist, title },
    { artist: cleanLyricsSearchArtist(displayArtist), title },
    { artist: expandedLyricsSearchArtist(displayArtist), title },
    { artist: cleanLyricsSearchArtist(displayArtist), title: cleanLyricsSearchTitle(title) },
    { artist: expandedLyricsSearchArtist(displayArtist), title: cleanLyricsSearchTitle(title) },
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

// ─── Token Bucket Rate Limiter ───────────────────────────────────────────────

/**
 * Token bucket rate limiter for controlling API request rates.
 * Supports concurrent consumers waiting for tokens.
 * Each consumer calls `acquire()` which resolves when a token is available.
 */
export class TokenBucketRateLimiter {
  private tokens: number;
  private readonly maxTokens: number;
  private readonly refillIntervalMs: number;
  private lastRefillTime: number;
  private waitQueue: Array<() => void> = [];
  private refillTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * @param maxTokensPerSecond - Maximum requests per second
   * @param burstSize - Maximum burst size (tokens available at once). Defaults to 1.
   */
  constructor(maxTokensPerSecond: number, burstSize: number = 1) {
    this.maxTokens = burstSize;
    this.tokens = burstSize;
    this.refillIntervalMs = 1000 / maxTokensPerSecond;
    this.lastRefillTime = Date.now();
  }

  /**
   * Attempts to refill tokens based on elapsed time.
   */
  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefillTime;
    const tokensToAdd = Math.floor(elapsed / this.refillIntervalMs);

    if (tokensToAdd > 0) {
      this.tokens = Math.min(this.maxTokens, this.tokens + tokensToAdd);
      this.lastRefillTime = now;
    }
  }

  /**
   * Acquires a token, waiting if necessary.
   * Returns a promise that resolves when a token is consumed.
   */
  async acquire(): Promise<void> {
    this.refill();

    if (this.tokens > 0) {
      this.tokens--;
      return;
    }

    // No tokens available - wait for one
    return new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);

      // Set up a timer to check for token availability
      if (!this.refillTimer) {
        this.refillTimer = setInterval(() => {
          this.refill();
          while (this.tokens > 0 && this.waitQueue.length > 0) {
            this.tokens--;
            const next = this.waitQueue.shift()!;
            next();
          }
          if (this.waitQueue.length === 0 && this.refillTimer) {
            clearInterval(this.refillTimer);
            this.refillTimer = null;
          }
        }, Math.ceil(this.refillIntervalMs));
      }
    });
  }

  /**
   * Returns the number of waiters in the queue.
   */
  get pendingCount(): number {
    return this.waitQueue.length;
  }

  /**
   * Returns the current number of available tokens.
   */
  get availableTokens(): number {
    this.refill();
    return this.tokens;
  }

  /**
   * Stops the refill timer and rejects all pending waiters.
   */
  destroy(): void {
    if (this.refillTimer) {
      clearInterval(this.refillTimer);
      this.refillTimer = null;
    }
    // Resolve all pending waiters so they can exit
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift()!;
      next();
    }
  }
}

// ─── Batch Processor ─────────────────────────────────────────────────────────

/**
 * Processes audio files in batch with configurable concurrency.
 *
 * Orchestrates the full pipeline for each file:
 * 1. Read existing metadata
 * 2. Generate fingerprint via fpcalc + query AcoustID
 * 3. Fetch metadata from MusicBrainz
 * 4. Fetch lyrics (if enabled in settings)
 * 5. Write corrected tags + rename file
 *
 * Concurrent file processing uses shared rate limiters to ensure
 * API limits are never exceeded.
 */
export class BatchProcessor {
  private readonly concurrency: number;
  private readonly settings: AppSettings;
  private readonly logger: Logger | null;
  private readonly onProgress: ((update: ProgressUpdate) => void) | null;
  private readonly onFileComplete: ((result: ProcessingResult) => void) | null;

  // Persistent cache database (null if using in-memory caches)
  private readonly persistentDb: PersistentCacheDatabase | null;

  // Shared caches across all concurrent workers
  private readonly fingerprintCache: FingerprintCache | PersistentFingerprintCache;
  private readonly metadataCache: MetadataCache | PersistentMetadataCache;
  private readonly lyricsCache: LyricsCache | PersistentLyricsCache;

  // Shared rate limiters for API access
  private readonly acoustIdRateLimiter: RateLimiter;
  private readonly musicBrainzRateLimiter: MusicBrainzRateLimiter;
  /** Separate MB limiter for CAA two-step art lookups so art searches
   *  don’t compete with ongoing metadata fetches in Step 3. */
  private readonly musicBrainzArtLimiter: MusicBrainzRateLimiter;
  private readonly itunesRateLimiter: ItunesRateLimiter;
  private readonly spotifyRateLimiter: SpotifyRateLimiter;
  private readonly deezerArtLimiter: FifoRateLimiter;
  private readonly audioDbArtLimiter: FifoRateLimiter;
  private readonly youtubeMusicRateLimiter: FifoRateLimiter;
  /** In-memory deduplication cache — prevents concurrent workers from
   *  independently fetching art for the same album. Keyed by
   *  `${artist.toLowerCase()}:${album.toLowerCase()}`. */
  private readonly albumArtCache = new Map<string, Promise<ArtworkAssessment | null>>();
  // Shared Spotify token manager (handles refresh automatically)
  private readonly spotifyTokenManager: SpotifyTokenManager | null;
  // Shared Genius rate limiter for lyrics fetching
  private readonly geniusRateLimiter: GeniusRateLimiter;

  // Service options
  private readonly fingerprinterOptions: FingerprinterOptions;
  private readonly metadataFetcherOptions: MetadataFetcherOptions;
  private readonly lyricsFetcherOptions: LyricsFetcherOptions;
  private readonly writeTagsOptions: WriteTagsOptions;
  private readonly renameOptions: RenameOptions;

  // Batch state
  private state: BatchState | null = null;

  constructor(options: BatchProcessorOptions = {}) {
    // Validate and clamp concurrency
    const rawConcurrency = options.concurrency ?? DEFAULT_SETTINGS.concurrency;
    this.concurrency = Math.max(1, Math.min(10, rawConcurrency));

    this.settings = options.settings ?? { ...DEFAULT_SETTINGS };
    this.logger = options.logger ?? null;
    this.onProgress = options.onProgress ?? null;
    this.onFileComplete = options.onFileComplete ?? null;

    // Initialize caches (persistent or in-memory based on settings)
    if (this.settings.usePersistentCache) {
      this.persistentDb = new PersistentCacheDatabase();
      this.persistentDb.initialize();
      this.fingerprintCache = new PersistentFingerprintCache(this.persistentDb);
      this.metadataCache = new PersistentMetadataCache(this.persistentDb);
      this.lyricsCache = new PersistentLyricsCache(this.persistentDb);
      this.logger?.info('Initialized persistent cache (SQLite)');
    } else {
      this.persistentDb = null;
      this.fingerprintCache = new FingerprintCache();
      this.metadataCache = new MetadataCache();
      this.lyricsCache = new LyricsCache();
      this.logger?.info('Initialized in-memory caches');
    }

    // Initialize shared rate limiters
    // AcoustID: 3 requests/second -> ~334ms between requests
    this.acoustIdRateLimiter = new RateLimiter(334);
    // MusicBrainz (metadata): 1 request/second -> 1100ms
    this.musicBrainzRateLimiter = new MusicBrainzRateLimiter(1100);
    // MusicBrainz (art lookups): separate limiter so it doesn't delay metadata
    this.musicBrainzArtLimiter = new MusicBrainzRateLimiter(1100);
    // iTunes Search: ~40 requests/minute -> 1500ms between requests
    this.itunesRateLimiter = new ItunesRateLimiter(1500);
    // Spotify: ~3 requests/second -> 334ms between requests
    this.spotifyRateLimiter = new SpotifyRateLimiter(334);
    // Deezer album art: conservative ~3 req/sec -> 300ms between requests
    this.deezerArtLimiter = new FifoRateLimiter(300);
    // AudioDB album art: conservative ~2 req/sec -> 500ms between requests
    this.audioDbArtLimiter = new FifoRateLimiter(500);
    // YouTube Music search fallback: conservative 2 req/sec
    this.youtubeMusicRateLimiter = new FifoRateLimiter(500);
    // Genius: ~30 requests/minute -> 2000ms between requests
    this.geniusRateLimiter = new GeniusRateLimiter(2000);
    // Only create the token manager when credentials are configured
    if (
      this.settings.useSpotify &&
      this.settings.spotifyClientId &&
      this.settings.spotifyClientSecret
    ) {
      this.spotifyTokenManager = new SpotifyTokenManager(
        this.settings.spotifyClientId,
        this.settings.spotifyClientSecret,
      );
    } else {
      this.spotifyTokenManager = null;
    }

    // Service options
    this.fingerprinterOptions = options.fingerprinterOptions ?? {
      apiKey: options.acoustIdApiKey ?? '',
      fpcalcPath: options.fpcalcPath,
    };
    this.metadataFetcherOptions = options.metadataFetcherOptions ?? {};
    // Build lyrics fetcher options — thread Genius credentials from settings
    const baseLyricsOptions = options.lyricsFetcherOptions ?? {};
    this.lyricsFetcherOptions = {
      ...baseLyricsOptions,
      geniusRateLimiter: baseLyricsOptions.geniusRateLimiter ?? this.geniusRateLimiter,
      geniusAccessToken:
        baseLyricsOptions.geniusAccessToken ??
        (this.settings.useGenius ? this.settings.geniusAccessToken : undefined),
      skipGenius: baseLyricsOptions.skipGenius ?? !this.settings.useGenius,
    };
    this.writeTagsOptions = options.writeTagsOptions ?? {
      overwriteAll: true,
      backupBeforeWrite: true,
    };
    this.renameOptions = options.renameOptions ?? {
      outputDir: this.settings.outputFolder,
    };
  }

  /**
   * Returns the configured concurrency level.
   */
  getConcurrency(): number {
    return this.concurrency;
  }

  /**
   * Returns the current batch state, or null if not processing.
   */
  getState(): BatchState | null {
    return this.state ? { ...this.state, currentFiles: new Set(this.state.currentFiles) } : null;
  }

  /**
   * Returns whether the processor is currently running.
   */
  isRunning(): boolean {
    return this.state !== null && !this.state.cancelled;
  }

  /**
   * Some fpcalc failures indicate source decode issues rather than infrastructure
   * issues. In these cases we can still continue with filename/tag-based fallbacks.
   */
  private isRecoverableFingerprintError(error: unknown): boolean {
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return (
      // Decode/source errors
      message.includes('invalid data found when processing input') ||
      message.includes('error reading from the audio source') ||
      message.includes('empty fingerprint') ||
      message.includes('could not find any audio stream') ||
      message.includes('stream not found') ||
      // AcoustID API errors (missing/invalid key, rate limits, etc.)
      message.includes('acoustid api error') ||
      message.includes('missing required parameter') ||
      message.includes('invalid api key') ||
      // Network errors
      message.includes('network error') ||
      message.includes('timeout') ||
      message.includes('econnrefused') ||
      message.includes('enotfound')
    );
  }

  /**
   * Cancels the current batch processing.
   * Files currently being processed will finish, but no new files will start.
   */
  cancel(): void {
    if (this.state) {
      this.state.cancelled = true;
      this.logger?.info('Batch processing cancelled by user');
    }
  }

  /**
   * Returns a progress update snapshot.
   */
  private createProgressUpdate(currentFile: string | null): ProgressUpdate {
    if (!this.state) {
      return {
        totalFiles: 0,
        processedFiles: 0,
        successCount: 0,
        errorCount: 0,
        skippedCount: 0,
        reviewCount: 0,
        currentFile: null,
        estimatedTimeRemaining: null,
      };
    }

    const {
      totalFiles,
      processedFiles,
      successCount,
      errorCount,
      skippedCount,
      reviewCount,
      startTime,
    } = this.state;

    // Calculate ETA
    let estimatedTimeRemaining: number | null = null;
    if (processedFiles > 0) {
      const elapsedMs = Date.now() - startTime;
      const avgTimePerFile = elapsedMs / processedFiles;
      const remainingFiles = totalFiles - processedFiles;
      estimatedTimeRemaining = Math.round((remainingFiles * avgTimePerFile) / 1000);
    }

    return {
      totalFiles,
      processedFiles,
      successCount,
      errorCount,
      skippedCount,
      reviewCount,
      currentFile,
      estimatedTimeRemaining,
    };
  }

  /**
   * Emits a progress update via the callback.
   */
  private emitProgress(currentFile: string | null): void {
    if (this.onProgress) {
      this.onProgress(this.createProgressUpdate(currentFile));
    }
  }

  private isAutoMetadataMatch(
    candidate: MetadataCandidate,
    assessment: CandidateAssessment | null,
  ): boolean {
    return Boolean(
      candidate && assessment?.accepted && assessment.confidence >= AUTO_METADATA_CONFIDENCE,
    );
  }

  private resolveAlbumArtist(
    metadata: MusicBrainzMetadata,
    originalMetadata: ProcessingResult['originalMetadata'],
  ): string {
    const providerAlbumArtist = metadata.albumArtist?.trim();
    if (providerAlbumArtist) {
      return providerAlbumArtist;
    }

    const originalAlbumArtist = originalMetadata?.albumArtist?.trim();
    const originalAlbum = originalMetadata?.album?.trim().toLowerCase();
    const resolvedAlbum = metadata.album?.trim().toLowerCase();
    if (originalAlbumArtist && originalAlbum && resolvedAlbum && originalAlbum === resolvedAlbum) {
      return originalAlbumArtist;
    }

    return metadata.artist;
  }

  private buildMetadataReviewItem(
    filePath: string,
    candidate: MetadataCandidate,
    assessment: CandidateAssessment | null,
    artistDisplay: string,
    message: string,
  ): ReviewItem {
    return {
      id: `${Buffer.from(filePath).toString('base64url')}:metadata`,
      type: 'metadata_uncertain',
      message,
      confidence: assessment?.confidence ?? 0,
      proposedMetadata: candidate.metadata,
      proposedArtistDisplay: artistDisplay,
      metadataSource: candidate.source,
      notes: assessment ? [...assessment.reasons, ...assessment.issues] : [],
    };
  }

  private buildCorrectedMetadata(
    filePath: string,
    metadata: MusicBrainzMetadata,
    artistDisplay: string,
    albumArtist: string,
    lyrics: string | null,
    originalMetadata: ProcessingResult['originalMetadata'],
  ): NonNullable<ProcessingResult['correctedMetadata']> {
    return {
      filePath,
      format: originalMetadata?.format ?? 'mp3',
      fileSize: originalMetadata?.fileSize ?? 0,
      duration: originalMetadata?.duration ?? 0,
      title: metadata.title,
      artist: artistDisplay,
      album: metadata.album,
      year: metadata.year,
      genre: metadata.genres.length > 0 ? metadata.genres : null,
      trackNumber: originalMetadata?.trackNumber ?? null,
      discNumber: originalMetadata?.discNumber ?? null,
      albumArtist,
      lyrics,
    };
  }

  private buildArtworkReviewOption(
    id: 'existing' | 'proposed',
    assessment: ArtworkAssessment,
  ): ReviewArtworkOption {
    return {
      id,
      source: assessment.candidate.source,
      confidence: assessment.confidence,
      width: assessment.width,
      height: assessment.height,
      mimeType: assessment.candidate.artwork.mimeType,
      dataBase64: assessment.candidate.artwork.data.toString('base64'),
      notes: [...assessment.reasons, ...assessment.issues],
    };
  }

  /**
   * Processes a batch of audio files with concurrency control.
   *
   * @param filePaths - Array of absolute paths to audio files
   * @returns Array of ProcessingResult, one per file
   */
  async process(filePaths: string[]): Promise<ProcessingResult[]> {
    if (filePaths.length === 0) {
      return [];
    }

    // Initialize batch state
    this.state = {
      totalFiles: filePaths.length,
      processedFiles: 0,
      successCount: 0,
      errorCount: 0,
      skippedCount: 0,
      reviewCount: 0,
      currentFiles: new Set(),
      startTime: Date.now(),
      cancelled: false,
    };

    this.logger?.info(
      `Starting batch processing: ${filePaths.length} files, concurrency: ${this.concurrency}`,
    );

    // Emit initial progress
    this.emitProgress(null);

    const results: ProcessingResult[] = [];
    const resultMap = new Map<number, ProcessingResult>();

    // Process files with concurrency limit
    let fileIndex = 0;
    const processNext = async (): Promise<void> => {
      while (fileIndex < filePaths.length) {
        // Check for cancellation
        if (this.state!.cancelled) {
          break;
        }

        const currentIndex = fileIndex++;
        const filePath = filePaths[currentIndex];

        // Track current file
        this.state!.currentFiles.add(filePath);
        this.emitProgress(path.basename(filePath));

        try {
          const result = await this.processFile(filePath);
          resultMap.set(currentIndex, result);

          // Update counters
          this.state!.processedFiles++;
          if (result.status === 'completed') {
            this.state!.successCount++;
          } else if (result.status === 'error') {
            this.state!.errorCount++;
          } else if (result.status === 'skipped') {
            this.state!.skippedCount++;
          } else if (result.status === 'needs_review') {
            this.state!.reviewCount++;
          }

          // Emit callbacks
          this.onFileComplete?.(result);
          this.emitProgress(
            this.state!.currentFiles.size > 0
              ? path.basename([...this.state!.currentFiles][0])
              : null,
          );
        } catch (error: unknown) {
          // Should not happen (processFile catches all errors), but just in case
          const message = error instanceof Error ? error.message : String(error);
          const result: ProcessingResult = {
            originalPath: filePath,
            newPath: null,
            status: 'error',
            error: message,
            originalMetadata: null,
            correctedMetadata: null,
            reviewItems: null,
          };
          resultMap.set(currentIndex, result);
          this.state!.processedFiles++;
          this.state!.errorCount++;
          this.onFileComplete?.(result);
        } finally {
          this.state!.currentFiles.delete(filePath);
        }
      }
    };

    // Launch concurrent workers
    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(this.concurrency, filePaths.length); i++) {
      workers.push(processNext());
    }

    // Wait for all workers to complete
    await Promise.all(workers);

    // Build results array in original order
    for (let i = 0; i < filePaths.length; i++) {
      if (resultMap.has(i)) {
        results.push(resultMap.get(i)!);
      } else {
        // File was not processed (cancelled)
        results.push({
          originalPath: filePaths[i],
          newPath: null,
          status: 'skipped',
          error: 'Processing cancelled',
          originalMetadata: null,
          correctedMetadata: null,
          reviewItems: null,
        });
        this.state.skippedCount++;
      }
    }

    // Log summary
    const elapsed = Date.now() - this.state.startTime;
    this.logger?.info(
      `Batch processing complete: ${this.state.successCount} succeeded, ${this.state.errorCount} errors, ${this.state.skippedCount} skipped, ${this.state.reviewCount} need review in ${(elapsed / 1000).toFixed(1)}s`,
    );

    // Emit final progress
    this.emitProgress(null);

    // Clear state
    this.state = null;

    return results;
  }

  /**
   * Processes a single audio file through the full pipeline.
   *
   * Steps:
   * 1. Read existing metadata
   * 2. Fingerprint + AcoustID lookup
   * 3. MusicBrainz metadata fetch
   * 4. Lyrics fetch (if enabled)
   * 5. Write tags + rename
   *
   * @param filePath - Absolute path to the audio file
   * @returns ProcessingResult for the file
   */
  async processFile(filePath: string): Promise<ProcessingResult> {
    const result: ProcessingResult = {
      originalPath: filePath,
      newPath: null,
      status: 'pending',
      error: null,
      originalMetadata: null,
      correctedMetadata: null,
      metadataSource: null,
      accuracyScore: null,
      artworkSource: null,
      artworkScore: null,
      lyricsSource: null,
      lyricsScore: null,
      validationNotes: null,
      reviewItems: null,
    };

    try {
      // Step 1: Read existing metadata
      result.status = 'fingerprinting'; // status progression
      this.logger?.info(`Processing: ${path.basename(filePath)}`, {
        filePath,
        step: 'reading',
      });

      try {
        result.originalMetadata = await readAudioFile(filePath);
      } catch (error: unknown) {
        const wrapped = wrapError(error, 'FileReadError', {
          filePath,
          step: 'reading',
        });
        this.logger?.logError(wrapped);
        result.status = 'error';
        result.error = `Failed to read file: ${wrapped.message}`;
        result.failedStep = 'reading';
        return result;
      }

      // Step 2: Fingerprint and identify via AcoustID
      result.status = 'fingerprinting';
      this.logger?.info(`Fingerprinting: ${path.basename(filePath)}`, {
        filePath,
        step: 'fingerprinting',
      });

      let fingerprintResults: FingerprintResult[];
      try {
        fingerprintResults = await fingerprintFile(
          filePath,
          this.fingerprinterOptions,
          this.fingerprintCache,
          this.acoustIdRateLimiter,
        );
      } catch (error: unknown) {
        if (this.isRecoverableFingerprintError(error)) {
          const errMsg = error instanceof Error ? error.message : String(error);
          this.logger?.warn(
            `Fingerprinting failed for ${path.basename(filePath)}: ${errMsg}; continuing with metadata fallbacks`,
            {
              filePath,
              step: 'fingerprinting',
            },
          );
          fingerprintResults = [];
        } else {
          const wrapped = wrapError(error, 'FingerprintError', {
            filePath,
            step: 'fingerprinting',
          });
          this.logger?.logError(wrapped);
          result.status = 'error';
          result.error = `Fingerprinting failed: ${wrapped.message}`;
          result.failedStep = 'fingerprinting';
          return result;
        }
      }

      const hasFingerprintMatch =
        fingerprintResults.length > 0 && fingerprintResults[0].recordingIds.length > 0;

      // Step 3: Fetch metadata from MusicBrainz (when recording IDs are available)
      result.status = 'fetching_metadata';
      this.logger?.info(`Fetching metadata: ${path.basename(filePath)}`, {
        filePath,
        step: 'fetching_metadata',
      });

      let selectedCandidate: MetadataCandidate | null = null;
      let selectedAssessment: CandidateAssessment | null = null;
      let bestAcceptedAssessment: CandidateAssessment | null = null;
      let bestOverallAssessment: CandidateAssessment | null = null;

      const searchTerms = extractSearchTerms(result.originalMetadata, filePath);
      const fallbackCandidates = buildFallbackSearchCandidates(searchTerms);
      const filenameLower = path.basename(filePath).toLowerCase();
      const embeddedTitleLower = (result.originalMetadata?.title ?? '').toLowerCase();
      const isCoverIntentTrack =
        /\bcover\b/.test(filenameLower) ||
        /live\s+lounge/.test(filenameLower) ||
        /\bcover\b/.test(embeddedTitleLower) ||
        /live\s+lounge/.test(embeddedTitleLower);

      const validationEvidence = {
        filePath,
        searchTitle: searchTerms.title,
        searchArtist: searchTerms.artist ?? null,
        originalTitle: result.originalMetadata?.title ?? null,
        originalArtist: result.originalMetadata?.artist ?? null,
        originalAlbum: result.originalMetadata?.album ?? null,
        isCoverIntentTrack,
      };

      const hasExcellentCandidate = (): boolean =>
        Boolean(
          selectedAssessment?.accepted && selectedAssessment.confidence >= AUTO_METADATA_CONFIDENCE,
        );

      const considerCandidate = (candidate: MetadataCandidate): boolean => {
        const assessment = evaluateMetadataCandidate(candidate, validationEvidence);

        if (!bestOverallAssessment || assessment.score > bestOverallAssessment.score) {
          bestOverallAssessment = assessment;
        }

        if (assessment.accepted) {
          if (!bestAcceptedAssessment || assessment.score > bestAcceptedAssessment.score) {
            bestAcceptedAssessment = assessment;
          }
          if (!selectedAssessment || assessment.score > selectedAssessment.score) {
            selectedCandidate = candidate;
            selectedAssessment = assessment;
          }
        }

        this.logger?.info(
          `Candidate ${candidate.source}: ${assessment.score}/100 ${
            assessment.accepted ? 'accepted' : 'rejected'
          } for "${candidate.metadata.artist} - ${candidate.metadata.title}"`,
          {
            filePath,
            step: 'fetching_metadata',
          },
        );

        if (assessment.issues.length > 0) {
          this.logger?.warn(
            `Candidate ${candidate.source} rejected: ${assessment.issues.join('; ')}`,
            { filePath, step: 'fetching_metadata' },
          );
        }

        return assessment.accepted && assessment.confidence >= AUTO_METADATA_CONFIDENCE;
      };

      if (hasFingerprintMatch) {
        const bestMatch = fingerprintResults[0];
        try {
          const metadata = await fetchBestMetadata(
            bestMatch.recordingIds,
            this.metadataFetcherOptions,
            this.metadataCache,
            this.musicBrainzRateLimiter,
          );
          if (metadata) {
            considerCandidate({
              source: 'musicbrainz',
              metadata,
              fingerprintScore: bestMatch.score,
            });
          }
        } catch (error: unknown) {
          const wrapped = wrapError(error, 'APIError', {
            filePath,
            step: 'fetching_metadata',
          });
          this.logger?.logError(wrapped);
          result.status = 'error';
          result.error = `Metadata fetch failed: ${wrapped.message}`;
          result.failedStep = 'fetching_metadata';
          return result;
        }
      }

      // fallback — triggered when fingerprinting found no match
      //          OR when MusicBrainz returned nothing for the matched recording IDs.
      if (!hasExcellentCandidate() && this.spotifyTokenManager) {
        const reason = !hasFingerprintMatch
          ? 'No fingerprint match found'
          : 'MusicBrainz returned no metadata';
        this.logger?.info(`${reason} — trying Spotify search as fallback`, {
          filePath,
          step: 'fetching_metadata',
        });

        try {
          for (const candidate of fallbackCandidates) {
            const spotifyTerms: SpotifySearchTerms = {
              title: candidate.title,
              artist: candidate.artist,
            };

            const spotifyResult = await searchSpotify(
              spotifyTerms,
              this.settings.spotifyClientId,
              this.settings.spotifyClientSecret,
              this.spotifyRateLimiter,
              this.spotifyTokenManager,
            );
            if (spotifyResult) {
              this.logger?.info(
                `Spotify: found "${spotifyResult.metadata.title}" by ${spotifyResult.metadata.artist}`,
                { filePath, step: 'fetching_metadata' },
              );
              if (
                considerCandidate({
                  source: 'spotify',
                  metadata: spotifyResult.metadata,
                  artworkUrl: spotifyResult.artworkUrl,
                })
              ) {
                break;
              }
            }
          }
        } catch (error: unknown) {
          this.logger?.warn(
            `Spotify search failed: ${error instanceof Error ? error.message : String(error)}`,
            { filePath, step: 'fetching_metadata' },
          );
        }
      }

      // Step 3c: Deezer fallback — free/no-auth search for broad catalog coverage.
      if (!hasExcellentCandidate()) {
        this.logger?.info('Trying Deezer search as fallback', {
          filePath,
          step: 'fetching_metadata',
        });

        for (const candidate of fallbackCandidates) {
          const deezerResult = await searchDeezerMetadata(
            { title: candidate.title, artist: candidate.artist },
            this.deezerArtLimiter,
          );

          if (deezerResult) {
            this.logger?.info(
              `Deezer: found "${deezerResult.metadata.title}" by ${deezerResult.metadata.artist}`,
              {
                filePath,
                step: 'fetching_metadata',
              },
            );
            if (
              considerCandidate({
                source: 'deezer',
                metadata: deezerResult.metadata,
                artworkUrl: deezerResult.artworkUrl,
              })
            ) {
              break;
            }
          }
        }
      }

      const tryYouTubeMusicFallback = async (): Promise<boolean> => {
        this.logger?.info('Trying YouTube Music search as fallback', {
          filePath,
          step: 'fetching_metadata',
        });

        for (const candidate of fallbackCandidates) {
          const ytMusicResult = await searchYouTubeMusicMetadata(
            { title: candidate.title, artist: candidate.artist },
            this.youtubeMusicRateLimiter,
          );

          if (ytMusicResult) {
            this.logger?.info(
              `YouTube Music: found "${ytMusicResult.metadata.title}" by ${ytMusicResult.metadata.artist}`,
              { filePath, step: 'fetching_metadata' },
            );
            if (
              considerCandidate({
                source: 'youtube-music',
                metadata: ytMusicResult.metadata,
                artworkUrl: ytMusicResult.artworkUrl,
              })
            ) {
              return true;
            }
          }
        }
        return false;
      };

      const tryItunesFallback = async (): Promise<boolean> => {
        const reason = !hasFingerprintMatch
          ? 'No fingerprint match found'
          : 'MusicBrainz returned no metadata';
        this.logger?.info(`${reason} — trying iTunes search as fallback`, {
          filePath,
          step: 'fetching_metadata',
        });

        const itunesCandidates = isCoverIntentTrack
          ? fallbackCandidates.filter((candidate) => Boolean(candidate.artist))
          : fallbackCandidates;

        for (const candidate of itunesCandidates) {
          const itunesResult = await searchItunes(candidate, this.itunesRateLimiter);
          if (itunesResult) {
            this.logger?.info(
              `iTunes: found "${itunesResult.metadata.title}" by ${itunesResult.metadata.artist}`,
              { filePath, step: 'fetching_metadata' },
            );
            if (
              considerCandidate({
                source: 'itunes',
                metadata: itunesResult.metadata,
                artworkUrl: itunesResult.artworkUrl,
              })
            ) {
              return true;
            }
          }
        }
        return false;
      };

      // Cover/live tracks should prefer performer-aware platforms first.
      if (!hasExcellentCandidate() && isCoverIntentTrack) {
        await tryYouTubeMusicFallback();
      }

      if (!hasExcellentCandidate()) {
        await tryItunesFallback();
      }

      if (!hasExcellentCandidate() && !isCoverIntentTrack) {
        await tryYouTubeMusicFallback();
      }

      const [chosenCandidate, chosenAssessment] = [selectedCandidate, selectedAssessment] as [
        MetadataCandidate | null,
        CandidateAssessment | null,
      ];

      if (!chosenCandidate) {
        const overallAssessment = bestOverallAssessment as CandidateAssessment | null;
        const rejectionSummary = overallAssessment
          ? ` Best candidate ${overallAssessment.candidate.source} scored ${overallAssessment.score}/100 and was rejected: ${overallAssessment.issues.join('; ')}`
          : '';
        const skipMessage = overallAssessment
          ? `No metadata candidate passed validation.${rejectionSummary}`.trim()
          : 'No metadata found in MusicBrainz, Spotify, Deezer, iTunes, or YouTube Music';

        this.logger?.logSkippedFile(filePath, skipMessage);
        result.status = 'skipped';
        result.error = skipMessage;
        result.validationNotes = overallAssessment?.issues ?? null;
        return result;
      }

      result.metadataSource = chosenCandidate.source;
      result.accuracyScore = chosenAssessment?.confidence ?? null;
      result.validationNotes = chosenAssessment
        ? [...chosenAssessment.reasons, ...chosenAssessment.issues]
        : null;

      const resolvedMetadata = chosenCandidate.metadata;
      const fallbackArtworkUrl = chosenCandidate.artworkUrl;
      const artistDisplay =
        resolvedMetadata.featuredArtists.length > 0
          ? `${resolvedMetadata.artist} feat. ${resolvedMetadata.featuredArtists.join(', ')}`
          : resolvedMetadata.artist;
      const albumArtist = this.resolveAlbumArtist(resolvedMetadata, result.originalMetadata);

      result.correctedMetadata = this.buildCorrectedMetadata(
        filePath,
        resolvedMetadata,
        artistDisplay,
        albumArtist,
        null,
        result.originalMetadata,
      );

      if (!this.isAutoMetadataMatch(chosenCandidate, chosenAssessment)) {
        result.status = 'needs_review';
        result.error =
          'Metadata candidate requires manual review before any tags, artwork, lyrics, or rename are written.';
        result.reviewItems = [
          this.buildMetadataReviewItem(
            filePath,
            chosenCandidate,
            chosenAssessment,
            artistDisplay,
            'Accepted candidate did not meet strict auto-write requirements.',
          ),
        ];
        this.logger?.info('Queued file for metadata review; no writes performed', {
          filePath,
          step: 'fetching_metadata',
        });
        return result;
      }

      // Step 4: Fetch album art — multi-source cascade with in-flight deduplication
      //   4a. Cover Art Archive (direct — MusicBrainz release ID already known)
      //   4b. Deezer album search (free, no auth, ~3 req/sec)
      //   4c. AudioDB album search (free tier, API key "2" in URL)
      //   4d. Cover Art Archive two-step (search MB for release ID, then CAA)
      //   4e. Fallback artwork URL from Spotify / Deezer / iTunes / YouTube
      //
      // Deduplication: for tracks sharing the same artist+album, only the first
      // concurrent worker runs the full cascade; all others await the same Promise.
      let albumArt: { data: Buffer; mimeType: string } | undefined;

      const artCacheAlbum = resolvedMetadata.album ?? path.basename(path.dirname(filePath));
      const artCacheKey = `${albumArtist.toLowerCase()}:${artCacheAlbum.toLowerCase()}`;
      const artworkContext = {
        artist: resolvedMetadata.artist,
        artistDisplay,
        title: resolvedMetadata.title,
        album: resolvedMetadata.album,
        metadataSource: result.metadataSource,
      };

      const runArtCascade = async (): Promise<ArtworkAssessment | null> => {
        let fallbackUrlFetchFailed = false;
        let bestArtworkAssessment: ArtworkAssessment | null = null;
        let existingEmbeddedAssessment: ArtworkAssessment | null = null;
        let bestFetchedArtworkAssessment: ArtworkAssessment | null = null;

        const hasExcellentArtwork = (): boolean =>
          Boolean(
            bestArtworkAssessment &&
            bestArtworkAssessment.confidence >= EXCELLENT_ARTWORK_CONFIDENCE,
          );

        const considerArtwork = (source: ArtworkSource, artResult: AlbumArtResult): boolean => {
          const assessment = evaluateArtworkCandidate(
            {
              source,
              artwork: artResult,
            },
            artworkContext,
          );

          if (assessment.accepted) {
            if (
              source !== 'embedded-existing' &&
              (!bestFetchedArtworkAssessment ||
                assessment.score > bestFetchedArtworkAssessment.score)
            ) {
              bestFetchedArtworkAssessment = assessment;
            }
            if (!bestArtworkAssessment || assessment.score > bestArtworkAssessment.score) {
              bestArtworkAssessment = assessment;
            }
          }

          this.logger?.info(
            `Artwork ${source}: ${assessment.score}/100 ${
              assessment.accepted ? 'accepted' : 'rejected'
            } (${assessment.width}x${assessment.height})`,
            {
              filePath,
              step: 'fetching_album_art',
            },
          );

          if (assessment.issues.length > 0) {
            this.logger?.warn(`Artwork ${source} rejected: ${assessment.issues.join('; ')}`, {
              filePath,
              step: 'fetching_album_art',
            });
          }

          return assessment.accepted && assessment.confidence >= AUTO_ARTWORK_CONFIDENCE;
        };

        existingEmbeddedAssessment = await assessExistingEmbeddedArtwork(
          filePath,
          artworkContext,
        ).catch(() => null);

        if (existingEmbeddedAssessment) {
          bestArtworkAssessment = existingEmbeddedAssessment;

          this.logger?.info(
            `Artwork embedded-existing: ${existingEmbeddedAssessment.score}/100 ${
              existingEmbeddedAssessment.accepted ? 'accepted' : 'rejected'
            } (${existingEmbeddedAssessment.width}x${existingEmbeddedAssessment.height})`,
            {
              filePath,
              step: 'fetching_album_art',
            },
          );

          if (existingEmbeddedAssessment.issues.length > 0) {
            this.logger?.warn(
              `Artwork embedded-existing rejected: ${existingEmbeddedAssessment.issues.join('; ')}`,
              { filePath, step: 'fetching_album_art' },
            );
          }
        }

        // 4a: CAA direct (releaseId comes from MusicBrainz fingerprint match)
        if (resolvedMetadata.releaseId) {
          this.logger?.info(
            `Fetching album art via CAA for release: ${resolvedMetadata.releaseId}`,
            {
              filePath,
              step: 'fetching_album_art',
            },
          );
          const artResult = await fetchAlbumArt(resolvedMetadata.releaseId);
          if (artResult) considerArtwork('caa-direct', artResult);
        }

        // 4b: Deezer (artist + title, with album as primary hint when available)
        if (resolvedMetadata.artist && resolvedMetadata.title) {
          this.logger?.info(
            `Fetching album art via Deezer: "${resolvedMetadata.artist}" – "${resolvedMetadata.title}"${
              resolvedMetadata.album ? ` (album: "${resolvedMetadata.album}")` : ''
            }`,
            { filePath, step: 'fetching_album_art' },
          );
          const artResult = await fetchAlbumArtFromDeezer(
            resolvedMetadata.artist,
            resolvedMetadata.title,
            resolvedMetadata.album ?? null,
            this.deezerArtLimiter,
          );
          if (artResult) considerArtwork('deezer', artResult);
        }

        // 4c: AudioDB (artist + album)
        if (resolvedMetadata.artist && resolvedMetadata.album) {
          this.logger?.info(
            `Fetching album art via AudioDB: "${resolvedMetadata.artist}" – "${resolvedMetadata.album}"`,
            { filePath, step: 'fetching_album_art' },
          );
          const artResult = await fetchAlbumArtFromAudioDB(
            resolvedMetadata.artist,
            resolvedMetadata.album,
            this.audioDbArtLimiter,
          );
          if (artResult) considerArtwork('audiodb', artResult);
        }

        // 4d: CAA two-step — search MusicBrainz for a release ID when we don't already have one.
        //     Uses a dedicated MB rate limiter so art searches don't delay metadata fetches.
        if (
          !hasExcellentArtwork() &&
          !resolvedMetadata.releaseId &&
          resolvedMetadata.artist &&
          resolvedMetadata.album
        ) {
          this.logger?.info(
            `Fetching album art via CAA two-step (MB search): "${resolvedMetadata.artist}" – "${resolvedMetadata.album}"`,
            { filePath, step: 'fetching_album_art' },
          );
          const releaseId = await searchCAAByNames(
            resolvedMetadata.artist,
            resolvedMetadata.album,
            this.musicBrainzArtLimiter,
          );
          if (releaseId) {
            const artResult = await fetchAlbumArt(releaseId);
            if (artResult) considerArtwork('caa-search', artResult);
          }
        }

        // 4e: Fallback CDN URL (returned by Spotify, Deezer, or iTunes)
        if (!hasExcellentArtwork() && fallbackArtworkUrl) {
          this.logger?.info('Fetching album art from CDN URL (iTunes/Spotify)', {
            filePath,
            step: 'fetching_album_art',
          });
          const artResult = await fetchAlbumArtFromUrl(fallbackArtworkUrl);
          const artworkUrlSource: ArtworkSource =
            result.metadataSource === 'itunes' ? 'itunes-artwork' : 'provider-url';
          if (artResult) {
            considerArtwork(artworkUrlSource, artResult);
          } else {
            fallbackUrlFetchFailed = true;
          }
        }

        // 4f: iTunes artwork-only lookup (for cases where metadata came from
        //     MusicBrainz/other providers, or prior CDN URL fallback failed).
        const skipItunesArtworkLookup =
          isCoverIntentTrack || resolvedMetadata.recordingId.startsWith('itunes-');

        if (
          !hasExcellentArtwork() &&
          !skipItunesArtworkLookup &&
          resolvedMetadata.artist &&
          resolvedMetadata.title
        ) {
          this.logger?.info('Trying iTunes artwork lookup using resolved metadata', {
            filePath,
            step: 'fetching_album_art',
          });

          const iTunesArtworkCandidates = buildFallbackSearchCandidates({
            title: resolvedMetadata.title,
            artist: resolvedMetadata.artist,
          });

          for (const candidate of iTunesArtworkCandidates) {
            const itunesArtworkResult = await searchItunes(candidate, this.itunesRateLimiter);
            if (!itunesArtworkResult?.artworkUrl) {
              continue;
            }

            // Avoid retrying the same URL that already failed in step 4e.
            if (
              fallbackUrlFetchFailed &&
              fallbackArtworkUrl &&
              itunesArtworkResult.artworkUrl === fallbackArtworkUrl
            ) {
              continue;
            }

            const artResult = await fetchAlbumArtFromUrl(itunesArtworkResult.artworkUrl);
            if (artResult) considerArtwork('itunes-artwork', artResult);
          }
        }

        const existingForReview = existingEmbeddedAssessment;
        const fetchedForReview = bestFetchedArtworkAssessment as ArtworkAssessment | null;
        if (
          existingForReview?.accepted &&
          fetchedForReview?.accepted &&
          Math.abs(existingForReview.confidence - fetchedForReview.confidence) < ARTWORK_AUTO_GAP
        ) {
          result.status = 'needs_review';
          result.error =
            'Existing and fetched artwork are both plausible; choose which cover art to keep.';
          result.reviewItems = [
            ...(result.reviewItems ?? []),
            {
              id: `${Buffer.from(filePath).toString('base64url')}:artwork`,
              type: 'artwork_conflict',
              message: 'Existing and fetched artwork confidence is too close to auto-resolve.',
              confidence: Math.max(existingForReview.confidence, fetchedForReview.confidence),
              proposedMetadata: resolvedMetadata,
              proposedArtistDisplay: artistDisplay,
              metadataSource: result.metadataSource ?? undefined,
              artworkOptions: [
                this.buildArtworkReviewOption('existing', existingForReview),
                this.buildArtworkReviewOption('proposed', fetchedForReview),
              ],
              notes: [
                ...existingForReview.reasons,
                ...existingForReview.issues,
                ...fetchedForReview.reasons,
                ...fetchedForReview.issues,
              ],
            },
          ];
          return null;
        }

        if (bestArtworkAssessment && bestArtworkAssessment.confidence >= AUTO_ARTWORK_CONFIDENCE) {
          return bestArtworkAssessment;
        }

        return null;
      };

      // Serve from dedup cache if the same album is already being fetched
      if (!this.albumArtCache.has(artCacheKey)) {
        this.albumArtCache.set(artCacheKey, runArtCascade());
      }
      const cachedArtworkAssessment = await this.albumArtCache.get(artCacheKey)!;
      if (result.reviewItems?.some((item) => item.type === 'artwork_conflict')) {
        return result;
      }
      if (cachedArtworkAssessment) {
        albumArt = cachedArtworkAssessment.candidate.artwork;
        result.artworkSource = cachedArtworkAssessment.candidate.source;
        result.artworkScore = cachedArtworkAssessment.confidence;
        result.validationNotes = [
          ...(result.validationNotes ?? []),
          ...cachedArtworkAssessment.reasons,
          ...cachedArtworkAssessment.issues,
        ];
      }

      // Step 5: Fetch lyrics (if enabled)
      let lyrics: string | null = null;
      if (this.settings.fetchLyrics) {
        result.status = 'fetching_lyrics';
        this.logger?.info(
          `Fetching lyrics: ${resolvedMetadata.artist} - ${resolvedMetadata.title}`,
          {
            filePath,
            step: 'fetching_lyrics',
          },
        );

        try {
          let lyricsResult = null;
          for (const candidate of buildLyricsSearchCandidates(
            resolvedMetadata.artist,
            resolvedMetadata.title,
            artistDisplay,
          )) {
            lyricsResult = await fetchLyrics(
              candidate.artist,
              candidate.title,
              this.lyricsFetcherOptions,
              this.lyricsCache,
            );
            if (lyricsResult) break;
          }
          if (
            lyricsResult &&
            (lyricsResult.confidence ?? (lyricsResult.validated ? 1 : 0)) >= AUTO_LYRICS_CONFIDENCE
          ) {
            lyrics = lyricsResult.lyrics;
            result.lyricsSource = lyricsResult.source;
            result.lyricsScore = lyricsResult.confidence ?? null;
            if (lyricsResult.validationNotes && lyricsResult.validationNotes.length > 0) {
              result.validationNotes = [
                ...(result.validationNotes ?? []),
                ...lyricsResult.validationNotes,
              ];
            }
          } else {
            result.validationNotes = [
              ...(result.validationNotes ?? []),
              'Lyrics were left unchanged because no lyrics source passed validation.',
            ];
          }
        } catch (error: unknown) {
          // Lyrics are optional, so log but don't fail
          this.logger?.warn(
            `Lyrics fetch failed for ${resolvedMetadata.artist} - ${resolvedMetadata.title}: ${error instanceof Error ? error.message : String(error)}`,
            {
              filePath,
              step: 'fetching_lyrics',
            },
          );
          result.validationNotes = [
            ...(result.validationNotes ?? []),
            'Lyrics lookup failed; lyrics were left blank.',
          ];
        }
      }

      // Step 6: Build the corrected metadata
      const writeInput: WriteTagsInput = {
        title: resolvedMetadata.title,
        artist: artistDisplay,
        album: resolvedMetadata.album ?? undefined,
        year: resolvedMetadata.year ?? undefined,
        genre: resolvedMetadata.genres.length > 0 ? resolvedMetadata.genres : undefined,
        albumArtist,
        lyrics: lyrics ?? undefined,
        albumArt,
      };

      // Build corrected metadata for result
      result.correctedMetadata = this.buildCorrectedMetadata(
        filePath,
        resolvedMetadata,
        artistDisplay,
        albumArtist,
        lyrics,
        result.originalMetadata,
      );

      // Step 7: Write tags and rename
      result.status = 'writing_tags';
      this.logger?.info(`Writing tags: ${path.basename(filePath)}`, {
        filePath,
        step: 'writing_tags',
      });

      try {
        const writeResult = writeTagsAndRename(
          filePath,
          writeInput,
          this.writeTagsOptions,
          this.renameOptions,
        );

        if (!writeResult.success) {
          const wrapped = wrapError(
            new Error(writeResult.error ?? 'Unknown write error'),
            'WriteError',
            { filePath, step: 'writing_tags' },
          );
          this.logger?.logError(wrapped);
          result.status = 'error';
          result.error = `Tag writing/rename failed: ${writeResult.error}`;
          result.failedStep = 'writing_tags';
          return result;
        }

        result.newPath = writeResult.newPath;
        const targetPath = result.newPath ?? filePath;
        const rollbackRename = (): void => {
          if (!result.newPath || result.newPath === filePath) {
            return;
          }

          try {
            fs.renameSync(result.newPath, filePath);
            this.logger?.warn('Rolled back rename after post-write validation failure', {
              filePath,
              step: 'writing_tags',
            });
            result.validationNotes = [
              ...(result.validationNotes ?? []),
              'Renamed file was restored to its original path after validation failed.',
            ];
            result.newPath = null;
          } catch (renameError: unknown) {
            this.logger?.warn(
              `Failed to roll back rename after validation failure: ${
                renameError instanceof Error ? renameError.message : String(renameError)
              }`,
              {
                filePath,
                step: 'writing_tags',
              },
            );
          }
        };

        // ── #11: Post-write file integrity check ──────────────────────────────
        // Verify the written file is at least 50% of the original size.
        // A drastically smaller file almost certainly indicates corruption.
        const originalSize = result.originalMetadata?.fileSize ?? 0;
        if (originalSize > 0) {
          try {
            const newStat = fs.statSync(targetPath);
            if (newStat.size < originalSize * 0.5) {
              rollbackRename();
              this.logger?.error(
                `Integrity check failed: file shrank from ${originalSize} to ${newStat.size} bytes`,
                { filePath, step: 'writing_tags' },
              );
              result.status = 'error';
              result.error = `File may be corrupted after tag writing (${originalSize} → ${newStat.size} bytes)`;
              result.failedStep = 'writing_tags';
              return result;
            }
          } catch {
            // stat failed — non-fatal, continue
          }
        }

        const verification = await verifyWrittenFile(targetPath, {
          title: resolvedMetadata.title,
          artist: artistDisplay,
          album: resolvedMetadata.album ?? undefined,
          year: resolvedMetadata.year ?? undefined,
          albumArtist,
          lyrics: lyrics ?? undefined,
        });

        if (!verification.passed) {
          rollbackRename();
          this.logger?.error(
            `Post-write verification failed: ${verification.mismatches.join('; ')}`,
            { filePath, step: 'writing_tags' },
          );
          result.status = 'error';
          result.error = `Post-write verification failed: ${verification.mismatches.join('; ')}`;
          result.failedStep = 'writing_tags';
          result.validationNotes = [...(result.validationNotes ?? []), ...verification.mismatches];
          return result;
        }

        if (verification.actualMetadata) {
          result.correctedMetadata = {
            ...(result.correctedMetadata ?? {}),
            ...verification.actualMetadata,
            genre: verification.actualMetadata.genre ?? result.correctedMetadata?.genre ?? null,
          };
        }

        if (albumArt) {
          const artworkVerification = await verifyEmbeddedArtwork(targetPath);
          if (!artworkVerification.passed) {
            rollbackRename();
            this.logger?.error(
              `Embedded artwork verification failed: ${artworkVerification.mismatches.join('; ')}`,
              { filePath, step: 'writing_tags' },
            );
            result.status = 'error';
            result.error = `Embedded artwork verification failed: ${artworkVerification.mismatches.join('; ')}`;
            result.failedStep = 'writing_tags';
            result.validationNotes = [
              ...(result.validationNotes ?? []),
              ...artworkVerification.mismatches,
            ];
            return result;
          }
        }
      } catch (error: unknown) {
        const wrapped = wrapError(error, 'WriteError', {
          filePath,
          step: 'writing_tags',
        });
        this.logger?.logError(wrapped);
        result.status = 'error';
        result.error = `Tag writing failed: ${wrapped.message}`;
        result.failedStep = 'writing_tags';
        return result;
      }

      // Success!
      result.status = 'completed';
      this.logger?.info(
        `Completed: ${path.basename(filePath)} -> ${result.newPath ? path.basename(result.newPath) : 'tags updated'}`,
        { filePath, step: 'completed' },
      );

      return result;
    } catch (error: unknown) {
      // Catch-all for unexpected errors
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.error(`Unexpected error processing ${path.basename(filePath)}: ${message}`, {
        filePath,
        step: 'unknown',
      });
      result.status = 'error';
      result.error = `Unexpected error: ${message}`;
      result.failedStep = 'unknown';
      return result;
    }
  }

  getCacheStats(): {
    fingerprints: number;
    metadata: number;
    lyrics: number;
    totalEntries: number;
    sizeBytes: number;
    isPersistent: boolean;
  } {
    if (this.persistentDb) {
      const stats = this.persistentDb.getStats();
      return {
        ...stats,
        sizeBytes: this.persistentDb.getDatabaseSize(),
        isPersistent: true,
      };
    } else {
      return {
        fingerprints: this.fingerprintCache.size,
        metadata: this.metadataCache.size,
        lyrics: this.lyricsCache.size,
        totalEntries: this.fingerprintCache.size + this.metadataCache.size + this.lyricsCache.size,
        sizeBytes: 0,
        isPersistent: false,
      };
    }
  }

  /**
   * Clear all caches
   */
  clearCache(): void {
    if (this.persistentDb) {
      this.persistentDb.clearAll();
      this.logger?.info('Cleared persistent cache');
    } else {
      this.fingerprintCache.clear();
      this.metadataCache.clear();
      this.lyricsCache.clear();
      this.logger?.info('Cleared in-memory caches');
    }
  }

  /**
   * Close the persistent database (if used)
   */
  close(): void {
    if (this.persistentDb && this.persistentDb.isOpen()) {
      this.persistentDb.close();
      this.logger?.info('Closed persistent cache database');
    }
  }
}

// ─── Utility: Estimate Processing Time ───────────────────────────────────────

/**
 * Estimates the total processing time for a batch of files.
 * Based on average processing time per file with API call overhead.
 *
 * @param fileCount - Number of files to process
 * @param concurrency - Concurrency level (1-10)
 * @returns Estimated time in seconds
 */
export function estimateProcessingTime(
  fileCount: number,
  concurrency: number = DEFAULT_SETTINGS.concurrency,
): number {
  if (fileCount <= 0) return 0;

  // Average time per file estimate:
  // - Fingerprinting: ~2s (fpcalc)
  // - AcoustID API: ~0.5s (with rate limit wait)
  // - MusicBrainz API: ~1.2s (with 1s rate limit)
  // - Lyrics API: ~0.5s
  // - Tag writing: ~0.1s
  // Total: ~4.3s per file sequential
  const avgTimePerFile = 4.3;

  // With concurrency, the bottleneck is the MusicBrainz rate limit (1/sec)
  // So effective throughput is limited to ~1 file/sec for the MB step
  // But fingerprinting can be parallelized
  const clampedConcurrency = Math.max(1, Math.min(10, concurrency));

  // The MusicBrainz rate limit is the bottleneck
  // Effective per-file time considering parallelism
  const effectiveTimePerFile = Math.max(
    avgTimePerFile / clampedConcurrency,
    1.2, // MusicBrainz rate limit floor
  );

  return Math.ceil(fileCount * effectiveTimePerFile);
}
