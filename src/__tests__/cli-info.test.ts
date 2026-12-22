import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scan, type DiscoveredDevice, type DiscoveredDeviceInfo } from '../discovery.js';
import type * as Discovery from '../discovery.js';
import { AppleTV } from '../appletv.js';
import { FileStorage } from '../storage.js';
import { main } from '../cli/index.js';
import { deviceInfoData, formatDeviceInfo, selectInfoDevice } from '../cli/info.js';
vi.mock('../discovery.js', async original => ({ ...await original<typeof Discovery>(), scan: vi.fn() }));
const tv: DiscoveredDeviceInfo = { name: 'Living Room', deviceId: 'device', identifiers: ['alias'], address: '192.0.2.1', port: 0, model: 'Unknown', companionPort: 49153 };
let output: string[];
beforeEach(() => {
  output = [];
  vi.mocked(scan).mockResolvedValue([{ ...tv }] as DiscoveredDevice[]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(FileStorage.prototype, 'load').mockRejectedValue(new Error('No credentials'));
  vi.spyOn(AppleTV.prototype, 'connect').mockRejectedValue(new Error('must not connect'));
  vi.spyOn(AppleTV.prototype, 'connectCompanion').mockRejectedValue(new Error('must not connect'));
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, callback) => {
    output.push(String(chunk));
    const done = typeof encoding === 'function' ? encoding : callback;
    queueMicrotask(() => done?.());
    return true;
  });
  process.exitCode = undefined;
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

it('shows partial discovery without credentials, pairing or a connection', async () => {
  await main(['info', 'alias']);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Model: unknown (raw: unknown)'));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('companion: 192.0.2.1:49153; enabled=unknown; pairing=unknown; password=unknown'));
  expect(FileStorage.prototype.load).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connectCompanion).not.toHaveBeenCalled();
});
it('emits only normalized JSON and preserves the selected identifier', async () => {
  await main(['--json', 'info', 'living']);
  const record = JSON.parse(output.join(''));
  expect(record).toMatchObject({ type: 'result', command: 'info', deviceId: 'device', data: { connected: false, information: { rawModel: null, version: null, hardwareAddress: null }, services: [{ protocol: 'companion', pairing: 'unknown' }] } });
  expect(console.log).not.toHaveBeenCalled();
  expect(FileStorage.prototype.load).not.toHaveBeenCalled();
});
it('keeps an unknown raw model without making up OS details', () => {
  const data = deviceInfoData({ ...tv, model: 'VendorReceiver' });
  expect(data.information).toMatchObject({ rawModel: 'VendorReceiver', friendlyModel: null, osFamily: null });
});
it('consumes optional service-policy evidence and preserves known negatives', () => {
  const device: DiscoveredDeviceInfo = { ...tv, mrpPort: 49152, mrpEnabled: false, services: {
    companion: { protocol: 'companion', enabled: true, pairing: 'not-needed', password: 'not-required' },
    mrp: { protocol: 'mrp', enabled: false, pairing: 'disabled', password: 'unknown' },
  }, raopTxt: { password: 'PRIVATE' } };
  const data = deviceInfoData(device);
  expect(data.services).toEqual(expect.arrayContaining([
    expect.objectContaining({ protocol: 'mrp', enabled: false, pairing: 'disabled' }),
    expect.objectContaining({ protocol: 'companion', pairing: 'not-needed', password: 'not-required' }),
  ]));
  expect(formatDeviceInfo(data)).toContain('enabled=false');
  expect(JSON.stringify(data)).not.toContain('PRIVATE');
});
it('selects an exact identity before name substrings and rejects ambiguous names', () => {
  const second = { ...tv, deviceId: 'other', name: 'Living Room Upstairs', identifiers: [] };
  expect(selectInfoDevice([tv, second], 'DEVICE')).toBe(tv);
  expect(() => selectInfoDevice([tv, second], 'living')).toThrow('ambiguous');
  expect(() => selectInfoDevice([tv, second])).toThrow('ambiguous');
});
it('reports no discovery evidence without claiming a device is asleep', async () => {
  vi.mocked(scan).mockResolvedValue([]);
  await expect(main(['info'])).rejects.toThrow('Device not found');
});
it.each([['info', '--connect'], ['info', 'a', 'b'], ['info', '']])('rejects invalid arguments %j before discovery', async (...args) => {
  vi.mocked(scan).mockClear();
  await expect(main(args)).rejects.toThrow();
  expect(scan).not.toHaveBeenCalled();
});
