import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { AppleTV } from '../appletv.js';
import { DeviceSession } from '../session.js';
import { DmapClient } from '../dmap/client.js';
import { FileStorage, type DeviceRecord } from '../storage.js';
import { scan, type DiscoveredDevice } from '../discovery.js';
import type * as Discovery from '../discovery.js';
import { main } from '../cli/index.js';
import { diagnose, diagnosticArguments, formatDiagnostics } from '../cli/diagnostics.js';
vi.mock('../discovery.js', async original => ({ ...await original<typeof Discovery>(), scan: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof ChildProcess>(), spawnSync: vi.fn() }));
const SECRET = 'PRIVATE-device-token';
const encoded = { clientId: SECRET, clientLTSK: 'a'.repeat(64), clientLTPK: 'b'.repeat(64), serverLTPK: 'c'.repeat(64), serverId: SECRET };
const hap = { clientId: SECRET, clientLTSK: Buffer.alloc(32), clientLTPK: Buffer.alloc(32), serverLTPK: Buffer.alloc(32), serverId: SECRET };
const tv = { name: 'Private Keyboard Content', deviceId: SECRET, identifiers: [SECRET], address: '192.0.2.45', port: 7000, companionPort: 49153, model: 'https://private.test/media', raopTxt: { token: SECRET }, deviceInfo: { sources: {} } };
let records: DeviceRecord[];
let lines: string[];
beforeEach(() => {
  records = [{ key: SECRET, aliases: [SECRET], credentials: { airplay: encoded, companion: encoded } }];
  lines = [];
  vi.mocked(scan).mockResolvedValue([tv] as DiscoveredDevice[]);
  vi.mocked(spawnSync).mockReturnValue({ status: 0, pid: 1, signal: null, stdout: '', stderr: '', output: [null, null, null] });
  vi.spyOn(FileStorage.prototype, 'load').mockResolvedValue(undefined);
  vi.spyOn(FileStorage.prototype, 'records').mockImplementation(() => records);
  vi.spyOn(FileStorage.prototype, 'hap').mockImplementation((key, protocol) => records.find(record => record.key === key)?.credentials?.[protocol] ? hap : undefined);
  vi.spyOn(FileStorage.prototype, 'save').mockResolvedValue(undefined);
  vi.spyOn(AppleTV.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(AppleTV.prototype, 'connectCompanion').mockResolvedValue(undefined);
  vi.spyOn(AppleTV.prototype, 'close').mockResolvedValue(undefined);
  vi.spyOn(DmapClient.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(DmapClient.prototype, 'close').mockImplementation(() => {});
  vi.spyOn(DeviceSession.prototype, 'execute');
  vi.spyOn(AppleTV.prototype, 'startPairing');
  vi.spyOn(AppleTV.prototype, 'startCompanionPairing');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, callback) => {
    lines.push(String(chunk));
    const done = typeof encoding === 'function' ? encoding : callback;
    queueMicrotask(() => done?.());
    return true;
  });
  process.exitCode = undefined;
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); process.exitCode = undefined; });

it('honors the selected store and never opens the default store when disabled', async () => {
  await expect(main(['--no-storage', 'diagnostics', '--connect'])).rejects.toThrow('No configured store');
  expect(FileStorage.prototype.load).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  await main(['--storage', '/private/selected.json', '--json', 'diagnostics']);
  expect(vi.mocked(FileStorage.prototype.load).mock.instances).toMatchObject([{ path: '/private/selected.json' }]);
});

