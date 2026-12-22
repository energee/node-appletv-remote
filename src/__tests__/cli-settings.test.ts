import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { StorageDocument } from '../storage.js';

const io = vi.hoisted(() => ({ document: {} as StorageDocument, written: undefined as StorageDocument | undefined, fail: false, corrupt: false, reads: [] as string[], answer: 'no' }));
vi.mock('node:fs', () => ({ realpathSync: (path: string) => path, existsSync: () => true, readFileSync: vi.fn(), writeFileSync: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  readFile: async (path: string) => { io.reads.push(path); if (io.corrupt) throw new Error('SECRET password=do-not-print'); return JSON.stringify(io.document); },
  mkdir: async () => {}, chmod: async () => {}, rm: async () => {},
  writeFile: async (_path: string, value: string) => { if (io.fail) throw new Error('SECRET password=do-not-print'); io.written = JSON.parse(value); },
  rename: async () => { io.document = io.written!; },
}));
vi.mock('node:readline', () => {
  return { createInterface: () => {
    const events = new EventEmitter();
    return Object.assign(events, {
      question: (_question: string, answer: (value: string) => void) => io.answer === '<EOF>' ? events.emit('close') : answer(io.answer),
      close: () => events.emit('close'),
    });
  } };
});
import { main } from '../cli/index.js';

beforeEach(() => {
  io.document = { version: 1, devices: [
    { key: 'living-room', aliases: ['AA:BB'], hints: { name: 'Living Room', address: '192.0.2.1', port: 7000 },
      credentials: { dmap: { guid: '0x0123456789ABCDEF' } }, settings: { airplay: { settleMs: 20 }, dmap: { endpoint: { port: 3689 } } } },
    { key: 'living-bedroom', aliases: ['CC:DD'], settings: { airplay: { settleMs: 30 } } },
  ] };
  io.written = undefined; io.fail = false; io.corrupt = false; io.reads = []; io.answer = 'no';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('ATV_SETTLE_MS', undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = 0; });

describe('local unpair', () => {
  it('removes one protocol through an alias and preserves all unrelated state', async () => {
    io.document.devices[0].credentials!.raop = { clientId: '0123456789ABCDEF', seed: 'a'.repeat(64) };
    const other = structuredClone(io.document.devices[1]);
    const settings = structuredClone(io.document.devices[0].settings);
    await main(['unpair', 'aa:bb', '--protocol', 'dmap', '--yes']);
    expect(io.document.devices[0].credentials?.dmap).toBeUndefined();
    expect(io.document.devices[0].credentials?.raop?.seed).toBe('a'.repeat(64));
    expect(io.document.devices[0].settings).toEqual(settings);
    expect(io.document.devices[1]).toEqual(other);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('0123456789ABCDEF');
  });
  it('cancels by default without writing and accepts explicit confirmation', async () => {
    const before = structuredClone(io.document);
    await main(['unpair', 'Living Room', '--all']);
    expect(io.written).toBeUndefined();
    expect(io.document).toEqual(before);
    expect(console.log).toHaveBeenCalledWith('Cancelled; local credentials unchanged.');
    io.answer = 'YES';
    await main(['unpair', 'Living Room', '--all']);
    expect(io.document.devices[0].credentials).toBeUndefined();
  });
  it.each(['receiver:7000', '[::1]', 'password=secret', 'bad\\host', '-bad.local'])('rejects malformed endpoint %s before opening storage', async address => {
    await expect(main(['settings', 'set', 'AA:BB', 'airplay.endpoint.address', address])).rejects.toThrow('Invalid setting value');
    expect(io.reads).toEqual([]);
  });
  it.each(['receiver.local', '192.0.2.2', '2001:db8::1', 'fe80::1%en0', 'télévision.local'])('accepts socket host %s', async address => {
    await main(['settings', 'set', 'AA:BB', 'airplay.endpoint.address', address]);
    expect(io.document.devices[0].settings?.airplay?.endpoint?.address).toBe(address);
  });
  it('treats a flag-shaped device key as a selector, not storage configuration', async () => {
    io.document.devices[0].key = '--no-storage';
    await main(['settings', 'list', '--no-storage']);
    expect(console.log).toHaveBeenCalledWith('airplay.settleMs\t20\tpersisted');
  });
  it('never displays credentials embedded in legacy endpoint hints in human or JSON output', async () => {
    io.document.devices[0].hints!.address = 'http://user:SECRET@receiver';
    await expect(main(['settings', 'list', 'AA:BB'])).rejects.toThrow('Invalid setting value');
    expect(console.log).not.toHaveBeenCalled();
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, callback?: () => void) => { lines.push(String(chunk)); callback?.(); return true; }) as typeof process.stdout.write);
    await main(['--json', 'settings', 'list', 'AA:BB']);
    expect(JSON.parse(lines.join('')).type).toBe('error');
    expect(lines.join('')).not.toContain('SECRET');
  });
  it('cancels on end-of-input without leaving an unanswered prompt', async () => {
    io.answer = '<EOF>';
    await main(['unpair', 'AA:BB', '--all']);
    expect(io.written).toBeUndefined();
    expect(console.log).toHaveBeenCalledWith('Cancelled; local credentials unchanged.');
  });
  it('reports repeated removal without rewriting storage', async () => {
    await main(['unpair', 'AA:BB', '--protocol', 'dmap', '--yes']);
    io.written = undefined;
    await main(['unpair', 'AA:BB', '--protocol', 'dmap', '--yes']);
    expect(console.log).toHaveBeenCalledWith('No local credentials found for the selected protocol(s).');
    expect(io.written).toBeUndefined();
  });
  it.each([
    ['unpair'], ['unpair', 'AA:BB'], ['unpair', 'AA:BB', '--all', '--protocol', 'dmap'],
    ['unpair', 'AA:BB', '--protocol', 'unknown'], ['unpair', 'AA:BB', '--all', '--yes', '--yes'],
  ])('rejects unsafe arguments %j before IO', async (...args) => {
    await expect(main(args)).rejects.toThrow('Usage:');
    expect(io.reads).toEqual([]);
  });
  it('rejects ambiguity and a missing device without removal', async () => {
    await expect(main(['unpair', 'living', '--all', '--yes'])).rejects.toThrow('ambiguous');
    await expect(main(['unpair', 'missing', '--all', '--yes'])).rejects.toThrow('No configured device');
    expect(io.written).toBeUndefined();
  });
  it('keeps the selected store unchanged after a failed write without leaking adapter data', async () => {
    io.fail = true;
    await expect(main(['--storage', '/only/selected.json', 'unpair', 'AA:BB', '--all', '--yes'])).rejects.toThrow('Unable to save configured unpair store');
    expect(io.reads).toEqual(['/only/selected.json']);
    expect(io.document.devices[0].credentials?.dmap).toBeDefined();
    expect(console.log).not.toHaveBeenCalled();
  });
  it('requires intentional JSON confirmation and returns protocol names, never removed values', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, callback?: () => void) => { lines.push(String(chunk)); callback?.(); return true; }) as typeof process.stdout.write);
    await main(['--json', 'unpair', 'AA:BB', '--all']);
    expect(JSON.parse(lines.join('')).type).toBe('error');
    expect(io.written).toBeUndefined();
    expect(io.reads).toEqual([]);
    lines.length = 0;
    await main(['--json', 'unpair', 'AA:BB', '--all', '--yes']);
    expect(JSON.parse(lines.join('')).data).toEqual({ status: 'removed', removed: ['dmap'], localOnly: true });
    expect(lines.join('')).not.toContain('0123456789ABCDEF');
  });
});

