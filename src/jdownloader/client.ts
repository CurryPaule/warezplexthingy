import JDownloader from 'myjdownloader';
import type { Config } from '../config';
import { sleep } from '../utils';

const JD_CONNECT_MAX_RETRIES = 2;
const JD_CONNECT_RETRY_DELAY_MS = 5_000;
const JD_DEVICE_MAX_RETRIES = 3;
const JD_DEVICE_RETRY_DELAY_MS = 5_000;

export interface JDownloaderClientOptions {
  connectMaxRetries?: number;
  connectRetryDelayMs?: number;
  deviceMaxRetries?: number;
  deviceRetryDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  clientFactory?: (email: string, password: string) => JDownloader;
}

/**
 * Determine whether a MyJDownloader error is likely transient (HTTP 5xx/429,
 * network hiccup, timeout) and therefore safe to retry.
 */
export function isTransientJDownloaderError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Never retry authentication / credential failures
  if (/\b(401|403)\b|AUTH_FAILED|BAD_CREDENTIALS|INVALID_CREDENTIALS/i.test(msg)) {
    return false;
  }
  // Retry 5xx, 408, 429 HTTP errors from MyJDownloader gateway
  if (/status:\s*(408|429|5\d\d)\b/i.test(msg)) {
    return true;
  }
  // Retry network / timeout errors
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|AbortError|aborted|timeout/i.test(msg)) {
    return true;
  }
  return false;
}

export interface PushLinksOptions {
  links: string[];
  packageName: string;
  autostart: boolean;
  destinationFolder?: string;
}

export type LinkAvailability = 'ONLINE' | 'OFFLINE' | 'UNKNOWN' | 'TEMP_UNKNOWN' | string;

export interface CrawledLink {
  uuid: number;
  name: string;
  url: string;
  packageUUID: string;
  size: number;
  availability?: LinkAvailability;
  status?: string;
}

export interface CrawledPackage {
  uuid: number;
  name: string;
  saveTo: string;
  childCount: number;
}

/**
 * Wrapper around the myjdownloader library.
 * Handles connect/disconnect lifecycle and device resolution by name.
 */
export class JDownloaderClient {
  private client: JDownloader;
  private deviceName: string;
  private resolvedDeviceId: string | null = null;
  private connectMaxRetries: number;
  private connectRetryDelayMs: number;
  private deviceMaxRetries: number;
  private deviceRetryDelayMs: number;
  private sleepFn: (ms: number) => Promise<void>;

  constructor(config: Config, options: JDownloaderClientOptions = {}) {
    if (!config.JDOWNLOADER_EMAIL || !config.JDOWNLOADER_PASSWORD || !config.JDOWNLOADER_DEVICE_NAME) {
      throw new Error(
        'JDownloader config missing. Set JDOWNLOADER_EMAIL, JDOWNLOADER_PASSWORD, and JDOWNLOADER_DEVICE_NAME.',
      );
    }
    this.client = options.clientFactory
      ? options.clientFactory(config.JDOWNLOADER_EMAIL, config.JDOWNLOADER_PASSWORD)
      : new JDownloader(config.JDOWNLOADER_EMAIL, config.JDOWNLOADER_PASSWORD);
    this.deviceName = config.JDOWNLOADER_DEVICE_NAME;
    this.connectMaxRetries = options.connectMaxRetries ?? JD_CONNECT_MAX_RETRIES;
    this.connectRetryDelayMs = options.connectRetryDelayMs ?? JD_CONNECT_RETRY_DELAY_MS;
    this.deviceMaxRetries = options.deviceMaxRetries ?? JD_DEVICE_MAX_RETRIES;
    this.deviceRetryDelayMs = options.deviceRetryDelayMs ?? JD_DEVICE_RETRY_DELAY_MS;
    this.sleepFn = options.sleepFn ?? sleep;
  }

  async connect(): Promise<void> {
    for (let attempt = 0; attempt <= this.connectMaxRetries; attempt++) {
      try {
        await this.client.connect();
        break;
      } catch (err) {
        if (attempt < this.connectMaxRetries && isTransientJDownloaderError(err)) {
          const delayMs = this.connectRetryDelayMs * Math.pow(2, attempt);
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(
            `  ⚠ MyJDownloader connect failed (${reason}) — retrying (${attempt + 1}/${this.connectMaxRetries}) in ${Math.round(delayMs / 1000)}s...`,
          );
          await this.sleepFn(delayMs);
          continue;
        }
        throw err;
      }
    }

    await this.resolveDevice();
  }

  async disconnect(): Promise<void> {
    await this.client.disconnect();
    this.resolvedDeviceId = null;
  }

