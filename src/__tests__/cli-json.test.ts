/** Machine output, state ordering, bounded queues and failure cleanup are public CLI behavior. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppleTV, PowerState } from '../appletv.js';
import { MediaSubType, MediaType, NowPlayingInfo, PlaybackState } from '../now-playing-info.js';

const input = vi.hoisted(() => ({ companion: false, airplay: true, second: false, discoveryError: undefined as Error | undefined }));
vi.mock('node:fs', () => ({ realpathSync: (path: string) => path, existsSync: vi.fn(() => true), readFileSync: vi.fn(() => '{"device":"credentials"}'), writeFileSync: vi.fn(), createReadStream: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  readFile: async () => JSON.stringify({ version: 1, devices: [{
    key: 'device', aliases: ['device'], credentials: {
      ...(input.airplay ? { airplay: { clientId: 'client', clientLTSK: 'a'.repeat(64), clientLTPK: 'b'.repeat(64), serverLTPK: 'c'.repeat(64), serverId: 'server' } } : {}),
      ...(input.companion ? { companion: { clientId: 'companion', clientLTSK: 'd'.repeat(64), clientLTPK: 'e'.repeat(64), serverLTPK: 'f'.repeat(64), serverId: 'server' } } : {}),
    },
  }, ...(input.second ? [{ key: 'device-2', aliases: ['device-2'], credentials: {
    airplay: { clientId: 'client2', clientLTSK: 'a'.repeat(64), clientLTPK: 'b'.repeat(64), serverLTPK: 'c'.repeat(64), serverId: 'server2' },
  } }] : [])] }),
  mkdir: async () => {}, writeFile: async () => {}, chmod: async () => {}, rename: async () => {}, rm: async () => {},
}));
vi.mock('../discovery.js', () => ({ scan: vi.fn() }));
import { main } from '../cli/index.js';
import { scan } from '../discovery.js';
import { writeFileSync } from 'node:fs';
import { DeviceSession } from '../session.js';

type WriteCallback = (error?: Error | null) => void;
interface RecordLine { type: string; command: string; deviceId?: string; data: Record<string, unknown> }
let lines: string[];
function records(): RecordLine[] { return lines.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as RecordLine); }
function capture(chunk: string | Uint8Array, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean {
  lines.push(String(chunk));
  const done = typeof encoding === 'function' ? encoding : callback;
  queueMicrotask(() => done?.());
  return true;
}
beforeEach(() => {
  lines = []; input.companion = false; input.airplay = true; input.second = false; input.discoveryError = undefined;
  vi.clearAllMocks();
  vi.mocked(scan).mockImplementation(async () => {
    if (input.discoveryError) throw input.discoveryError;
    return [{ name: 'TV', deviceId: 'device', address: '127.0.0.1', port: 1, companionPort: 2, model: 'test', deviceInfo: { rawModel: 'test', sources: { rawModel: 'advertised' as const } } }];
  });
  vi.stubEnv('ATV_SETTLE_MS', '0'); vi.stubEnv('ATV_POST_SEND_MS', '0');
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(AppleTV.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(AppleTV.prototype, 'connectCompanion').mockResolvedValue(undefined);
  vi.spyOn(AppleTV.prototype, 'close').mockResolvedValue(undefined);
  process.exitCode = undefined;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

it('lists stable nested command syntax offline without loading credentials or connecting', async () => {
  input.airplay = false;
  await main(['--json', 'commands']);
  const data = records()[0].data;
  expect(data).toMatchObject({ schemaVersion: 1, commands: expect.arrayContaining([
    expect.objectContaining({ name: 'text', kind: 'group', subcommands: expect.arrayContaining([
      expect.objectContaining({ name: 'get', arguments: [{ name: 'device', required: false, description: expect.any(String) }], protocols: ['companion'] }),
    ]) }),
    expect.objectContaining({ name: 'command', aliases: ['cmd'], actions: ['singleTap', 'doubleTap', 'hold'] }),
    expect.objectContaining({ name: 'play-file', protocols: ['airplay'], chain: false }),
    expect.objectContaining({ name: 'raop-stream', protocols: ['raop'], chain: false }),
    expect.objectContaining({ name: 'artwork', arguments: expect.arrayContaining([expect.objectContaining({ name: '--width pixels' })]) }),
    expect.objectContaining({ name: 'settings', subcommands: expect.arrayContaining([expect.objectContaining({ name: 'reset', chain: false })]) }),
    expect.objectContaining({ name: 'app', subcommands: expect.arrayContaining([
      expect.objectContaining({ name: 'launch', arguments: expect.arrayContaining([{ name: 'bundle-id-or-url', required: true }]) }),
    ]) }),
  ]) });
  expect(scan).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  lines = [];
  await main(['--json', 'commands']);
  expect(records()[0].data).toEqual(data);
});

it('runs ordered quoted arguments and delays over one selected session', async () => {
  input.companion = true;
  const order: string[] = [];
  vi.spyOn(AppleTV.prototype, 'setText').mockImplementation(async text => { order.push(text); return text; });
  vi.spyOn(AppleTV.prototype, 'getText').mockImplementation(async () => { order.push('read'); return 'quote \" and\n秘密'; });
  await main(['--json', 'chain', JSON.stringify([['text', 'set', 'quote \" and\n秘密'], ['delay', '0'], ['text', 'get']]), 'DEV']);
  expect(order).toEqual(['quote \" and\n秘密', 'read']);
  expect(records()).toMatchObject([{ type: 'result', deviceId: 'device', data: { results: [
    { index: 0, command: 'text', data: { value: 'quote \" and\n秘密' } },
    { index: 1, command: 'delay', data: { milliseconds: 0 } },
    { index: 2, command: 'text', data: { value: 'quote \" and\n秘密' } },
  ] } }]);
  expect(scan).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.connectCompanion).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
});

it.each([
  [['command', 'up'], ['seek', 'invalid']],
  [['command', 'up'], ['watch']],
  [['command', 'up'], ['delay', '60001']],
  [['command', 'up'], ['text', 'get', 'another-device']],
  [['command', 'up'], ['chain', '[]']],
  [['command', 'up'], ['settings', 'reset', 'device', 'airplay.settleMs']],
  [['command', 'up'], ['play-file', 'private.mp4']],
  [['command', 'up'], ['unpair', 'device', '--all', '--yes']],
  [['command', 'up'], ['diagnostics', '--connect']],
  [['command', 'up'], ['artwork', '--width', '-1']],
])('validates every later chain step before I/O: %j', async (...steps) => {
  await main(['--json', 'chain', JSON.stringify(steps)]);
  expect(records()).toMatchObject([{ type: 'error', data: { failedIndex: 1, results: [] } }]);
  expect(scan).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});

it('stops at the first failed chain operation without replay or later dispatch', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'setText').mockResolvedValue('first');
  vi.spyOn(AppleTV.prototype, 'getText').mockRejectedValue(new Error('No text field is focused'));
  await main(['--json', 'chain', JSON.stringify([['text', 'set', 'first'], ['text', 'get'], ['text', 'set', 'last']])]);
  expect(records()).toMatchObject([{ type: 'error', data: {
    code: 'text_unfocused', failedIndex: 1, results: [{ index: 0, data: { value: 'first' } }],
  } }]);
  expect(AppleTV.prototype.setText).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});

it('stops a chain when the session disconnects during a delay', async () => {
  let session: DeviceSession | undefined;
  vi.spyOn(DeviceSession.prototype, 'connect').mockImplementation(async function (this: DeviceSession) { session = this; });
  vi.spyOn(DeviceSession.prototype, 'close').mockResolvedValue(undefined);
  vi.spyOn(DeviceSession.prototype, 'execute').mockResolvedValue(undefined as never);
  const running = main(['--json', 'chain', JSON.stringify([['delay', '60000'], ['stop']])]);
  await vi.waitFor(() => expect(session).toBeDefined());
  session!.emit('connection', { protocol: 'mrp', state: 'lost' });
  await running;
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'transport_error', failedIndex: 0, results: [] } }]);
  expect(DeviceSession.prototype.execute).not.toHaveBeenCalled();
  expect(DeviceSession.prototype.close).toHaveBeenCalled();
});

it.each([['SIGINT', 130], ['SIGTERM', 143]] as const)('interrupts a chain with %s and cleans up', async (signal, status) => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'getText').mockResolvedValue('ready');
  const listeners = process.listenerCount(signal);
  const running = main(['--json', 'chain', JSON.stringify([['text', 'get'], ['delay', '60000'], ['text', 'get']])]);
  await vi.waitFor(() => expect(AppleTV.prototype.getText).toHaveBeenCalledOnce());
  process.emit(signal);
  await running;
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'cancelled', signal, failedIndex: 1, results: [{ index: 0 }] } }]);
  expect(AppleTV.prototype.getText).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
  expect(process.listenerCount(signal)).toBe(listeners);
  expect(process.exitCode).toBe(status);
});

it('opens required MRP and Companion providers once for a mixed chain', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(AppleTV.prototype, 'setText').mockResolvedValue('--json');
  await main(['--json', 'chain', JSON.stringify([['stop'], ['text', 'set', '--json'], ['stop']])]);
  expect(records()[0]).toMatchObject({ type: 'result', data: { results: [
    { index: 0, command: 'stop' }, { index: 1, data: { value: '--json' } }, { index: 2, command: 'stop' },
  ] } });
  expect(scan).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.connect).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.connectCompanion).toHaveBeenCalledOnce();
  expect(AppleTV.prototype.stop).toHaveBeenCalledTimes(2);
  expect(AppleTV.prototype.close).toHaveBeenCalledTimes(2);
});

it('preflights all required pairings before dispatching earlier chain commands', async () => {
  vi.spyOn(AppleTV.prototype, 'stop').mockResolvedValue(undefined);
  await main(['--json', 'chain', JSON.stringify([['stop'], ['text', 'get']])]);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'credentials_unavailable', failedIndex: 0, results: [] } }]);
  expect(scan).not.toHaveBeenCalled();
  expect(AppleTV.prototype.stop).not.toHaveBeenCalled();
});

it.each(['not JSON', '[]', '[["delay","1"]]', '[["delay","-1"],["stop"]]', '[["delay","1.5"],["stop"]]',
  JSON.stringify([...Array.from({ length: 6 }, () => ['delay', '60000']), ['stop']]),
  JSON.stringify(Array.from({ length: 65 }, () => ['stop'])),
])('rejects malformed or unbounded chains offline: %s', async chain => {
  await main(['--json', 'chain', chain]);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'invalid_arguments' } }]);
  expect(scan).not.toHaveBeenCalled();
});

it('cancels an in-flight chain operation and never dispatches the next one', async () => {
  input.companion = true;
  let started = false;
  vi.spyOn(AppleTV.prototype, 'getText').mockImplementation(() => { started = true; return new Promise(() => {}); });
  vi.spyOn(AppleTV.prototype, 'setText');
  const running = main(['--json', 'chain', JSON.stringify([['text', 'get'], ['text', 'set', 'never']])]);
  await vi.waitFor(() => expect(started).toBe(true));
  process.emit('SIGINT');
  await running;
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'cancelled', failedIndex: 0, results: [] } }]);
  expect(AppleTV.prototype.setText).not.toHaveBeenCalled();
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(130);
});

it('interrupts chain setup and closes the already-created transport', async () => {
  input.companion = true;
  let connecting = false;
  vi.mocked(AppleTV.prototype.connectCompanion).mockImplementation(() => { connecting = true; return new Promise(() => {}); });
  vi.spyOn(AppleTV.prototype, 'getText');
  const running = main(['--json', 'chain', JSON.stringify([['text', 'get']])]);
  await vi.waitFor(() => expect(connecting).toBe(true));
  process.emit('SIGINT');
  await running;
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'cancelled', failedIndex: 0, results: [] } }]);
  expect(AppleTV.prototype.getText).not.toHaveBeenCalled();
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(130);
});

it('writes a typed empty scan result without human progress', async () => {
  vi.mocked(scan).mockResolvedValue([]);
  await main(['--json', 'scan']);
  expect(records()).toMatchObject([{ type: 'result', command: 'scan', data: { devices: [] } }]);
});

it('lists mixed runtime evidence and providers in stable JSON without action probes', async () => {
  const availability = vi.spyOn(AppleTV.prototype, 'featureAvailability').mockImplementation(feature =>
    feature === 'play' ? 'supported' : feature === 'pause' ? 'unavailable' : feature === 'stop' ? 'unsupported' : 'unknown');
  const play = vi.spyOn(AppleTV.prototype, 'play');
  const fetchPower = vi.spyOn(AppleTV.prototype, 'fetchPowerState');
  await main(['--json', 'features', '--include-unsupported', 'DEV']);
  expect(records()).toMatchObject([{ command: 'features', deviceId: 'device', data: { features: expect.arrayContaining([
    { name: 'play', availability: 'supported', provider: 'airplay' },
    { name: 'pause', availability: 'unavailable', provider: 'airplay' },
    { name: 'stop', availability: 'unsupported', provider: 'airplay' },
    { name: 'appList', availability: 'unsupported', provider: null },
    { name: 'requestArtwork', availability: 'unknown', provider: 'airplay' },
  ]) } }]);
  const rows = records()[0].data.features as Array<{ name: string }>;
  expect(rows.map(row => row.name)).toEqual(rows.map(row => row.name).sort());
  expect(availability).toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  expect(fetchPower).not.toHaveBeenCalled();
  expect(AppleTV.prototype.close).toHaveBeenCalled();
});

it('prints partial Companion-session features and hides unsupported entries by default', async () => {
  input.airplay = false; input.companion = true;
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await main(['features']);
  const rows = output.mock.calls.map(call => call[0]);
  expect(rows[0]).toBe('feature\tavailability\tprovider');
  expect(rows).toContain('appList\tunknown\tcompanion');
  expect(rows.some(row => String(row).startsWith('requestArtwork\t'))).toBe(false);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connectCompanion).toHaveBeenCalledOnce();
});

it.each([
  ['features', '--include-unsupported', '--include-unsupported'],
  ['features', '--invalid'],
  ['features', 'one', 'two'],
])('rejects invalid feature arguments before connection: %j', async (...args) => {
  await main(['--json', ...args]);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'invalid_arguments' } }]);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});

it('preserves zero-valued normalized playback and the resolved ID for a partial selector', async () => {
  vi.spyOn(AppleTV.prototype, 'getNowPlaying').mockResolvedValue(new NowPlayingInfo(
    { hasPlayback: true, playbackState: PlaybackState.Paused }, { title: 'Song', elapsedTime: 0, playbackRate: 0 },
  ));
  await main(['state', '--json', 'DEV']);
  expect(records()).toMatchObject([{ type: 'result', command: 'state', deviceId: 'device',
    data: {
      hasPlayback: true, title: 'Song', playbackState: 'paused', duration: null, elapsedTime: 0, playbackRate: 0,
      mediaType: null, mediaSubType: null, seriesName: null, seasonNumber: null, episodeNumber: null,
      contentIdentifier: null, uniqueIdentifier: null, iTunesStoreIdentifier: null,
      iTunesStoreSubscriptionIdentifier: null, iTunesStoreArtistIdentifier: null, iTunesStoreAlbumIdentifier: null,
      shuffleState: null, repeatState: null,
    } }]);
});

it('represents normalized metadata in JSON state without changing unknown values', async () => {
  vi.spyOn(AppleTV.prototype, 'getNowPlaying').mockResolvedValue(new NowPlayingInfo(
    { hasPlayback: true }, {
      mediaType: MediaType.Video, mediaSubType: MediaSubType.Podcast, seriesName: 'Series',
      seasonNumber: 0, episodeNumber: 0, contentIdentifier: 'content', uniqueIdentifier: '42',
      iTunesStoreIdentifier: '9007199254740993', iTunesStoreSubscriptionIdentifier: '8',
      iTunesStoreArtistIdentifier: '9', iTunesStoreAlbumIdentifier: '10', shuffleState: 3, repeatState: 2,
    },
  ));
  await main(['--json', 'state']);
  expect(records()).toMatchObject([{ data: {
    mediaType: 'video', mediaSubType: 'podcast', seriesName: 'Series',
    seasonNumber: 0, episodeNumber: 0, contentIdentifier: 'content', uniqueIdentifier: '42',
    iTunesStoreIdentifier: '9007199254740993', iTunesStoreSubscriptionIdentifier: '8',
    iTunesStoreArtistIdentifier: '9', iTunesStoreAlbumIdentifier: '10', shuffleState: 'songs', repeatState: 'track',
  } }]);
});

it('does not promote missing or nonfinite timing to zero in a reported playback update', async () => {
  vi.spyOn(AppleTV.prototype, 'getNowPlaying').mockResolvedValue(new NowPlayingInfo(
    { hasPlayback: true }, { title: 'Song', elapsedTime: NaN, playbackRate: Infinity },
  ));
  await main(['--json', 'state']);
  expect(records()).toMatchObject([{ data: { title: 'Song', duration: null, elapsedTime: null, playbackRate: null } }]);
});

it('reports requested artwork dimensions and output path without emitting image bytes', async () => {
  const artwork = vi.spyOn(AppleTV.prototype, 'requestArtwork').mockResolvedValue(Buffer.from('private image bytes'));
  await main(['--json', 'artwork', 'device', 'cover.jpg', '--width', '800']);
  expect(artwork).toHaveBeenCalledWith(800, 0);
  expect(records()).toMatchObject([{ type: 'result', deviceId: 'device', data: { available: true, path: 'cover.jpg', bytes: 19, requested: { width: 800, height: 0 } } }]);
  expect(writeFileSync).toHaveBeenCalledWith('cover.jpg', Buffer.from('private image bytes'));
  expect(lines.join('')).not.toContain('private image bytes');
});

it.each([null, Buffer.alloc(0)])('reports absent artwork without writing or inventing an output path', async result => {
  vi.spyOn(AppleTV.prototype, 'requestArtwork').mockResolvedValue(result);
  await main(['--json', 'artwork', 'device', 'existing.jpg', '--height', '300']);
  expect(records()).toMatchObject([{ type: 'result', data: { available: false, requested: { width: 0, height: 300 } } }]);
  expect(records()[0].data).not.toHaveProperty('path');
  expect(records()[0].data).not.toHaveProperty('bytes');
  expect(writeFileSync).not.toHaveBeenCalled();
});

it('classifies invalid artwork dimensions before connecting or writing files', async () => {
  await main(['--json', 'artwork', '--width', '0']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'invalid_arguments' } }]);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(writeFileSync).not.toHaveBeenCalled();
});

it('emits only stable scalar queue metadata, not binary or raw protocol fields', async () => {
  vi.spyOn(AppleTV.prototype, 'requestPlaybackQueue').mockResolvedValue({ '.setStateMessage': { playbackQueue: { contentItems: [{
    identifier: 'track', artworkData: Buffer.from('private image'), metadata: { title: 'Song', trackArtistName: 'Artist', albumName: 'Album', purchaseInfoData: Buffer.from('private purchase') },
  }] } } });
  await main(['--json', 'queue']);
  expect(records()[0]).toMatchObject({ deviceId: 'device', data: { items: [{ id: 'track', title: 'Song', artist: 'Artist', album: 'Album' }] } });
  expect(JSON.stringify(records())).not.toContain('private');
});

it.each([['--json', 'seek', 'invalid'], ['--json', '--json', 'state']])('reports invalid arguments once before connection: %j', async (...args) => {
  await main(args);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'invalid_arguments' } }]);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});

it('rejects prompt and raw diagnostic modes before connection', async () => {
  await main(['--json', 'pair']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'unsupported' } }]);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});

it.each(['state', 'power'])('keeps the resolved ID when %s discovery fails before creating a transport', async command => {
  input.companion = true; input.discoveryError = new Error('Discovery timed out');
  await main(['--json', command, 'DEV']);
  expect(records()).toMatchObject([{ type: 'error', deviceId: 'device', data: { code: 'transport_error' } }]);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connectCompanion).not.toHaveBeenCalled();
});

it('keeps protocol status and drops arbitrary private error payloads', async () => {
  vi.spyOn(AppleTV.prototype, 'getNowPlaying').mockRejectedValue(Object.assign(new Error('private-key-material'), { errorCode: 7 }));
  await main(['--json', 'state']);
  expect(records()).toMatchObject([{ type: 'error', deviceId: 'device', data: { code: 'protocol_error', protocolCode: 7 } }]);
  expect(lines.join('')).not.toContain('private-key-material');
});

it('categorizes the actual unfocused-text error', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'setText').mockRejectedValue(new Error('No text field is focused'));
  await main(['--json', 'text', 'set', 'hello']);
  expect(records()).toMatchObject([{ type: 'error', deviceId: 'device', data: { code: 'text_unfocused' } }]);
});

it.each(['', '秘密\n😀'])('preserves focused text %j as an explicit JSON read result', async text => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'getText').mockResolvedValue(text);
  await main(['--json', 'text', 'get']);
  expect(records()).toMatchObject([{ type: 'result', data: { value: text, acknowledged: true } }]);
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
});

it('reports unfocused and lost focus reads rather than inventing empty text', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'getText').mockRejectedValue(new Error('No text field is focused'));
  await main(['--json', 'text', 'get']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'text_unfocused' } }]);
  expect(process.exitCode).toBe(1);
});

it('rejects a text read without Companion credentials before discovery', async () => {
  await main(['--json', 'text', 'get']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'credentials_unavailable' } }]);
  expect(scan).not.toHaveBeenCalled();
});

it('retains safe transport classification for a failed private text read', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'getText').mockRejectedValue(new Error('Connection closed: private field contents'));
  await main(['--json', 'text', 'get']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'transport_error' } }]);
  expect(lines.join('')).not.toContain('private field contents');
});

it('does not echo private field contents that resemble an unsupported-command error', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'getText').mockRejectedValue(new Error('Unsupported in JSON mode: private field contents'));
  await main(['--json', 'text', 'get']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'unsupported', message: 'Command is unsupported in JSON mode' } }]);
  expect(lines.join('')).not.toContain('private field contents');
});

it('does not mistake unavailable Companion for an empty field', async () => {
  input.companion = true;
  vi.mocked(AppleTV.prototype.connectCompanion).mockRejectedValue(new Error('Connection closed'));
  await main(['--json', 'text', 'get']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'transport_error' } }]);
});

it('reports control-center acknowledgement without claiming visible success', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'pageDown').mockResolvedValue(undefined);
  await main(['--json', 'control-center']);
  expect(records()).toMatchObject([{ type: 'result', data: { acknowledged: true } }]);
  expect(records()[0].data).not.toHaveProperty('opened');
});

it('requires Companion for control-center without falling back to MRP buttons', async () => {
  await main(['--json', 'control-center']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'credentials_unavailable' } }]);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});

it('reports a rejected control-center request safely and closes', async () => {
  input.companion = true;
  vi.spyOn(AppleTV.prototype, 'pageDown').mockRejectedValue(Object.assign(new Error('private payload'), { errorCode: 7 }));
  await main(['--json', 'control-center']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'protocol_error', protocolCode: 7 } }]);
  expect(lines.join('')).not.toContain('private payload');
  expect(AppleTV.prototype.close).toHaveBeenCalledOnce();
});

it('drains the terminal result before completing under backpressure', async () => {
  vi.mocked(scan).mockResolvedValue([]);
  let flush: WriteCallback | undefined;
  vi.mocked(process.stdout.write).mockImplementation((chunk, encoding, callback) => {
    lines.push(String(chunk)); flush = typeof encoding === 'function' ? encoding : callback; return false;
  });
  let complete = false;
  const command = main(['--json', 'scan']).then(() => { complete = true; });
  await vi.waitFor(() => expect(flush).toBeTypeOf('function'));
  expect(complete).toBe(false);
  flush!(); await command;
  expect(records()).toMatchObject([{ type: 'result', command: 'scan', data: { devices: [] } }]);
});

it('turns an asynchronously closed pipe into bounded command failure and removes handlers', async () => {
  vi.mocked(scan).mockResolvedValue([]);
  const listeners = process.stdout.listenerCount('error');
  let written = false;
  vi.mocked(process.stdout.write).mockImplementation(() => { written = true; return false; });
  const command = main(['--json', 'scan']);
  await vi.waitFor(() => expect(written).toBe(true));
  process.stdout.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
  await command;
  expect(process.exitCode).toBe(1);
  expect(process.stdout.listenerCount('error')).toBe(listeners);
});

it('preserves MRP power observed during setup without a Companion pairing', async () => {
  let tv: AppleTV | undefined;
  vi.mocked(AppleTV.prototype.connect).mockImplementation(async function (this: AppleTV) {
    tv = this;
    this.powerState = PowerState.On;
    this.emit('powerState', PowerState.On);
  });
  const watching = main(['--json', 'watch']);
  try {
    await vi.waitFor(() => expect(records().some(record => record.command === 'source')).toBe(true));
    tv!.powerState = PowerState.Off;
    tv!.emit('powerState', PowerState.Off);
  } finally { process.emit('SIGINT'); await watching; }
  expect(records().filter(record => record.command === 'power').map(record => record.data))
    .toEqual([{ state: 'on' }, { state: 'off' }]);
  expect(records().at(-1)).toMatchObject({ command: 'watch-close', data: { reason: 'signal' } });
  expect(process.exitCode).toBe(130);
});

it('publishes cached MRP power when setup did not emit a power event', async () => {
  vi.mocked(AppleTV.prototype.connect).mockImplementation(async function (this: AppleTV) {
    this.powerState = PowerState.Off;
  });
  const watching = main(['--json', 'watch']);
  try {
    await vi.waitFor(() => expect(records().some(record => record.command === 'power')).toBe(true));
  } finally { process.emit('SIGINT'); await watching; }
  expect(records().filter(record => record.command === 'power').map(record => record.data))
    .toEqual([{ state: 'off' }]);
});

it('emits initial unknowns, normalized updates and a single last unexpected-loss record', async () => {
  let tv: AppleTV | undefined;
  vi.spyOn(AppleTV.prototype, 'connect').mockImplementation(async function (this: AppleTV) { tv = this; });
  const watching = main(['--json', 'watch']);
  await vi.waitFor(() => expect(records().some(record => record.command === 'source')).toBe(true));
  tv!.emit('nowPlaying', new NowPlayingInfo({ hasPlayback: true, playbackState: PlaybackState.Paused }, {
    title: 'Changed', mediaType: MediaType.Video, seasonNumber: 0, uniqueIdentifier: '9007199254740993',
  }));
  tv!.emit('volume', 32.5);
  tv!.emit('error', new Error('ECONNRESET private-address'));
  tv!.emit('close');
  await watching;
  const result = records();
  expect(result.find(record => record.command === 'playback')).toMatchObject({ data: { state: 'unknown' } });
  expect(result.find(record => record.command === 'power')?.data).toEqual({ state: 'unknown' });
  expect(result.find(record => record.data.title === 'Changed')).toMatchObject({ data: {
    playbackState: 'paused', mediaType: 'video', seasonNumber: 0, uniqueIdentifier: '9007199254740993',
  } });
  expect(result.find(record => record.command === 'connection-error')?.data).toEqual({
    transport: 'mrp', code: 'transport_error', message: 'Control transport failed',
  });
  expect(result.at(-1)).toMatchObject({ command: 'connection-close', data: { intentional: false, transport: 'mrp' } });
  expect(result.filter(record => record.command === 'connection-close')).toHaveLength(1);
  expect(process.exitCode).toBe(1);
  expect(tv!.listenerCount('nowPlaying')).toBe(0);
});

it('coalesces state within a bounded backlog without dropping the final value or terminal record', async () => {
  let tv: AppleTV | undefined; let flush: WriteCallback | undefined;
  vi.spyOn(AppleTV.prototype, 'connect').mockImplementation(async function (this: AppleTV) { tv = this; });
  vi.mocked(process.stdout.write).mockImplementation((chunk, encoding, callback) => {
    if (!flush) { lines.push(String(chunk)); flush = typeof encoding === 'function' ? encoding : callback; return false; }
    return capture(chunk, encoding, callback);
  });
  const watching = main(['--json', 'watch']);
  await vi.waitFor(() => expect(flush).toBeTypeOf('function'));
  for (let index = 0; index < 400; index++) tv!.emit('volume', index % 101);
  tv!.emit('close'); flush!();
  await watching;
  const result = records();
  expect(result.filter(record => record.command === 'volume').at(-1)).toMatchObject({ data: { value: 96, state: 'known' } });
  expect(result.at(-1)).toMatchObject({ command: 'connection-close', data: { intentional: false } });
  expect(result.length).toBeLessThanOrEqual(129);
});

it('closes a watch on EPIPE instead of leaving subscriptions alive', async () => {
  let tv: AppleTV | undefined; let written = false;
  vi.spyOn(AppleTV.prototype, 'connect').mockImplementation(async function (this: AppleTV) { tv = this; });
  vi.mocked(process.stdout.write).mockImplementation(() => { written = true; return false; });
  const watching = main(['--json', 'watch']);
  await vi.waitFor(() => expect(written).toBe(true));
  process.stdout.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
  await watching;
  expect(process.exitCode).toBe(1);
  expect(AppleTV.prototype.close).toHaveBeenCalledTimes(1);
  expect(tv!.listenerCount('nowPlaying')).toBe(0);
});

it('finishes owned watch cleanup before rejecting a stalled output deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let wrote!: () => void; let tv: AppleTV | undefined;
  const firstWrite = new Promise<void>(resolve => { wrote = resolve; });
  vi.spyOn(AppleTV.prototype, 'connect').mockImplementation(async function (this: AppleTV) { tv = this; });
  vi.mocked(process.stdout.write).mockImplementation(() => { wrote(); return false; });
  const watching = main(['--json', 'watch']);
  const failed = expect(watching).rejects.toThrow('JSON output did not drain within 2000ms');
  await firstWrite;
  await vi.advanceTimersByTimeAsync(2000); await failed;
  expect(process.exitCode).toBe(1);
  expect(AppleTV.prototype.close).toHaveBeenCalledTimes(1);
  expect(tv!.listenerCount('nowPlaying')).toBe(0);
});

it('cancels setup with one terminal outcome and no cleanup-generated events', async () => {
  let rejectSetup: ((error: Error) => void) | undefined;
  vi.spyOn(AppleTV.prototype, 'connect').mockImplementation(() => new Promise<void>((_resolve, reject) => { rejectSetup = reject; }));
  vi.mocked(AppleTV.prototype.close).mockImplementation(async () => { rejectSetup?.(new Error('closed during setup')); });
  const watching = main(['--json', 'watch']);
  await vi.waitFor(() => expect(rejectSetup).toBeTypeOf('function'));
  process.emit('SIGINT'); await watching;
  expect(records()).toMatchObject([{ command: 'watch-close', data: { reason: 'signal', signal: 'SIGINT', intentional: true } }]);
  expect(process.exitCode).toBe(130);
});

it('reports an ambiguous device selector as invalid_arguments', async () => {
  input.second = true;
  await main(['--json', 'state', 'dev']);
  expect(records()).toMatchObject([{ type: 'error', command: 'state', data: { code: 'invalid_arguments' } }]);
});

it('reports an operation no stored pairing can perform as credentials_unavailable', async () => {
  input.airplay = false; input.companion = true;
  await main(['--json', 'state']);
  expect(records()).toMatchObject([{ type: 'error', command: 'state', data: { code: 'credentials_unavailable' } }]);
});

it('reports Companion setup failure once without mislabeling cleanup as unexpected loss', async () => {
  input.companion = true;
  vi.mocked(AppleTV.prototype.connectCompanion).mockRejectedValue(new Error('Companion setup failed'));
  vi.mocked(AppleTV.prototype.close).mockImplementation(async function (this: AppleTV) { this.emit('close'); this.emit('companionClose'); });
  await main(['--json', 'watch']);
  expect(records().filter(record => record.type === 'error')).toMatchObject([{ deviceId: 'device', data: { code: 'operation_failed' } }]);
  expect(records().at(-1)?.type).toBe('error');
  expect(records().some(record => record.command === 'connection-close')).toBe(false);
});

it('rejects an oversized structured record with a bounded safe terminal error', async () => {
  vi.spyOn(AppleTV.prototype, 'getNowPlaying').mockResolvedValue(new NowPlayingInfo({ hasPlayback: true }, { title: 'x'.repeat(1024 * 1024) }));
  await main(['--json', 'state']);
  expect(records()).toMatchObject([{ type: 'error', data: { code: 'output_limit' } }]);
  expect(Buffer.byteLength(lines.join(''))).toBeLessThan(1024);
});
