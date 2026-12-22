/** Validated non-secret settings shared by the CLI and storage consumers. */
import type { DeviceRecord, DeviceStorage, EndpointHints, Protocol, MrpProtocolSettings, DmapProtocolSettings, RaopProtocolSettings, StreamingSettings } from './storage.js';
import { isEndpointAddress } from './endpoint-address.js';

export type SettingSource = 'default' | 'hint' | 'persisted' | 'override';
export interface EffectiveSetting { key: string; value: string | number | null; source: SettingSource }
const protocols: Protocol[] = ['airplay', 'mrp', 'companion', 'dmap'];

/** Only options consumed by the connection implementations are writable. */
type SettingField = 'address' | 'port' | 'settleMs' | 'controllerName' | keyof StreamingSettings;
type WritableSettings = MrpProtocolSettings & DmapProtocolSettings & RaopProtocolSettings;
const streamingDefaults = { protocolVersion: 'auto', timingPort: 0, controlPort: 0 } as const;
const keys = [
  ...protocols.flatMap(protocol => [`${protocol}.endpoint.address`, `${protocol}.endpoint.port`,
    ...(protocol === 'airplay' || protocol === 'mrp' ? [`${protocol}.settleMs`] : [])]),
  'dmap.controllerName',
  ...Object.keys(streamingDefaults).map(field => `raop.streaming.${field}`),
];
export function settingKeys(): readonly string[] { return keys; }
export function validateSettingKey(key: string): void { parseKey(key); }
function parseKey(key: string): { protocol: Protocol; field: SettingField } {
  if (!settingKeys().includes(key)) throw new Error('Unknown or unsupported setting key');
  const parts = key.split('.');
  return { protocol: parts[0] as Protocol, field: parts.at(-1) as SettingField };
}
export function validateSetting(key: string, value: unknown): void {
  const { field } = parseKey(key);
  if (field === 'controllerName') {
    if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid setting value: expected a nonblank display name');
  } else if (field === 'protocolVersion') {
    if (!['auto', '1', '2'].includes(value as string)) throw new Error('Invalid setting value: expected auto, 1, or 2');
  } else if (field === 'timingPort' || field === 'controlPort') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) throw new Error('Invalid setting value: expected a local port from 0 to 65535');
  } else if (field === 'address') {
    if (!isEndpointAddress(value)) throw new Error('Invalid setting value: expected a host name or IP address');
  } else if (typeof value !== 'number' || !Number.isFinite(value) || (field === 'port' ? !Number.isInteger(value) || value < 1 || value > 65535 : value < 0)) {
    throw new Error(field === 'port' ? 'Invalid setting value: expected a port from 1 to 65535' : 'Invalid setting value: expected nonnegative milliseconds');
  }
}
export function parseSettingValue(key: string, value: string): string | number {
  const { field } = parseKey(key);
  const text = field === 'address' || field === 'protocolVersion' || field === 'controllerName';
  let parsed: string | number = value;
  if (!text) parsed = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  validateSetting(key, parsed);
  return parsed;
}

