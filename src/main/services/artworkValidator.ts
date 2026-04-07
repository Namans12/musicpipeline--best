import * as mm from 'music-metadata';
import { AlbumArtResult, getImageDimensions } from './albumArtFetcher';

export type ArtworkSource =
  | 'caa-direct'
  | 'deezer'
  | 'audiodb'
  | 'caa-search'
  | 'provider-url'
  | 'itunes-artwork';

export interface ArtworkCandidate {
  source: ArtworkSource;
  artwork: AlbumArtResult;
}

export interface ArtworkValidationContext {
  artist: string;
  title: string;
  album?: string | null;
  metadataSource?: string | null;
}

export interface ArtworkAssessment {
  candidate: ArtworkCandidate;
  score: number;
  confidence: number;
  accepted: boolean;
  width: number;
  height: number;
  reasons: string[];
  issues: string[];
}

export interface EmbeddedArtworkVerificationResult {
  passed: boolean;
  mismatches: string[];
  width: number;
  height: number;
  mimeType: string | null;
}

const SOURCE_TRUST_POINTS: Record<ArtworkSource, number> = {
  'caa-direct': 35,
  'caa-search': 32,
  deezer: 27,
  audiodb: 24,
  'provider-url': 20,
  'itunes-artwork': 22,
};

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function evaluateArtworkCandidate(
  candidate: ArtworkCandidate,
  context: ArtworkValidationContext,
): ArtworkAssessment {
  const reasons: string[] = [];
  const issues: string[] = [];

  let score = SOURCE_TRUST_POINTS[candidate.source];
  reasons.push(`${candidate.source} base trust ${SOURCE_TRUST_POINTS[candidate.source]}/100`);

  const { width, height } = getImageDimensions(
    candidate.artwork.data,
    candidate.artwork.mimeType,
  );

  if (!candidate.artwork.mimeType.startsWith('image/')) {
    issues.push(`unsupported artwork MIME type: ${candidate.artwork.mimeType}`);
    score -= 25;
  } else if (
    candidate.artwork.mimeType === 'image/jpeg' ||
    candidate.artwork.mimeType === 'image/png'
  ) {
    score += 6;
    reasons.push(`preferred MIME type ${candidate.artwork.mimeType}`);
  } else {
    score += 2;
    reasons.push(`generic image MIME type ${candidate.artwork.mimeType}`);
  }

  const minDimension = Math.min(width, height);
  const maxDimension = Math.max(width, height);
  if (minDimension >= 1000) {
    score += 24;
    reasons.push(`high-resolution artwork ${width}x${height}`);
  } else if (minDimension >= 600) {
    score += 18;
    reasons.push(`strong resolution ${width}x${height}`);
  } else if (minDimension >= 300) {
    score += 10;
    reasons.push(`usable resolution ${width}x${height}`);
  } else if (minDimension >= 150) {
    score += 2;
    reasons.push(`minimum acceptable resolution ${width}x${height}`);
  } else {
    score -= 25;
    issues.push(`artwork resolution too small: ${width}x${height}`);
  }

  if (minDimension > 0 && maxDimension > 0) {
    const ratio = maxDimension / minDimension;
    if (ratio <= 1.08) {
      score += 8;
      reasons.push('near-square cover shape');
    } else if (ratio <= 1.2) {
      score += 4;
      reasons.push('slightly rectangular but acceptable shape');
    } else {
      score -= 12;
      issues.push(`artwork aspect ratio is not cover-like: ${width}x${height}`);
    }
  }

  if (candidate.artwork.data.length >= 150_000) {
    score += 8;
    reasons.push('substantial artwork payload');
  } else if (candidate.artwork.data.length >= 30_000) {
    score += 4;
    reasons.push('reasonable artwork payload');
  } else if (candidate.artwork.data.length < 5_000) {
    score -= 18;
    issues.push('artwork payload is suspiciously small');
  }

  if (
    candidate.source === 'provider-url' &&
    (context.metadataSource === 'spotify' || context.metadataSource === 'itunes')
  ) {
    score += 3;
    reasons.push(`artwork URL matches trusted metadata source ${context.metadataSource}`);
  }

  const finalScore = clampScore(score);
  const accepted =
    issues.length === 0 ||
    (finalScore >= 58 &&
      !issues.some((issue) => issue.includes('resolution too small')) &&
      !issues.some((issue) => issue.includes('unsupported artwork MIME type')));

  return {
    candidate,
    score: finalScore,
    confidence: finalScore / 100,
    accepted,
    width,
    height,
    reasons,
    issues,
  };
}

export async function verifyEmbeddedArtwork(
  filePath: string,
  minimumDimension: number = 150,
): Promise<EmbeddedArtworkVerificationResult> {
  try {
    const metadata = await mm.parseFile(filePath, {
      duration: false,
      skipCovers: false,
    });

    const pictures = metadata.common.picture ?? [];
    if (pictures.length === 0) {
      return {
        passed: false,
        mismatches: ['embedded artwork is missing after write'],
        width: 0,
        height: 0,
        mimeType: null,
      };
    }

    const picture = pictures[0];
    const mimeType = picture.format ?? null;
    const { width, height } = getImageDimensions(picture.data, mimeType ?? 'image/jpeg');
    const mismatches: string[] = [];

    if (Math.min(width, height) < minimumDimension) {
      mismatches.push(
        `embedded artwork is too small after write (${width}x${height}, minimum ${minimumDimension})`,
      );
    }

    return {
      passed: mismatches.length === 0,
      mismatches,
      width,
      height,
      mimeType,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      passed: false,
      mismatches: [`failed to verify embedded artwork: ${message}`],
      width: 0,
      height: 0,
      mimeType: null,
    };
  }
}
