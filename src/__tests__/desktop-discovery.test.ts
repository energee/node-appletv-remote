import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scan } from '../discovery.js';
import { createClient, DmapClient } from '../index.js';

const state = vi.hoisted(() => ({ callbacks: new Map<string, (s: object) => void>(), stop: vi.fn(), destroy: vi.fn() }));
vi.mock('bonjour-service', () => ({ Bonjour: class {
  find({ type }: { type: string }, callback: (s: object) => void) {
    state.callbacks.set(type, callback); return { stop: state.stop, update() {} };
  }
  destroy = state.destroy;
} }));
beforeEach(() => { vi.useFakeTimers(); state.callbacks.clear(); vi.clearAllMocks(); });
afterEach(() => vi.useRealTimers());

const desktop = { name: 'private-instance', host: 'mac.local', addresses: ['192.0.2.8'], port: 3689,
  txt: { 'Machine Name': Buffer.from('Office Music'), hG: 'private-sharing-uuid', 'Machine ID': 'private-machine-id' } };

it.each([false, true])('keeps desktop libraries separate from colocated receivers (desktop first: %s)', async first => {
  const pending = scan({ timeout: 10 });
  const records: [string, object][] = [
    ['hscp', desktop],
    ['airplay', { name: 'Office Music', host: 'mac.local', addresses: ['192.0.2.8'], port: 7000, txt: { deviceid: 'receiver', model: 'AppleTV6,2' } }],
    ['hscp', { ...desktop, host: 'other.local', addresses: ['192.0.2.9'] }],
  ];
  for (const [type, service] of first ? records : records.reverse()) state.callbacks.get(type)!(service);
  await vi.advanceTimersByTimeAsync(10);
  const devices = await pending;
  expect(devices).toHaveLength(3);
  const music = devices.find(d => d.deviceId === 'dmap-desktop:192.0.2.8:3689')!;
  expect(music).toMatchObject({ name: 'Office Music', model: 'Desktop Music/iTunes', port: 0, dmapPort: 3689, dmapAddress: '192.0.2.8', dmapService: 'desktop' });
  const client = createClient(music);
  expect(client).toBeInstanceOf(DmapClient);
  if (!(client instanceof DmapClient)) throw new Error('Expected desktop DMAP');
  expect(client.capabilities().up).toBe('unsupported');
  client.close();
  expect(JSON.stringify(devices)).not.toMatch(/private-/);
  expect(devices.find(d => d.deviceId === 'receiver')?.dmapPort).toBeUndefined();
  expect(state.stop).toHaveBeenCalledTimes(state.callbacks.size);
  expect(state.destroy).toHaveBeenCalledOnce();
});

it('handles missing TXT without using the private desktop instance as a display name', async () => {
  const pending = scan({ timeout: 10 });
  state.callbacks.get('hscp')!({ ...desktop, txt: undefined });
  state.callbacks.get('hscp')!({ ...desktop, addresses: [] });
  await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toMatchObject([{ name: 'Music/iTunes', dmapService: 'desktop' }]);
});

it('cancels desktop browsing and ignores late callbacks', async () => {
  const controller = new AbortController();
  const pending = scan({ signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow('cancelled');
  state.callbacks.get('hscp')!(desktop);
  controller.abort(new Error('cancelled'));
  state.callbacks.get('hscp')!(desktop);
  await rejected;
  expect(state.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
