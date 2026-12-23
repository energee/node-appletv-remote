/** Deterministic operation routing over independently authenticated, caller-configured transports. */
import { EventEmitter } from 'node:events';
import { controllerInfo, type ControllerInfo } from './controller.js';
import { AppleTV, Key, PowerState, KeyboardFocusState, type Feature, type FeatureAvailability } from './appletv.js';
import { DmapClient } from './dmap/client.js';
import { Credentials } from './credentials.js';
import { NowPlayingInfo } from './now-playing-info.js';
import type { HAPCredentials } from './auth/types.js';
import type { DiscoveredDeviceInfo } from './discovery.js';
import { SessionStreaming, type SessionPlaybackOptions, type SessionFilePlaybackOptions, type SessionPcmOptions, type SessionPlayback, type SessionAudio, type SessionStream } from './session-streaming.js';
import type { RaopMetadata, RaopPcmSource } from './raop/stream.js';
import type { LegacyAirPlayCredentials } from './auth/legacy-pair-setup.js';
import type { AirPlayPlaybackMode } from './playback-selection.js';

export type ControlProtocol = 'airplay' | 'mrp' | 'companion' | 'dmap';
/** Pairing carriers are deliberately separate, even when two use the same HAP key shape. */
export interface SessionCredentials {
  airplay?: HAPCredentials;
  mrp?: HAPCredentials;
  companion?: HAPCredentials;
  dmap?: string;
  /** RAOP-specific authentication; modern RAOP otherwise reuses this receiver's AirPlay HAP pairing. */
  raop?: { hap?: HAPCredentials; legacySeed?: Buffer; password?: string };
  /** Explicit null opts in to password-free legacy HTTP; HAP keys are never converted or discarded. */
  legacyAirplay?: LegacyAirPlayCredentials | null;
}

const MRP_OPERATIONS = [
  'up', 'down', 'left', 'right', 'select', 'menu', 'home', 'homeHold', 'topMenu', 'playPause',
  'play', 'pause', 'stop', 'next', 'previous', 'skipForward', 'skipBackward', 'volumeUp', 'volumeDown',
  'setPosition', 'setShuffle', 'setRepeat', 'setVolume', 'wake', 'suspend', 'setPowerState', 'deleteText',
  'getNowPlaying', 'getState', 'requestPlaybackQueue', 'requestArtwork', 'requestArtworkInfo',
  'addOutputDevices', 'removeOutputDevices', 'setOutputDevices', 'fetchPowerState', 'subscribePowerState',
] as const;
const COMPANION_OPERATIONS = [
  'up', 'down', 'left', 'right', 'select', 'menu', 'home', 'homeHold', 'playPause',
  'play', 'pause', 'next', 'previous', 'skipForward', 'skipBackward', 'volumeUp', 'volumeDown',
  'setVolume', 'wake', 'suspend', 'setPowerState', 'setText', 'insertText', 'clearText', 'getText', 'fetchTextFocusState',
  'appList', 'launchApp', 'accountList', 'switchAccount', 'fetchPowerState', 'subscribePowerState',
  'channelUp', 'channelDown', 'screensaver', 'guide', 'pageUp', 'pageDown', 'click', 'swipe',
  'touchAction', 'stopTouch', 'sendCompanionRequest', 'sendCompanionMessage',
] as const;
const DMAP_OPERATIONS = [
  'up', 'down', 'left', 'right', 'select', 'menu', 'topMenu', 'playPause', 'play', 'pause', 'stop',
  'next', 'previous', 'skipForward', 'skipBackward', 'volumeUp', 'volumeDown', 'setPosition',
  'setShuffle', 'setRepeat', 'getNowPlaying', 'requestArtwork',
] as const;
export type SessionOperation = typeof MRP_OPERATIONS[number] | typeof COMPANION_OPERATIONS[number];
/** Stable, exhaustive operation names, including metadata, text and low-level input APIs. */
export const SESSION_OPERATIONS: readonly SessionOperation[] = Object.freeze([...new Set<SessionOperation>([
  ...MRP_OPERATIONS, ...COMPANION_OPERATIONS, ...DMAP_OPERATIONS,
])]);
export interface SessionFeature {
  availability: FeatureAvailability;
  /** Selected provider, or first configured candidate when none is currently usable. */
  provider?: ControlProtocol | 'raop';
}
export type SessionFeatureSnapshot = Readonly<Record<SessionOperation, Readonly<SessionFeature>>>;
type OperationMethod<K extends SessionOperation> = AppleTV[K] extends (...args: infer A) => infer R ? (...args: A) => R : never;

