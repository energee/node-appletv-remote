import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { ArtworkCache } from '../artwork.js';
import { downloadArtwork } from '../artwork-network.js';

vi.mock('node:dns', () => ({ lookup: vi.fn() }));
vi.mock('node:https', () => ({ request: vi.fn() }));
const policy = { allowedOrigins: ['https://images.example.com'] };
const url = 'https://images.example.com/cover.png';
const signal = new AbortController().signal;
const png = Buffer.from('89504e470d0a1a0a00000000494844520000000100000001', 'hex');
let status = 200;
let headers: Record<string, string>;
let body: Buffer;
let hang = false;
let addresses: { address: string; family: number }[];
let sentOptions: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks(); status = 200; headers = {}; body = png; hang = false;
  addresses = [{ address: '93.184.216.34', family: 4 }];
  vi.mocked(lookup).mockImplementation(((_host: string, _options: unknown, callback: (error: Error | null, results: typeof addresses) => void) => callback(null, addresses)) as typeof lookup);
  // Event-based HTTPS mock exercises the actual policy/DNS callback and stream bounds.
  vi.mocked(request).mockImplementation(((target: URL, options: Record<string, unknown>, callback: (response: PassThrough) => void) => {
    sentOptions = options;
    const req = new EventEmitter() as EventEmitter & { end(): void };
    req.end = () => {
      const abortSignal = options.signal as AbortSignal;
      const abort = (): void => { req.emit('error', new Error('aborted')); };
      abortSignal.addEventListener('abort', abort, { once: true });
      const dns = options.lookup as (host: string, options: unknown, callback: (error: Error | null, address?: string, family?: number) => void) => void;
      dns(target.hostname, {}, error => {
        if (error) { queueMicrotask(() => req.emit('error', error)); return; }
        if (hang) return;
        queueMicrotask(() => {
          const response = Object.assign(new PassThrough(), { statusCode: status, headers });
          response.once('close', () => abortSignal.removeEventListener('abort', abort));
          callback(response); response.end(body);
        });
      });
    };
    return req;
  }) as unknown as typeof request);
});
afterEach(() => { vi.useRealTimers(); });

describe('explicit artwork URL policy', () => {
  it('downloads only explicitly allowed artwork without forwarding credentials or following redirects', async () => {
    expect(await downloadArtwork(url, policy, signal)).toEqual(png);
    expect(sentOptions).toMatchObject({ agent: false, family: 4, headers: { Accept: 'image/png, image/jpeg, image/gif, image/webp' } });
    expect(Object.keys(sentOptions.headers as object)).toEqual(['Accept']);
    status = 302; headers = { location: 'https://images.example.com/redirect.png' };
    await expect(downloadArtwork(url, policy, signal)).rejects.toThrow('redirects');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['http://images.example.com/a', 'file:///etc/passwd', 'https://other.example.com/a', 'https://user:password@images.example.com/a', 'https://images.example.com:8443/a', 'https://images.example.com/a#fragment'])('rejects disallowed URL %s before any network I/O', async value => {
    await expect(downloadArtwork(value, policy, signal)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', '2001:4860:4860::8888'])('rejects non-public or IPv6 DNS destinations %s', async address => {
    addresses = [{ address, family: address.includes(':') ? 6 : 4 }];
    await expect(downloadArtwork(url, policy, signal)).rejects.toThrow('public IPv4');
  });

  it('rejects mixed public/private DNS results and literal addresses that bypass lookup', async () => {
    addresses.push({ address: '127.0.0.1', family: 4 });
    await expect(downloadArtwork(url, policy, signal)).rejects.toThrow('public IPv4');
    vi.clearAllMocks();
    await expect(downloadArtwork('https://127.0.0.1/image', { allowedOrigins: ['https://127.0.0.1'] }, signal)).rejects.toThrow('public IPv4');
    expect(request).not.toHaveBeenCalled();
  });

  it('bounds declared and streamed byte counts and rejects compression', async () => {
    headers = { 'content-length': '100' };
    await expect(downloadArtwork(url, { ...policy, maxBytes: 10 }, signal)).rejects.toThrow('policy');
    headers = {};
    await expect(downloadArtwork(url, { ...policy, maxBytes: 10 }, signal)).rejects.toThrow('maxBytes');
    headers = { 'content-encoding': 'gzip' };
    await expect(downloadArtwork(url, policy, signal)).rejects.toThrow('compression');
  });

  it('cancels downloads and imposes a whole-request deadline', async () => {
    hang = true;
    const controller = new AbortController();
    const pending = downloadArtwork(url, policy, controller.signal);
    controller.abort(); await expect(pending).rejects.toThrow('aborted');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timeout = downloadArtwork(url, { ...policy, timeoutMs: 5 }, signal);
    const rejected = expect(timeout).rejects.toThrow('aborted');
    vi.advanceTimersByTime(4);
    expect((sentOptions.signal as AbortSignal).aborted).toBe(false);
    vi.advanceTimersByTime(1);
    await rejected;
    hang = false;
    expect(await downloadArtwork(url, policy, signal)).toEqual(png);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requires opt-in for fallback and reapplies each caller policy without caching downloaded bytes', async () => {
    const cache = new ArtworkCache(); cache.select('item');
    const load = vi.fn(async () => ({ metadata: { artworkURL: url } }));
    expect(await cache.request('device', {}, load)).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await cache.request('device', { remote: policy }, load)).toMatchObject({ source: 'url', mimeType: 'image/png' });
    await expect(cache.request('device', { remote: { allowedOrigins: ['https://different.example.com'] } }, load)).rejects.toThrow('not allowed');
    expect(request).toHaveBeenCalledTimes(1);
    body = Buffer.from('malformed');
    expect(await cache.request('device', { remote: policy }, load)).toBeNull();
  });

  it('does not publish a fallback result after an initially unknown item changes during download', async () => {
    const cache = new ArtworkCache();
    vi.mocked(lookup).mockImplementationOnce(((_host: string, _options: unknown, callback: (error: Error | null, results: typeof addresses) => void) => {
      callback(null, addresses);
      cache.select('next-track');
    }) as typeof lookup);
    await expect(cache.request('device', { remote: policy }, async () => ({ metadata: { artworkURL: url } }))).rejects.toThrow('item changed');
  });

  it('rejects a fallback result when the selected item changes away and back during DNS', async () => {
    const cache = new ArtworkCache(); cache.select('track');
    vi.mocked(lookup).mockImplementationOnce(((_host: string, _options: unknown, callback: (error: Error | null, results: typeof addresses) => void) => {
      callback(null, addresses);
      cache.select('other-track');
      cache.select('track');
    }) as typeof lookup);
    await expect(cache.request('device', { remote: policy }, async () => ({ metadata: { artworkURL: url } }))).rejects.toThrow('item changed');
  });

  it.each([{ allowedOrigins: [] }, { allowedOrigins: ['http://images.example.com'] }, { ...policy, maxBytes: 0 }, { ...policy, maxBytes: 4194305 }, { ...policy, timeoutMs: 30001 }])('validates policy before queue or network operations', async remote => {
    const load = vi.fn();
    await expect(new ArtworkCache().request('device', { remote }, load)).rejects.toThrow();
    expect(load).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
  });
});
