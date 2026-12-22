import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { scan } from '../discovery.js';
import { TargetedMdns, type TargetedService } from '../targeted-mdns.js';
import { associateBonjourMetadata, parseBonjourMetadata } from '../bonjour-metadata.js';

const state = vi.hoisted(() => ({ callbacks: new Map<string, (service: object) => void>() }));
vi.mock('bonjour-service', () => ({ Bonjour: class {
  find({ type }: { type: string }, callback: (service: object) => void) {
    state.callbacks.set(type, callback); return { stop() {}, update() {} };
  }
  destroy() {}
} }));
let found: (service: TargetedService) => void;
let close: Mock;
beforeEach(() => {
  vi.useFakeTimers(); state.callbacks.clear(); close = vi.fn();
  vi.spyOn(TargetedMdns, 'browseMetadata').mockImplementation(callback => {
    found = callback;
    return { start: async () => {}, close } as unknown as TargetedMdns;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const receiver = { name: 'Living Room', host: 'receiver.local', addresses: ['192.0.2.8'], port: 7000, txt: { deviceid: 'AA:BB:CC:DD:EE:FF' } };
const metadata: TargetedService = { type: 'device-info', name: 'Living Room', host: 'receiver.local', port: 0,
  addresses: [], fqdn: 'Living Room._device-info._tcp.local', txt: { model: 'AppleTV6,2' } };

it.each([false, true])('enriches without an address or control endpoint (metadata first: %s)', async first => {
  const pending = scan({ timeout: 10 });
  if (first) found(metadata);
  state.callbacks.get('airplay')!(receiver);
  if (!first) found(metadata);
  await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toMatchObject([{ model: 'AppleTV6,2', bonjourMetadata: { model: 'AppleTV6,2' }, address: '192.0.2.8', port: 7000 }]);
  expect(close).toHaveBeenCalledOnce();
});

it('does not create a receiver from metadata or associate by a matching name alone', async () => {
  const pending = scan({ timeout: 10 });
  found({ ...metadata, host: '' });
  found({ ...metadata, name: 'Unused', fqdn: 'Unused._device-info._tcp.local', host: 'unused.local' });
  state.callbacks.get('airplay')!(receiver);
  await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toMatchObject([{ model: 'Unknown', bonjourMetadata: undefined }]);
});

it('uses TXT-only metadata only when both instance and sender match an advertised receiver endpoint', async () => {
  const pending = scan({ timeout: 10 });
  found({ ...metadata, host: '', source: '192.0.2.8' });
  state.callbacks.get('airplay')!(receiver);
  await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toMatchObject([{ bonjourMetadata: { model: 'AppleTV6,2' } }]);
});

it('associates equivalent IPv6 sender literals without dropping interface scopes', () => {
  const hint = { name: 'Speaker', source: 'fd00::8', host: '', addresses: [], details: { model: 'Model' } };
  expect(associateBonjourMetadata([hint], [[{ name: 'Speaker', addresses: ['fd00:0:0:0:0:0:0:8'] }]], 0)).toEqual([{ model: 'Model' }]);
  expect(associateBonjourMetadata([{ ...hint, source: 'fe80::8%en0' }], [[{ name: 'Speaker', addresses: ['fe80::8%en1'] }]], 0)).toEqual([undefined]);
});

it('does not use a matching sender for a different instance', async () => {
  const pending = scan({ timeout: 10 });
  found({ ...metadata, host: '', name: 'Other Room', source: '192.0.2.8' });
  state.callbacks.get('airplay')!(receiver);
  await vi.advanceTimersByTimeAsync(10);
  expect((await pending)[0].bonjourMetadata).toBeUndefined();
});

it('leaves ambiguous hostname collisions separate and does not enrich either receiver', async () => {
  const pending = scan({ timeout: 10 });
  found(metadata);
  state.callbacks.get('airplay')!(receiver);
  state.callbacks.get('airplay')!({ ...receiver, addresses: ['192.0.2.9'], txt: { deviceid: '11:22:33:44:55:66' } });
  await vi.advanceTimersByTimeAsync(10);
  const devices = await pending;
  expect(devices).toHaveLength(2);
  expect(devices.every(device => device.bonjourMetadata === undefined)).toBe(true);
});

it('parses packed AirPort details and joins RAOP by explicit MAC without overriding its endpoint or model', async () => {
  const pending = scan({ timeout: 10 });
  found({ ...metadata, type: 'airport', host: '', txt: { wama: 'aa-bb-cc-dd-ee-ff,syVs=7.8.1,syNm=Private name' } });
  state.callbacks.get('raop')!({ name: 'AABBCCDDEEFF@Speaker', addresses: ['192.0.2.8'], port: 5000, txt: { am: 'AirPort10,115' } });
  await vi.advanceTimersByTimeAsync(10);
  const devices = await pending;
  expect(devices).toMatchObject([{ name: 'Speaker', model: 'AirPort10,115', address: '192.0.2.8', raopPort: 5000, bonjourMetadata: { firmwareVersion: '7.8.1' } }]);
  expect(JSON.stringify(devices)).not.toContain('Private name');
});

it('keeps primary model evidence and ignores expired metadata', async () => {
  const pending = scan({ timeout: 20 });
  found({ ...metadata, expiresAt: Date.now() + 10 });
  state.callbacks.get('airplay')!({ ...receiver, txt: { ...receiver.txt, model: 'VerifiedModel' } });
  await vi.advanceTimersByTimeAsync(20);
  expect(await pending).toMatchObject([{ model: 'VerifiedModel', bonjourMetadata: undefined }]);
});

it('does not overwrite a protocol model even with a conflicting live hint', async () => {
  const pending = scan({ timeout: 10 });
  found(metadata);
  state.callbacks.get('airplay')!({ ...receiver, txt: { ...receiver.txt, model: 'ProtocolModel' } });
  await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toMatchObject([{ model: 'ProtocolModel', bonjourMetadata: { model: 'AppleTV6,2' } }]);
});

it('cancels raw metadata browsing and ignores late results', async () => {
  const controller = new AbortController();
  const pending = scan({ signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow('cancelled');
  controller.abort(new Error('cancelled'));
  found(metadata);
  await rejected;
  expect(close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects malformed model/version hints and does not choose between conflicting hints', () => {
  expect(parseBonjourMetadata('airport', { model: 'bad\u0000model', wama: 'invalid,broken,syVs=bad\u0001version' })).toEqual({ mac: undefined, details: { model: undefined, firmwareVersion: undefined } });
  const anchors = [[{ host: 'receiver.local', addresses: [] }]];
  expect(associateBonjourMetadata([
    { host: 'receiver.local', addresses: [], details: { model: 'One', firmwareVersion: '1' } },
    { host: 'receiver.local', addresses: [], details: { model: 'Two', firmwareVersion: '1' } },
  ], anchors, 0)).toEqual([{ firmwareVersion: '1' }]);
});