/** Explicit selectors never default to the most recently paired device. */
export function selectStoredDevice(store: DeviceStorage, selector: string): DeviceRecord {
  if (!selector?.trim()) throw new Error('Device selector must be nonblank');
  const lower = selector.toLowerCase();
  const records = store.records();
  const identity = records.find(record => [record.key, ...record.aliases].some(value => value.toLowerCase() === lower));
  if (identity) return identity;
  const exact = records.filter(record => record.hints?.name?.toLowerCase() === lower);
  const matches = exact.length ? exact : records.filter(record => [record.key, ...record.aliases].some(value => value.toLowerCase().includes(lower)));
  if (matches.length > 1) throw new Error('Device selector is ambiguous; use an explicit record key');
  if (!matches.length) throw new Error('No configured device matches the selector');
  return matches[0];
}
function endpointValue(endpoint: Partial<EndpointHints> | undefined, protocol: Protocol, field: 'address' | 'port'): string | number | undefined {
  const prefix = protocol === 'airplay' ? '' : protocol;
  const specific = prefix ? `${prefix}${field === 'address' ? 'Address' : 'Port'}` as keyof EndpointHints : field;
  return (endpoint?.[specific] ?? endpoint?.[field]) as string | number | undefined;
}
/** Credentials and unknown storage fields are never included in this projection. */
export function effectiveSettings(record: DeviceRecord, overrides: { settleMs?: number } = {}): EffectiveSetting[] {
  return settingKeys().map(key => {
    const { protocol, field } = parseKey(key);
    const stored = record.settings?.[protocol] as WritableSettings | undefined;
    if (field === 'controllerName') {
      return { key, value: stored?.controllerName ?? 'atv CLI', source: stored?.controllerName === undefined ? 'default' : 'persisted' };
    }
    if (field === 'protocolVersion' || field === 'timingPort' || field === 'controlPort') {
      return { key, value: stored?.streaming?.[field] ?? streamingDefaults[field],
        source: stored?.streaming?.[field] === undefined ? 'default' : 'persisted' };
    }
    if (field === 'settleMs') {
      let source: SettingSource = 'default';
      if (stored?.settleMs !== undefined) source = 'persisted';
      if (overrides.settleMs !== undefined) source = 'override';
      return { key, value: overrides.settleMs ?? stored?.settleMs ?? 500, source };
    }
    const persisted = endpointValue(stored?.endpoint, protocol, field);
    const hintField = protocol === 'airplay' ? field : `${protocol}${field === 'address' ? 'Address' : 'Port'}` as keyof EndpointHints;
    const hint = (record.hints?.[hintField] ?? (field === 'address' ? record.hints?.address : undefined)) as string | number | undefined;
    let source: SettingSource = hint === undefined ? 'default' : 'hint';
    if (persisted !== undefined) source = 'persisted';
    const value = persisted ?? hint ?? null;
    // Legacy/custom stores permit arbitrary address strings; never display URL credentials.
    if (field === 'address' && value !== null) validateSetting(key, value);
    return { key, value, source };
  });
}
export function setDeviceSetting(store: DeviceStorage, selector: string, key: string, value: string | number): DeviceRecord {
  validateSetting(key, value);
  const record = selectStoredDevice(store, selector);
  const { protocol, field } = parseKey(key);
  const settings: WritableSettings = { ...record.settings?.[protocol] };
  if (field === 'protocolVersion' || field === 'timingPort' || field === 'controlPort') {
    settings.streaming = { ...settings.streaming, [field]: value };
  } else if (field === 'settleMs') settings.settleMs = value as number;
  else if (field === 'controllerName') settings.controllerName = value as string;
  else {
    const endpoint: Partial<EndpointHints> = { ...settings.endpoint, [field]: value };
    // Canonical keys replace the equivalent legacy protocol-prefixed endpoint override.
    if (protocol !== 'airplay') delete endpoint[`${protocol}${field === 'address' ? 'Address' : 'Port'}` as keyof EndpointHints];
    settings.endpoint = endpoint;
  }
  store.upsert({ ...record, settings: { ...record.settings, [protocol]: settings } });
  return store.get(record.key)!;
}
export function resetDeviceSetting(store: DeviceStorage, selector: string, key: string): DeviceRecord {
  const { protocol, field } = parseKey(key);
  const record = selectStoredDevice(store, selector);
  const settings: WritableSettings = { ...record.settings?.[protocol] };
  if (field === 'protocolVersion' || field === 'timingPort' || field === 'controlPort') {
    settings.streaming = { ...settings.streaming };
    delete settings.streaming[field];
  } else if (field === 'settleMs') delete settings.settleMs;
  else if (field === 'controllerName') delete settings.controllerName;
  else if (settings.endpoint) {
    const endpoint: Partial<EndpointHints> = { ...settings.endpoint };
    delete endpoint[field];
    if (protocol !== 'airplay') delete endpoint[`${protocol}${field === 'address' ? 'Address' : 'Port'}` as keyof EndpointHints];
    settings.endpoint = endpoint;
  }
  store.upsert({ ...record, settings: { ...record.settings, [protocol]: settings } });
  return store.get(record.key)!;
}
