import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mediaArguments, MediaPlaybackError, runMediaPlayback, type MediaSession } from '../cli/airplay-media.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error('Aborted')); };
    const timer = setTimeout(() => { options?.signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    options?.signal?.addEventListener('abort', abort, { once: true });
  }),
}));

function session(): MediaSession {
  return { state: undefined, playUrl: vi.fn().mockResolvedValue(undefined), playFile: vi.fn().mockResolvedValue(undefined), getStatus: vi.fn().mockResolvedValue({ state: 'idle' }), close: vi.fn() };
}
const args = () => mediaArguments(['https://user:password@example.test/movie?token=private', 'Living Room', '--position', '1.25']);
beforeEach(() => { vi.useFakeTimers(); process.exitCode = undefined; });
afterEach(() => { vi.useRealTimers(); process.exitCode = undefined; });

describe('AirPlay URL command arguments', () => {
  it.each([
    [], ['broken'], ['file:///etc/passwd'], ['ftp://example.test/movie'], ['https://example.test', ' '],
    ['https://example.test', '--position', '-1'], ['https://example.test', '--position', '1e3'],
    ['https://example.test', '--position', 'Infinity'], ['https://example.test', '--position', '9007199254740992'],
    ['https://example.test', '--timeout', '0'], ['https://example.test', '--startup-timeout', '2147484'],
    ['https://example.test', '--position', '1', '--position', '2'], ['https://example.test', '--unknown', '1'],
  ])('rejects invalid arguments without echoing sensitive input: %j', (...input) => {
    expect(() => mediaArguments(input)).toThrow();
  });
  it('preserves HTTP credentials for the receiver, fractional seconds and whole device names', () => {
    expect(args()).toMatchObject({ source: 'https://user:password@example.test/movie?token=private', device: 'Living Room', position: 1.25 });
  });
});

it('separates queue acceptance from observed playback and does not treat idle as completion', async () => {
  const playback = session();
  const report = vi.fn();
  let complete = false;
  const pending = runMediaPlayback(args(), async () => playback, report).then(result => { complete = true; return result; });
  await vi.advanceTimersByTimeAsync(0);
  expect(report.mock.calls).toEqual([['accepted']]);
  expect(playback.close).not.toHaveBeenCalled();
  vi.mocked(playback.getStatus).mockResolvedValue({ state: 'paused' });
  await vi.advanceTimersByTimeAsync(500);
  expect(report.mock.calls).toEqual([['accepted'], ['playing']]);
  vi.mocked(playback.getStatus).mockResolvedValue({ state: 'idle' });
  await vi.advanceTimersByTimeAsync(500);
  expect(complete).toBe(false);
  Object.assign(playback, { state: 'stopped' });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toEqual({ accepted: true, observedPlayback: true, reason: 'completed' });
  expect(playback.close).toHaveBeenCalledOnce();
});

it('sanitizes queue rejection and closes the independent session', async () => {
  const playback = session();
  vi.mocked(playback.playUrl).mockRejectedValue(new Error('https://user:password@example.test/?token=private credential-secret'));
  const report = vi.fn();
  const error = await runMediaPlayback(args(), async () => playback, report).catch(error => error);
  expect(error).toBeInstanceOf(MediaPlaybackError);
  expect(error).toMatchObject({ code: 'playback_failed', accepted: false, observedPlayback: false });
  expect(error.message).not.toMatch(/password|private|credential-secret|https:/);
  expect(report).not.toHaveBeenCalled();
  expect(playback.close).toHaveBeenCalledOnce();
});

it('closes accepted but unconfirmed playback at the startup deadline', async () => {
  const playback = session();
  const pending = runMediaPlayback(args(), async () => playback, vi.fn()).catch(error => error);
  await vi.advanceTimersByTimeAsync(15000);
  expect(await pending).toMatchObject({ code: 'playback_timeout', accepted: true, observedPlayback: false });
  expect(playback.close).toHaveBeenCalled();
});

it('closes a receiver that stops before startup without claiming playback', async () => {
  const playback = session();
  Object.assign(playback, { state: 'stopped' });
  expect(await runMediaPlayback(args(), async () => playback, vi.fn()).catch(error => error))
    .toMatchObject({ accepted: true, observedPlayback: false, code: 'playback_failed' });
  expect(playback.close).toHaveBeenCalledOnce();
});

