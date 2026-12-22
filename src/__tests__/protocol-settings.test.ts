import { describe, expect, it, vi } from 'vitest';
import { CustomStorage, MemoryStorage, type DeviceRecord, type StorageDocument } from '../storage.js';
import { resolveProtocolSettings } from '../protocol-settings.js';

function legacyDocument(): StorageDocument {
  return { version: 1, devices: [
    { key: 'TV', aliases: ['AA:BB'], hints: { address: '192.0.2.1', port: 7000, mrpPort: 49152 },
      credentials: { dmap: { guid: '0x0123456789ABCDEF' } },
      settings: { mrp: { endpoint: { mrpAddress: '192.0.2.2', mrpPort: 49153 }, settleMs: 5 }, dmap: { controllerName: 'Legacy controller' } } },
    { key: 'other', aliases: ['other'], settings: { airplay: { settleMs: 10 } } },
  ] };
}

describe('typed protocol settings', () => {
  it('resolves defaults and legacy protocol endpoints through aliases without modifying a record', async () => {
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    expect(store.resolveSettings('aa:bb', 'mrp')).toEqual({ endpoint: { address: '192.0.2.2', port: 49153 }, settleMs: 5 });
    expect(store.resolveSettings('AA:BB', 'airplay')).toEqual({ endpoint: {}, settleMs: 0 });
    expect(store.resolveSettings('AA:BB', 'raop')).toEqual({ endpoint: {}, streaming: { protocolVersion: 'auto', timingPort: 0, controlPort: 0 } });
    expect(store.resolveSettings('TV', 'dmap')).toEqual({ endpoint: {}, controllerName: 'Legacy controller' });
    expect(store.dirty).toBe(false);
  });
  it('applies explicit values over persisted values over hints, including conflicting legacy aliases', async () => {
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    expect(store.resolveConnection('TV', 'mrp', { endpoint: { address: '192.0.2.3', port: 49154 }, settleMs: 0 })).toMatchObject({ endpoint: { address: '192.0.2.1', port: 7000, mrpAddress: '192.0.2.3', mrpPort: 49154 }, settleMs: 0 });
    expect(store.resolveSettings('TV', 'mrp', { settleMs: undefined })).toMatchObject({ settleMs: 5 });
    expect(store.dirty).toBe(false);
  });
  it('updates one protocol through an alias, preserves unknown metadata and saves only explicitly', async () => {
    let saved: StorageDocument | undefined;
    const document = legacyDocument();
    Object.assign(document.devices[0].settings!.mrp!, { futureSetting: 'keep', password: 'not-for-effective-settings' });
    const save = vi.fn(async (value: StorageDocument) => { saved = value; });
    const store = new CustomStorage({ load: async () => document, save });
    await store.load();
    store.setSettings('AA:BB', 'mrp', { settleMs: 0, endpoint: { port: 49155 } });
    store.setSettings('AA:BB', 'mrp', { settleMs: undefined, endpoint: { address: undefined } });
    expect(store.resolveSettings('TV', 'mrp')).toEqual({ endpoint: { address: '192.0.2.2', port: 49155 }, settleMs: 0 });
    expect(JSON.stringify(store.resolveSettings('TV', 'mrp'))).not.toContain('not-for-effective-settings');
    expect(save).not.toHaveBeenCalled();
    expect(store.dirty).toBe(true);
    await store.save();
    expect(saved!.devices[0]).toMatchObject({ credentials: document.devices[0].credentials, settings: { mrp: { futureSetting: 'keep', password: 'not-for-effective-settings' }, dmap: document.devices[0].settings!.dmap } });
    expect(saved!.devices[1]).toEqual(document.devices[1]);
    expect(store.dirty).toBe(false);
  });
  it('resets one protocol via an alias without removing credentials or metadata from another service', async () => {
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    expect(store.removeSettings('aa:bb', 'mrp')).toBe(true);
    expect(store.resolveSettings('TV', 'mrp')).toEqual({ endpoint: {}, settleMs: 0 });
    expect(store.get('TV')?.credentials?.dmap?.guid).toBe('0x0123456789ABCDEF');
    expect(store.get('TV')?.settings?.dmap?.controllerName).toBe('Legacy controller');
    expect(store.removeSettings('aa:bb', 'mrp')).toBe(false);
  });
  it('merges partial streaming overrides and rejects merged local-bind conflicts', async () => {
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    store.setSettings('TV', 'raop', { streaming: { protocolVersion: '2', timingPort: 6000, controlPort: 6001 } });
    expect(store.resolveSettings('TV', 'raop', { streaming: { protocolVersion: 'auto', timingPort: 0 } })).toMatchObject({ streaming: { protocolVersion: 'auto', timingPort: 0, controlPort: 6001 } });
    expect(() => store.resolveSettings('TV', 'raop', { streaming: { timingPort: 6001 } })).toThrow('must not share');
    expect(() => store.setSettings('TV', 'raop', { streaming: { timingPort: 6001 } })).toThrow('must not share');
    expect(store.resolveSettings('TV', 'raop')).toMatchObject({ streaming: { timingPort: 6000, controlPort: 6001 } });
  });
  it.each([
    ['airplay', { settleMs: -1 }], ['mrp', { settleMs: Infinity }],
    ['raop', { streaming: { protocolVersion: '3' } }], ['raop', { streaming: { timingPort: -1 } }],
    ['raop', { streaming: { controlPort: 65536 } }], ['raop', { streaming: { controlPort: 1.5 } }],
    ['raop', { streaming: { timingPort: 5000, controlPort: 5000 } }],
    ['dmap', { controllerName: '\n' }], ['airplay', { endpoint: { address: 'https://user:pass@host' } }],
  ])('rejects invalid %s settings on load and update without changing stored state', async (protocol, settings) => {
    const document = legacyDocument();
    document.devices[0].settings = { [protocol]: settings } as DeviceRecord['settings'];
    await expect(new MemoryStorage(document).load()).rejects.toThrow('Invalid protocol settings');
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    expect(() => store.setSettings('TV', protocol as 'raop', settings as never)).toThrow('Invalid protocol settings');
    expect(store.dirty).toBe(false);
    expect(store.get('TV')).toEqual(legacyDocument().devices[0]);
  });
  it('preserves previously accepted unused fields without resolving or accepting new writes of them', async () => {
    const document = legacyDocument();
    const legacy = {
      companion: { settleMs: 12, controllerName: 'Legacy label' },
      airplay: { controllerName: 'Old controller', streaming: { custom: 'keep' } },
    };
    Object.assign(document.devices[0].settings!, legacy);
    const store = new MemoryStorage(document);
    await store.load();
    expect(store.resolveSettings('TV', 'companion')).toEqual({ endpoint: {} });
    expect(store.resolveSettings('TV', 'airplay')).toEqual({ endpoint: {}, settleMs: 0 });
    store.setSettings('TV', 'airplay', { settleMs: 10 });
    await store.save();
    await store.load();
    expect(store.get('TV')?.settings).toMatchObject(legacy);
    expect(() => store.setSettings('TV', 'companion', { settleMs: 1 } as never)).toThrow('unknown or unsupported');
    expect(() => store.setSettings('TV', 'airplay', { controllerName: 'New label' } as never)).toThrow('unknown or unsupported');
    expect(() => store.setSettings('TV', 'airplay', { streaming: {} } as never)).toThrow('unknown or unsupported');
  });
  it.each([
    { password: 'secret' }, { endpoint: { mrpEnabled: false } }, { endpoint: { companionPort: 1000 } },
    { streaming: { allowTransient: true } },
  ])('rejects unused or authentication-related write options %j', async settings => {
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    expect(() => store.setSettings('TV', 'raop', settings as never)).toThrow(/unknown or unsupported/);
    expect(store.dirty).toBe(false);
  });
  it.each(['receiver:7000', '[::1]', 'password=secret', 'bad\\host', '-bad.local'])('rejects malformed socket host %s in library updates and per-call options', async address => {
    const store = new MemoryStorage(legacyDocument());
    await store.load();
    expect(() => store.setSettings('TV', 'mrp', { endpoint: { address } })).toThrow('endpoint address');
    expect(() => store.resolveSettings('TV', 'mrp', { endpoint: { address } })).toThrow('endpoint address');
    expect(store.dirty).toBe(false);
  });
  it('accepts ephemeral and boundary streaming ports without changing authentication fields', () => {
    expect(resolveProtocolSettings('raop', { streaming: { timingPort: 0, controlPort: 65535 } })).toEqual({ endpoint: {}, streaming: { protocolVersion: 'auto', timingPort: 0, controlPort: 65535 } });
    const raw = { endpoint: {}, credentials: 'secret', password: 'secret', streaming: { protocolVersion: '1' as const, credentials: 'secret' } };
    expect(resolveProtocolSettings('raop', raw)).toEqual({ endpoint: {}, streaming: { protocolVersion: '1', timingPort: 0, controlPort: 0 } });
  });
  it('retains dirty updates after failed writes and leaves the adapter document unchanged', async () => {
    const document = legacyDocument();
    const store = new CustomStorage({ load: async () => document, save: async () => { throw new Error('write failed'); } });
    await store.load();
    store.setSettings('TV', 'airplay', { settleMs: 30 });
    await expect(store.save()).rejects.toThrow('write failed');
    expect(store.dirty).toBe(true);
    expect(document).toEqual(legacyDocument());
    expect(store.resolveSettings('TV', 'airplay')).toMatchObject({ settleMs: 30 });
  });
});
