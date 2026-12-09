import { describe, it, expect, vi } from 'vitest';
import { WarezClient } from '../src/warez/api';
import { JDownloaderClient, isTransientJDownloaderError } from '../src/jdownloader/client';
import { buildServer } from '../src/server';
import type { Config } from '../src/config';
import type { NocoDbClient } from '../src/nocodb/client';

const BASE_CONFIG = {
  WAREZ_API_BASE: 'https://warez.example/api',
  JDOWNLOADER_EMAIL: 'user@example.com',
  JDOWNLOADER_PASSWORD: 'secret',
  JDOWNLOADER_DEVICE_NAME: 'VPS01',
  JDOWNLOADER_AUTOSTART: true,
  JDOWNLOADER_HOSTER_PRIORITY: 'ddownload,rapidgator',
  NOCODB_URL: 'https://nocodb.example',
  NOCODB_TOKEN: 'token',
  NOCODB_TABLE_WATCHLIST: 'tbl_w',
  NOCODB_TABLE_MATCHES: 'tbl_m',
  NOCODB_TABLE_STATE: 'tbl_s',
  OMBI_WEBHOOK_DEBOUNCE_MS: 10,
  OMBI_PLEX_SYNC_DELAY_MS: 10,
  SEARCH_DELAY_MS: 0,
} as Config;

