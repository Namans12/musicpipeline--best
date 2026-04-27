const fs = require('fs');
const path = require('path');
const mm = require('music-metadata');

const { BatchProcessor } = require('../dist/main/services/batchProcessor');
const { scanDirectoryForAudioFiles } = require('../dist/main/utils/fileScanner');
const { readAudioFile } = require('../dist/main/services/audioReader');
const { writeTagsAndRename } = require('../dist/main/services/tagWriter');
const { verifyWrittenFile } = require('../dist/main/services/metadataValidator');
const { verifyEmbeddedArtwork, evaluateArtworkCandidate } = require('../dist/main/services/artworkValidator');
const { fetchLyrics } = require('../dist/main/services/lyricsFetcher');
const { GeniusRateLimiter } = require('../dist/main/services/geniusFetcher');
const {
  fetchAlbumArt,
  fetchAlbumArtFromAudioDB,
  fetchAlbumArtFromDeezer,
  fetchAlbumArtFromUrl,
  searchCAAByNames,
  DeezerRateLimiter,
  AudioDBRateLimiter,
} = require('../dist/main/services/albumArtFetcher');
const {
  buildFallbackSearchCandidates,
  ItunesRateLimiter,
  searchItunes,
} = require('../dist/main/services/itunesFetcher');

const folder = process.argv[2];
if (!folder) {
  console.error('Usage: node scripts/process-folder.cjs <folder>');
  process.exit(2);
}

const settingsPath = path.join(process.env.APPDATA || '', 'audio-pipeline', 'settings.json');
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
settings.fetchLyrics = true;
settings.outputFolder = null;
settings.overwriteExistingTags = true;

const REVIEW_LYRICS_CONFIDENCE = 0.74;
const REVIEW_ARTWORK_CONFIDENCE = 0.88;

function cleanLyricsSearchTitle(title) {
  return title
    .replace(/\s*\([^)]*\bfrom\b[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*\bfrom\b[^\]]*\]/gi, '')
    .replace(/\s*\([^)]*remix[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*remix[^\]]*\]/gi, '')
    .replace(/^.+?\s+-\s+(?=.+)/, '')
    .replace(/\s+in the live lounge$/i, '')
    .trim();
}

function cleanLyricsSearchArtist(artist) {
  return artist.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '').trim();
}

function artistDisplay(metadata, fallback) {
  if (fallback) return fallback;
  return metadata.featuredArtists?.length
    ? `${metadata.artist} feat. ${metadata.featuredArtists.join(', ')}`
    : metadata.artist;
}

async function fetchReviewLyrics(metadata, displayArtist) {
  let result = await fetchLyrics(metadata.artist, metadata.title, {
    geniusAccessToken: settings.useGenius ? settings.geniusAccessToken : undefined,
    geniusRateLimiter: new GeniusRateLimiter(),
    skipGenius: !settings.useGenius,
  });
  if (!result) {
    const fallbackArtist = cleanLyricsSearchArtist(displayArtist);
    const fallbackTitle = cleanLyricsSearchTitle(metadata.title);
    if (
      fallbackArtist &&
      fallbackTitle &&
      (fallbackArtist !== metadata.artist || fallbackTitle !== metadata.title)
    ) {
      result = await fetchLyrics(fallbackArtist, fallbackTitle, {
        geniusAccessToken: settings.useGenius ? settings.geniusAccessToken : undefined,
        geniusRateLimiter: new GeniusRateLimiter(),
        skipGenius: !settings.useGenius,
      });
    }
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

async function fetchReviewArtwork(metadata, displayArtist, metadataSource) {
  const context = {
    artist: metadata.artist,
    artistDisplay: displayArtist,
    title: metadata.title,
    album: metadata.album,
    metadataSource,
  };
  const candidates = [];
  const deezerLimiter = new DeezerRateLimiter();
  const audioDbLimiter = new AudioDBRateLimiter();
  const itunesLimiter = new ItunesRateLimiter();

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
    const result = await searchItunes(candidate, itunesLimiter);
    if (result?.artworkUrl) {
      candidates.push({
        source: 'itunes-artwork',
        artwork: await fetchAlbumArtFromUrl(result.artworkUrl),
      });
      break;
    }
  }

  let best = null;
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
    return { artwork: null, source: null, confidence: best?.confidence ?? null };
  }

  return {
    artwork: best.candidate.artwork,
    source: best.candidate.source,
    confidence: best.confidence,
  };
}