/** Public key-to-operation policy, shared by interactive and one-shot consumers. */
export const KEY_OPERATIONS: Readonly<Record<Key, SessionOperation>> = {
  [Key.Up]: 'up', [Key.Down]: 'down', [Key.Left]: 'left', [Key.Right]: 'right', [Key.Select]: 'select',
  [Key.Menu]: 'menu', [Key.Home]: 'home', [Key.HomeHold]: 'homeHold', [Key.TopMenu]: 'topMenu',
  [Key.PlayPause]: 'playPause', [Key.Play]: 'play', [Key.Pause]: 'pause', [Key.Next]: 'next', [Key.Previous]: 'previous',
  [Key.SkipForward]: 'skipForward', [Key.SkipBackward]: 'skipBackward', [Key.VolumeUp]: 'volumeUp',
  [Key.VolumeDown]: 'volumeDown', [Key.Suspend]: 'suspend', [Key.Wake]: 'wake',
};
export interface SessionOptions {
  controller?: ControllerInfo;
  credentials: SessionCredentials;
  /** URL/file protocol policy; per-playback mode overrides this setting. Defaults to conservative auto. */
  playbackMode?: AirPlayPlaybackMode;
  /** Omitted: open every eligible transport with its own credentials. Explicit entries default to required. */
  transports?: Partial<Record<ControlProtocol, { required?: boolean }>>;
  /** Limit setup to providers selected for these operations; useful for one-shot consumers. */
  operations?: readonly SessionOperation[];
  /** An override is strict: no alternative provider is selected if this provider is unavailable. */
  preferences?: Partial<Record<SessionOperation, ControlProtocol>>;
  settleMs?: number;
  /** Default true; disable endpoint-bearing AirPlay progress output for private reports. */
  logProgress?: boolean;
  /** Per-MRP-carrier options; a defined top-level settleMs overrides these values. */
  protocolOptions?: Partial<Record<'airplay' | 'mrp', { settleMs?: number }>>;
}
export interface SessionConnectionEvent {
  protocol: ControlProtocol;
  state: 'ready' | 'lost' | 'closed' | 'failed';
  /** Setup errors are observable for optional transports; never imply that their features are ready. */
  error?: Error;
}

type Provider = { protocol: ControlProtocol; client: AppleTV | DmapClient; ready: boolean; required: boolean; closed: boolean; snapshot?: NowPlayingInfo; pendingState: Record<string, unknown>; detach: () => void };
const implementations: Record<ControlProtocol, readonly SessionOperation[]> = {
  airplay: MRP_OPERATIONS, mrp: MRP_OPERATIONS,
  companion: COMPANION_OPERATIONS, dmap: DMAP_OPERATIONS,
};
const companionFirst: Partial<Record<SessionOperation, true>> = Object.fromEntries([
  ...COMPANION_OPERATIONS.filter(operation => !MRP_OPERATIONS.includes(operation as typeof MRP_OPERATIONS[number])),
  'wake', 'suspend', 'setPowerState',
].map(operation => [operation, true]));
const operationFeatures: Partial<Record<SessionOperation, Feature>> = {
  getNowPlaying: 'getState', getState: 'getState', requestPlaybackQueue: 'getState', requestArtwork: 'requestArtwork', requestArtworkInfo: 'requestArtwork',
  insertText: 'setText', clearText: 'setText', getText: 'setText',
};

