/**
 * Test Pipeline Runner
 * 
 * Runs the audio pipeline on test files and outputs detailed logs.
 * Usage: npx ts-node scripts/testPipeline.ts "D:\test"
 */

import * as fs from 'fs';
import * as path from 'path';
import { BatchProcessor } from '../src/main/services/batchProcessor';
import { Logger } from '../src/main/services/logger';
import { scanDirectoryForAudioFiles } from '../src/main/utils/fileScanner';
import { DEFAULT_SETTINGS, AppSettings, ProcessingResult, ProgressUpdate } from '../src/shared/types';

// ANSI colors for console output
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  dim: '\x1b[2m',
};

function log(color: string, ...args: unknown[]): void {
  console.log(color, ...args, colors.reset);
}

async function main(): Promise<void> {
  const testDir = process.argv[2] || 'D:\\test';
  
  log(colors.cyan, `\n╔════════════════════════════════════════════════════════════╗`);
  log(colors.cyan, `║           Audio Pipeline Test Runner                       ║`);
  log(colors.cyan, `╚════════════════════════════════════════════════════════════╝\n`);
  
  // Check if directory exists
  if (!fs.existsSync(testDir)) {
    log(colors.red, `Error: Directory not found: ${testDir}`);
    process.exit(1);
  }
  
  log(colors.blue, `📁 Scanning directory: ${testDir}`);
  
  // Scan for audio files
  const audioFiles = scanDirectoryForAudioFiles(testDir);
  log(colors.green, `✓ Found ${audioFiles.length} audio files\n`);
  
  // Limit to first 50 files for testing
  const testFiles = audioFiles.slice(0, 50);
  log(colors.yellow, `⚡ Processing first ${testFiles.length} files for testing...\n`);
  
  // Initialize logger
  const logger = new Logger({ minLevel: 'INFO' });
  await logger.initialize();
  
  // Load settings from app's settings file
  const settingsPath = path.join(
    process.env.APPDATA || path.join(require('os').homedir(), '.config'),
    'audio-pipeline',
    'settings.json'
  );
  
  let savedSettings: Partial<AppSettings> = {};
  try {
    if (fs.existsSync(settingsPath)) {
      savedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      log(colors.green, `✓ Loaded settings from ${settingsPath}\n`);
    }
  } catch {
    log(colors.yellow, `⚠️  Could not load settings from ${settingsPath}\n`);
  }
  
  // Configure settings (merge saved settings with defaults)
  const settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...savedSettings,
    fetchLyrics: true,
    usePersistentCache: true,
    concurrency: 3,
  };
  
  if (!settings.acoustIdApiKey) {
    log(colors.yellow, `⚠️  Warning: No AcoustID API key set. Fingerprinting will fail.`);
    log(colors.yellow, `   Set it in the Electron app or edit ${settingsPath}\n`);
  } else {
    log(colors.green, `✓ AcoustID API key loaded from settings\n`);
  }
  
  // Track statistics
  const stats = {
    total: testFiles.length,
    success: 0,
    error: 0,
    skipped: 0,
    errorDetails: [] as { file: string; error: string; step?: string }[],
    successDetails: [] as { file: string; newPath?: string | null; artist?: string; title?: string }[],
  };
  
  // Create batch processor
  const processor = new BatchProcessor({
    logger,
    concurrency: settings.concurrency,
    acoustIdApiKey: settings.acoustIdApiKey,
    settings,
    onProgress: (update: ProgressUpdate) => {
      const pct = Math.round((update.processedFiles / update.totalFiles) * 100);
      const bar = '█'.repeat(Math.floor(pct / 5)) + '░'.repeat(20 - Math.floor(pct / 5));
      process.stdout.write(`\r${colors.cyan}[${bar}] ${pct}% - ${update.currentFile || 'Starting...'}${colors.reset}    `);
    },
    onFileComplete: (result: ProcessingResult) => {
      const fileName = path.basename(result.originalPath);
      
      if (result.status === 'completed') {
        stats.success++;
        stats.successDetails.push({
          file: fileName,
          newPath: result.newPath,
          artist: result.correctedMetadata?.artist ?? undefined,
          title: result.correctedMetadata?.title ?? undefined,
        });
      } else if (result.status === 'error') {
        stats.error++;
        stats.errorDetails.push({
          file: fileName,
          error: result.error || 'Unknown error',
          step: result.failedStep,
        });
      } else if (result.status === 'skipped') {
        stats.skipped++;
        stats.errorDetails.push({
          file: fileName,
          error: result.error || 'Skipped',
          step: result.failedStep,
        });
      }
    },
  });
  
  // Process files
  const startTime = Date.now();
  
  try {
    log(colors.blue, `\n🚀 Starting pipeline processing...\n`);
    
    await processor.process(testFiles);
    
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    
    console.log('\n\n');
    log(colors.cyan, `╔════════════════════════════════════════════════════════════╗`);
    log(colors.cyan, `║                    Processing Complete                     ║`);
    log(colors.cyan, `╚════════════════════════════════════════════════════════════╝\n`);
    
    log(colors.blue, `⏱️  Time elapsed: ${elapsed}s`);
    log(colors.green, `✅ Successful: ${stats.success}`);
    log(colors.red, `❌ Errors: ${stats.error}`);
    log(colors.yellow, `⏭️  Skipped: ${stats.skipped}`);
    
    // Show successful results
    if (stats.successDetails.length > 0) {
      log(colors.green, `\n━━━ Successful Processing ━━━`);
      for (const detail of stats.successDetails.slice(0, 10)) {
        log(colors.dim, `  ✓ ${detail.file}`);
        if (detail.artist && detail.title) {
          log(colors.green, `    → "${detail.artist} - ${detail.title}"`);
        }
      }
      if (stats.successDetails.length > 10) {
        log(colors.dim, `  ... and ${stats.successDetails.length - 10} more`);
      }
    }
    
    // Show error details
    if (stats.errorDetails.length > 0) {
      log(colors.red, `\n━━━ Errors & Issues ━━━`);
      for (const detail of stats.errorDetails) {
        log(colors.red, `  ✗ ${detail.file}`);
        log(colors.dim, `    Step: ${detail.step || 'unknown'}`);
        log(colors.yellow, `    Error: ${detail.error}`);
      }
    }
    
    // Log summary
    const summary = logger.getSummary();
    log(colors.blue, `\n━━━ Log Summary ━━━`);
    log(colors.dim, `  Total log entries: ${summary.totalEntries}`);
    log(colors.red, `  Errors: ${summary.errorCount}`);
    log(colors.yellow, `  Warnings: ${summary.warnCount}`);
    log(colors.dim, `  Info: ${summary.infoCount}`);
    
    if (Object.keys(summary.errorsByCategory).length > 0) {
      log(colors.red, `\n  Errors by category:`);
      for (const [cat, count] of Object.entries(summary.errorsByCategory)) {
        log(colors.dim, `    ${cat}: ${count}`);
      }
    }
    
    // Export log file
    const logPath = path.join(testDir, 'pipeline-test-log.txt');
    await logger.exportLog(logPath);
    log(colors.blue, `\n📝 Full log exported to: ${logPath}`);
    
  } catch (error) {
    log(colors.red, `\n❌ Fatal error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    processor.close();
  }
}

main().catch((err) => {
  console.error('Unhandled error:', err);
  process.exit(1);
});
