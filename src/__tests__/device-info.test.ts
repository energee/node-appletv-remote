import { describe, expect, it } from 'vitest';
import { advertisedDeviceInfo } from '../device-info.js';
import { AppleTV } from '../appletv.js';
import { MessageType } from '../mrp/messages.js';

describe('normalized device evidence', () => {
  it.each([
    ['AppleTV6,2', 'Apple TV 4K (1st generation)', 'tvOS'],
    ['AppleTV3,2', 'Apple TV (3rd generation)', 'iOS'],
    ['AudioAccessory5,1', 'HomePod mini', 'audioOS'],
  ])('recognizes %s without inventing a version', (model, friendlyModel, osFamily) => {
    expect(advertisedDeviceInfo(model)).toMatchObject({ rawModel: model, friendlyModel, osFamily });
    expect(advertisedDeviceInfo(model).version).toBeUndefined();
  });
  it('preserves unknown models and missing or invalid values as unknown', () => {
    expect(advertisedDeviceInfo('ReceiverXYZ', { deviceid: 'not-a-mac', srcvers: '999', pi: 'not-an-output' })).toEqual({ rawModel: 'ReceiverXYZ', sources: { rawModel: 'advertised' } });
    expect(advertisedDeviceInfo('Unknown')).toEqual({ sources: {} });
    expect(advertisedDeviceInfo('AppleTV99,1').osFamily).toBeUndefined();
  });
  it.each(['constructor', 'toString', '__proto__'])('treats prototype property %s as an unknown raw model', model => {
    expect(advertisedDeviceInfo(model)).toEqual({ rawModel: model, sources: { rawModel: 'advertised' } });
  });
  it('keeps advertised build and OS version separate despite inconsistent evidence', () => {
    expect(advertisedDeviceInfo('AppleTV3,2', { osvers: '26.1', srcvers: '900', deviceid: 'aa:bb:cc:dd:ee:ff', psi: 'output' }, { systembuildversion: '19J346' })).toMatchObject({
      osFamily: 'iOS', version: '26.1', build: '19J346', hardwareAddress: 'AA:BB:CC:DD:EE:FF', outputIdentifier: 'output',
      sources: { build: 'advertised', version: 'advertised' },
    });
  });
  it('updates only authenticated fields without rewriting discovery identity or old snapshots', () => {
    const atv = new AppleTV({ name: 'TV', address: '192.0.2.1', port: 7000, deviceId: 'original-id', model: 'AppleTV6,2', airplayPsi: 'advertised-output', deviceInfo: advertisedDeviceInfo('AppleTV6,2', { osvers: '17.1', psi: 'advertised-output' }, { systembuildversion: 'old' }) });
    const initial = atv.deviceInfo;
    const deliver = (type: MessageType, info: object) => Reflect.get(atv, 'handleMRPMessage').call(atv, { type, '.deviceInfoMessage': info });
    deliver(MessageType.DeviceInfo, { localizedModelName: 'Apple TV', systemBuildVersion: 'new', deviceUID: 'authenticated-output', bluetoothAddress: Buffer.alloc(6) });
    expect(atv.deviceInfo).toMatchObject({ rawModel: 'AppleTV6,2', friendlyModel: 'Apple TV', version: '17.1', build: 'new', outputIdentifier: 'authenticated-output', sources: { rawModel: 'advertised', friendlyModel: 'authenticated', build: 'authenticated', outputIdentifier: 'authenticated' } });
    expect(atv.deviceInfo.hardwareAddress).toBeUndefined();
    deliver(MessageType.DeviceInfoUpdate, { systemBuildVersion: 'newer' });
    expect(atv.deviceInfo).toMatchObject({ build: 'newer', outputIdentifier: 'authenticated-output' });
    expect(initial).toMatchObject({ build: 'old', outputIdentifier: 'advertised-output' });
    expect(atv.deviceId).toBe('original-id');
    expect(atv.model).toBe('AppleTV6,2');
  });
});
