import { afterEach, expect, it, vi } from 'vitest';
import { planSetup, setupDevice, type SetupDriver, type SetupOptions } from '../pairing-workflow.js';
import { CustomStorage, MemoryStorage } from '../storage.js';
import type { HAPCredentials } from '../auth/types.js';
import { PairSetup } from '../auth/pair-setup.js';
import { PersistentHttp } from '../util/http.js';
import { DmapClient } from '../dmap/client.js';
import { DmapPairing } from '../dmap/pairing.js';
afterEach(() => vi.restoreAllMocks());
const credentials: HAPCredentials = { clientId: 'controller', serverId: 'receiver', clientLTSK: Buffer.alloc(32, 1), clientLTPK: Buffer.alloc(32, 2), serverLTPK: Buffer.alloc(32, 3) };
const device = { name: 'TV', address: '192.0.2.1', port: 7000, companionPort: 49152, model: 'AppleTV6,2', deviceId: 'id' };
function driver() {
  return {
    begin: vi.fn<SetupDriver['begin']>(async () => ({ direction: 'enter-on-controller' })),
    finish: vi.fn<SetupDriver['finish']>(async () => credentials),
    verify: vi.fn<NonNullable<SetupDriver['verify']>>(async () => {}),
    close: vi.fn<SetupDriver['close']>(),
  };
}
function options(overrides: Partial<SetupOptions> = {}): SetupOptions {
  return { device, decide: async () => 'pair', pin: async () => '1234', ...overrides };
}
it('skips optional services only after an explicit operator decision', async () => {
  const transport = driver();
  const result = await setupDevice(options({ device: { ...device, services: { companion: { protocol: 'companion', pairing: 'optional', password: 'unknown', enabled: 'unknown' } } }, decide: async () => 'skip', driver: () => transport }));
  expect(result.services.map(s => s.status)).toEqual(['skipped', 'skipped']);
  expect(transport.begin).not.toHaveBeenCalled();
});
it('preserves successful protocol credentials when a later PIN fails', async () => {
  const store = new MemoryStorage(); await store.load();
  const airplay = driver(); const companion = driver();
  companion.finish.mockRejectedValue(new Error('Wrong PIN secret 1234'));
  const result = await setupDevice(options({ store, driver: step => step.protocol === 'airplay' ? airplay : companion }));
  expect(result.status).toBe('partial');
  expect(result.services).toMatchObject([{ protocol: 'airplay', status: 'verified', persisted: true }, { protocol: 'companion', status: 'failed', persisted: false }]);
  expect(store.hap('id', 'airplay')).toEqual(credentials);
  expect(store.hap('id', 'companion')).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('1234');
  expect(airplay.close).toHaveBeenCalledOnce(); expect(companion.close).toHaveBeenCalledOnce();
});
it('verifies existing credentials without prompting or replacing them and resumes missing setup', async () => {
  const store = new MemoryStorage(); await store.load(); store.setHap('saved-id', 'airplay', credentials, ['id']); await store.save();
  expect(planSetup(device, store)[0].configured).toBe(true);
  const airplay = driver(); const companion = driver(); const decide = vi.fn(async () => 'pair' as const);
  const result = await setupDevice(options({ store, decide, driver: step => step.protocol === 'airplay' ? airplay : companion }));
  expect(result.status).toBe('complete'); expect(decide).toHaveBeenCalledOnce();
  expect(airplay.begin).not.toHaveBeenCalled(); expect(airplay.verify).toHaveBeenCalledWith(credentials);
  expect(store.records()).toHaveLength(1); expect(store.hap('saved-id', 'companion')).toEqual(credentials);
});
it.each(['disabled', 'unsupported'] as const)('verifies saved credentials when new pairing is %s', async pairing => {
  const store = new MemoryStorage(); await store.load();
  store.setHap('id', 'airplay', credentials);
  const transport = driver();
  const decide = vi.fn();
  const result = await setupDevice(options({
    device: { ...device, services: { airplay: { protocol: 'airplay', pairing, password: 'unknown', enabled: 'unknown' } } },
    store, protocols: ['airplay'], driver: () => transport, decide,
  }));
  expect(result.services).toEqual([{ protocol: 'airplay', status: 'verified', persisted: false }]);
  expect(transport.verify).toHaveBeenCalledWith(credentials);
  expect(transport.begin).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  expect(store.hap('id', 'airplay')).toEqual(credentials);
  expect(transport.close).toHaveBeenCalledOnce();
});
it('does not verify saved credentials on an explicitly disabled service', async () => {
  const store = new MemoryStorage(); await store.load();
  store.setHap('id', 'mrp', credentials);
  const factory = vi.fn(() => driver());
  const result = await setupDevice(options({
    device: { ...device, mrpPort: 49153, mrpEnabled: false },
    store, protocols: ['mrp'], driver: factory,
  }));
  expect(result.services).toEqual([{ protocol: 'mrp', status: 'skipped', persisted: false, reason: 'advertised-unavailable' }]);
  expect(factory).not.toHaveBeenCalled();
});
it('never erases an existing credential after rejected verification', async () => {
  const store = new MemoryStorage(); await store.load(); store.setHap('id', 'airplay', credentials); await store.save();
  const transport = driver(); transport.verify.mockRejectedValue(new Error('Rejected'));
  const decide = vi.fn();
  const result = await setupDevice(options({ store, protocols: ['airplay'], driver: () => transport, decide }));
  expect(result.status).toBe('failed'); expect(decide).not.toHaveBeenCalled();
  expect(store.hap('id', 'airplay')).toEqual(credentials); expect(transport.close).toHaveBeenCalledOnce();
});
it('cancels while waiting for a PIN, cleans up and ignores late answers', async () => {
  const controller = new AbortController(); const transport = driver();
  let answer!: (pin: string) => void;
  const result = await setupDevice(options({ signal: controller.signal, driver: () => transport, pin: () => { controller.abort(); return new Promise(resolve => { answer = resolve; }); } }));
  expect(result.status).toBe('cancelled'); expect(result.services.map(s => s.status)).toEqual(['cancelled', 'cancelled']);
  answer('1234'); await Promise.resolve();
  expect(transport.finish).not.toHaveBeenCalled(); expect(transport.close).toHaveBeenCalledOnce();
});
it('does not start saving after a progress callback cancels setup', async () => {
  const controller = new AbortController();
  const store = new MemoryStorage(); await store.load();
  const save = vi.spyOn(store, 'save');
  const onCredentials = vi.fn();
  const transport = driver();
  const result = await setupDevice(options({
    store, protocols: ['airplay'], signal: controller.signal, driver: () => transport, onCredentials,
    onProgress(_step, phase) { if (phase === 'saving') controller.abort(); },
  }));
  expect(result.status).toBe('cancelled');
  expect(store.records()).toEqual([]);
  expect(save).not.toHaveBeenCalled();
  expect(onCredentials).not.toHaveBeenCalled();
  expect(transport.close).toHaveBeenCalledOnce();
});
it('verifies stored DMAP credentials without starting reverse pairing or requiring a local address', async () => {
  const store = new MemoryStorage(); await store.load();
  const guid = '0x0123456789ABCDEF';
  store.upsert({ key: 'id', aliases: ['id'], credentials: { dmap: { guid } } });
  const connect = vi.spyOn(DmapClient.prototype, 'connect').mockResolvedValue();
  const close = vi.spyOn(DmapClient.prototype, 'close');
  const start = vi.spyOn(DmapPairing.prototype, 'start');
  const decide = vi.fn();
  const result = await setupDevice(options({ device: { ...device, dmapPort: 3689 }, store, protocols: ['dmap'], decide }));
  expect(result.services).toEqual([{ protocol: 'dmap', status: 'verified', persisted: false }]);
  expect(connect).toHaveBeenCalledWith(guid);
  expect(close).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  expect(store.get('id')?.credentials?.dmap).toEqual({ guid });
});
it('rolls back a failed save while retaining prior protocols', async () => {
  let fail = false;
  const store = new CustomStorage({ load: async () => undefined, save: async () => { if (fail) throw new Error('Disk full'); } });
  await store.load(); store.setHap('id', 'airplay', credentials); await store.save(); fail = true;
  const result = await setupDevice(options({ store, protocols: ['companion'], driver: () => driver() }));
  expect(result.status).toBe('failed'); expect(store.hap('id', 'airplay')).toEqual(credentials); expect(store.hap('id', 'companion')).toBeUndefined();
});
it('returns credentials without opening an implicit store and distinguishes unsupported verification', async () => {
  const transport = driver(); delete (transport as SetupDriver).verify;
  const onCredentials = vi.fn();
  const result = await setupDevice(options({ protocols: ['airplay'], driver: () => transport, onCredentials }));
  expect(result.services[0]).toMatchObject({ status: 'paired-unverified', persisted: false });
  expect(onCredentials).toHaveBeenCalledWith('airplay', credentials);
});
it('prevents a cancelled default AirPlay exchange from reopening its HTTP carrier', async () => {
  const controller = new AbortController();
  let continueExchange!: () => void;
  const gate = new Promise<void>(resolve => { continueExchange = resolve; });
  let finishStarted!: () => void;
  const started = new Promise<void>(resolve => { finishStarted = resolve; });
  let exchange: Promise<unknown> | undefined;
  vi.spyOn(PairSetup.prototype, 'start').mockResolvedValue();
  vi.spyOn(PairSetup.prototype, 'finish').mockImplementation(function (this: PairSetup) {
    exchange = (async () => { finishStarted(); await gate; await this.sendM1(); return credentials; })();
    return exchange as Promise<HAPCredentials>;
  });
  const post = vi.spyOn(PersistentHttp.prototype, 'post').mockRejectedValue(new Error('Unexpected network I/O'));
  const result = setupDevice(options({ protocols: ['airplay'], signal: controller.signal }));
  await started;
  controller.abort();
  expect((await result).status).toBe('cancelled');
  continueExchange();
  await expect(exchange).rejects.toThrow('cancelled');
  expect(post).not.toHaveBeenCalled();
});

it('exposes DMAP PIN direction and refuses disabled services without opening a driver', async () => {
  const transport = driver(); transport.begin.mockResolvedValue({ direction: 'enter-on-device', pin: '4321' });
  const pin = vi.fn<SetupOptions['pin']>(async () => undefined);
  const result = await setupDevice(options({ device: { ...device, dmapPort: 3689 }, protocols: ['dmap'], driver: () => transport, pin }));
  expect(result.services[0].status).toBe('verified'); expect(pin.mock.calls[0][1]).toEqual({ direction: 'enter-on-device', pin: '4321' });
  const factory = vi.fn(() => driver());
  await setupDevice(options({ device: { ...device, mrpPort: 49153, mrpEnabled: false }, protocols: ['mrp'], driver: factory }));
  expect(factory).not.toHaveBeenCalled();
});
