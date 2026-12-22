import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HAPCredentials } from '../auth/types.js';

vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error('Aborted')); };
    const timer = setTimeout(() => { options?.signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    options?.signal?.addEventListener('abort', abort, { once: true });
  }),
}));

const input = vi.hoisted(() => ({
  protocol: 'airplay', reject: false, stopped: false,
  constructed: [] as { host: string; port: number; credentials: HAPCredentials }[],
  play: vi.fn(), close: vi.fn(), load: vi.fn(),
}));
vi.mock('node:fs', () => ({ realpathSync: (path: string) => path, existsSync: () => true, readFileSync: vi.fn(), writeFileSync: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  readFile: async () => {
    input.load();
    return JSON.stringify({ version: 1, devices: [{ key: 'device', aliases: ['device'], credentials: {
      [input.protocol]: { clientId: 'airplay-client', clientLTSK: 'a'.repeat(64), clientLTPK: 'b'.repeat(64), serverLTPK: 'c'.repeat(64), serverId: 'server' },
    }, hints: { address: '192.0.2.1', port: 7000, companionPort: 1234 }, settings: { airplay: { endpoint: { address: '192.0.2.2', port: 7001 } } } }] });
  },
}));
vi.mock('../discovery.js', () => ({ scan: vi.fn() }));
vi.mock('../airplay-playback.js', () => ({ AirPlayPlaybackSession: class {
  constructor(host: string, port: number, credentials: HAPCredentials) { input.constructed.push({ host, port, credentials }); }
  get state() { return input.stopped ? 'stopped' : 'playing'; }
  async playUrl(url: string, position: number) { input.play(url, position); if (input.reject) throw new Error('private URL and credential-secret'); }
  async getStatus() { return { state: 'playing' }; }
  close() { input.close(); }
} }));
import { main } from '../cli/index.js';
import { scan } from '../discovery.js';

let lines: string[];
beforeEach(() => {
  input.protocol = 'airplay'; input.reject = false; input.stopped = false; input.constructed = [];
  lines = []; vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, callback) => {
    lines.push(String(chunk));
    const done = typeof encoding === 'function' ? encoding : callback;
    queueMicrotask(() => done?.()); return true;
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); process.exitCode = undefined; });
const records = () => lines.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

it('selects only AirPlay HAP credentials and its endpoint, never a control provider', async () => {
  const pending = main(['--json', 'play-url', 'https://user:password@example.test/movie?token=private', 'DEV', '--position', '12.5']);
  await vi.advanceTimersByTimeAsync(0);
  expect(input.constructed).toMatchObject([{ host: '192.0.2.2', port: 7001, credentials: { clientId: 'airplay-client' } }]);
  expect(input.play).toHaveBeenCalledWith('https://user:password@example.test/movie?token=private', 12.5);
  expect(input.close).not.toHaveBeenCalled();
  input.stopped = true;
  await vi.advanceTimersByTimeAsync(500);
  await pending;
  expect(records()).toMatchObject([
    { type: 'event', deviceId: 'device', data: { phase: 'accepted', accepted: true, observedPlayback: false } },
    { type: 'event', deviceId: 'device', data: { phase: 'playing', accepted: true, observedPlayback: true } },
    { type: 'result', deviceId: 'device', data: { accepted: true, observedPlayback: true, reason: 'completed' } },
  ]);
  expect(lines.join('')).not.toMatch(/password|token|private|credential-secret/);
  expect(scan).not.toHaveBeenCalled();
  expect(input.close).toHaveBeenCalled();
});

it.each(['companion', 'mrp', 'unclassified'])('does not substitute %s credentials for AirPlay credentials', async protocol => {
  input.protocol = protocol;
  await main(['--json', 'play-url', 'https://example.test/movie']);
  expect(records()).toMatchObject([{ type: 'error', data: { accepted: false, observedPlayback: false } }]);
  expect(input.constructed).toEqual([]);
  expect(scan).not.toHaveBeenCalled();
});

it('validates URL and position before reading storage or discovering', async () => {
  await main(['--json', 'play-url', 'file:///etc/passwd']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'invalid_arguments' } }]);
  expect(input.load).not.toHaveBeenCalled();
  expect(input.constructed).toEqual([]);
  expect(scan).not.toHaveBeenCalled();
});

it('reports rejected playback without leaking the source or protocol message', async () => {
  input.reject = true;
  await main(['--json', 'play-url', 'https://user:password@example.test/movie?token=private']);
  expect(records()).toMatchObject([{ type: 'error', deviceId: 'device', data: { code: 'playback_failed', accepted: false, observedPlayback: false } }]);
  expect(input.close).toHaveBeenCalled();
  expect(lines.join('')).not.toMatch(/password|token|private|credential-secret/);
});

it('cancels JSON playback during startup and removes its process handlers', async () => {
  const listeners = process.listenerCount('SIGINT');
  const pending = main(['--json', 'play-url', 'https://example.test/movie']);
  await vi.advanceTimersByTimeAsync(0);
  process.emit('SIGINT');
  await pending;
  expect(records().at(-1)).toMatchObject({ type: 'error', deviceId: 'device', data: { code: 'cancelled', signal: 'SIGINT' } });
  expect(process.exitCode).toBe(130);
  expect(input.close).toHaveBeenCalled();
  expect(process.listenerCount('SIGINT')).toBe(listeners);
});
