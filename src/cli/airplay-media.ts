import { setTimeout as delay } from 'node:timers/promises';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import type { AirPlayPlaybackStatus } from '../airplay-playback.js';

export interface MediaArguments {
  kind: 'url' | 'file';
  source: string;
  address?: string;
  device?: string;
  position: number;
  startupTimeoutMs: number;
  timeoutMs: number;
}

/** Parse before reading credentials, discovering receivers, or opening connections. */
export function mediaArguments(args: string[], kind: MediaArguments['kind'] = 'url'): MediaArguments {
  const positional: string[] = [];
  const options = new Map<string, number>();
  let address: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (!value.startsWith('--')) { positional.push(value); continue; }
    if (kind === 'file' && value === '--address' && address === undefined) {
      address = args[++index] ?? '';
      if (!isIP(address) || address.includes('%') || address === '0.0.0.0' || (isIP(address) === 6 && /^[.:0]+$/.test(address))) {
        throw new Error('Invalid local media address: expected a concrete unscoped IP address');
      }
      continue;
    }
    if (!['--position', '--startup-timeout', '--timeout'].includes(value) || options.has(value)) throw new Error('Invalid playback option');
    const input = args[++index] ?? '';
    const number = Number(input);
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(input) || !Number.isFinite(number) ||
        !Number.isSafeInteger(Math.round(number * 1000)) ||
        (value !== '--position' && (number <= 0 || number * 1000 > 0x7fffffff))) throw new Error('Invalid playback numeric argument');
    options.set(value, number);
  }
  if (positional.length < 1 || positional.length > 2 || positional.some(value => !value.trim())) throw new Error(`Usage: atv play-${kind} <${kind === 'url' ? 'http(s)-url' : 'path'}> [device] [--position <seconds>] [--startup-timeout <seconds>] [--timeout <seconds>]${kind === 'file' ? ' [--address <local-ip>]' : ''}`);
  let source = positional[0];
  if (kind === 'url') {
    let url: URL;
    try { url = new URL(source); } catch { throw new Error('Invalid media URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error('Invalid media URL: expected HTTP or HTTPS');
    source = url.href;
  }
  return { kind, source, address, device: positional[1], position: options.get('--position') ?? 0,
    startupTimeoutMs: (options.get('--startup-timeout') ?? 15) * 1000,
    timeoutMs: (options.get('--timeout') ?? 86400) * 1000 };
}

export interface MediaSession {
  readonly state: string | undefined;
  playUrl(url: string, position: number): Promise<void>;
  playFile(path: string, position: number, options: { address?: string }): Promise<void>;
  getStatus(): Promise<AirPlayPlaybackStatus>;
  close(): void | Promise<void>;
}
export interface MediaResult {
  accepted: boolean;
  observedPlayback: boolean;
  reason: 'completed';
}

/** Deliberately never carries the receiver's raw error, media URL, or credential material. */
export class MediaPlaybackError extends Error {
  constructor(readonly code: string, message: string, readonly accepted: boolean, readonly observedPlayback: boolean) { super(message); }
}

/** Fail before discovery or listener creation, without echoing a potentially private local path. */
async function validateMediaFile(path: string): Promise<void> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error('Not a regular file');
    } finally {
      await file.close();
    }
  } catch {
    throw new MediaPlaybackError('invalid_media_file', 'Local media must be an existing readable regular file', false, false);
  }
}

/** Independent of DeviceSession: one owner, no provider fallback, and no requeue/retry. */
export async function runMediaPlayback(
  args: MediaArguments,
  resolve: (signal: AbortSignal) => Promise<MediaSession>,
  report: (phase: 'accepted' | 'playing') => void,
  parentSignal?: AbortSignal,
): Promise<MediaResult> {
  const controller = new AbortController();
  let session: MediaSession | undefined;
  let accepted = false;
  let observedPlayback = false;
  let timedOut = false;
  let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
  const cancel = () => { controller.abort(); session?.close(); };
  const interrupt = () => { interrupted = 'SIGINT'; cancel(); };
  const terminate = () => { interrupted = 'SIGTERM'; cancel(); };
  if (!parentSignal) {
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
  }
  parentSignal?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(() => { timedOut = true; cancel(); }, args.timeoutMs);
  let startup: NodeJS.Timeout | undefined;
  function observePlayback(state: string | undefined): void {
    if (!observedPlayback && (state === 'playing' || state === 'paused')) {
      observedPlayback = true;
      clearTimeout(startup);
      report('playing');
    }
  }
  // Race owned work against cancellation even when resolution or a receiver request is pending.
  let rejectCancelled: (error: Error) => void = () => {};
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
  cancelled.catch(() => {});
  const aborted = () => rejectCancelled(new Error('Playback cancelled'));
  controller.signal.addEventListener('abort', aborted, { once: true });
  const wait = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
  try {
    if (parentSignal?.aborted) cancel();
    controller.signal.throwIfAborted();
    if (args.kind === 'file') {
      await wait(validateMediaFile(args.source));
      controller.signal.throwIfAborted();
    }
    const resolving = resolve(controller.signal).then(value => {
      session = value;
      if (controller.signal.aborted) value.close();
      return value;
    });
    session = await wait(resolving);
    controller.signal.throwIfAborted();
    await wait(args.kind === 'file'
      ? session.playFile(args.source, args.position, { address: args.address })
      : session.playUrl(args.source, args.position));
    accepted = true;
    report('accepted');
    startup = setTimeout(() => { timedOut = true; cancel(); }, args.startupTimeoutMs);
    while (true) {
      controller.signal.throwIfAborted();
      observePlayback(session.state);
      let status: AirPlayPlaybackStatus | undefined;
      if (session.state !== 'stopped') {
        const active = session;
        let polling: NodeJS.Timeout | undefined;
        const stopped = new Promise<undefined>((resolve, reject) => {
          polling = setInterval(() => {
            try {
              observePlayback(active.state);
              if (active.state === 'stopped') resolve(undefined);
            } catch (error) {
              reject(error);
            }
          }, 500);
        });
        try {
          status = await wait(Promise.race([session.getStatus(), stopped]));
        } finally {
          clearInterval(polling);
        }
      }
      controller.signal.throwIfAborted();
      observePlayback(status?.state);
      observePlayback(session.state);
      if (session.state === 'stopped') {
        if (!observedPlayback) throw new Error('Playback stopped before startup');
        return { accepted, observedPlayback, reason: 'completed' };
      }
      // Idle/loading is not completion, even after playback has been observed.
      await wait(delay(500, undefined, { signal: controller.signal }));
    }
  } catch (error) {
    if (interrupted) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    if (error instanceof MediaPlaybackError) throw error;
    if (timedOut) {
      const message = observedPlayback ? 'Playback exceeded its lifetime limit' : 'Playback startup was not confirmed before timeout';
      throw new MediaPlaybackError('playback_timeout', message, accepted, observedPlayback);
    }
    if (controller.signal.aborted) throw new MediaPlaybackError('cancelled', 'Playback cancelled', accepted, observedPlayback);
    throw new MediaPlaybackError('playback_failed', 'AirPlay playback failed; the receiver may have rejected the request, disconnected, or failed to load the media', accepted, observedPlayback);
  } finally {
    clearTimeout(timeout);
    clearTimeout(startup);
    parentSignal?.removeEventListener('abort', cancel);
    controller.signal.removeEventListener('abort', aborted);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
    try { await session?.close(); }
    catch { throw new MediaPlaybackError('playback_failed', 'Playback cleanup failed', accepted, observedPlayback); }
  }
}