  private async resolveDevice(): Promise<void> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.deviceMaxRetries; attempt++) {
      try {
        const response = await this.client.listDevices();
        // listDevices() returns { list: [{ id, name, ... }] }
        const devices: { id: string; name: string }[] = response?.list ?? [];

        if (devices.length === 0) {
          lastError = new Error('No JDownloader devices found on this MyJDownloader account.');
        } else {
          const match = devices.find(d => d.name === this.deviceName);
          if (match) {
            this.resolvedDeviceId = match.id;
            console.log(`  🔗 Connected to JDownloader device: "${match.name}" (${match.id})`);
            return;
          }
          const available = devices.map(d => d.name).join(', ');
          lastError = new Error(
            `JDownloader device "${this.deviceName}" not found. Available: ${available}`,
          );
        }
      } catch (err) {
        if (!isTransientJDownloaderError(err)) {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
      }

      if (attempt < this.deviceMaxRetries) {
        const delayMs = this.deviceRetryDelayMs * (attempt + 1);
        console.warn(
          `  ⚠ ${lastError.message} — retrying (${attempt + 1}/${this.deviceMaxRetries}) in ${Math.round(delayMs / 1000)}s...`,
        );
        await this.sleepFn(delayMs);
      }
    }

    throw lastError!;
  }

  private get deviceId(): string {
    if (!this.resolvedDeviceId) {
      throw new Error('JDownloader client not connected. Call connect() first.');
    }
    return this.resolvedDeviceId;
  }

  /**
   * Push links to JDownloader's linkgrabber.
   * Uses addLinks to send URLs and optionally auto-start downloads.
   */
  async pushLinks(options: PushLinksOptions): Promise<void> {
    await this.client.linkgrabberV2.addLinks(this.deviceId, options.links, {
      packageName: options.packageName,
      autostart: options.autostart,
      ...(options.destinationFolder ? { destinationFolder: options.destinationFolder } : {}),
    });
  }

  /**
   * Check whether JDownloader's linkgrabber is currently crawling/collecting links.
   */
  async isCollecting(): Promise<boolean> {
    const result = await (this.client as any).callAction(
      '/linkgrabberv2/isCollecting',
      this.deviceId,
      [],
    );
    if (typeof result === 'boolean') return result;
    return Boolean((result as any)?.data);
  }

  /**
   * Query all packages currently in the linkgrabber.
   */
  async queryPackages(): Promise<CrawledPackage[]> {
    const result = await this.client.linkgrabberV2.queryPackages(this.deviceId, {
      name: true,
      saveTo: true,
      childCount: true,
      uuid: true,
    });
    const items: any[] = Array.isArray(result) ? result : ((result as any)?.data ?? []);
    return items.map((pkg: any) => ({
      uuid: pkg.uuid,
      name: pkg.name ?? '',
      saveTo: pkg.saveTo ?? '',
      childCount: pkg.childCount ?? 0,
    }));
  }

  /**
   * Query all links currently in the linkgrabber.
   */
  async queryLinks(): Promise<CrawledLink[]> {
    const result = await this.client.linkgrabberV2.queryLinks(this.deviceId, {
      name: true,
      url: true,
      packageUUID: true,
      bytesTotal: true,
      availability: true,
      status: true,
    });
    // Response is { data: [...], rid: ... }
    const items: any[] = Array.isArray(result) ? result : ((result as any)?.data ?? []);
    return items.map((link: any) => ({
      uuid: link.uuid,
      name: link.name ?? '',
      url: link.url ?? '',
      packageUUID: String(link.packageUUID ?? ''),
      size: link.bytesTotal ?? 0,
      ...(link.availability !== undefined ? { availability: String(link.availability) } : {}),
      ...(link.status !== undefined ? { status: String(link.status) } : {}),
    }));
  }

  /**
   * Remove specific links from the linkgrabber by their UUIDs.
   * JD API expects positional params: [linkIds[], packageIds[]]
   */
  async removeLinks(linkIds: number[]): Promise<void> {
    if (linkIds.length === 0) return;
    await (this.client as any).callAction(
      '/linkgrabberv2/removeLinks',
      this.deviceId,
      [linkIds, []],
    );
  }

  /**
   * Move links from linkgrabber to the download list.
   * JD API expects positional params: [linkIds[], packageIds[]]
   */
  async moveToDownloadList(linkIds?: number[], packageIds?: number[]): Promise<void> {
    await (this.client as any).callAction(
      '/linkgrabberv2/moveToDownloadlist',
      this.deviceId,
      [linkIds ?? [], packageIds ?? []],
    );
  }

  /**
   * Start downloads in JDownloader's download list.
   * Needed after moveToDownloadList when links were added with autostart=false.
   */
  async startDownloads(): Promise<void> {
    await (this.client as any).callAction(
      '/downloadcontroller/start',
      this.deviceId,
      [],
    );
  }
}
