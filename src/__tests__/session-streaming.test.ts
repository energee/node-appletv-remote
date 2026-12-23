import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceSession } from '../session.js';
import type { DiscoveredDeviceInfo } from '../discovery.js';
import type { RaopStreamOptions } from '../raop/stream.js';

const state = vi.hoisted(() => ({
  playback: [] as Array<EventEmitter & { close: () => void; host: string; port: number; credentials: unknown; file?: string }>,
  audio: [] as Array<{ address: string; port: number; options?: RaopStreamOptions }>,
  legacy: [] as Array<{ credentials: unknown; playUrl: (...args: unknown[]) => Promise<void>; stop: () => Promise<void> }>,
  fail: false, pending: false,
  cleanup: undefined as Promise<void> | undefined,
}));
// Hoisted mock factory: the import intentionally supplies the provider-module boundary.
vi.mock('../airplay-playback.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { AirPlayPlaybackSession: class extends EventEmitter {
    closed = false;
    file?: string;
    constructor(readonly host: string, readonly port: number, readonly credentials: unknown) { super(); state.playback.push(this); }
    async playUrl() {
      if (state.fail) throw new Error('Authentication rejected');
      if (state.pending) {
        try { await new Promise<void>((resolve, reject) => this.once('close', () => reject(new Error('Canceled setup')))); }
        finally { await state.cleanup; }
      }
    }
    async playFile(path: string) { this.file = path; await this.playUrl(); }
    async getStatus() { return { state: 'playing' }; }
    close() { if (!this.closed) { this.closed = true; this.emit('close'); } }
  } };
});
// Hoisted factory keeps the standalone legacy provider at the same module test seam.
vi.mock('../legacy-airplay-playback.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { LegacyAirPlayPlaybackSession: class extends EventEmitter {
    constructor(_host: string, _port: number, readonly credentials: unknown) { super(); state.legacy.push(this); }
    playUrl = vi.fn(async (..._args: unknown[]) => { if (state.fail) throw new Error('Legacy authentication rejected'); });
    async playFile() {}
    async getStatus() { return { state: 'playing' }; }
    stop = vi.fn(async () => { this.close(); });
    close() { this.emit('close'); }
  } };
});