it('collects only local/discovery evidence without connection consent or writes', async () => {
  const report = await diagnose({ connect: false, operation: 'play', storageFile: '/private/store' });
  expect(report).toMatchObject({ redacted: true, consent: { connectionChecks: false }, discovery: { selected: true }, operation: { name: 'play', selectedProvider: null, availability: 'unknown' } });
  expect(report.operation.candidates).toEqual(['airplay', 'companion']);
  expect(report.services).toEqual(expect.arrayContaining([expect.objectContaining({ protocol: 'airplay', advertised: true, credentials: 'configured', check: 'not-requested' })]));
  expect(report.runtime.library).toMatch(/^\d+\./);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connectCompanion).not.toHaveBeenCalled();
  expect(FileStorage.prototype.save).not.toHaveBeenCalled();
  const output = JSON.stringify(report) + formatDiagnostics(report);
  for (const secret of [SECRET, tv.address, tv.name, tv.model, encoded.clientLTSK]) expect(output).not.toContain(secret);
});
it('reports missing services and a missing operation provider as observed facts, not sleep', async () => {
  vi.mocked(scan).mockResolvedValue([]);
  const report = await diagnose({ connect: true, operation: 'play', storageFile: '/private/store' });
  expect(report.observations).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'no_services' }), expect.objectContaining({ code: 'no_operation_provider' })]));
  expect(report.operation.availability).toBe('unavailable');
  expect(report.services.every(service => !service.advertised)).toBe(true);
  expect(report.hypotheses.some(finding => finding.message.includes('does not prove'))).toBe(true);
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});
it('reports missing credentials without implicitly pairing or connecting', async () => {
  records = [];
  const report = await diagnose({ connect: true, storageFile: '/private/store' });
  expect(report.services).toContainEqual(expect.objectContaining({ protocol: 'companion', credentials: 'missing', check: 'missing-credentials' }));
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(AppleTV.prototype.startPairing).not.toHaveBeenCalled();
  expect(AppleTV.prototype.startCompanionPairing).not.toHaveBeenCalled();
});
it.each(['expired credentials', 'Pair-verify rejected'])('separates %s from hypotheses and redacts rejection details', async reason => {
  vi.mocked(AppleTV.prototype.connect).mockRejectedValue(new Error(`${reason} ${SECRET} at ${tv.address} https://private.test/media`));
  const report = await diagnose({ connect: true, operation: 'play', storageFile: '/private/store' });
  expect(report.services).toEqual(expect.arrayContaining([
    expect.objectContaining({ protocol: 'airplay', check: 'failed' }),
    expect.objectContaining({ protocol: 'companion', check: 'ready' }),
  ]));
  expect(report.observations).toContainEqual(expect.objectContaining({ code: 'authentication_failed', protocol: 'airplay' }));
  expect(report.hypotheses).toContainEqual(expect.objectContaining({ code: 'credential_validity', message: expect.stringContaining('expiry cannot be proven') }));
  expect(JSON.stringify(report)).not.toContain(SECRET);
  expect(JSON.stringify(report)).not.toContain('private.test');
  expect(DeviceSession.prototype.execute).not.toHaveBeenCalled();
});
it('reports an unavailable decoder without copying executable error paths', async () => {
  vi.mocked(spawnSync).mockReturnValue({ status: null, pid: 0, signal: null, stdout: '', stderr: '', output: [], error: Object.assign(new Error(`/private/${SECRET}/ffmpeg`), { code: 'ENOENT' }) });
  const report = await diagnose({ connect: false, storageFile: '/private/store' });
  expect(report.decoder.ffmpeg).toBe('missing');
  expect(report.hypotheses).toContainEqual(expect.objectContaining({ code: 'decoder_required', message: expect.stringContaining('PCM/WAV does not') }));
  expect(JSON.stringify(report)).not.toContain(SECRET);
});
it('redacts discovery and storage failure paths while keeping credential status unknown', async () => {
  vi.mocked(scan).mockRejectedValue(new Error(`No ${tv.address}: ${SECRET} https://private.test`));
  vi.mocked(FileStorage.prototype.load).mockRejectedValue(new Error(`Bad /private/${SECRET} keyboard text`));
  await main(['--json', 'diagnostics']);
  const record = JSON.parse(lines.join(''));
  expect(record).toMatchObject({ type: 'result', command: 'diagnostics', data: { discovery: { state: 'failed' }, storage: 'unavailable' } });
  expect(record.deviceId).toBeUndefined();
  expect(record.data.services.every((service: { credentials: string }) => service.credentials === 'unknown')).toBe(true);
  for (const secret of [SECRET, tv.address, 'private.test', 'keyboard text']) expect(lines.join('')).not.toContain(secret);
});
it('uses newer feature-snapshot evidence without executing the requested operation', async () => {
  const report = await diagnose({ connect: true, operation: 'play', storageFile: '/private/store', register: session => {
    Object.defineProperty(session, 'featureSnapshot', { value: () => ({ play: { availability: 'supported', provider: 'companion' } }) });
  } });
  expect(report.operation).toMatchObject({ selectedProvider: 'companion', availability: 'supported', selectionEvidence: 'feature-snapshot' });
  expect(DeviceSession.prototype.execute).not.toHaveBeenCalled();
  expect(AppleTV.prototype.close).toHaveBeenCalled();
});
it('rejects ambiguous selectors before any authentication', async () => {
  vi.mocked(scan).mockResolvedValue([tv, { ...tv, deviceId: 'second', identifiers: [] }] as DiscoveredDevice[]);
  const report = await diagnose({ connect: true, storageFile: '/private/store' });
  expect(report.observations).toContainEqual(expect.objectContaining({ code: 'ambiguous_selector' }));
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
});
it('keeps human reports redacted and labels connection consent', async () => {
  await main(['diagnostics', '--connect', '--operation', 'setVolume']);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('explicitly authorized'));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Hypotheses and next steps (not established facts)'));
  expect(DeviceSession.prototype.execute).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ logProgress: false }));
});
it('does not treat a decoder failure as a requirement for remote control', async () => {
  vi.mocked(spawnSync).mockReturnValue({ status: 1, pid: 1, signal: null, stdout: '', stderr: '', output: [] });
  const report = await diagnose({ connect: true, operation: 'play', storageFile: '/private/store' });
  expect(report.decoder.ffmpeg).toBe('unavailable');
  expect(report.services).toContainEqual(expect.objectContaining({ protocol: 'airplay', check: 'ready' }));
});
it('honors optional negative service-policy evidence before opening connections', async () => {
  const disabled: DiscoveredDevice = { ...tv, services: {
    airplay: { protocol: 'airplay', enabled: false, pairing: 'disabled', password: 'unknown' },
    companion: { protocol: 'companion', enabled: false, pairing: 'disabled', password: 'unknown' },
  } };
  vi.mocked(scan).mockResolvedValue([disabled]);
  const report = await diagnose({ connect: true, storageFile: '/private/store' });
  expect(report.services).toContainEqual(expect.objectContaining({ protocol: 'airplay', enabled: false, check: 'ineligible' }));
  expect(AppleTV.prototype.connect).not.toHaveBeenCalled();
  expect(AppleTV.prototype.connectCompanion).not.toHaveBeenCalled();
});
it('keeps partial connectivity and classifies refusal without exposing network errors', async () => {
  vi.mocked(AppleTV.prototype.connect).mockRejectedValue(Object.assign(new Error(`connect ${tv.address} ${SECRET}`), { code: 'ECONNREFUSED' }));
  const report = await diagnose({ connect: true, storageFile: '/private/store' });
  expect(report.observations).toContainEqual(expect.objectContaining({ code: 'connection_refused', protocol: 'airplay' }));
  expect(report.services).toContainEqual(expect.objectContaining({ protocol: 'companion', check: 'ready' }));
  expect(report.hypotheses).toContainEqual(expect.objectContaining({ code: 'endpoint_reachability' }));
  expect(JSON.stringify(report)).not.toContain(tv.address);
});
it('does not apply an AirPlay address override to the discovered Companion endpoint', async () => {
  records[0].settings = { airplay: { endpoint: { address: '192.0.2.99', port: 7001 } } };
  let companionAddress: string | undefined;
  vi.mocked(AppleTV.prototype.connectCompanion).mockImplementation(async function (this: AppleTV) {
    companionAddress = Reflect.get(this, 'companionAddress');
  });
  const report = await diagnose({ connect: true, storageFile: '/private/store' });
  expect(companionAddress).toBe(tv.address);
  expect(report.services).toContainEqual(expect.objectContaining({ protocol: 'companion', check: 'ready' }));
});

