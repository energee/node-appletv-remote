import type { DiscoveredDeviceInfo } from '../discovery.js';
import { advertisedDeviceInfo, type DeviceInfoFields, type DeviceInfoSnapshot } from '../device-info.js';

type InfoProtocol = 'airplay' | 'mrp' | 'companion' | 'dmap' | 'raop';
/** Structural compatibility with service-policy evidence; discovery-only builds leave it unknown. */
type ServicePolicies = Partial<Record<InfoProtocol, {
  pairing: 'unsupported' | 'disabled' | 'not-needed' | 'optional' | 'mandatory' | 'unknown';
  password: 'required' | 'not-required' | 'unknown';
  enabled: boolean | 'unknown';
}>>;

export interface DeviceInfoData {
  name: string;
  id: string;
  information: { [K in keyof Required<DeviceInfoFields>]: NonNullable<DeviceInfoFields[K]> | null } & { sources: DeviceInfoSnapshot['sources'] };
  services: Array<{ protocol: InfoProtocol; address: string; port: number;
    enabled: boolean | 'unknown'; pairing: NonNullable<ServicePolicies[InfoProtocol]>['pairing'];
    password: NonNullable<ServicePolicies[InfoProtocol]>['password'] }>;
  connected: false;
}

/** Exact identity/name wins; never select an arbitrary device from an ambiguous scan. */
export function selectInfoDevice(devices: readonly DiscoveredDeviceInfo[], selector?: string): DiscoveredDeviceInfo {
  const needle = selector?.toLowerCase();
  if (selector !== undefined && !selector.trim()) throw new Error('Device selector must be nonblank');
  const exact = needle === undefined ? devices : devices.filter(device =>
    [device.deviceId, device.name, ...(device.identifiers ?? [])].some(value => value.toLowerCase() === needle));
  const matches = exact.length || needle === undefined ? exact : devices.filter(device =>
    [device.deviceId, device.name, ...(device.identifiers ?? [])].some(value => value.toLowerCase().includes(needle)));
  if (matches.length > 1) throw new Error('Device selector is ambiguous; use an exact device identifier');
  if (!matches.length) throw new Error('Device not found in discovery; check network access or use atv scan');
  return matches[0];
}

/** A whitelist of normalized evidence: no raw TXT, credentials or protocol payloads. */
export function deviceInfoData(device: DiscoveredDeviceInfo): DeviceInfoData {
  const snapshot = device.deviceInfo ?? advertisedDeviceInfo(device.model, { psi: device.airplayPsi ?? '' });
  const compatibleDevice: DiscoveredDeviceInfo & { services?: ServicePolicies } = device;
  const policies = compatibleDevice.services;
  const endpoints: Array<{ protocol: InfoProtocol; address: string; port: number }> = [];
  if (device.port) endpoints.push({ protocol: 'airplay', address: device.address, port: device.port });
  if (device.mrpPort) endpoints.push({ protocol: 'mrp', address: device.mrpAddress ?? device.address, port: device.mrpPort });
  if (device.companionPort) endpoints.push({ protocol: 'companion', address: device.companionAddress ?? device.address, port: device.companionPort });
  if (device.dmapPort) endpoints.push({ protocol: 'dmap', address: device.dmapAddress ?? device.address, port: device.dmapPort });
  if (device.raopPort) endpoints.push({ protocol: 'raop', address: device.raopAddress ?? device.address, port: device.raopPort });
  return {
    name: device.name, id: device.deviceId,
    information: {
      friendlyModel: snapshot.friendlyModel ?? null, rawModel: snapshot.rawModel ?? null,
      osFamily: snapshot.osFamily ?? null, version: snapshot.version ?? null, build: snapshot.build ?? null,
      hardwareAddress: snapshot.hardwareAddress ?? null, outputIdentifier: snapshot.outputIdentifier ?? null,
      sources: snapshot.sources,
    },
    services: endpoints.map(endpoint => ({ ...endpoint,
      enabled: policies?.[endpoint.protocol]?.enabled ?? (endpoint.protocol === 'mrp' ? device.mrpEnabled ?? 'unknown' : 'unknown'),
      pairing: policies?.[endpoint.protocol]?.pairing ?? 'unknown',
      password: policies?.[endpoint.protocol]?.password ?? 'unknown',
    })),
    connected: false,
  };
}

export function formatDeviceInfo(data: DeviceInfoData): string {
  const info = data.information;
  const lines = [`${data.name} [${data.id}]`,
    `Model: ${info.friendlyModel ?? 'unknown'} (raw: ${info.rawModel ?? 'unknown'})`,
    `OS: ${info.osFamily ?? 'unknown'}; version: ${info.version ?? 'unknown'}; build: ${info.build ?? 'unknown'}`,
    `Hardware address: ${info.hardwareAddress ?? 'unknown'}`,
    `Output identifier: ${info.outputIdentifier ?? 'unknown'}`,
    `Sources: ${Object.entries(info.sources).map(([key, source]) => `${key}=${source}`).join(', ') || 'unknown'}`,
    'Services (advertised; reachability is not established):'];
  for (const service of data.services) {
    const address = service.address.includes(':') ? `[${service.address}]` : service.address;
    lines.push(`  ${service.protocol}: ${address}:${service.port}; enabled=${service.enabled}; pairing=${service.pairing}; password=${service.password}`);
  }
  if (!data.services.length) lines.push('  none observed');
  lines.push('Discovery only; no connection or pairing attempted.');
  return lines.join('\n');
}
