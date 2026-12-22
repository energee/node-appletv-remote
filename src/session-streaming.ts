/** Owned, one-at-a-time media providers for DeviceSession; never retries a dispatched operation. */
import { EventEmitter } from 'node:events';
import { AirPlayPlaybackSession, type AirPlayFilePlaybackOptions, type AirPlayPlaybackOptions, type AirPlayPlaybackStatus } from './airplay-playback.js';
import { RaopStream, type RaopMetadata, type RaopPcmSource, type RaopStreamOptions } from './raop/stream.js';
import { LegacyAirPlayPlaybackSession } from './legacy-airplay-playback.js';
import { selectAirPlayPlayback, type AirPlayPlaybackMode } from './playback-selection.js';
import type { DiscoveredDeviceInfo } from './discovery.js';
import type { ControllerInfo } from './controller.js';
import type { SessionCredentials, SessionOperation } from './session.js';
import type { FeatureAvailability } from './appletv.js';
import { NowPlayingInfo, PlaybackState, MediaType } from './now-playing-info.js';

const OWNED_OPERATIONS: Partial<Record<SessionOperation, true>> = {
  stop: true, play: true, pause: true, playPause: true, next: true, previous: true,
  skipForward: true, skipBackward: true, volumeUp: true, volumeDown: true, setVolume: true,
  setPosition: true, setShuffle: true, setRepeat: true, getNowPlaying: true, getState: true,
  requestPlaybackQueue: true, requestArtwork: true, requestArtworkInfo: true,
  addOutputDevices: true, removeOutputDevices: true, setOutputDevices: true,
};

export interface SessionPlaybackOptions extends AirPlayPlaybackOptions {
  signal?: AbortSignal;
  /** Per-call override takes precedence over the session's mode. */
  mode?: AirPlayPlaybackMode;
  /** Known duration for converting nonzero legacy start seconds to a relative fraction. */
  duration?: number;
}
export interface SessionFilePlaybackOptions extends SessionPlaybackOptions, AirPlayFilePlaybackOptions {}
/** Authentication belongs to the session; individual streams cannot silently replace it. */
export type SessionPcmOptions = Omit<RaopStreamOptions, 'credentials' | 'legacySeed' | 'password'>;
export interface SessionStream {
  readonly protocol: 'airplay' | 'raop';
  /** Resolves after explicit stop/natural completion, rejects on setup or streaming failure. */
  readonly completion: Promise<void>;
  /** Idempotently cancel setup/playback and release this stream's resources. */
  stop(): Promise<void>;
}
export interface SessionPlayback extends SessionStream {
  readonly protocol: 'airplay';
  readonly mode: 'modern' | 'legacy';
  getStatus(): Promise<AirPlayPlaybackStatus>;
}
export interface SessionAudio extends SessionStream {
  readonly protocol: 'raop';
  /** Paced source progress, not receiver-observed playback. */
  readonly senderProgress: RaopStream['nowPlaying'];
  setVolume(volume: number): Promise<void>;
  setMetadata(metadata: RaopMetadata): Promise<void>;
}
interface Ownership {
  handle: SessionPlayback | SessionAudio;
  cancel: () => void;
}

export class SessionStreaming extends EventEmitter {
  private owned?: Ownership;
  private closed = false;
  private snapshot = new NowPlayingInfo({ hasPlayback: false }, {});
  private acceptedVolume?: number;
  constructor(private readonly device: DiscoveredDeviceInfo, private readonly credentials: SessionCredentials,
    private readonly controller: ControllerInfo,
    private readonly mode: AirPlayPlaybackMode = 'auto') { super(); }
  get active(): SessionPlayback | SessionAudio | undefined { return this.owned?.handle; }
  get nowPlaying(): NowPlayingInfo { return this.snapshot; }
  get volume(): number | undefined { return this.acceptedVolume; }
  owns(operation: SessionOperation): boolean { return !!this.owned && OWNED_OPERATIONS[operation] === true; }
  availability(operation: SessionOperation): FeatureAvailability | undefined {
    if (!this.owns(operation)) return undefined;
    if (operation === 'stop' || operation === 'getNowPlaying') return 'supported';
    if (operation === 'setVolume' && this.active?.protocol === 'raop') return 'unknown';
    return 'unsupported';
  }

  private assertAvailable(): void {
    if (this.closed) throw new Error('Session streaming is closed');
    if (this.owned) throw new Error('Session already owns a stream');
  }
  private reserve(handle: SessionPlayback | SessionAudio, cancel: () => void): Ownership {
    const owner = { handle, cancel };
    this.owned = owner;
    this.snapshot = new NowPlayingInfo({ hasPlayback: true }, {});
    this.acceptedVolume = undefined;
    return owner;
  }
  private release(owner: Ownership): void {
    if (this.owned !== owner) return;
    this.owned = undefined;
    this.emit('ownership', undefined);
  }