it('finishes a pushed stop without requesting another status reply', async () => {
  const playback = session();
  vi.mocked(playback.getStatus).mockResolvedValue({ state: 'playing' });
  const pending = runMediaPlayback(args(), async () => playback, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  Object.assign(playback, { state: 'stopped' });
  vi.mocked(playback.getStatus).mockRejectedValue(new Error('receiver no longer answers'));
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toEqual({ accepted: true, observedPlayback: true, reason: 'completed' });
  expect(playback.getStatus).toHaveBeenCalledOnce();
  expect(playback.close).toHaveBeenCalledOnce();
});

it('observes pushed playback and stop while a status request is unanswered', async () => {
  const playback = session();
  vi.mocked(playback.getStatus).mockReturnValue(new Promise(() => {}));
  const report = vi.fn();
  const pending = runMediaPlayback(args(), async () => playback, report);
  await vi.advanceTimersByTimeAsync(0);
  Object.assign(playback, { state: 'playing' });
  await vi.advanceTimersByTimeAsync(500);
  expect(report.mock.calls).toEqual([['accepted'], ['playing']]);
  // Playback was confirmed by the push, so the startup deadline must no longer apply.
  await vi.advanceTimersByTimeAsync(15000);
  Object.assign(playback, { state: 'stopped' });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toEqual({ accepted: true, observedPlayback: true, reason: 'completed' });
  expect(playback.getStatus).toHaveBeenCalledOnce();
  expect(playback.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('closes playback if reporting a pushed state fails during an unanswered status request', async () => {
  const playback = session();
  vi.mocked(playback.getStatus).mockReturnValue(new Promise(() => {}));
  const pending = runMediaPlayback(args(), async () => playback, phase => {
    if (phase === 'playing') throw new Error('output closed');
  }).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  Object.assign(playback, { state: 'playing' });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toMatchObject({ code: 'playback_failed', accepted: true, observedPlayback: true });
  expect(playback.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for asynchronous media cleanup and redacts private filesystem failures', async () => {
  const playback = session();
  let rejectCleanup!: (error: Error) => void;
  vi.mocked(playback.close).mockImplementation(() => new Promise<void>((_, reject) => { rejectCleanup = reject; }));
  vi.mocked(playback.getStatus).mockResolvedValue({ state: 'playing' });
  const pending = runMediaPlayback(args(), async () => playback, vi.fn());
  const failure = expect(pending).rejects.toMatchObject({
    message: 'Playback cleanup failed', code: 'playback_failed', observedPlayback: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  Object.assign(playback, { state: 'stopped' });
  await vi.advanceTimersByTimeAsync(500);
  rejectCleanup(new Error('Failed to remove /private/movie'));
  await failure;
});

it('cleans up a disconnected receiver after observed playback', async () => {
  const playback = session();
  vi.mocked(playback.getStatus).mockResolvedValueOnce({ state: 'playing' }).mockRejectedValue(new Error('connection closed'));
  const pending = runMediaPlayback(args(), async () => playback, vi.fn()).catch(error => error);
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toMatchObject({ code: 'playback_failed', accepted: true, observedPlayback: true });
  expect(playback.close).toHaveBeenCalledOnce();
});

it.each(['SIGINT', 'SIGTERM'] as const)('interrupts pending setup on %s and restores signal handlers', async signal => {
  const playback = session();
  vi.mocked(playback.playUrl).mockReturnValue(new Promise(() => {}));
  const listeners = process.listenerCount(signal);
  const pending = runMediaPlayback(args(), async () => playback, vi.fn()).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  process.emit(signal);
  expect(await pending).toMatchObject({ code: 'cancelled', accepted: false, observedPlayback: false });
  expect(playback.close).toHaveBeenCalled();
  expect(process.exitCode).toBe(signal === 'SIGINT' ? 130 : 143);
  expect(process.listenerCount(signal)).toBe(listeners);
});

it('cancels active playback through the owning JSON command signal', async () => {
  const playback = session();
  vi.mocked(playback.getStatus).mockResolvedValue({ state: 'playing' });
  const parent = new AbortController();
  const pending = runMediaPlayback(args(), async () => playback, vi.fn(), parent.signal).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  parent.abort();
  expect(await pending).toMatchObject({ code: 'cancelled', accepted: true, observedPlayback: true });
  expect(playback.close).toHaveBeenCalled();
});

it('bounds setup and active playback with the total lifetime timeout', async () => {
  const playback = session();
  vi.mocked(playback.getStatus).mockResolvedValue({ state: 'playing' });
  const pending = runMediaPlayback({ ...args(), timeoutMs: 1000 }, async () => playback, vi.fn()).catch(error => error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toMatchObject({ code: 'playback_timeout', accepted: true, observedPlayback: true });
  expect(playback.close).toHaveBeenCalled();
});

it.each(['0.0.0.0', '::', 'localhost', 'fe80::1%en0', ''])('rejects unsafe local listener addresses: %s', address => {
  expect(() => mediaArguments(['/media/movie.mp4', '--address', address], 'file')).toThrow(/Invalid local media address/);
});

it('validates real files before selecting a receiver and cancels a spaced path without URL playback', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'atv-cli-media-'));
  const path = join(directory, 'a movie with spaces.mp4');
  const playback = session();
  const resolve = vi.fn(async () => playback);
  try {
    await writeFile(path, 'abcdef');
    for (const invalid of [join(directory, 'missing.mp4'), directory]) {
      const error = await runMediaPlayback(mediaArguments([invalid], 'file'), resolve, vi.fn()).catch(error => error);
      expect(error).toMatchObject({ code: 'invalid_media_file', accepted: false, observedPlayback: false });
    }
    expect(resolve).not.toHaveBeenCalled();
    const controller = new AbortController();
    let observed!: () => void;
    const playing = new Promise<void>(value => { observed = value; });
    vi.mocked(playback.getStatus).mockResolvedValue({ state: 'playing' });
    const pending = runMediaPlayback(mediaArguments([path, '--address', '127.0.0.1'], 'file'), resolve,
      phase => { if (phase === 'playing') observed(); }, controller.signal).catch(error => error);
    await playing;
    expect(playback.playFile).toHaveBeenCalledWith(path, 0, { address: '127.0.0.1' });
    expect(playback.playUrl).not.toHaveBeenCalled();
    controller.abort();
    expect(await pending).toMatchObject({ code: 'cancelled', accepted: true, observedPlayback: true });
    expect(playback.close).toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('closes late resolution after cancellation without starting playback', async () => {
  const playback = session();
  let resolve!: (value: MediaSession) => void;
  const pending = runMediaPlayback(args(), () => new Promise(value => { resolve = value; }), vi.fn()).catch(error => error);
  process.emit('SIGINT');
  expect(await pending).toMatchObject({ code: 'cancelled' });
  resolve(playback);
  await vi.advanceTimersByTimeAsync(0);
  expect(playback.close).toHaveBeenCalledOnce();
  expect(playback.playUrl).not.toHaveBeenCalled();
});