/** Declared implementation support only; it does not imply that a device enables the operation. */
export function supportsSessionOperation(protocol: ControlProtocol, operation: SessionOperation): boolean {
  return implementations[protocol].includes(operation);
}
/** Endpoint eligibility is implementation policy, not proof of reachability or receiver capability. */
export function isSessionEndpointEligible(device: DiscoveredDeviceInfo, protocol: ControlProtocol): boolean {
  const compatibleDevice: DiscoveredDeviceInfo & { services?: Partial<Record<ControlProtocol, { enabled: boolean | 'unknown' }>> } = device;
  if (compatibleDevice.services?.[protocol]?.enabled === false) return false;
  switch (protocol) {
    case 'airplay': return !!device.port && !/^AppleTV[1-3],/.test(device.model);
    case 'mrp': return !!device.mrpPort && device.mrpEnabled !== false;
    case 'companion': return !!device.companionPort;
    case 'dmap': return !!device.dmapPort;
  }
}
const STATE_OPERATIONS: Record<string, SessionOperation> = {
  nowPlaying: 'getNowPlaying', volume: 'setVolume', outputDevices: 'requestPlaybackQueue',
  powerState: 'fetchPowerState', textFocusState: 'fetchTextFocusState', keyboard: 'getState', textInput: 'getState',
};
const DMAP_ACTION_OPERATIONS: Partial<Record<SessionOperation, true>> = {
  up: true, down: true, left: true, right: true, select: true, menu: true,
  topMenu: true, playPause: true, volumeUp: true, volumeDown: true,
};
/**
 * One session, separate protocol credentials and clients, no action replay or reconnect.
 * Events: connection, ready, close, transportError, nowPlaying, volume, powerState,
 * textFocusState, outputDevices, featureAvailability, keyboard, textInput, message, companionEvent.
 * State events have exactly one authoritative provider. Create listeners before connect().
 */
export class DeviceSession extends EventEmitter {
  private state: 'new' | 'connecting' | 'ready' | 'closed' = 'new';
  private generation = 0;
  private providers = new Map<ControlProtocol, Provider>();
  private readonly configured: ControlProtocol[];
  private readonly preferences: Partial<Record<SessionOperation, ControlProtocol>>;
  private readonly credentials: SessionCredentials;
  private readonly controller: ControllerInfo;
  private readonly requirements: Partial<Record<ControlProtocol, { required?: boolean }>>;
  private readonly settleMs?: number;
  private readonly logProgress?: boolean;
  private readonly protocolOptions: Partial<Record<'airplay' | 'mrp', { settleMs?: number }>>;
  private closePromise?: Promise<void>;
  private lastPrimitiveState: Record<string, unknown> = {};
  private readonly streaming: SessionStreaming;

  constructor(readonly device: DiscoveredDeviceInfo, options: SessionOptions) {
    super();
    this.credentials = { ...options.credentials };
    this.controller = controllerInfo(options.controller);
    this.streaming = new SessionStreaming(device, this.credentials, this.controller, options.playbackMode);
    this.streaming.on('ownership', handle => {
      this.emit('streamOwnership', handle);
      this.emit('featureAvailability', { stream: handle?.protocol });
      if (this.state === 'ready') {
        this.publish('nowPlaying', this.nowPlaying);
        this.publish('volume', this.volume);
        this.publish('outputDevices', this.outputDevices);
      }
    });
    this.streaming.on('nowPlaying', snapshot => { if (this.state === 'ready') this.publish('nowPlaying', snapshot); });
    this.streaming.on('volume', volume => { if (this.state === 'ready') this.publish('volume', volume); });
    this.preferences = { ...options.preferences };
    this.requirements = options.transports ?? {};
    this.settleMs = options.settleMs;
    this.logProgress = options.logProgress;
    this.protocolOptions = { airplay: { ...options.protocolOptions?.airplay }, mrp: { ...options.protocolOptions?.mrp } };
    const explicit = options.transports !== undefined;
    const protocols: ControlProtocol[] = ['airplay', 'mrp', 'companion', 'dmap'];
    this.configured = protocols.filter(protocol => explicit ? Object.hasOwn(options.transports!, protocol) :
      this.credentials[protocol] !== undefined && isSessionEndpointEligible(this.device, protocol));
    if (!this.configured.length && !(device.port && (this.credentials.airplay || this.credentials.legacyAirplay !== undefined)) && !device.raopPort) throw new Error('No usable configured control transport or streaming endpoint');
    for (const protocol of this.configured) {
      if (this.credentials[protocol] === undefined) throw new Error(`Missing ${protocol} credentials`);
      if (!isSessionEndpointEligible(this.device, protocol)) throw new Error(`No eligible ${protocol} endpoint`);
    }
    for (const [operation, protocol] of Object.entries(this.preferences)) {
      if (!protocols.includes(protocol!) || !implementations[protocol!]?.includes(operation as SessionOperation)) {
        throw new Error(`Operation ${operation} is not implemented by ${protocol}`);
      }
      if (!this.configured.includes(protocol!)) throw new Error(`Preferred ${protocol} transport is not configured`);
    }
    if (options.operations) {
      const selected = new Set<ControlProtocol>();
      for (const operation of options.operations) {
        const protocol = this.candidates(operation).find(protocol => this.configured.includes(protocol));
        if (!protocol) throw new Error(`No configured implementation for ${operation}`);
        selected.add(protocol);
      }
      this.configured = this.configured.filter(protocol => selected.has(protocol));
      if (!this.configured.length) throw new Error('At least one operation is required');
    }
  }