  async playUrl(url: string, position = 0, options: SessionPlaybackOptions = {}): Promise<SessionPlayback> {
    return this.play((provider) => provider.playUrl(url, position, options), options);
  }
  async playFile(path: string, position = 0, options: SessionFilePlaybackOptions = {}): Promise<SessionPlayback> {
    return this.play((provider) => provider.playFile(path, position, options), options);
  }
  private async play(start: (provider: AirPlayPlaybackSession | LegacyAirPlayPlaybackSession) => Promise<void>, options: SessionPlaybackOptions): Promise<SessionPlayback> {
    this.assertAvailable();
    const { signal } = options;
    signal?.throwIfAborted();
    if (!this.device.port) throw new Error('No AirPlay playback endpoint');
    const { mode } = selectAirPlayPlayback(this.device, options.mode ?? this.mode);
    let provider: AirPlayPlaybackSession | LegacyAirPlayPlaybackSession;
    if (mode === 'modern') {
      if (!this.credentials.airplay) throw new Error('Modern playback requires AirPlay HAP credentials, not legacy credentials');
      provider = new AirPlayPlaybackSession(this.device.address, this.device.port, this.credentials.airplay, this.controller);
    } else {
      if (options.startupTimeoutMs !== undefined) throw new Error('Legacy playback does not support startup confirmation');
      if (this.credentials.airplay && this.credentials.legacyAirplay === undefined) {
        throw new Error('HAP credentials cannot be used for legacy playback; supply legacyAirplay credentials or explicit null for password-free playback');
      }
      provider = new LegacyAirPlayPlaybackSession(this.device.address, this.device.port, this.credentials.legacyAirplay ?? undefined);
    }
    let resolve!: () => void, reject!: (error: unknown) => void;
    const completion = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void completion.catch(() => {});
    let finishSetup!: () => void;
    const setupFinished = new Promise<void>(yes => { finishSetup = yes; });
    let closed = false;
    let failure: unknown;
    const handle: SessionPlayback = {
      protocol: 'airplay', mode, completion,
      stop: async () => {
        if (provider instanceof LegacyAirPlayPlaybackSession) await provider.stop();
        else provider.close();
        await completion;
      },
      getStatus: async () => {
        const status = await provider.getStatus();
        if (this.owned === owner) {
          let playbackState = PlaybackState.Unknown;
          if (status.state === 'playing') playbackState = PlaybackState.Playing;
          else if (status.state === 'paused') playbackState = PlaybackState.Paused;
          this.snapshot = new NowPlayingInfo({ hasPlayback: true, playbackState },
            { duration: status.duration, elapsedTime: status.position, playbackRate: status.rate });
          this.emit('nowPlaying', this.snapshot);
        }
        return status;
      },
    };
    const owner = this.reserve(handle, () => provider.close());
    const finish = (error?: Error) => {
      closed = true;
      failure ??= error;
      signal?.removeEventListener('abort', abort);
      provider.removeListener('close', finish);
      if (provider instanceof AirPlayPlaybackSession) provider.removeListener('end', end);
      void setupFinished.then(async () => {
        try { await provider.close(); } catch (error) { failure ??= error; }
        this.release(owner);
        if (failure !== undefined) reject(failure); else resolve();
      });
    };
    const abort = () => { failure ??= signal!.reason; provider.close(); };
    const end = () => { provider.close(); };
    provider.once('close', finish);
    if (provider instanceof AirPlayPlaybackSession) provider.once('end', end);
    signal?.addEventListener('abort', abort, { once: true });
    this.emit('ownership', handle);
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error('Playback canceled during setup');
      await start(provider);
      signal?.throwIfAborted();
      if (closed) throw new Error('Playback canceled during setup');
      return handle;
    } catch (error) {
      failure ??= error;
      provider.close();
      throw error;
    } finally {
      finishSetup();
      if (closed) await completion.catch(() => {});
    }
  }

  streamPcm(source: RaopPcmSource, options: SessionPcmOptions = {}): SessionAudio {
    this.assertAvailable();
    options.signal?.throwIfAborted();
    const { raopAddress, raopPort, raopTxt } = this.device;
    if (!raopAddress || !raopPort || !raopTxt) throw new Error('No RAOP streaming endpoint or capabilities');
    const provider = new RaopStream(raopAddress, raopPort, raopTxt, this.controller);
    const controller = new AbortController();
    const abort = () => controller.abort(options.signal?.reason);
    let running!: Promise<void>;
    const handle: SessionAudio = {
      protocol: 'raop', get completion() { return running; },
      get senderProgress() { return provider.nowPlaying; },
      stop: async () => { controller.abort(); await running.catch(() => {}); },
      setVolume: async volume => {
        await provider.setVolume(volume);
        if (this.owned !== owner) return;
        this.acceptedVolume = volume;
        this.emit('volume', volume);
      },
      setMetadata: async metadata => {
        await provider.setMetadata(metadata);
        if (this.owned !== owner) return;
        tags = { ...tags, ...metadata };
        this.snapshot = new NowPlayingInfo({ hasPlayback: true }, { ...tags, mediaType: MediaType.Audio, duration });
        this.emit('nowPlaying', this.snapshot);
      },
    };
    const owner = this.reserve(handle, () => controller.abort());
    let tags = { ...options.metadata };
    const duration = options.duration ?? (Buffer.isBuffer(source) ? source.length / (4 * 44100) : undefined);
    this.snapshot = new NowPlayingInfo({ hasPlayback: true }, { ...tags, duration, mediaType: MediaType.Audio });
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    const auth = this.credentials.raop;
    running = provider.stream(source, {
      ...options, signal: controller.signal,
      credentials: auth?.hap ?? (options.protocolVersion !== '1' && provider.profile === 'airplay2' ? this.credentials.airplay : undefined),
      legacySeed: auth?.legacySeed,
      password: auth?.password,
    }).finally(() => {
      options.signal?.removeEventListener('abort', abort);
      this.release(owner);
    });
    void running.catch(() => {});
    this.emit('ownership', handle);
    return handle;
  }

  async close(): Promise<void> {
    this.closed = true;
    const owner = this.owned;
    if (!owner) return;
    owner.cancel();
    // Expected cancellation rejection remains observable on the caller's completion promise.
    await owner.handle.completion.catch(() => {});
  }
}
