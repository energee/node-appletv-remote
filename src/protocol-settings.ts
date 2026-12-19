/** Non-secret connection preferences. Display identity and pairing credentials are separate APIs. */
import type { EndpointHints, Protocol } from './storage.js';

export interface ProtocolEndpoint { address?: string; port?: number }
export interface ProtocolSettings { endpoint?: ProtocolEndpoint }
export interface AirplayProtocolSettings extends ProtocolSettings { settleMs?: number }
export interface MrpProtocolSettings extends AirplayProtocolSettings { endpoint?: ProtocolEndpoint & Pick<EndpointHints, 'mrpAddress' | 'mrpPort'> }
export interface CompanionProtocolSettings extends ProtocolSettings { endpoint?: ProtocolEndpoint & Pick<EndpointHints, 'companionAddress' | 'companionPort'> }
/** Legacy DMAP pairing display name, not receiver metadata or authentication identity. */
export interface DmapProtocolSettings extends ProtocolSettings {
  endpoint?: ProtocolEndpoint & Pick<EndpointHints, 'dmapAddress' | 'dmapPort'>;
  controllerName?: string;
}
/** Passed directly to RaopStream.stream; omitted/zero ports request ephemeral local binds. */
export interface StreamingSettings { protocolVersion?: 'auto' | '1' | '2'; timingPort?: number; controlPort?: number }
export interface RaopProtocolSettings extends ProtocolSettings {
  endpoint?: ProtocolEndpoint & Pick<EndpointHints, 'raopAddress' | 'raopPort'>;
  streaming?: StreamingSettings;
}
export interface ProtocolSettingsMap {
  airplay: AirplayProtocolSettings;
  mrp: MrpProtocolSettings;
  companion: CompanionProtocolSettings;
  dmap: DmapProtocolSettings;
  raop: RaopProtocolSettings;
}

type KnownSettings = MrpProtocolSettings & DmapProtocolSettings & RaopProtocolSettings;
function invalid(message: string): never { throw new Error(`Invalid protocol settings: ${message}`); }
function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('expected an object');
}
/** Validate known fields without discarding forward-compatible adapter metadata. */
export function validateProtocolSettings(protocol: Protocol, value: unknown): void {
  if (!['airplay', 'mrp', 'companion', 'dmap', 'raop'].includes(protocol)) invalid('unsupported protocol');
  object(value);
  if (value.settleMs !== undefined && ((protocol !== 'airplay' && protocol !== 'mrp') || typeof value.settleMs !== 'number' || !Number.isFinite(value.settleMs) || value.settleMs < 0)) invalid('settleMs is supported only by airplay/mrp and must be nonnegative milliseconds');
  if (value.controllerName !== undefined && (protocol !== 'dmap' || typeof value.controllerName !== 'string' || !value.controllerName.trim() || /[\x00-\x1f\x7f]/.test(value.controllerName))) invalid('controllerName is supported only by dmap and must be a nonblank display name');
  if (value.endpoint !== undefined) {
    object(value.endpoint);
    for (const field of ['address', 'companionAddress', 'mrpAddress', 'dmapAddress', 'raopAddress']) {
      const address = value.endpoint[field];
      if (address !== undefined && (typeof address !== 'string' || !address.trim() || address !== address.trim() || /[\s\x00-\x1f\x7f/@?#]/.test(address))) invalid('endpoint address must be a host name or IP address');
    }
    for (const field of ['port', 'companionPort', 'mrpPort', 'dmapPort', 'raopPort']) {
      const port = value.endpoint[field];
      if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < (field === 'port' ? 0 : 1) || port > 65535)) invalid('endpoint port must be a valid integer port');
    }
  }
  if (value.streaming !== undefined) {
    if (protocol !== 'raop') invalid('streaming is supported only by raop');
    object(value.streaming);
    const { protocolVersion, timingPort, controlPort } = value.streaming;
    if (protocolVersion !== undefined && !['auto', '1', '2'].includes(protocolVersion as string)) invalid('protocolVersion must be auto, 1, or 2');
    for (const port of [timingPort, controlPort]) if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)) invalid('streaming ports must be integers from 0 to 65535');
    if (timingPort !== undefined && timingPort !== 0 && timingPort === controlPort) invalid('timingPort and controlPort must not share a nonzero port');
  }
}
/** New writes accept only consumed options; previously stored forward metadata remains untouched. */
export function validateProtocolSettingsUpdate(protocol: Protocol, value: unknown): void {
  validateProtocolSettings(protocol, value);
  const update = value as Record<string, unknown>;
  const fields = ['endpoint', ...(protocol === 'airplay' || protocol === 'mrp' ? ['settleMs'] : []),
    ...(protocol === 'dmap' ? ['controllerName'] : []), ...(protocol === 'raop' ? ['streaming'] : [])];
  if (Object.keys(update).some(key => !fields.includes(key))) invalid('unknown or unsupported setting');
  if (update.endpoint !== undefined) {
    const endpointFields = ['address', 'port', ...(protocol === 'airplay' ? [] : [`${protocol}Address`, `${protocol}Port`])];
    if (Object.keys(update.endpoint as object).some(key => !endpointFields.includes(key))) invalid('unknown or unsupported endpoint setting');
  }
  if (update.streaming !== undefined && Object.keys(update.streaming as object).some(key => !['protocolVersion', 'timingPort', 'controlPort'].includes(key))) invalid('unknown or unsupported streaming setting');
}
function canonicalEndpoint(protocol: Protocol, endpoint?: Partial<EndpointHints>): { address?: string; port?: number } {
  const addressKey = protocol === 'airplay' ? 'address' : `${protocol}Address` as keyof EndpointHints;
  const portKey = protocol === 'airplay' ? 'port' : `${protocol}Port` as keyof EndpointHints;
  const address = (endpoint?.[addressKey] as string | undefined) ?? endpoint?.address;
  const port = (endpoint?.[portKey] as number | undefined) ?? endpoint?.port;
  return { ...(address === undefined ? {} : { address }), ...(port === undefined ? {} : { port }) };
}
/** Defaults < persisted protocol values < defined per-call values; no credentials or unknown fields. */
export function resolveProtocolSettings<P extends Protocol>(protocol: P, stored: ProtocolSettingsMap[P] = {}, explicit: ProtocolSettingsMap[P] = {}): ProtocolSettingsMap[P] {
  validateProtocolSettings(protocol, stored);
  validateProtocolSettings(protocol, explicit);
  const result: KnownSettings = { endpoint: { ...canonicalEndpoint(protocol, stored.endpoint), ...canonicalEndpoint(protocol, explicit.endpoint) } };
  const saved = stored as KnownSettings;
  const options = explicit as KnownSettings;
  if (protocol === 'airplay' || protocol === 'mrp') result.settleMs = options.settleMs ?? saved.settleMs ?? 0;
  if (protocol === 'dmap' && (options.controllerName ?? saved.controllerName) !== undefined) result.controllerName = options.controllerName ?? saved.controllerName;
  if (protocol === 'raop') {
    result.streaming = {
      protocolVersion: options.streaming?.protocolVersion ?? saved.streaming?.protocolVersion ?? 'auto',
      timingPort: options.streaming?.timingPort ?? saved.streaming?.timingPort ?? 0,
      controlPort: options.streaming?.controlPort ?? saved.streaming?.controlPort ?? 0,
    };
  }
  // A partial override can conflict with a persisted local bind, so validate the merged result too.
  validateProtocolSettings(protocol, result);
  return result as ProtocolSettingsMap[P];
}