  private candidates(operation: SessionOperation): ControlProtocol[] {
    const override = this.preferences[operation];
    if (override) return [override];
    const ordered: ControlProtocol[] = companionFirst[operation]
      ? ['companion', 'airplay', 'mrp', 'dmap'] : ['airplay', 'mrp', 'companion', 'dmap'];
    return ordered.filter(protocol => implementations[protocol].includes(operation));
  }

  /** Reject concurrent/repeated setup; a session is single-use. Required failure closes the whole attempt. */
  async connect(): Promise<void> {
    if (this.state !== 'new') throw new Error(`Session cannot connect while ${this.state}`);
    this.state = 'connecting';
    const generation = ++this.generation;
    try {
      for (const protocol of this.configured) {
        if (generation !== this.generation) throw new Error('Session closed during setup');
        const client = protocol === 'dmap' ? new DmapClient(this.device) :
          new AppleTV({ ...this.device, port: protocol === 'mrp' || protocol === 'companion' ? 0 : this.device.port }, this.controller);
        const provider: Provider = { protocol, client, ready: false, closed: false, pendingState: {},
          required: this.requirements[protocol]?.required !== false, detach: () => {} };
        this.providers.set(protocol, provider);
        this.observe(provider);
        try {
          if (client instanceof DmapClient) await client.connect(this.credentials.dmap!);
          else if (protocol === 'companion') await client.connectCompanion(this.credentials.companion!);
          else await client.connect(new Credentials(this.credentials[protocol] as HAPCredentials), {
            settleMs: this.settleMs ?? this.protocolOptions[protocol as 'airplay' | 'mrp']?.settleMs,
            logProgress: this.logProgress,
          });
          if (generation !== this.generation || this.providers.get(protocol) !== provider) throw new Error('Session closed during setup');
          provider.ready = true;
          this.emit('connection', { protocol, state: 'ready' } satisfies SessionConnectionEvent);
          this.emit('featureAvailability');
          if (generation !== this.generation) throw new Error('Session closed during setup');
          for (const [event, value] of Object.entries(provider.pendingState)) {
            if (this.authority(STATE_OPERATIONS[event]) === provider) this.publish(event, value);
          }
          provider.pendingState = {};
        } catch (cause) {
          provider.ready = false;
          provider.pendingState = {};
          provider.detach();
          if (!provider.closed) { provider.closed = true; await client.close(); }
          if (generation !== this.generation) throw new Error('Session closed during setup');
          this.providers.delete(protocol);
          if (provider.required) throw cause;
          const error = cause instanceof Error ? cause : new Error('Transport setup failed');
          this.emit('connection', { protocol, state: 'failed', error } satisfies SessionConnectionEvent);
          this.emit('featureAvailability');
          this.emit('transportError', { protocol, error });
        }
      }
      if (this.configured.length && !Array.from(this.providers.values()).some(provider => provider.ready)) throw new Error('No control transport became ready');
      this.state = 'ready';
      this.emit('ready');
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private observe(provider: Provider): void {
    const { client, protocol } = provider;
    const listeners: Array<[string, (...args: unknown[]) => void]> = [];
    const listen = (event: string, handler: (...args: unknown[]) => void) => { client.on(event, handler); listeners.push([event, handler]); };
    const current = () => this.providers.get(protocol) === provider && this.state !== 'closed' &&
      (provider.ready || this.state === 'connecting');
    const loss = (error?: Error) => {
      if (!current() || !provider.ready) return;
      const ownedState = {
        playback: this.authority('getNowPlaying') === provider,
        volume: this.authority('setVolume') === provider,
        outputs: this.authority('requestPlaybackQueue') === provider,
        power: this.authority('fetchPowerState') === provider,
        focus: this.authority('fetchTextFocusState') === provider,
      };
      provider.ready = false;
      provider.closed = true;
      provider.snapshot = undefined;
      provider.detach();
      this.emit('connection', { protocol, state: 'lost', ...(error ? { error } : {}) } satisfies SessionConnectionEvent);
      this.emit('featureAvailability');
      // Invalidate rather than retain a lost provider's snapshots as live state.
      if (ownedState.power) this.publish('powerState', this.powerState);
      if (ownedState.focus) this.publish('textFocusState', this.textFocusState);
      if (ownedState.playback) this.publish('nowPlaying', this.nowPlaying);
      if (ownedState.volume) this.publish('volume', this.volume);
      if (ownedState.outputs) this.publish('outputDevices', this.outputDevices);
    };
    listen(protocol === 'companion' ? 'companionClose' : 'close', () => loss());
    listen(protocol === 'companion' ? 'companionError' : 'error', (error: unknown) => {
      if (current()) this.emit('transportError', { protocol, error });
    });
    if (protocol === 'dmap') listen('pushError', (cause: unknown) => {
      loss(cause instanceof Error ? cause : new Error('DMAP push connection lost'));
      void client.close();
    });
    for (const [event, operation] of Object.entries(STATE_OPERATIONS)) listen(event, (...args) => {
      if (!current()) return;
      if (event === 'nowPlaying' && args[0] instanceof NowPlayingInfo) provider.snapshot = args[0];
      // Coalesce setup state, then publish it only after this transport is authenticated and ready.
      if (!provider.ready) provider.pendingState[event] = args[0];
      else if (this.authority(operation, event === 'keyboard' || event === 'textInput')?.protocol === protocol) this.publish(event, args[0]);
    });
    for (const event of ['message', 'companionEvent', 'featureAvailability']) listen(event, (...args) => {
      if (current()) this.emit(event, ...args);
    });
    provider.detach = () => { for (const [event, handler] of listeners) client.removeListener(event, handler); };
  }

  private publish(event: string, value: unknown): void {
    if (event === 'powerState' || event === 'textFocusState' || event === 'volume') {
      if (Object.hasOwn(this.lastPrimitiveState, event) && this.lastPrimitiveState[event] === value) return;
      this.lastPrimitiveState[event] = value;
    }
    this.emit(event, value);
  }

  private authority(operation: SessionOperation, ignoreStreamOwnership = false): Provider | undefined {
    if (!ignoreStreamOwnership && this.streaming.owns(operation)) return undefined;
    for (const protocol of this.candidates(operation)) {
      const provider = this.providers.get(protocol);
      // State ownership is independent of whether an action is currently enabled (e.g. a read-only volume source).
      if (provider?.ready) return provider;
    }
    return undefined;
  }

  private availability(provider: Provider, operation: SessionOperation): FeatureAvailability {
    if (!provider.ready) return 'unavailable';
    if (provider.client instanceof DmapClient) {
      const capability = operation === 'getNowPlaying' ? 'unknown' : provider.client.capabilities()[operation] ?? 'unknown';
      return capability === 'available' ? 'supported' : capability;
    }
    return provider.client.featureAvailability(operationFeatures[operation] ?? operation as Feature);
  }

  /** Implementation support is distinct from device evidence; unknown does not mean unsupported. */
  featureAvailability(operation: SessionOperation): FeatureAvailability {
    const owned = this.streaming.availability(operation);
    if (owned !== undefined) return owned;
    const provider = this.select(operation, false);
    if (provider) return this.availability(provider, operation);
    const candidates = this.candidates(operation).filter(protocol => this.configured.includes(protocol));
    if (!candidates.length) return 'unsupported';
    return candidates.every(protocol => {
      const candidate = this.providers.get(protocol);
      return candidate?.ready && this.availability(candidate, operation) === 'unsupported';
    }) ? 'unsupported' : 'unavailable';
  }

  /**
   * Current-session evidence only; never connects, polls or dispatches commands.
   * Includes every operation, even when no configured provider implements it.
   */
  featureSnapshot(): SessionFeatureSnapshot {
    return Object.fromEntries(SESSION_OPERATIONS.map(operation => {
      const provider = this.streaming.owns(operation) ? this.streaming.active?.protocol :
        this.select(operation, false)?.protocol ?? this.candidates(operation).find(protocol => this.configured.includes(protocol));
      return [operation, {
        availability: this.featureAvailability(operation),
        ...(provider ? { provider } : {}),
      }];
    })) as SessionFeatureSnapshot;
  }

  private select(operation: SessionOperation, required = true): Provider | undefined {
    for (const protocol of this.candidates(operation)) {
      const provider = this.providers.get(protocol);
      if (!provider?.ready) continue;
      const evidence = this.availability(provider, operation);
      if (evidence !== 'unsupported' && evidence !== 'unavailable') return provider;
    }
    if (required) throw new Error(`No usable control transport for ${operation}`);
    return undefined;
  }

  /** Select exactly once before dispatch. Any post-dispatch error is propagated without replay. */
  async execute<K extends SessionOperation>(operation: K, ...args: Parameters<OperationMethod<K>>): Promise<Awaited<ReturnType<OperationMethod<K>>>> {
    if (this.state !== 'ready') throw new Error('Session is not ready');
    if (this.streaming.owns(operation)) {
      const stream = this.streaming.active!;
      let result: unknown;
      if (operation === 'stop') result = await stream.stop();
      else if (operation === 'getNowPlaying') result = this.streaming.nowPlaying;
      else if (operation === 'setVolume' && stream.protocol === 'raop') result = await stream.setVolume(args[0] as number);
      else throw new Error(`Active ${stream.protocol} stream does not support ${operation}`);
      return result as Awaited<ReturnType<OperationMethod<K>>>;
    }
    const provider = this.select(operation)!;
    if (!implementations[provider.protocol].includes(operation)) throw new Error(`No implementation for ${operation}`);
    if (provider.protocol === 'dmap' && DMAP_ACTION_OPERATIONS[operation] &&
        args[0] !== undefined && args[0] !== 'singleTap') throw new Error('DMAP does not support input action modes');
    const method = provider.client instanceof DmapClient && operation === 'getNowPlaying' ? 'getState' : operation;
    // The implementation table establishes that this in-process method exists; heterogeneous signatures require erasure at dispatch only.
    const callable = (provider.client as unknown as Record<string, (...values: unknown[]) => unknown>)[method];
    const result = await callable.apply(provider.client, args);
    if (provider.client instanceof DmapClient && operation === 'getNowPlaying' && result instanceof NowPlayingInfo && this.providers.get(provider.protocol) === provider && provider.ready) {
      provider.snapshot = result;
      if (this.authority(operation) === provider) this.emit('nowPlaying', result);
    }
    return result as Awaited<ReturnType<OperationMethod<K>>>;
  }

  /** Key names use the same operation policy as their direct public methods. */
  async sendKeyCommand(key: Key, action?: Parameters<AppleTV['sendKeyCommand']>[1]): Promise<void> {
    if (this.state !== 'ready') throw new Error('Session is not ready');
    const operation = KEY_OPERATIONS[key];
    if (!operation) throw new Error('Unsupported key');
    if (this.streaming.owns(operation)) {
      if (action !== undefined && action !== 'singleTap') throw new Error('Active streams do not support input action modes');
      // None of the key-mapped operations is implemented by an owned stream (stop has no Key).
      throw new Error(`Active ${this.streaming.active!.protocol} stream does not support ${operation}`);
    }
    const provider = this.select(operation)!;
    if (provider.client instanceof DmapClient) {
      if (action !== undefined && action !== 'singleTap') throw new Error('DMAP does not support input action modes');
      // DMAP has no action modes; every key here maps to one of its declared no-argument controls.
      const controls = provider.client as unknown as Record<string, () => Promise<void>>;
      await controls[operation]();
    } else await provider.client.sendKeyCommand(key, action);
  }

  get nowPlaying(): NowPlayingInfo {
    if (this.streaming.active) return this.streaming.nowPlaying;
    const provider = this.authority('getNowPlaying');
    return provider?.client instanceof AppleTV ? provider.client.nowPlaying : provider?.snapshot ?? new NowPlayingInfo({ hasPlayback: false }, {});
  }
  get volume(): number | undefined {
    if (this.streaming.active) return this.streaming.volume;
    const provider = this.authority('setVolume');
    return provider?.client instanceof AppleTV ? provider.client.volume : undefined;
  }
  get outputDevices() { const provider = this.authority('requestPlaybackQueue'); return provider?.client instanceof AppleTV ? provider.client.outputDevices : []; }
  get powerState(): PowerState { const provider = this.authority('fetchPowerState'); return provider?.client instanceof AppleTV ? provider.client.powerState : PowerState.Unknown; }
  get textFocusState(): KeyboardFocusState { const provider = this.authority('fetchTextFocusState'); return provider?.client instanceof AppleTV ? provider.client.textFocusState : KeyboardFocusState.Unknown; }

  /** Session-owned stream, including in-flight setup. Only one stream may be owned at a time. */
  get activeStream(): SessionStream | undefined { return this.streaming.active; }

  /** Resolves on receiver acceptance (or opt-in startup confirmation), not playback completion. */
  async playUrl(url: string, position = 0, options: SessionPlaybackOptions = {}): Promise<SessionPlayback> {
    if (this.state !== 'ready') throw new Error('Session is not ready');
    return this.streaming.playUrl(url, position, options);
  }
  /** Own the temporary HTTP listener until stopped, failed, aborted or receiver-confirmed completion. */
  async playFile(path: string, position = 0, options: SessionFilePlaybackOptions = {}): Promise<SessionPlayback> {
    if (this.state !== 'ready') throw new Error('Session is not ready');
    return this.streaming.playFile(path, position, options);
  }
  /** Starts a finite PCM source; completion includes the sender's drain and bounded teardown. */
  streamPcm(source: RaopPcmSource, options: SessionPcmOptions = {}): SessionAudio {
    if (this.state !== 'ready') throw new Error('Session is not ready');
    return this.streaming.streamPcm(source, options);
  }

  /** Update sender-owned audio metadata; never changes an externally started app's metadata. */
  async setStreamMetadata(metadata: RaopMetadata): Promise<void> {
    if (this.state !== 'ready') throw new Error('Session is not ready');
    const stream = this.streaming.active;
    if (stream?.protocol !== 'raop') throw new Error('No owned RAOP stream');
    await stream.setMetadata(metadata);
  }

  /** Idempotent cancellation, including in-flight setup; detach before closing to reject late callbacks. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.state = 'closed';
    this.generation++;
    const providers = [...this.providers.values()];
    this.providers.clear();
    for (const provider of providers) provider.detach();
    this.closePromise = (async () => {
      await Promise.all([this.streaming.close(), ...providers.map(async provider => {
        const wasReady = provider.ready;
        provider.ready = false;
        if (!provider.closed) { provider.closed = true; await provider.client.close(); }
        if (wasReady) this.emit('connection', { protocol: provider.protocol, state: 'closed' } satisfies SessionConnectionEvent);
      })]);
      this.emit('close');
    })();
    this.emit('featureAvailability');
    return this.closePromise;
  }
}

/** Configure listeners before awaiting connect by constructing DeviceSession directly when initial events matter. */
export async function connectDevice(device: DiscoveredDeviceInfo, options: SessionOptions): Promise<DeviceSession> {
  const session = new DeviceSession(device, options);
  await session.connect();
  return session;
}
