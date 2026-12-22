/** Current-item artwork results and an instance-local, byte-bounded LRU. */
import { createHash } from 'node:crypto';
import { downloadArtwork, validateRemoteArtworkPolicy, type RemoteArtworkPolicy } from './artwork-network.js';

export type { RemoteArtworkPolicy } from './artwork-network.js';
export interface ArtworkOptions {
  /** Non-negative hints; MRP uses a single positive bound for both sides if the other is 0. Defaults: 400x400. */
  width?: number;
  height?: number;
  signal?: AbortSignal;
  /** Omitted by default: no external network requests. */
  remote?: RemoteArtworkPolicy;
}
export interface ArtworkResult {
  /** Stable opaque identity, scoped to device/item/content revision and the advertised artwork ID or image bytes. */
  id: string;
  bytes: Buffer;
  mimeType: string;
  width?: number;
  height?: number;
  source: 'device' | 'url';
}

/** Parse image headers only; never decode image pixels or execute active image formats. */
function imageInfo(bytes: Buffer): Pick<ArtworkResult, 'mimeType' | 'width' | 'height'> | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString('ascii', 12, 16) === 'IHDR') {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    return width && height ? { mimeType: 'image/png', width, height } : null;
  }
  if (bytes.length >= 10 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) {
    const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
    return width && height ? { mimeType: 'image/gif', width, height } : null;
  }
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const format = bytes.toString('ascii', 12, 16);
    if (bytes.length >= 30 && format === 'VP8X') {
      return { mimeType: 'image/webp', width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    }
    if (bytes.length >= 30 && format === 'VP8 ' && bytes.toString('hex', 23, 26) === '9d012a') {
      const width = bytes.readUInt16LE(26) & 0x3fff, height = bytes.readUInt16LE(28) & 0x3fff;
      return width && height ? { mimeType: 'image/webp', width, height } : null;
    }
    if (bytes.length >= 25 && format === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 0xff) return null;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) return null;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) return null;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) {
        const width = bytes.readUInt16BE(offset + 5), height = bytes.readUInt16BE(offset + 3);
        return width && height ? { mimeType: 'image/jpeg', width, height } : null;
      }
      offset += length;
    }
    return null;
  }
  return null;
}

export class ArtworkCache {
  private readonly entries = new Map<string, ArtworkResult>();
  private bytes = 0;
  private scope?: string;
  private revision?: string;
  private generation = 0;
  private selectionGeneration = 0;
  private lifetime = new AbortController();

  /** Scope identifies the player/item; revision tracks its content and advertised artwork metadata. */
  select(scope: string | undefined, revision?: string): void {
    if (scope === this.scope && revision === this.revision) return;
    if (scope !== this.scope) this.selectionGeneration++;
    this.scope = scope;
    this.revision = revision;
    this.generation++;
    this.entries.clear();
    this.bytes = 0;
  }

  close(): void {
    this.lifetime.abort(new Error('Artwork connection closed'));
    this.lifetime = new AbortController();
    this.scope = undefined;
    this.revision = undefined;
    this.entries.clear();
    this.bytes = 0;
  }

  async request(
    deviceId: string,
    options: ArtworkOptions,
    load: (width: number, height: number) => Promise<Record<string, unknown> | undefined>,
    matchesCurrentMetadata?: (item: Record<string, unknown>) => boolean,
  ): Promise<ArtworkResult | null> {
    const width = options.width ?? 400, height = options.height ?? 400;
    if (![width, height].every(value => Number.isSafeInteger(value) && value >= 0)) throw new RangeError('Artwork size must be a non-negative integer');
    if (options.remote) validateRemoteArtworkPolicy(options.remote);
    const signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    // URL results are deliberately not cached: every call must reapply its own network policy.
    const key = JSON.stringify([deviceId, this.scope, width, height]);
    const cached = this.scope ? this.entries.get(key) : undefined;
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return { ...cached, bytes: Buffer.from(cached.bytes) };
    }
    const initialScope = this.scope;
    const initialGeneration = this.generation;
    const initialSelection = this.selectionGeneration;
    // Node 20 does not provide Promise.withResolvers.
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
    });
    signal.addEventListener('abort', abort, { once: true });
    try {
      const item = await Promise.race([load(width, height), cancelled]);
      signal.throwIfAborted();
      if (initialGeneration !== this.generation) {
        // A first queue reply may establish the item, or enrich its metadata. More
        // than one change means an intervening update; a stale reply cannot undo it.
        const expectedSelection = initialScope === undefined && this.scope !== undefined
          ? initialSelection + 1 : initialSelection;
        if (this.generation !== initialGeneration + 1 || expectedSelection !== this.selectionGeneration ||
          !item || !matchesCurrentMetadata?.(item)) {
          throw new Error('Artwork item changed during request');
        }
      }
      const loadedGeneration = this.generation;
      if (!item) return null;
      const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata as Record<string, unknown> : {};
      const data = item.artworkData;
      let bytes: Buffer | undefined = data instanceof Uint8Array && data.byteLength > 0 && data.byteLength <= 4 * 1024 * 1024 ? Buffer.from(data) : undefined;
      let info = bytes ? imageInfo(bytes) : null;
      let source: ArtworkResult['source'] = 'device';
      if (!info && options.remote && typeof metadata.artworkURL === 'string') {
        const downloaded = await downloadArtwork(metadata.artworkURL, options.remote, signal);
        bytes = downloaded;
        info = imageInfo(downloaded);
        source = 'url';
      }
      signal.throwIfAborted();
      if (loadedGeneration !== this.generation) throw new Error('Artwork item changed during request');
      if (!bytes || !info) return null;
      for (const dimension of ['width', 'height'] as const) {
        const value = item[dimension === 'width' ? 'artworkDataWidth' : 'artworkDataHeight'] ?? metadata[dimension === 'width' ? 'artworkDataWidth' : 'artworkDataHeight'];
        if (info[dimension] === undefined && typeof value === 'number' && Number.isSafeInteger(value) && value > 0) info[dimension] = value;
      }
      const identity = createHash('sha256').update(JSON.stringify([deviceId, this.scope, this.revision, item.identifier]));
      if (typeof metadata.artworkIdentifier === 'string' && metadata.artworkIdentifier) identity.update(metadata.artworkIdentifier);
      else identity.update(bytes);
      const result: ArtworkResult = { id: identity.digest('hex'), bytes, ...info, source };
      if (source === 'device' && this.scope) {
        const currentKey = JSON.stringify([deviceId, this.scope, width, height]);
        const previous = this.entries.get(currentKey);
        if (previous) {
          this.bytes -= previous.bytes.length;
          this.entries.delete(currentKey);
        }
        while (this.entries.size >= 8 || this.bytes + bytes.length > 16 * 1024 * 1024) {
          const oldest = this.entries.keys().next().value!;
          this.bytes -= this.entries.get(oldest)!.bytes.length;
          this.entries.delete(oldest);
        }
        this.entries.set(currentKey, result);
        this.bytes += bytes.length;
        return { ...result, bytes: Buffer.from(bytes) };
      }
      return result;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}