async function applyReview(result) {
  const item = result.reviewItems?.[0];
  if (!item?.proposedMetadata) return result;

  const originalMetadata = await readAudioFile(result.originalPath);
  const metadata = item.proposedMetadata;
  const displayArtist = artistDisplay(metadata, item.proposedArtistDisplay);
  const lyrics = await fetchReviewLyrics(metadata, displayArtist);
  const writeInput = {
    title: metadata.title,
    artist: displayArtist,
    album: metadata.album ?? undefined,
    year: metadata.year ?? undefined,
    genre: metadata.genres?.length ? metadata.genres : undefined,
    albumArtist: metadata.artist,
    lyrics: lyrics.lyrics ?? undefined,
  };

  let artworkSource = null;
  let artworkScore = null;

  if (item.type === 'artwork_conflict') {
    const proposed = item.artworkOptions?.find((option) => option.id === 'proposed');
    if (proposed?.dataBase64) {
      writeInput.albumArt = {
        data: Buffer.from(proposed.dataBase64, 'base64'),
        mimeType: proposed.mimeType,
      };
      artworkSource = proposed.source;
      artworkScore = proposed.confidence;
    }
  } else {
    const artwork = await fetchReviewArtwork(metadata, displayArtist, item.metadataSource);
    if (artwork.artwork) {
      writeInput.albumArt = artwork.artwork;
      artworkSource = artwork.source;
      artworkScore = artwork.confidence;
    }
  }

  const writeResult = writeTagsAndRename(
    result.originalPath,
    writeInput,
    { overwriteAll: true, backupBeforeWrite: true },
    { outputDir: settings.outputFolder },
  );
  if (!writeResult.success) {
    return { ...result, status: 'error', error: writeResult.error, reviewItems: null };
  }

  const targetPath = writeResult.newPath ?? result.originalPath;
  const verification = await verifyWrittenFile(targetPath, {
    title: metadata.title,
    artist: displayArtist,
    album: metadata.album ?? undefined,
    year: metadata.year ?? undefined,
    albumArtist: metadata.artist,
    lyrics: lyrics.lyrics ?? undefined,
  });
  if (!verification.passed) {
    return {
      ...result,
      newPath: writeResult.newPath,
      status: 'error',
      error: `Post-review write verification failed: ${verification.mismatches.join('; ')}`,
      originalMetadata,
      correctedMetadata: verification.actualMetadata,
      reviewItems: null,
    };
  }

  if (writeInput.albumArt) {
    const artworkVerification = await verifyEmbeddedArtwork(targetPath);
    if (!artworkVerification.passed) {
      return {
        ...result,
        newPath: writeResult.newPath,
        status: 'error',
        error: `Review artwork verification failed: ${artworkVerification.mismatches.join('; ')}`,
        originalMetadata,
        correctedMetadata: verification.actualMetadata,
        reviewItems: null,
      };
    }
  }

  return {
    originalPath: result.originalPath,
    newPath: writeResult.newPath,
    status: 'completed',
    error: null,
    originalMetadata,
    correctedMetadata: verification.actualMetadata,
    metadataSource: item.metadataSource ?? null,
    accuracyScore: item.confidence,
    artworkSource,
    artworkScore,
    lyricsSource: lyrics.source,
    lyricsScore: lyrics.confidence,
    reviewItems: null,
  };
}

async function auditFile(filePath) {
  const metadata = await mm.parseFile(filePath, { duration: true, skipCovers: false });
  const picture = metadata.common.picture?.[0] ?? null;
  const lyrics = metadata.common.lyrics ?? [];
  const lyricsText = lyrics
    .map((entry) => (typeof entry === 'string' ? entry : entry?.text ?? ''))
    .join('\n')
    .trim();

  return {
    filePath,
    title: metadata.common.title ?? null,
    artist: metadata.common.artist ?? null,
    album: metadata.common.album ?? null,
    year: metadata.common.year ?? null,
    albumArtist: metadata.common.albumartist ?? null,
    hasLyrics: lyricsText.length > 0,
    lyricsLength: lyricsText.length,
    hasCover: Boolean(picture),
    coverMime: picture?.format ?? null,
    coverBytes: picture?.data?.length ?? 0,
  };
}

(async () => {
  const files = scanDirectoryForAudioFiles(folder);
  console.log(`Processing ${files.length} files from ${folder}`);

  const processor = new BatchProcessor({
    concurrency: settings.concurrency,
    acoustIdApiKey: settings.acoustIdApiKey,
    settings,
  });

  const initial = await processor.process(files);
  const final = [];

  for (const result of initial) {
    if (result.status === 'needs_review') {
      final.push(await applyReview(result));
    } else {
      final.push(result);
    }
  }

  const finalPaths = final.map((result) => result.newPath ?? result.originalPath);
  const audits = [];
  for (const filePath of finalPaths) {
    if (fs.existsSync(filePath)) {
      audits.push(await auditFile(filePath));
    }
  }

  const summary = {
    total: final.length,
    completed: final.filter((r) => r.status === 'completed').length,
    failed: final.filter((r) => r.status === 'error').length,
    skipped: final.filter((r) => r.status === 'skipped').length,
    needsReview: final.filter((r) => r.status === 'needs_review').length,
    withLyrics: audits.filter((a) => a.hasLyrics).length,
    withCover: audits.filter((a) => a.hasCover).length,
  };

  const report = { folder, summary, results: final, audits };
  const reportPath = path.join(process.cwd(), 'testy-processing-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  console.log(`Report written to ${reportPath}`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
