/** Supplemental Bonjour fields are unauthenticated hints, never control endpoints. */
import { isIP } from 'node:net';

export interface BonjourMetadata { model?: string; firmwareVersion?: string; }
export interface MetadataAnchor { host?: string; addresses: readonly string[]; mac?: string; name?: string; }
export interface MetadataRecord extends MetadataAnchor { details: BonjourMetadata; expiresAt?: number; source?: string; }

export function normalizeMac(value: string | undefined): string | undefined {
  const compact = value?.replace(/[:-]/g, '').toLowerCase();
  return compact && /^[0-9a-f]{12}$/.test(compact) ? compact : undefined;
}

function text(value: string | undefined): string | undefined {
  return value && value.length <= 128 && !/[\x00-\x1f\x7f\ufffd]/.test(value) ? value : undefined;
}

export function parseBonjourMetadata(type: string, txt: Record<string, string>): Pick<MetadataRecord, 'mac' | 'details'> {
  // AirPort packs several comma-separated properties into the waMA TXT value.
  const [mac, ...properties] = (txt.wama ?? '').split(',');
  const airport: Record<string, string> = {};
  for (const property of properties) {
    const equals = property.indexOf('=');
    if (equals > 0) airport[property.slice(0, equals).toLowerCase()] = property.slice(equals + 1);
  }
  return {
    mac: normalizeMac(txt.deviceid ?? txt.macaddress ?? mac),
    details: {
      model: text(txt.model ?? txt.am),
      firmwareVersion: type === 'airport' ? text(airport.syvs ?? txt.syvs) : undefined,
    },
  };
}

function sameAddress(left: string, right: string): boolean {
  if (left === right) return true;
  const [leftIp, leftScope] = left.split('%');
  const [rightIp, rightScope] = right.split('%');
  if (leftScope !== rightScope || isIP(leftIp) !== 6 || isIP(rightIp) !== 6) return false;
  return new URL(`http://[${leftIp}]/`).hostname === new URL(`http://[${rightIp}]/`).hostname;
}

function matches(record: MetadataRecord, anchor: MetadataAnchor): boolean {
  if (record.mac && anchor.mac) return record.mac === anchor.mac;
  const sharedAddress = record.addresses.some(address => anchor.addresses.some(other => sameAddress(address, other)));
  if (record.addresses.length && anchor.addresses.length && !sharedAddress) return false;
  const sharedHost = !!record.host && record.host.toLowerCase().replace(/\.$/, '') === anchor.host?.toLowerCase().replace(/\.$/, '');
  // A TXT-only device-info response can use both its instance name and an already
  // advertised receiver address. A matching name or reply source alone is insufficient.
  const source = record.source;
  const namedSender = !!record.name && record.name.toLowerCase() === anchor.name?.toLowerCase() &&
    !!source && anchor.addresses.some(address => sameAddress(source, address));
  return sharedHost || sharedAddress || (!record.host && !record.mac && namedSender);
}

/** A hint must identify exactly one existing receiver group; conflicts do not pick a winner. */
export function associateBonjourMetadata(records: readonly MetadataRecord[], groups: readonly MetadataAnchor[][], now: number): (BonjourMetadata | undefined)[] {
  const values = groups.map(() => ({ model: new Set<string>(), firmwareVersion: new Set<string>() }));
  for (const record of records) {
    if (record.expiresAt !== undefined && record.expiresAt <= now) continue;
    const candidates = groups.flatMap((anchors, index) => anchors.some(anchor => matches(record, anchor)) ? [index] : []);
    if (candidates.length !== 1) continue;
    for (const key of ['model', 'firmwareVersion'] as const) {
      const value = record.details[key];
      if (value) values[candidates[0]][key].add(value);
    }
  }
  return values.map(fields => {
    const result: BonjourMetadata = {};
    for (const key of ['model', 'firmwareVersion'] as const) if (fields[key].size === 1) result[key] = fields[key].values().next().value;
    return Object.keys(result).length ? result : undefined;
  });
}
