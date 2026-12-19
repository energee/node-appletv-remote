import { describe, expect, it } from 'vitest';
import { selectAirPlayPlayback } from '../playback-selection.js';
import type { DiscoveredDeviceInfo } from '../discovery.js';

// Synthetic capability records, not captured physical-receiver advertisements.
const modern: DiscoveredDeviceInfo = {
  name: 'Receiver', address: '192.0.2.1', port: 7000, deviceId: 'test', model: 'AppleTV6,2',
  airplayTxt: { model: 'AppleTV6,2', osvers: '26.6', features: '0x1,0x30042' },
};
describe('conservative AirPlay URL playback policy', () => {
  it('selects modern only with video queue, unified control, encryption and tvOS 18+ evidence', () => {
    expect(selectAirPlayPlayback(modern)).toEqual({ mode: 'modern', reason: 'modern-video-queue' });
    expect(selectAirPlayPlayback({ ...modern, airplayTxt: { ...modern.airplayTxt, osvers: '18.0' } }).mode).toBe('modern');
  });
  it('selects legacy for explicit video-v1-only advertisements on pre-tvOS Apple TV generations', () => {
    expect(selectAirPlayPlayback({ ...modern, model: 'AppleTV3,2', airplayTxt: { features: '0x1', osvers: '8.4.4', srcvers: '220.68' } }))
      .toEqual({ mode: 'legacy', reason: 'legacy-video' });
  });
  const ambiguous: Array<DiscoveredDeviceInfo['airplayTxt']> = [
    undefined,
    {},
    { features: '0x0' },
    { features: '0x1' },
    { features: '0x1,0x30042' },
    { features: '0x1,0x10040', osvers: '26.6' }, // Pairing/audio does not prove URL playback.
    { features: '0x1,0x30042', osvers: '17.6' },
    { features: '0x1,0x30042', osvers: 'unknown' },
    { features: '0x1,0x30042', ft: '0x1', osvers: '26.6' },
    { features: '0x1,0x30042', osvers: '26.6', model: 'AppleTV3,2' },
    { features: '0x1,0x30042,0x1', osvers: '26.6' },
    { features: '0x1,0x100030042', osvers: '26.6' },
  ];
  it.each(ambiguous)('rejects missing, malformed, incomplete or conflicting evidence: %j', airplayTxt => {
    expect(() => selectAirPlayPlayback({ ...modern, airplayTxt })).toThrow('Ambiguous');
  });
  it('does not infer legacy from a modern receiver missing its video-v2 advertisement', () => {
    expect(() => selectAirPlayPlayback({ ...modern, airplayTxt: { features: '0x1', osvers: '26.6' } })).toThrow('Ambiguous');
    expect(() => selectAirPlayPlayback({ ...modern, model: 'AppleTV3,2', airplayTxt: { features: '0x1,0x30042' } })).toThrow('Ambiguous');
  });
  it('lets an explicit mode override even conflicting advertisements, without changing the device', () => {
    const device = { ...modern, airplayTxt: { features: 'bad' } };
    expect(selectAirPlayPlayback(device, 'modern')).toEqual({ mode: 'modern', reason: 'override' });
    expect(selectAirPlayPlayback(device, 'legacy')).toEqual({ mode: 'legacy', reason: 'override' });
    expect(device.airplayTxt.features).toBe('bad');
  });
});
