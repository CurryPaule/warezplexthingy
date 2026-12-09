import type { Config } from '../config';
import { sleep } from '../utils';
import type {
  WarezApiResponse,
  WarezDetailResponse,
  WarezEntryDetail,
  WarezFetchParams,
  WarezRelease,
  WarezSearchEntry,
  WarezSearchResponse,
} from './types';

const WAREZ_FETCH_TIMEOUT_MS = 30_000;
const WAREZ_FETCH_MAX_RETRIES = 2;
const WAREZ_FETCH_RETRY_DELAY_MS = 2_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface WarezClientOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  fetchFn?: typeof fetch;
}

export class WarezClient {
  private baseUrl: string;
  private headers: Record<string, string>;
  private timeoutMs: number;
  private maxRetries: number;
  private retryDelayMs: number;
  private sleepFn: (ms: number) => Promise<void>;
  private fetchFn: typeof fetch;

  constructor(config: Config, options: WarezClientOptions = {}) {
    this.baseUrl = config.WAREZ_API_BASE;
    this.headers = {
      'Accept': 'application/json',
      'User-Agent': config.WAREZ_USER_AGENT
        ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (config.WAREZ_COOKIE) {
      this.headers['Cookie'] = config.WAREZ_COOKIE;
    }
    this.timeoutMs = options.timeoutMs ?? WAREZ_FETCH_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? WAREZ_FETCH_MAX_RETRIES;
    this.retryDelayMs = options.retryDelayMs ?? WAREZ_FETCH_RETRY_DELAY_MS;
    this.sleepFn = options.sleepFn ?? sleep;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async fetchWithTimeout(url: string): Promise<Response> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchFn(url, { headers: this.headers, signal: controller.signal });
        clearTimeout(timer);

        if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < this.maxRetries) {
          // Drain/cancel body so the underlying connection can be reused cleanly
          await response.body?.cancel().catch(() => {});
          const delayMs = this.retryDelayMs * Math.pow(2, attempt);
          console.warn(
            `  ⚠ Warez API returned HTTP ${response.status} — retrying (${attempt + 1}/${this.maxRetries}) in ${Math.round(delayMs / 1000)}s...`,
          );
          await this.sleepFn(delayMs);
          continue;
        }

        return response;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;

        if (attempt < this.maxRetries) {
          const delayMs = this.retryDelayMs * Math.pow(2, attempt);
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(
            `  ⚠ Warez API request failed (${reason}) — retrying (${attempt + 1}/${this.maxRetries}) in ${Math.round(delayMs / 1000)}s...`,
          );
          await this.sleepFn(delayMs);
          continue;
        }

        throw lastError;
      }
    }

    throw lastError;
  }

  async fetchReleases(params: WarezFetchParams = {}): Promise<WarezApiResponse> {
    const query = new URLSearchParams();
    if (params.q !== undefined) query.set('q', params.q);
    if (params.page !== undefined) query.set('page', String(params.page));
    if (params.per_page !== undefined) query.set('per_page', String(params.per_page));
    if (params.sortBy !== undefined) query.set('sortBy', params.sortBy);
    if (params.sortOrder !== undefined) query.set('sortOrder', params.sortOrder);
    if (params.types !== undefined) query.set('types', params.types);
    if (params.source !== undefined) query.set('source', params.source);
    if (params.unique !== undefined) query.set('unique', String(params.unique));

    const url = `${this.baseUrl}/start/release?${query.toString()}`;

    const response = await this.fetchWithTimeout(url);
    if (!response.ok) {
      throw new Error(`warez API error ${response.status}: ${await response.text()}`);
    }

    return response.json() as Promise<WarezApiResponse>;
  }

  /**
   * Fetch all pages of media releases (movie + series only) until stopCondition returns true.
   * stopCondition receives the current batch and should return true to halt pagination.
   */
  async* streamReleases(
    params: Omit<WarezFetchParams, 'page'> = {},
    stopCondition?: (releases: WarezRelease[]) => boolean,
    maxPages = 0,
  ): AsyncGenerator<WarezRelease[]> {
    let page = 1;
    while (true) {
      const data = await this.fetchReleases({ ...params, page });
      const batch = Array.isArray(data?.items?.data) ? data.items.data : [];

      yield batch;

      if (stopCondition && stopCondition(batch)) break;
      const lastPage = data?.items?.last_page ?? page;
      if (page >= lastPage) break;
      if (maxPages > 0 && page >= maxPages) break;

      page++;
    }
  }

  /**
   * Search for a specific title using /start/search (entry-level results).
   * Returns media entries with metadata (IMDB/TMDB IDs, description, etc.)
   * but NOT individual releases with download links.
   */
  async searchEntries(query: string): Promise<WarezSearchEntry[]> {
    const results: WarezSearchEntry[] = [];
    let page = 1;

    while (true) {
      const params = new URLSearchParams();
      params.set('q', query);
      params.set('page', String(page));

      const url = `${this.baseUrl}/start/search?${params.toString()}`;
      const response = await this.fetchWithTimeout(url);
      if (!response.ok) {
        throw new Error(`warez search API error ${response.status}: ${await response.text()}`);
      }

      const data = await response.json() as WarezSearchResponse;
      const batch = Array.isArray(data?.items?.data) ? data.items.data : [];
      results.push(...batch);

      const lastPage = data?.items?.last_page ?? page;
      if (page >= lastPage) break;
      page++;

      // Safety cap
      if (page > 10) break;
    }

    return results;
  }

  /**
   * Fetch full entry detail including all releases with download links.
   * Uses the /start/d/:uid endpoint discovered from the SPA.
   */
  async fetchEntryDetail(uid: string): Promise<WarezEntryDetail> {
    const url = `${this.baseUrl}/start/d/${uid}`;
    const response = await this.fetchWithTimeout(url);
    if (!response.ok) {
      throw new Error(`warez detail API error ${response.status}: ${await response.text()}`);
    }
    const data = await response.json() as WarezDetailResponse;
    if (!data?.item) {
      throw new Error(`warez detail API returned empty item for "${uid}"`);
    }
    return data.item;
  }

}