describe('settings CLI', () => {
  it('lists only supported effective settings with provenance through an alias', async () => {
    await main(['settings', 'list', 'aa:bb']);
    expect(console.log).toHaveBeenCalledWith('airplay.settleMs\t20\tpersisted');
    expect(console.log).toHaveBeenCalledWith('airplay.endpoint.address\t192.0.2.1\thint');
    expect(console.log).toHaveBeenCalledWith('mrp.settleMs\t500\tdefault');
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('0123456789ABCDEF');
    expect(io.written).toBeUndefined();
  });
  it('writes and resets one device without changing credentials or another service', async () => {
    const other = structuredClone(io.document.devices[1]);
    await main(['settings', 'set', 'Living Room', 'airplay.settleMs', '0']);
    expect(io.document.devices[0].settings?.airplay?.settleMs).toBe(0);
    await main(['settings', 'reset', 'AA:BB', 'airplay.settleMs']);
    expect(io.document.devices[0].settings?.airplay?.settleMs).toBeUndefined();
    expect(io.document.devices[0].credentials?.dmap?.guid).toBe('0x0123456789ABCDEF');
    expect(io.document.devices[0].settings?.dmap?.endpoint?.port).toBe(3689);
    expect(io.document.devices[1]).toEqual(other);
  });
  it('replaces a legacy protocol-specific override and resets to hints', async () => {
    io.document.devices[0].settings!.dmap!.endpoint = { dmapPort: 3689 };
    await main(['settings', 'set', 'AA:BB', 'dmap.endpoint.port', '3690']);
    expect(io.document.devices[0].settings?.dmap?.endpoint).toEqual({ port: 3690 });
    await main(['settings', 'reset', 'AA:BB', 'dmap.endpoint.port']);
    expect(io.document.devices[0].settings?.dmap?.endpoint).toEqual({});
  });
  it.each([['password', 'secret'], ['companion.settleMs', '1'], ['airplay.settleMs', '-1'], ['airplay.endpoint.port', '65536'], ['airplay.endpoint.port', '1x'], ['dmap.endpoint.address', 'http://user:password@host']])('rejects invalid %s without IO', async (key, value) => {
    await expect(main(['settings', 'set', 'AA:BB', key, value])).rejects.toThrow(/Unknown|Invalid/);
    expect(io.reads).toEqual([]);
  });
  it.each(['receiver:7000', '[::1]', 'password=secret', 'bad\\host', '-bad.local'])('rejects malformed endpoint %s before opening storage', async address => {
    await expect(main(['settings', 'set', 'AA:BB', 'airplay.endpoint.address', address])).rejects.toThrow('Invalid setting value');
    expect(io.reads).toEqual([]);
  });
  it.each(['receiver.local', '192.0.2.2', '2001:db8::1', 'fe80::1%en0', 'télévision.local'])('accepts socket host %s', async address => {
    await main(['settings', 'set', 'AA:BB', 'airplay.endpoint.address', address]);
    expect(io.document.devices[0].settings?.airplay?.endpoint?.address).toBe(address);
  });
  it('treats a flag-shaped device key as a selector, not storage configuration', async () => {
    io.document.devices[0].key = '--no-storage';
    await main(['settings', 'list', '--no-storage']);
    expect(console.log).toHaveBeenCalledWith('airplay.settleMs\t20\tpersisted');
  });
  it('never displays credentials embedded in legacy endpoint hints in human or JSON output', async () => {
    io.document.devices[0].hints!.address = 'http://user:SECRET@receiver';
    await expect(main(['settings', 'list', 'AA:BB'])).rejects.toThrow('Invalid setting value');
    expect(console.log).not.toHaveBeenCalled();
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, callback?: () => void) => { lines.push(String(chunk)); callback?.(); return true; }) as typeof process.stdout.write);
    await main(['--json', 'settings', 'list', 'AA:BB']);
    expect(JSON.parse(lines.join('')).type).toBe('error');
    expect(lines.join('')).not.toContain('SECRET');
  });
  it.each(['living-room', 'aa:bb'])('prefers explicit identity %s over another device name', async selector => {
    io.document.devices[1].hints = { name: selector };
    await main(['settings', 'set', selector, 'airplay.settleMs', '0']);
    expect(io.document.devices[0].settings?.airplay?.settleMs).toBe(0);
    expect(io.document.devices[1].settings?.airplay?.settleMs).toBe(30);
  });
  it('rejects ambiguous or missing selectors without writing', async () => {
    await expect(main(['settings', 'list', 'living'])).rejects.toThrow('ambiguous');
    await expect(main(['settings', 'list', 'missing'])).rejects.toThrow('No configured device');
    expect(io.written).toBeUndefined();
  });
  it('supports selected stores and an explicitly disabled store', async () => {
    await main(['--storage', '/selected/store.json', 'settings', 'list', 'AA:BB']);
    expect(io.reads).toEqual(['/selected/store.json']);
    await expect(main(['--no-storage', 'settings', 'list', 'AA:BB'])).rejects.toThrow('No configured store');
    expect(io.reads).toEqual(['/selected/store.json']);
  });
  it('uses environment override precedence without persisting it', async () => {
    vi.stubEnv('ATV_SETTLE_MS', '7');
    await main(['settings', 'list', 'AA:BB']);
    expect(console.log).toHaveBeenCalledWith('airplay.settleMs\t7\toverride');
    expect(io.document.devices[0].settings?.airplay?.settleMs).toBe(20);
  });
  it('redacts load and write failures and does not report successful persistence', async () => {
    io.fail = true;
    await expect(main(['settings', 'set', 'AA:BB', 'airplay.settleMs', '9'])).rejects.toThrow('Unable to save configured settings store');
    expect(io.document.devices[0].settings?.airplay?.settleMs).toBe(20);
    expect(console.log).not.toHaveBeenCalled();
    io.corrupt = true;
    await expect(main(['settings', 'list', 'AA:BB'])).rejects.toThrow('Unable to load configured settings store');
  });
  it('JSON includes only the safe settings projection, including on errors', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, callback?: () => void) => { lines.push(String(chunk)); callback?.(); return true; }) as typeof process.stdout.write);
    await main(['--json', 'settings', 'list', 'AA:BB']);
    const result = JSON.parse(lines.join(''));
    expect(result.data.settings).toContainEqual({ key: 'airplay.settleMs', value: 20, source: 'persisted' });
    expect(lines.join('')).not.toContain('0123456789ABCDEF');
    lines.length = 0; io.corrupt = true;
    await main(['--json', 'settings', 'list', 'AA:BB']);
    expect(JSON.parse(lines.join('')).type).toBe('error');
    expect(lines.join('')).not.toContain('SECRET');
  });
});
