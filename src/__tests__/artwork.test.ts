import { describe, it, expect, vi } from 'vitest';
import { ArtworkCache } from '../artwork.js';
import { AppleTV } from '../appletv.js';
import { MessageType } from '../mrp/messages.js';

function png(size = 24): Buffer {
  const bytes = Buffer.alloc(size);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.write('IHDR', 12); bytes.writeUInt32BE(200, 16); bytes.writeUInt32BE(100, 20);
  return bytes;
}
function selectedCache(): ArtworkCache {
  const cache = new ArtworkCache(); cache.select('track'); return cache;
}

describe('current-item artwork', () => {
  it('returns stable identity and parsed dimensions without repeating the queue request', async () => {
    const cache = selectedCache();
    const load = vi.fn(async () => ({ identifier: 'track', artworkData: png(), metadata: { artworkMIMEType: 'image/wrong' } }));
    const first = await cache.request('device', {}, load);
    expect(first).toMatchObject({ mimeType: 'image/png', width: 200, height: 100, source: 'device' });
    first!.bytes.fill(0);
    const second = await cache.request('device', {}, load);
    expect(second!.id).toBe(first!.id);
    expect(second!.bytes).toEqual(png());
    expect(load).toHaveBeenCalledTimes(1);
    await cache.request('device', { width: 200, height: 0 }, load);
    expect(load).toHaveBeenLastCalledWith(200, 0);
    await cache.request('another-device', {}, load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('scopes identity and cache to item and device, preserving advertised artwork identity across sizes', async () => {
    const cache = selectedCache();
    const load = vi.fn(async () => ({ identifier: 'track', artworkData: png(), metadata: { artworkIdentifier: 'album-cover' } }));
    const first = await cache.request('device', {}, load);
    expect((await cache.request('device', { width: 100 }, load))!.id).toBe(first!.id);
    cache.select('other-track');
    expect((await cache.request('device', {}, load))!.id).not.toBe(first!.id);
    cache.close(); cache.select('other-track');
    await cache.request('device', {}, load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('evicts least-recently-used entries by count and bytes', async () => {
    const cache = selectedCache();
    const load = vi.fn(async () => ({ artworkData: png() }));
    for (let width = 1; width <= 9; width++) await cache.request('device', { width }, load);
    await cache.request('device', { width: 1 }, load);
    expect(load).toHaveBeenCalledTimes(10);
    const large = selectedCache();
    const loadLarge = vi.fn(async () => ({ artworkData: png(4 * 1024 * 1024) }));
    for (let width = 1; width <= 5; width++) await large.request('device', { width }, loadLarge);
    await large.request('device', { width: 1 }, loadLarge);
    expect(loadLarge).toHaveBeenCalledTimes(6);
  });

  it.each([undefined, {}, { artworkData: Buffer.alloc(0) }, { artworkData: Buffer.from('not an image') }, { artworkData: Buffer.from([0xff, 0xd8, 0xff, 0]) }, { artworkData: Buffer.from('RIFFxxxxWEBP') }, { artworkData: png(4 * 1024 * 1024 + 1) }])('does not cache absent, malformed or oversized artwork', async item => {
    const cache = selectedCache(); const load = vi.fn(async () => item);
    expect(await cache.request('device', {}, load)).toBeNull();
    expect(await cache.request('device', {}, load)).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never reuses a result with unknown current-item identity', async () => {
    const cache = new ArtworkCache(); const load = vi.fn(async () => ({ artworkData: png() }));
    await cache.request('device', {}, load); await cache.request('device', {}, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid dimensions before requesting', async value => {
    const cache = selectedCache(), load = vi.fn();
    await expect(cache.request('device', { width: value }, load)).rejects.toThrow('size');
    await expect(cache.request('device', { height: value }, load)).rejects.toThrow('size');
    expect(load).not.toHaveBeenCalled();
  });

  it('cancels pending requests and rejects stale results without caching them', async () => {
    const cache = selectedCache();
    const controller = new AbortController();
    // Deferred replies use the Node 20-compatible Promise constructor.
    let resolvePending!: (item: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>(resolve => { resolvePending = resolve; });
    const result = cache.request('device', { signal: controller.signal }, () => pending);
    controller.abort(new Error('cancelled'));
    await expect(result).rejects.toThrow('cancelled');
    resolvePending({ artworkData: png() });
    let resolveStale!: (item: Record<string, unknown>) => void;
    const stale = new Promise<Record<string, unknown>>(resolve => { resolveStale = resolve; });
    const staleResult = cache.request('device', {}, () => stale);
    cache.select('new-track'); resolveStale({ artworkData: png() });
    await expect(staleResult).rejects.toThrow('item changed');
    const closedResult = cache.request('device', {}, () => new Promise<Record<string, unknown>>(() => {}));
    cache.close(); await expect(closedResult).rejects.toThrow('connection closed');
    const preaborted = new AbortController(); preaborted.abort();
    const load = vi.fn();
    await expect(cache.request('device', { signal: preaborted.signal }, load)).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });

  it('rejects a pending result when the selected item changes away and back', async () => {
    const cache = selectedCache();
    let resolve!: (item: Record<string, unknown>) => void;
    const pending = cache.request('device', {}, () => new Promise(value => { resolve = value; }));
    cache.select('another-track');
    cache.select('track');
    resolve({ artworkData: png() });
    await expect(pending).rejects.toThrow('item changed');
    const load = vi.fn(async () => ({ artworkData: png() }));
    expect(await cache.request('device', {}, load)).not.toBeNull();
    expect(load).toHaveBeenCalledOnce();
  });

  it('requests and returns the selected queue item rather than the first item', async () => {
    const atv = new AppleTV({ name: 'test', address: '192.0.2.1', port: 7000, deviceId: 'device', model: 'AppleTV6,2' });
    const internals = atv as unknown as { connection: { close(): void }; handleMRPMessage(message: Record<string, unknown>): void };
    internals.connection = { close: vi.fn() };
    const response = { type: MessageType.SetState, '.setStateMessage': { playbackQueue: {
      location: 1,
      contentItems: [{ identifier: 'previous' }, { identifier: 'current', artworkData: png() }],
    } } };
    internals.handleMRPMessage(response);
    const queue = vi.spyOn(atv, 'requestPlaybackQueue').mockImplementation(async () => {
      internals.handleMRPMessage(response);
      return response;
    });
    try {
      expect(await atv.requestArtwork()).toEqual(png());
      expect(queue).toHaveBeenCalledWith(expect.objectContaining({ location: 1 }));
      expect(await atv.requestArtwork()).toEqual(png());
      expect(queue).toHaveBeenCalledOnce();
    } finally { await atv.close(); }
  });

  it.each([[160, 0, 160, 160], [0, 180, 180, 180], [200, 150, 200, 150]])(
    'requests a usable MRP bounding box for %i by %i', async (width, height, expectedWidth, expectedHeight) => {
      const atv = new AppleTV({ name: 'test', address: '192.0.2.1', port: 7000, deviceId: 'device', model: 'AppleTV6,2' });
      const internals = atv as unknown as { connection: { close(): void }; handleMRPMessage(message: Record<string, unknown>): void };
      internals.connection = { close: vi.fn() };
      vi.spyOn(atv, 'requestPlaybackQueue').mockImplementation(async options => {
        const valid = options?.artworkWidth === expectedWidth && options.artworkHeight === expectedHeight;
        const response = { type: MessageType.SetState, '.setStateMessage': { playbackQueue: {
          contentItems: [{ identifier: 'current', artworkData: valid ? png() : undefined }],
        } } };
        internals.handleMRPMessage(response);
        return response;
      });
      try { expect(await atv.requestArtwork(width, height)).toEqual(png()); }
      finally { await atv.close(); }
    },
  );

  it('integrates Buffer compatibility, queue-item changes and disconnect invalidation', async () => {
    const atv = new AppleTV({ name: 'test', address: '192.0.2.1', port: 7000, deviceId: 'device', model: 'AppleTV6,2' });
    // Inject the transport boundary without opening a physical device connection.
    const internals = atv as unknown as { connection: { close(): void }; handleMRPMessage(message: Record<string, unknown>): void };
    internals.connection = { close: vi.fn() };
    let identifier = 'one';
    const queue = vi.spyOn(atv, 'requestPlaybackQueue').mockImplementation(async () => {
      const response = { type: MessageType.SetState, '.setStateMessage': { playbackQueue: { contentItems: [{ identifier, artworkData: png(), metadata: { title: 'Same title' } }] } } };
      internals.handleMRPMessage(response); return response;
    });
    expect(await atv.requestArtwork()).toEqual(png());
    expect(await atv.requestArtwork()).toEqual(png());
    expect(queue).toHaveBeenCalledTimes(1);
    identifier = 'two';
    internals.handleMRPMessage({ type: MessageType.SetState, '.setStateMessage': { playbackQueue: { contentItems: [{ identifier, metadata: { title: 'Same title' } }] } } });
    await atv.requestArtworkInfo(); expect(queue).toHaveBeenCalledTimes(2);
    queue.mockResolvedValueOnce({ '.setStateMessage': { playerPath: { client: { bundleIdentifier: 'inactive.app' } }, playbackQueue: { contentItems: [{ identifier, artworkData: png() }] } } });
    await expect(atv.requestArtworkInfo({ width: 100 })).rejects.toThrow('selected player/item');
    await atv.close();
    await expect(atv.requestArtworkInfo()).rejects.toThrow('Not connected');
  });
});
