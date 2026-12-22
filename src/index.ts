/**
 * Public entry point for node-atv: re-exports device discovery, the AppleTV
 * client selection, pairing, Companion, AirPlay/MRP, DMAP and legacy RAOP APIs.
 */

export { scan } from './discovery.js';
export { servicePolicy } from './service-policy.js';
export { planSetup, setupDevice } from './pairing-workflow.js';
export type { SetupCredentials, SetupStep, SetupPin, SetupDriver, SetupStatus, SetupPhase, SetupServiceResult, SetupResult, SetupOptions } from './pairing-workflow.js';
export type { ServicePolicy, ServiceProtocol, PairingRequirement, PasswordRequirement } from './service-policy.js';
export { advertisedDeviceInfo, deviceInfoSnapshot } from './device-info.js';
export type { DeviceInfoFields, DeviceInfoSnapshot, DeviceInfoSource, DeviceOS } from './device-info.js';
export { AppleTV, Key, TextInputActionType, ShuffleState, RepeatState, PowerState, KeyboardFocusState, TouchAction, INPUT_ACTIONS } from './appletv.js';
export type { ArtworkOptions, ArtworkResult, RemoteArtworkPolicy } from './artwork.js';
export type { KeyboardInfo, TextInputEvent, CompanionEvent, App, UserAccount, ConnectOptions, Feature, FeatureAvailability, InputAction, OutputDevice } from './appletv.js';
export type { PowerWaitOptions } from './power-wait.js';
export type { ControllerInfo } from './controller.js';
export { CompanionConnection } from './companion/connection.js';
export { PairSetup } from './auth/pair-setup.js';
export { CompanionPairSetup } from './companion/pair-setup.js';
export { CompanionSession } from './companion/companion-session.js';
export { opackEncode, opackDecode, OpackFloat } from './companion/opack.js';
export type { OpackValue, OpackDict } from './companion/opack.js';
export { FrameType, encodeFrame, parseFrames } from './companion/framing.js';
export type { Frame } from './companion/framing.js';
export { Credentials, parseCredentials } from './credentials.js';
export { NowPlayingInfo, PlaybackState, MediaType, MediaSubType } from './now-playing-info.js';
export { SupportedCommand, Command } from './supported-command.js';
export { Message } from './message.js';
export { AirPlayConnection } from './connection.js';
export type { HAPCredentials } from './auth/types.js';
export type { ScanOptions, DiscoveredDevice, DiscoveredDeviceInfo } from './discovery.js';
export type { BonjourMetadata } from './bonjour-metadata.js';
export { DeviceStorage, MemoryStorage, FileStorage, CustomStorage, STORAGE_VERSION } from './storage.js';
export type { StorageAdapter, StorageDocument, DeviceRecord, DeviceSettings, EndpointHints, ProtocolCredentials, Protocol, FileStorageOptions } from './storage.js';
export type { ProtocolSettingsMap, ProtocolEndpoint, ProtocolSettings, AirplayProtocolSettings, MrpProtocolSettings, CompanionProtocolSettings, DmapProtocolSettings, RaopProtocolSettings, StreamingSettings, ConnectionResolution, ResolveOptions } from './storage.js';
export { resolveProtocolSettings } from './protocol-settings.js';

export { LegacyMRPConnection } from './mrp/legacy-connection.js';
export { MRPConnection } from './mrp/connection.js';
export type { MRPDiagnostic } from './mrp/connection.js';

export { DmapClient } from './dmap/client.js';
export type { DmapCapability } from './dmap/client.js';
export { DmapPairing } from './dmap/pairing.js';
export type { DmapPairingOptions } from './dmap/pairing.js';
import { AppleTV } from './appletv.js';
import { DmapClient } from './dmap/client.js';
import type { DiscoveredDeviceInfo } from './discovery.js';