describe('WarezClient resilience (retry with backoff)', () => {
  it('retries on AbortError (timeout) and succeeds on a later attempt', async () => {
    const sleepDelays: number[] = [];
    const abortErr = new DOMException('This operation was aborted', 'AbortError');

    const fetchFn = vi.fn()
      .mockRejectedValueOnce(abortErr)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: { data: [{ id: 1, uid: 'u1', title: 'Scrubs', type: 'series' }], last_page: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new WarezClient(BASE_CONFIG, {
      maxRetries: 2,
      retryDelayMs: 1000,
      sleepFn: async (ms) => { sleepDelays.push(ms); },
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const results = await client.searchEntries('tt40197357');
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe('Scrubs');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(sleepDelays).toEqual([1000]);
  });

  it('retries on transient 504/502 responses with exponential backoff', async () => {
    const sleepDelays: number[] = [];
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: { data: [], last_page: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new WarezClient(BASE_CONFIG, {
      maxRetries: 2,
      retryDelayMs: 500,
      sleepFn: async (ms) => { sleepDelays.push(ms); },
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const results = await client.searchEntries('tt1234567');
    expect(results).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleepDelays).toEqual([500, 1000]);
  });

  it('does NOT retry non-transient 404 responses', async () => {
    const sleepFn = vi.fn(async () => {});
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const client = new WarezClient(BASE_CONFIG, {
      maxRetries: 2,
      retryDelayMs: 500,
      sleepFn,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.searchEntries('tt0000000')).rejects.toThrow('warez search API error 404');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it('throws after exhausting maxRetries on persistent timeouts', async () => {
    const sleepDelays: number[] = [];
    const abortErr = new DOMException('This operation was aborted', 'AbortError');
    const fetchFn = vi.fn().mockRejectedValue(abortErr);

    const client = new WarezClient(BASE_CONFIG, {
      maxRetries: 2,
      retryDelayMs: 250,
      sleepFn: async (ms) => { sleepDelays.push(ms); },
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.searchEntries('tt40197357')).rejects.toThrow('aborted');
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleepDelays).toEqual([250, 500]);
  });
});

describe('JDownloaderClient resilience (connect & resolveDevice retries)', () => {
  it('classifies transient vs auth errors accurately', () => {
    expect(isTransientJDownloaderError(new Error('HTTP error! status: 504'))).toBe(true);
    expect(isTransientJDownloaderError(new Error('HTTP error! status: 502'))).toBe(true);
    expect(isTransientJDownloaderError(new Error('fetch failed'))).toBe(true);
    expect(isTransientJDownloaderError(new Error('HTTP error! status: 401'))).toBe(false);
    expect(isTransientJDownloaderError(new Error('AUTH_FAILED'))).toBe(false);
  });

  it('retries connect() on HTTP 504 and succeeds on retry', async () => {
    const sleepDelays: number[] = [];
    const mockJd = {
      connect: vi.fn()
        .mockRejectedValueOnce(new Error('HTTP error! status: 504'))
        .mockResolvedValueOnce(undefined),
      listDevices: vi.fn().mockResolvedValue({
        list: [{ id: 'dev-1', name: 'VPS01' }],
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };

    const client = new JDownloaderClient(BASE_CONFIG, {
      connectMaxRetries: 2,
      connectRetryDelayMs: 1000,
      sleepFn: async (ms) => { sleepDelays.push(ms); },
      clientFactory: () => mockJd as any,
    });

    await client.connect();
    expect(mockJd.connect).toHaveBeenCalledTimes(2);
    expect(mockJd.listDevices).toHaveBeenCalledTimes(1);
    expect(sleepDelays).toEqual([1000]);
  });

  it('does NOT retry connect() on auth errors', async () => {
    const sleepFn = vi.fn(async () => {});
    const mockJd = {
      connect: vi.fn().mockRejectedValue(new Error('AUTH_FAILED')),
      listDevices: vi.fn(),
      disconnect: vi.fn(),
    };

    const client = new JDownloaderClient(BASE_CONFIG, {
      connectMaxRetries: 2,
      connectRetryDelayMs: 1000,
      sleepFn,
      clientFactory: () => mockJd as any,
    });

    await expect(client.connect()).rejects.toThrow('AUTH_FAILED');
    expect(mockJd.connect).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it('retries resolveDevice() when target device temporarily disappears and recovers', async () => {
    const sleepDelays: number[] = [];
    const mockJd = {
      connect: vi.fn().mockResolvedValue(undefined),
      listDevices: vi.fn()
        .mockResolvedValueOnce({ list: [{ id: 'home-1', name: 'HomeServer v3' }] })
        .mockResolvedValueOnce({ list: [{ id: 'home-1', name: 'HomeServer v3' }] })
        .mockResolvedValueOnce({
          list: [
            { id: 'home-1', name: 'HomeServer v3' },
            { id: 'vps-1', name: 'VPS01' },
          ],
        }),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };

    const client = new JDownloaderClient(BASE_CONFIG, {
      deviceMaxRetries: 3,
      deviceRetryDelayMs: 1000,
      sleepFn: async (ms) => { sleepDelays.push(ms); },
      clientFactory: () => mockJd as any,
    });

    await client.connect();
    expect(mockJd.listDevices).toHaveBeenCalledTimes(3);
    expect(sleepDelays).toEqual([1000, 2000]);
  });

  it('throws clear error when target device stays missing after all retries', async () => {
    const sleepDelays: number[] = [];
    const mockJd = {
      connect: vi.fn().mockResolvedValue(undefined),
      listDevices: vi.fn().mockResolvedValue({
        list: [{ id: 'home-1', name: 'HomeServer v3' }],
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };

    const client = new JDownloaderClient(BASE_CONFIG, {
      deviceMaxRetries: 2,
      deviceRetryDelayMs: 500,
      sleepFn: async (ms) => { sleepDelays.push(ms); },
      clientFactory: () => mockJd as any,
    });

    await expect(client.connect()).rejects.toThrow(
      'JDownloader device "VPS01" not found. Available: HomeServer v3',
    );
    expect(mockJd.listDevices).toHaveBeenCalledTimes(3);
    expect(sleepDelays).toEqual([500, 1000]);
  });
});

describe('POST /api/push lazy JDownloader connection', () => {
  it('skips connecting to JDownloader when there are 0 matched records to push', async () => {
    const nocodb = {
      getMatchesByStatus: vi.fn().mockResolvedValue([]),
    } as unknown as NocoDbClient;

    const createJDownloaderClient = vi.fn();

    const app = buildServer(BASE_CONFIG, {
      logger: false,
      nocodb,
      createJDownloaderClient,
    });

    try {
      const res = await app.inject({ method: 'POST', url: '/api/push' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok', mode: 'push' });
      expect(nocodb.getMatchesByStatus).toHaveBeenCalledWith('matched');
      expect(createJDownloaderClient).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('connects and disconnects JDownloader when matched records exist', async () => {
    const nocodb = {
      getMatchesByStatus: vi.fn().mockResolvedValue([
        {
          Id: 1,
          Title: 'Empty Links Movie',
          Fulltitle: 'Empty.Links.Movie.2026.1080p',
          Type: 'movie',
          Links: '{}',
          CryptedLinks: '{}',
          Status: 'matched',
        },
      ]),
    } as unknown as NocoDbClient;

    const mockJdClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const createJDownloaderClient = vi.fn(() => mockJdClient as unknown as JDownloaderClient);

    const app = buildServer(BASE_CONFIG, {
      logger: false,
      nocodb,
      createJDownloaderClient,
    });

    try {
      const res = await app.inject({ method: 'POST', url: '/api/push' });
      expect(res.statusCode).toBe(200);
      expect(createJDownloaderClient).toHaveBeenCalledTimes(1);
      expect(mockJdClient.connect).toHaveBeenCalledTimes(1);
      expect(mockJdClient.disconnect).toHaveBeenCalledTimes(1);
      // Preloaded matches passed to runPushScraper, so NocoDB is only queried once
      expect(nocodb.getMatchesByStatus).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
