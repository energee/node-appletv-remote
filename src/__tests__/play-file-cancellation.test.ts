import { afterEach, expect, it, vi } from 'vitest';
import { promises as fs, type ReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type * as Dns from 'node:dns/promises';
import { AirPlayPlaybackSession } from '../airplay-playback.js';
import { DeviceSession } from '../session.js';

const dns = vi.hoisted(() => ({
  pending: undefined as Promise<{ address: string; family: number }> | undefined,
}));
vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof Dns>();
  return { ...actual, lookup: (...args: Parameters<typeof actual.lookup>) => dns.pending ?? actual.lookup(...args) };
});

const credentials = {
  clientId: 'synthetic-controller', serverId: 'synthetic-receiver',
  clientLTSK: Buffer.alloc(32, 1), clientLTPK: Buffer.alloc(32, 2), serverLTPK: Buffer.alloc(32, 3),
};
afterEach(() => { vi.restoreAllMocks(); dns.pending = undefined; });

it.each(['modern', 'legacy'] as const)('session close cancels a pending %s route lookup without opening a late file', async mode => {
  let finishLookup!: (value: { address: string; family: number }) => void;
  dns.pending = new Promise(resolve => { finishLookup = resolve; });
  const open = vi.spyOn(fs, 'open');
  const device = {
    name: 'Synthetic', address: 'receiver.test', port: 1, model: 'AppleTV6,2', deviceId: 'test',
    airplayTxt: { osvers: '26.6', features: '0x1,0x30042' },
  };
  const session = new DeviceSession(device, {
    credentials: { airplay: credentials, legacyAirplay: null }, transports: {}, playbackMode: mode,
  });
  await session.connect();
  const pending = session.playFile('/unused/file');
  const rejected = expect(pending).rejects.toThrow('closed');
  try {
    await session.close();
    await rejected;
    expect(session.activeStream).toBeUndefined();
    finishLookup({ address: '127.0.0.1', family: 4 });
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
  } finally {
    finishLookup({ address: '127.0.0.1', family: 4 });
    await session.close();
    await pending.catch(() => {});
  }
});

it('session close waits for canceled snapshot cleanup before relinquishing ownership', async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'atv-session-cancel-'));
  const path = join(directory, 'media');
  await fs.writeFile(path, 'abcdef');
  const stalled = new PassThrough();
  let started!: () => void;
  const copying = new Promise<void>(resolve => { started = resolve; });
  let removing!: () => void;
  const cleanupStarted = new Promise<void>(resolve => { removing = resolve; });
  let release!: () => void;
  const cleanupAllowed = new Promise<void>(resolve => { release = resolve; });
  const open = fs.open;
  const rm = fs.rm;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    vi.spyOn(handle, 'createReadStream').mockImplementationOnce(() => {
      started();
      return stalled as unknown as ReadStream;
    });
    return handle;
  });
  vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
    if (String(args[0]).includes('node-atv-media-')) {
      removing();
      await cleanupAllowed;
    }
    return rm(...args);
  });
  const session = new DeviceSession({
    name: 'Synthetic', address: '127.0.0.1', port: 1, model: 'AppleTV6,2', deviceId: 'test',
  }, { credentials: { airplay: credentials }, transports: {}, playbackMode: 'modern' });
  await session.connect();
  const pending = session.playFile(path, 0, { address: '127.0.0.1' });
  const rejected = expect(pending).rejects.toThrow();
  try {
    await copying;
    const handle = session.activeStream;
    let closed = false;
    const closing = session.close().then(() => { closed = true; });
    await cleanupStarted;
    expect(stalled.destroyed).toBe(true);
    expect(closed).toBe(false);
    expect(session.activeStream).toBe(handle);
    release();
    await Promise.all([closing, rejected]);
    expect(session.activeStream).toBeUndefined();
  } finally {
    release();
    await session.close();
    stalled.destroy();
    await pending.catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

it('close cancels an in-progress local-file snapshot and releases its owned read stream', async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'atv-cancel-file-'));
  const path = join(directory, 'media');
  await fs.writeFile(path, 'abcdef');
  const stalled = new PassThrough();
  // The snapshot pipeline needs only a Readable; this controlled source models a file read that has not finished.
  const fileStream = stalled as unknown as ReadStream;
  let started!: () => void;
  const copying = new Promise<void>(resolve => { started = resolve; });
  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    vi.spyOn(handle, 'createReadStream').mockImplementationOnce(() => {
      started();
      return fileStream;
    });
    return handle;
  });
  const playback = new AirPlayPlaybackSession('127.0.0.1', 1, credentials);
  const pending = playback.playFile(path, 0, { address: '127.0.0.1' });
  let rejected = false;
  const settled = pending.then(() => { throw new Error('Canceled playback must reject'); }, () => { rejected = true; });
  try {
    await copying;
    playback.close();
    await vi.waitFor(() => {
      expect(stalled.destroyed).toBe(true);
      expect(rejected).toBe(true);
    });
    await settled;
  } finally {
    playback.close();
    stalled.destroy(new Error('Stop controlled file source'));
    await pending.catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
  }
});