/** Prefer usable modern AirPlay, then enabled standalone MRP, then DMAP, then Companion-only; explicit DMAP never converts HAP credentials. */
export function createClient(info: DiscoveredDeviceInfo, protocol: 'airplay' | 'mrp'): AppleTV;
export function createClient(info: DiscoveredDeviceInfo, protocol: 'dmap'): DmapClient;
export function createClient(info: DiscoveredDeviceInfo): AppleTV | DmapClient;
export function createClient(info: DiscoveredDeviceInfo, protocol?: 'airplay' | 'mrp' | 'dmap'): AppleTV | DmapClient {
  if (protocol !== undefined && !['airplay', 'mrp', 'dmap'].includes(protocol)) throw new Error('Unsupported protocol');
  // AppleTV generations 1-3 advertise legacy AirPlay, not the AirPlay 2 MRP tunnel.
  const modernAirPlay = !!info.port && !/^AppleTV[1-3],/.test(info.model);
  const selected = protocol ?? (modernAirPlay ? 'airplay' : info.mrpPort && info.mrpEnabled !== false ? 'mrp' : info.dmapPort ? 'dmap' : 'airplay');
  if (selected === 'dmap') return new DmapClient(info);
  if (selected === 'mrp') {
    if (!info.mrpPort || info.mrpEnabled === false) throw new Error('No enabled standalone MRP port available');
    return new AppleTV({ ...info, port: 0 });
  }
  // A Companion-only device still gets an AppleTV for connectCompanion(); its MRP methods fail before any socket opens.
  if (!info.port && !(protocol === undefined && info.companionPort)) throw new Error('No AirPlay port available');
  return new AppleTV(info);
}

export { DeviceSession, connectDevice, KEY_OPERATIONS, SESSION_OPERATIONS } from './session.js';
export type { ControlProtocol, SessionCredentials, SessionOperation, SessionOptions, SessionConnectionEvent, SessionFeature, SessionFeatureSnapshot } from './session.js';
export type { SessionStream, SessionPlayback, SessionAudio, SessionPlaybackOptions, SessionFilePlaybackOptions, SessionPcmOptions } from './session-streaming.js';
export { selectAirPlayPlayback } from './playback-selection.js';
export type { AirPlayPlaybackMode, AirPlayPlaybackSelection } from './playback-selection.js';

export { AirPlayPlaybackSession } from './airplay-playback.js';
export type { AirPlayPlaybackOptions, AirPlayFilePlaybackOptions, AirPlayPlaybackStatus } from './airplay-playback.js';
/** Explicit password-free or legacy-PIN HTTP URL playback; never a fallback from AirPlay 2. */
export { LegacyAirPlayPlaybackSession } from './legacy-airplay-playback.js';
export type { LegacyAirPlayPlaybackOptions } from './legacy-airplay-playback.js';


/** One-shot PCM audio streaming to legacy RAOP receivers or AirPlay 2 realtime receivers with HAP credentials or eligible session-only transient pairing (experimental, #22). */
export { RaopStream } from './raop/stream.js';
export type { RaopMetadata, RaopStreamOptions, RaopPcmSource, RaopNowPlayingSnapshot, RaopProtocolVersion } from './raop/stream.js';
/** Validate a PCM16 stereo 44.1 kHz WAV Readable and yield its audio payload as a RaopStream source. */
export { wavPcm } from './raop/wav.js';
/** Extract finite local-file tags, bounded embedded JPEG artwork, and duration for RAOP options. */
export { extractRaopMetadata } from './raop/metadata.js';
export type { ExtractedRaopMetadata } from './raop/metadata.js';
/** Owned finite local-file and HTTP(S) audio adapters, with optional external FFmpeg decoding. */
export { openRaopInput, streamRaopInput } from './raop/input.js';
export type { RaopInput, RaopInputOptions } from './raop/input.js';
/** Explicit live Internet radio, with bounded ICY demultiplexing and no invented duration. */
export { openRaopRadio, streamRaopRadio } from './raop/radio.js';
export type { IcyMetadata, RaopRadioInput, RaopRadioOptions } from './raop/radio.js';
/** Legacy AirPlay PIN pair-setup for RAOP receivers; yields the clientId and secret 32-byte seed used as `legacySeed`. */
export { LegacyPairSetup } from './auth/legacy-pair-setup.js';
export type { LegacyAirPlayCredentials } from './auth/legacy-pair-setup.js';
