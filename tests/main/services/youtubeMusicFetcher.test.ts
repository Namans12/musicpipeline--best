/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { FifoRateLimiter } from '../../../src/main/services/albumArtFetcher';
import { searchYouTubeMusicMetadata } from '../../../src/main/services/youtubeMusicFetcher';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
  },
}));

// Use vi.mocked to get the mocked version with proper typing
const mockedAxios = vi.mocked(axios);

describe('searchYouTubeMusicMetadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null when title is empty', async () => {
    const result = await searchYouTubeMusicMetadata({ title: '   ' });
    expect(result).toBeNull();
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('returns null when search page contains no videoId', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: '<html>No ids here</html>' })
      .mockResolvedValueOnce({ data: '<html>Still nothing</html>' });

    const result = await searchYouTubeMusicMetadata({ title: 'Shape of You', artist: 'Ed Sheeran' });

    expect(result).toBeNull();
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('falls back to youtube.com search results when music search has no videoId', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: '<html>No ids in music search</html>' })
      .mockResolvedValueOnce({ data: '<a href="/watch?v=dQw4w9WgXcQ">video</a>' })
      .mockResolvedValueOnce({
        data: {
          title: 'Shape of You',
          author_name: 'Ed Sheeran - Topic',
        },
      });

    const result = await searchYouTubeMusicMetadata({ title: 'Shape of You', artist: 'Ed Sheeran' });

    expect(result).not.toBeNull();
    expect(result?.metadata.recordingId).toBe('youtube-dQw4w9WgXcQ');
  });

  it('returns metadata when confidence is high', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: '"videoId":"dQw4w9WgXcQ"' })
      .mockResolvedValueOnce({
        data: {
          title: 'Shape of You',
          author_name: 'Ed Sheeran - Topic',
        },
      });

    const limiter = new FifoRateLimiter(1);
    const result = await searchYouTubeMusicMetadata(
      { title: 'Shape of You', artist: 'Ed Sheeran' },
      limiter,
    );

    expect(result).not.toBeNull();
    expect(result?.metadata.recordingId).toBe('youtube-dQw4w9WgXcQ');
    expect(result?.metadata.title).toBe('Shape of You');
    expect(result?.metadata.artist).toBe('Ed Sheeran - Topic');
    expect(result?.artworkUrl).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  });

  it('returns null when confidence is too low', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: '"videoId":"dQw4w9WgXcQ"' })
      .mockResolvedValueOnce({
        data: {
          title: 'Completely Different Track',
          author_name: 'Another Creator',
        },
      });

    const result = await searchYouTubeMusicMetadata({
      title: 'Shape of You',
      artist: 'Ed Sheeran',
    });

    expect(result).toBeNull();
  });
});
