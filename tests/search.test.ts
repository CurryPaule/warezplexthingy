import { describe, it, expect, vi } from 'vitest';
import { runSearchScraper } from '../src/scrapers/search';
import type { Config } from '../src/config';
import type { NocoDbClient } from '../src/nocodb/client';
import type { MatchRow, WatchlistRow } from '../src/nocodb/types';
import type { WarezClient } from '../src/warez/api';
import type { WarezSearchEntry } from '../src/warez/types';

const TEST_CONFIG = {
  SEARCH_DELAY_MS: 0,
} as Config;

const noopSleep = async () => {};

function makeWatchlistItem(overrides: Partial<WatchlistRow> = {}): WatchlistRow & { Id: number } {
  return {
    Id: 1,
    Title: 'Scrubs',
    Type: 'series',
    ImdbId: 'tt40197357',
    TmdbId: 295778,
    Active: 1,
    DeactivateOnMatch: 0,
    Quality: '1080p',
    LangRequired: 'GER',
    Season: 2,
    LastEpisodeFound: 0,
    ...overrides,
  };
}

function makeSearchEntry(overrides: Partial<WarezSearchEntry> = {}): WarezSearchEntry {
  return {
    id: 4955,
    user_id: 1,
    uid: 'u7NJYt4HIt1H',
    type: 'series',
    sub_type: null,
    lang: null,
    tags: null,
    genre: [],
    active: 1,
    downloads: 0,
    views: 0,
    title: 'Scrubs',
    original_title: 'Scrubs',
    subtitle: null,
    fulltitle: null,
    description: '',
    time: null,
    cover: '',
    fsk: null,
    rating: '',
    source_type: null,
    source_id: null,
    options: {
      imdb_id: 'tt40197357',
      tmdb_id: 295778,
    },
    ...overrides,
  };
}

function createMocks(params: {
  watchlist: (WatchlistRow & { Id: number })[];
  alreadyMatchedIds?: number[];
  searchResultsByQuery?: Record<string, WarezSearchEntry[]>;
  upsertReturns?: boolean;
}) {
  const upserted: Omit<MatchRow, 'Id'>[] = [];
  const nocodb = {
    getActiveWatchlist: vi.fn(async () => params.watchlist),
    getWatchlistIdsWithActiveMatches: vi.fn(async () => new Set(params.alreadyMatchedIds ?? [])),
    upsertMatch: vi.fn(async (match: Omit<MatchRow, 'Id'>) => {
      upserted.push(match);
      return params.upsertReturns ?? true;
    }),
    updateWatchlistLastMatched: vi.fn(async () => {}),
  };

  const warez = {
    searchEntries: vi.fn(async (query: string) => params.searchResultsByQuery?.[query] ?? []),
  };

  return {
    nocodb: nocodb as unknown as NocoDbClient,
    nocodbMocks: nocodb,
    warez: warez as unknown as WarezClient,
    warezMocks: warez,
    upserted,
  };
}

describe('runSearchScraper', () => {
  it('matches an entry when search lang and fulltitle are null (Scrubs 2026 warez.cx bug)', async () => {
    const item = makeWatchlistItem({
      Id: 42,
      Title: 'Scrubs',
      Type: 'series',
      ImdbId: 'tt40197357',
      LangRequired: 'GER',
      Season: 2,
    });
    const entry = makeSearchEntry({
      id: 4955,
      uid: 'u7NJYt4HIt1H',
      type: 'series',
      title: 'Scrubs',
      original_title: 'Scrubs',
      fulltitle: null,
      lang: null,
      options: { imdb_id: 'tt40197357', tmdb_id: '295778' as unknown as number },
    });

    const { nocodb, nocodbMocks, warez, upserted } = createMocks({
      watchlist: [item],
      searchResultsByQuery: { tt40197357: [entry] },
    });

    await runSearchScraper(warez, nocodb, TEST_CONFIG, { sleepFn: noopSleep });

    expect(upserted).toHaveLength(1);
    expect(upserted[0]).toMatchObject({
      WatchlistId: 42,
      WarezId: 4955,
      WarezUid: 'u7NJYt4HIt1H',
      Title: 'Scrubs',
      Fulltitle: 'Scrubs',
      Type: 'series',
      Lang: '[]',
      ImdbId: 'tt40197357',
      TmdbId: 295778,
      Status: 'found',
    });
    expect(nocodbMocks.updateWatchlistLastMatched).toHaveBeenCalledTimes(1);
  });

  it('defers language filtering to enrichment even when entry-level lang differs from LangRequired', async () => {
    const item = makeWatchlistItem({
      Id: 43,
      Title: 'Scrubs',
      Type: 'series',
      ImdbId: 'tt40197357',
      LangRequired: 'GER',
    });
    const entry = makeSearchEntry({
      lang: ['ENG'],
      fulltitle: 'Scrubs',
    });

    const { nocodb, warez, upserted } = createMocks({
      watchlist: [item],
      searchResultsByQuery: { tt40197357: [entry] },
    });

    await runSearchScraper(warez, nocodb, TEST_CONFIG, { sleepFn: noopSleep });

    expect(upserted).toHaveLength(1);
    expect(upserted[0]!.WarezUid).toBe('u7NJYt4HIt1H');
    expect(upserted[0]!.Lang).toBe('["ENG"]');
  });

  it('still rejects entries whose IMDB ID or media type does not match', async () => {
    const item = makeWatchlistItem({
      Id: 50,
      Title: 'Some Movie',
      Type: 'movie',
      ImdbId: 'tt11995650',
      LangRequired: 'GER',
    });

    const wrongImdb = makeSearchEntry({
      id: 41278,
      uid: 'hsW44fb1uwhu',
      type: 'movie',
      title: 'Hellbender',
      lang: ['GER', 'ENG'],
      options: { imdb_id: 'tt14905650', tmdb_id: 848886 },
    });
    const wrongType = makeSearchEntry({
      id: 41279,
      uid: 'wrong-type',
      type: 'series',
      title: 'Some Movie',
      lang: ['GER'],
      options: { imdb_id: 'tt11995650', tmdb_id: 12345 },
    });

    const { nocodb, warez, upserted } = createMocks({
      watchlist: [item],
      searchResultsByQuery: { tt11995650: [wrongImdb, wrongType] },
    });

    await runSearchScraper(warez, nocodb, TEST_CONFIG, { sleepFn: noopSleep });

    expect(upserted).toHaveLength(0);
  });

  it('matches by TMDB ID or title when IMDB ID is unavailable and sanitizes null lang values', async () => {
    const item = makeWatchlistItem({
      Id: 60,
      Title: 'Scrubs',
      Type: 'series',
      ImdbId: undefined,
      TmdbId: 295778,
      Season: 2,
      LangRequired: 'GER',
    });
    const entry = makeSearchEntry({
      lang: [null, 'GER', '  '],
      options: { tmdb_id: '295778' as unknown as number },
    });

    const { nocodb, warez, upserted } = createMocks({
      watchlist: [item],
      searchResultsByQuery: { 'Scrubs S02': [entry] },
    });

    await runSearchScraper(warez, nocodb, TEST_CONFIG, { sleepFn: noopSleep });

    expect(upserted).toHaveLength(1);
    expect(upserted[0]!.Lang).toBe('["GER"]');
  });
});
