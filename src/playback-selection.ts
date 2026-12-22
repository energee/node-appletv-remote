/** Conservative URL playback selection. Advertisements are hints, never authenticated identity. */
import type { DiscoveredDeviceInfo } from './discovery.js';

export type AirPlayPlaybackMode = 'auto' | 'modern' | 'legacy';
export interface AirPlayPlaybackSelection {
  mode: 'modern' | 'legacy';
  reason: 'override' | 'modern-video-queue' | 'legacy-video';
}

/** Select once before constructing a provider; uncertain evidence requires an explicit override. */
export function selectAirPlayPlayback(device: DiscoveredDeviceInfo, mode: AirPlayPlaybackMode = 'auto'): AirPlayPlaybackSelection {
  if (mode === 'modern' || mode === 'legacy') return { mode, reason: 'override' };
  if (mode !== 'auto') throw new Error('Invalid AirPlay playback mode');
  const txt = device.airplayTxt;
  const uncertain = () => new Error('Ambiguous AirPlay playback advertisement; select modern or legacy explicitly');
  if (!txt) throw uncertain();
  const parse = (value: string): bigint => {
    const match = /^0x([\da-f]{1,8})(?:,0x([\da-f]{1,8}))?$/i.exec(value);
    if (!match) throw uncertain();
    return BigInt('0x' + match[1]) | (BigInt('0x' + (match[2] ?? '0')) << 32n);
  };
  const advertised = txt.features ?? txt.ft;
  if (!advertised) throw uncertain();
  const features = parse(advertised);
  if (txt.features !== undefined && txt.ft !== undefined && parse(txt.ft) !== features) throw uncertain();
  const model = txt.model ?? device.model;
  if (txt.model && device.model !== 'Unknown' && txt.model !== device.model) throw uncertain();
  const generation = /^AppleTV(\d+),\d+$/.exec(model);
  const version = txt.osvers === undefined ? undefined : /^(\d+)(?:\.\d+){0,2}$/.exec(txt.osvers);
  if (!generation || (txt.osvers !== undefined && !version)) throw uncertain();
  const major = version ? Number(version[1]) : undefined;
  const modernBits = (1n << 33n) | (1n << 38n) | (1n << 48n) | (1n << 49n);
  if (Number(generation[1]) >= 4 && major !== undefined && major >= 18 && (features & modernBits) === modernBits) {
    return { mode: 'modern', reason: 'modern-video-queue' };
  }
  if (Number(generation[1]) <= 3 && Number(generation[1]) >= 1 && (major === undefined || major < 18)
    && (features & 1n) !== 0n && (features & modernBits) === 0n) {
    return { mode: 'legacy', reason: 'legacy-video' };
  }
  throw uncertain();
}