it('checks protocol-specific generic port overrides just like normal CLI connections', async () => {
  vi.mocked(scan).mockResolvedValue([{ ...tv, companionPort: undefined }] as DiscoveredDevice[]);
  records[0].credentials = { mrp: encoded, companion: encoded, dmap: { guid: '0x0123456789ABCDEF' } };
  records[0].settings = {
    mrp: { endpoint: { address: '192.0.2.51', port: 49152 } },
    companion: { endpoint: { address: '192.0.2.52', port: 49153 } },
    dmap: { endpoint: { address: '192.0.2.53', port: 3689 } },
  };
  const report = await diagnose({ connect: true, storageFile: '/private/store' });
  for (const protocol of ['mrp', 'companion', 'dmap']) {
    expect(report.services).toContainEqual(expect.objectContaining({ protocol, configuredEndpoint: true, check: 'ready' }));
  }
  expect(DmapClient.prototype.connect).toHaveBeenCalledWith('0x0123456789ABCDEF');
});

it('closes in-flight setup at the consented connection-check deadline', async () => {
  vi.useFakeTimers();
  let rejectSetup: ((error: Error) => void) | undefined;
  vi.mocked(AppleTV.prototype.connect).mockImplementation(() => new Promise((_resolve, reject) => { rejectSetup = reject; }));
  vi.mocked(AppleTV.prototype.close).mockImplementation(async () => { rejectSetup?.(new Error('Connection closed')); });
  const pending = diagnose({ connect: true, operation: 'play', storageFile: '/private/store' });
  await vi.advanceTimersByTimeAsync(10000);
  const report = await pending;
  expect(report.observations).toContainEqual(expect.objectContaining({ code: 'connection_timeout' }));
  expect(report.operation.availability).toBe('unavailable');
  expect(AppleTV.prototype.close).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it.each([['--connect', '--connect'], ['--operation', 'not-an-operation'], ['--operation'], ['--upload'], ['one', 'two']])('rejects %j without I/O or echoing selectors', (...args) => {
  vi.mocked(scan).mockClear();
  vi.mocked(spawnSync).mockClear();
  expect(() => diagnosticArguments(args)).toThrow('Usage: atv diagnostics');
  expect(scan).not.toHaveBeenCalled();
  expect(spawnSync).not.toHaveBeenCalled();
});