vi.mock('../raop/stream.js', () => ({ RaopStream: class {
  readonly profile = 'airplay2';
  options?: RaopStreamOptions;
  constructor(readonly address: string, readonly port: number) { state.audio.push(this); }
  async stream(_source: unknown, options: RaopStreamOptions) {
    this.options = options;
    if (state.fail) throw new Error('Authentication rejected');
    await new Promise<void>((resolve, reject) => {
      if (options.signal!.aborted) reject(options.signal!.reason);
      else options.signal!.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
    });
  }
  async setVolume() {}
  async setMetadata() {}
} }));
const keys = { clientId: 'controller', serverId: 'receiver', clientLTSK: Buffer.alloc(32), clientLTPK: Buffer.alloc(32), serverLTPK: Buffer.alloc(32) };
const device: DiscoveredDeviceInfo = {
  name: 'Receiver', address: '192.0.2.1', port: 7000, model: 'AppleTV6,2', deviceId: 'test',
  airplayTxt: { model: 'AppleTV6,2', osvers: '26.6', features: '0x1,0x30042' },
  raopAddress: '192.0.2.2', raopPort: 5000, raopTxt: { features: '0x0,0x10000' },
};
beforeEach(() => { state.playback.length = 0; state.audio.length = 0; state.legacy.length = 0; state.fail = state.pending = false; state.cleanup = undefined; });
async function session(info = device) {
  const value = new DeviceSession(info, { credentials: { airplay: keys }, transports: {} });
  await value.connect();
  return value;
}
describe('session-owned media', () => {
  it('uses service-specific endpoints and prevents overlapping ownership', async () => {
    const value = await session();
    const movie = await value.playFile('/media/movie.mp4');
    expect(state.playback[0]).toMatchObject({ host: device.address, port: 7000, credentials: keys, file: '/media/movie.mp4' });
    expect(value.activeStream).toBe(movie);
    expect(value.featureAvailability('setVolume')).toBe('unsupported');
    await expect(value.execute('pause')).rejects.toThrow('does not support');
    await expect(value.execute('setVolume', 30)).rejects.toThrow('does not support');
    expect(() => value.streamPcm(Buffer.alloc(4))).toThrow('already owns');
    await movie.stop();
    expect(value.activeStream).toBeUndefined();
    const audio = value.streamPcm(Buffer.alloc(4));
    expect(state.audio[0]).toMatchObject({ address: device.raopAddress, port: 5000, options: { credentials: keys } });
    await value.close();
    await expect(audio.completion).rejects.toThrow();
    expect(value.activeStream).toBeUndefined();
  });
  it('does not attach the AirPlay pairing when a dual-profile receiver is explicitly used as legacy', async () => {
    const value = await session();
    try {
      const audio = value.streamPcm(Buffer.alloc(4), { protocolVersion: '1' });
      expect(state.audio[0].options).toMatchObject({ protocolVersion: '1', credentials: undefined });
      await audio.stop();
    } finally { await value.close(); }
  });
  it('rejects absent providers without dispatch and never retries bad credentials', async () => {
    const value = await session({ ...device, raopPort: undefined });
    expect(() => value.streamPcm(Buffer.alloc(4))).toThrow('No RAOP');
    state.fail = true;
    await expect(value.playUrl('https://example.test/movie')).rejects.toThrow('Authentication rejected');
    expect(state.playback).toHaveLength(1);
    expect(state.legacy).toHaveLength(0);
    expect(value.activeStream).toBeUndefined();
    await value.close();
  });
  it('aborts setup, releases ownership, and ignores a stale completion notice', async () => {
    const value = await session();
    state.pending = true;
    const cancel = new AbortController();
    const pending = value.playUrl('https://example.test/movie', 0, { signal: cancel.signal });
    cancel.abort();
    await expect(pending).rejects.toThrow('Canceled setup');
    state.pending = false;
    const next = await value.playUrl('https://example.test/next');
    state.playback[0].emit('end');
    expect(value.activeStream).toBe(next);
    state.playback[1].emit('end');
    await next.completion;
    expect(value.activeStream).toBeUndefined();
    await value.close();
  });
  it('honors per-call overrides over the session mode and dispatches legacy exactly once', async () => {
    const value = new DeviceSession(device, {
      transports: {}, playbackMode: 'modern', credentials: { airplay: keys, legacyAirplay: null },
    });
    await value.connect();
    const playback = await value.playUrl('https://example.test/movie', 5, { mode: 'legacy', duration: 20 });
    expect(playback.mode).toBe('legacy');
    expect(state.playback).toHaveLength(0);
    expect(state.legacy[0].playUrl).toHaveBeenCalledWith('https://example.test/movie', 5, { mode: 'legacy', duration: 20 });
    await value.execute('stop');
    expect(state.legacy[0].stop).toHaveBeenCalledOnce();
    state.fail = true;
    await expect(value.playUrl('https://example.test/movie', 0, { mode: 'legacy' })).rejects.toThrow('Legacy authentication rejected');
    expect(state.legacy).toHaveLength(2);
    expect(state.playback).toHaveLength(0);
    await value.close();
  });

  it('rejects ambiguity and incompatible credentials before constructing a provider', async () => {
    const value = await session({ ...device, airplayTxt: undefined });
    await expect(value.playUrl('https://example.test/movie')).rejects.toThrow('Ambiguous');
    await expect(value.playUrl('https://example.test/movie', 0, { mode: 'legacy' })).rejects.toThrow('HAP credentials cannot');
    expect(state.playback).toHaveLength(0);
    expect(state.legacy).toHaveLength(0);
    await value.close();
    const legacy = new DeviceSession({ ...device, model: 'AppleTV3,2', airplayTxt: { features: '0x1' } }, {
      transports: {}, credentials: { legacyAirplay: null },
    });
    await legacy.connect();
    await expect(legacy.playUrl('https://example.test/movie', 0, { mode: 'modern' })).rejects.toThrow('requires AirPlay HAP');
    await expect(legacy.playUrl('https://example.test/movie', 0, { startupTimeoutMs: 10 })).rejects.toThrow('startup confirmation');
    const playback = await legacy.playUrl('https://example.test/movie');
    expect(playback.mode).toBe('legacy');
    await legacy.close();
  });

  it.each(['abort', 'close'] as const)('retains setup ownership and waits for cleanup on %s', async action => {
    const value = await session();
    state.pending = true;
    let cleanup!: () => void;
    state.cleanup = new Promise<void>(resolve => { cleanup = resolve; });
    const cancel = new AbortController();
    const setup = value.playFile('/media/movie.mp4', 0, { signal: cancel.signal });
    const rejected = expect(setup).rejects.toThrow('Canceled setup');
    const handle = value.activeStream!;
    let completed = false;
    const completion = handle.completion.catch(() => {}).then(() => { completed = true; });
    if (action === 'abort') cancel.abort();
    const closing = value.close();
    expect(value.activeStream).toBe(handle);
    await Promise.resolve();
    expect(completed).toBe(false);
    cleanup();
    await Promise.all([closing, completion, rejected]);
    expect(value.activeStream).toBeUndefined();
    await expect(handle.completion).rejects.toThrow();
  });

  it('cancels in-flight local-file setup on idempotent session close', async () => {
    const value = await session();
    state.pending = true;
    const setup = value.playFile('/media/movie.mp4');
    await value.close();
    await expect(setup).rejects.toThrow('Canceled setup');
    await value.close();
    expect(value.activeStream).toBeUndefined();
  });
});
