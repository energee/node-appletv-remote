/** Loopback wire tests for authenticated AirPlay 2 URL playback; no device or stored keys. */
import { describe, it, expect, vi } from 'vitest';
import type * as ChildProcessModule from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { createSocket } from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { generateKeyPairSync, diffieHellman, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bplistCreator from 'bplist-creator';
import { parseBuffer } from 'bplist-parser';
import * as api from '../index.js';
import { localPlayback } from '../local-playback.js';
import { tlvEncode, tlvDecode, TlvTag } from '../util/tlv.js';
import { encryptChaCha20, decryptChaCha20, hkdfSha512 } from '../util/crypto.js';
import { HAPSession } from '../util/hap-session.js';
import { parseHTTPMessage } from '../connection.js';
import { mediaArguments, runMediaPlayback } from '../cli/airplay-media.js';

const remuxSpawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof ChildProcessModule>(),
  spawn: remuxSpawn,
}));

const raw = (key: KeyObject) => Buffer.from(key.export({ format: 'der', type: 'spki' }).subarray(-32));
/**
 * bplist-creator writes 8-byte ints (marker 0x13) with the high word zeroed; restore it so values past 2^32
 * are encoded as tvOS (and Python plistlib) encode them. Every integer in `data` must be a distinct value.
 */
const bplist64 = (data: Record<string, unknown>) => {
  const out = bplistCreator(data);
  const ints = JSON.stringify(data).match(/\d{10,}/g)?.map(Number).filter(v => v >= 2 ** 32) ?? [];
  for (const value of ints) {
    const low = Buffer.alloc(4); low.writeUInt32BE(value % 2 ** 32);
    const at = out.indexOf(Buffer.concat([Buffer.from([0x13, 0, 0, 0, 0]), low]));
    if (at >= 0) out.writeUInt32BE(Math.floor(value / 2 ** 32), at + 1);
  }
  return out;
};
const nonce = (label: string) => { const n = Buffer.alloc(12); n.write(label, 4); return n; };

async function receiver(options: { rejectAuth?: boolean; commandCode?: number; info?: Record<string, unknown>; dropStatus?: boolean; holdStatus?: boolean; badCseq?: boolean; emptyM4?: boolean; oversize?: boolean; duplicateLength?: boolean; trailingPlaintext?: boolean } = {}) {
  const serverKeys = generateKeyPairSync('ed25519');
  const clientKeys = generateKeyPairSync('ed25519');
  const credentials = { clientId: 'synthetic-client', serverId: 'synthetic-server', clientLTPK: raw(clientKeys.publicKey), clientLTSK: Buffer.from(clientKeys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)), serverLTPK: raw(serverKeys.publicKey) };
  const requests: Array<{ line: string; headers: Record<string, string>; body: Record<string, unknown>; rawBody: Buffer }> = [];
  /** Decoded params.data of each POST /command, in order. */
  const commands: Array<Record<string, unknown>> = [];
  const sockets = new Set<Socket>();
  let eventConnected = false;
  let eventCipher: HAPSession;
  let eventAcknowledged = false;
  let timingPort = 0;
  let controlClosed = false;
  let eventSocket: Socket | undefined;
  let eventCseq = 100;
  /** Push an event-channel /command whose params.data is a nested bplist, as tvOS 26 does. */
  const push = (data: Record<string, unknown>) => {
    const body = bplistCreator({ params: { data: bplist64(data) } });
    eventSocket!.write(eventCipher.encrypt(Buffer.concat([Buffer.from(`POST /command RTSP/1.0\r\nCSeq: ${++eventCseq}\r\nContent-Type: application/x-apple-binary-plist\r\nContent-Length: ${body.length}\r\n\r\n`), body])));
  };
  const events = createServer(socket => {
    eventSocket = socket;
    // A client close can reset a fake socket (ECONNRESET on Linux); a real peer just drops it.
    eventConnected = true; sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    let buffer: Buffer = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => { buffer = Buffer.concat([buffer, data]); const decoded = eventCipher.decryptAvailable(buffer); buffer = Buffer.from(decoded.rest); if (decoded.plaintext.length) { expect(decoded.plaintext.toString()).toContain('RTSP/1.0 200 OK'); if (decoded.plaintext.includes('CSeq: 73')) eventAcknowledged = true; } });
    socket.write(eventCipher.encrypt(Buffer.from('POST /event RTSP/1.0\r\nCSeq: 73\r\nContent-Length: 0\r\n\r\n')));
  });
  await new Promise<void>(resolve => events.listen(0, '127.0.0.1', resolve));
  const eventPort = (events.address() as { port: number }).port;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); controlClosed = true; });
    socket.on('error', () => {});
    let encrypted = Buffer.alloc(0), plain = Buffer.alloc(0);
    let session: HAPSession | undefined;
    let secret: Buffer, ephemeral: Buffer, clientEphemeral: Buffer;
    socket.on('data', async (data: Buffer) => {
      if (session) {
        encrypted = Buffer.concat([encrypted, data]);
        const decoded = session.decryptAvailable(encrypted);
        encrypted = Buffer.from(decoded.rest);
        plain = Buffer.concat([plain, decoded.plaintext]);
      } else plain = Buffer.concat([plain, data]);
      while (true) {
        const end = plain.indexOf('\r\n\r\n');
        if (end < 0) return;
        const lines = plain.subarray(0, end).toString().split('\r\n');
        const headers = Object.fromEntries(lines.slice(1).map(line => { const p = line.indexOf(':'); return [line.slice(0, p).toLowerCase(), line.slice(p + 1).trim()]; }));
        const length = Number(headers['content-length'] ?? 0);
        if (plain.length < end + 4 + length) return;
        const body = plain.subarray(end + 4, end + 4 + length);
        plain = Buffer.from(plain.subarray(end + 4 + length));
        const [method, path, protocol] = lines[0].split(' ');
        const reply = (payload: Buffer = Buffer.alloc(0), code = 200) => {
          const message = Buffer.concat([Buffer.from(`${protocol} ${code} OK\r\nCSeq: ${options.badCseq && session ? 999 : headers.cseq ?? 0}\r\nContent-Type: application/x-apple-binary-plist\r\nContent-Length: ${payload.length}\r\n\r\n`), payload]);
          const wire = session ? session.encrypt(message) : message;
          // Split responses to exercise streaming buffers rather than packet assumptions.
          socket.write(wire.subarray(0, 5)); socket.write(wire.subarray(5));
        };
        if (path === '/pair-verify') {
          const tlv = tlvDecode(body);
          if (options.rejectAuth) { reply(tlvEncode({ [TlvTag.Error]: Buffer.from([2]) }), 403); continue; }
          if (tlv[TlvTag.SeqNo]![0] === 1) {
            const keys = generateKeyPairSync('x25519');
            ephemeral = raw(keys.publicKey); clientEphemeral = tlv[TlvTag.PublicKey]!;
            secret = diffieHellman({ privateKey: keys.privateKey, publicKey: createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), clientEphemeral]) }) });
            const key = await hkdfSha512(secret, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
            const signature = sign(null, Buffer.concat([ephemeral, Buffer.from(credentials.serverId), clientEphemeral]), serverKeys.privateKey);
            const enc = encryptChaCha20(key, nonce('PV-Msg02'), tlvEncode({ [TlvTag.Identifier]: Buffer.from(credentials.serverId), [TlvTag.Signature]: signature }), Buffer.alloc(0));
            reply(tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.PublicKey]: ephemeral, [TlvTag.EncryptedData]: Buffer.concat([enc.ciphertext, enc.tag]) }));
          } else {
            const key = await hkdfSha512(secret!, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
            const enc = tlv[TlvTag.EncryptedData]!;
            const proof = tlvDecode(decryptChaCha20(key, nonce('PV-Msg03'), enc.subarray(0, -16), enc.subarray(-16), Buffer.alloc(0)));
            expect(verify(null, Buffer.concat([clientEphemeral!, proof[TlvTag.Identifier]!, ephemeral!]), clientKeys.publicKey, proof[TlvTag.Signature]!)).toBe(true);
            const verifiedSession = new HAPSession(await hkdfSha512(secret!, 'Control-Salt', 'Control-Read-Encryption-Key', 32), await hkdfSha512(secret!, 'Control-Salt', 'Control-Write-Encryption-Key', 32));
            eventCipher = new HAPSession(await hkdfSha512(secret!, 'Events-Salt', 'Events-Write-Encryption-Key', 32), await hkdfSha512(secret!, 'Events-Salt', 'Events-Read-Encryption-Key', 32));
            reply(options.emptyM4 ? Buffer.alloc(0) : tlvEncode({ [TlvTag.SeqNo]: Buffer.from([4]) }));
            // Unterminated forged headers that would otherwise prefix the first decrypted reply (#60).
            if (options.trailingPlaintext) socket.write('RTSP/1.0 200 OK\r\nCSeq: 1\r\nX-Swallow: ');
            session = verifiedSession;
          }
          continue;
        }
        requests.push({ line: lines[0], headers, rawBody: Buffer.from(body), body: body.length ? parseBuffer(body)[0] as Record<string, unknown> : {} });
        const request = requests.at(-1)!.body;
        if (method === 'SETUP' && request.streams) reply(bplistCreator({ streams: [{ type: 130, streamID: 1 }] }));
        else if (method === 'SETUP') { timingPort = request.timingPort as number; reply(bplistCreator({ eventPort })); }
        else if (path === '/command' && (options.oversize || options.duplicateLength)) {
          socket.write(session!.encrypt(Buffer.from(options.oversize ? 'HTTP/1.1 200 OK\r\nContent-Length: 999999999\r\n\r\n' : 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\ncontent-length: 999999999\r\n\r\n')));
        } else if (path === '/command') {
          const command = parseBuffer((request.params as { data: Buffer }).data)[0] as Record<string, unknown>;
          commands.push(command);
          // Drop instead of answering, so the pending request sees a close rather than racing a reset.
          if (command.type === 'playbackInfo' && options.dropStatus) { eventSocket!.end(); socket.end(); continue; }
          reply(Buffer.alloc(0), options.commandCode ?? 200);
          if (command.type === 'setRate' && !options.holdStatus) push({ type: 'playbackState', name: 'playing' });
          if (command.type === 'playbackInfo' && !options.holdStatus) {
            push({ kind: 'response', messageID: command.messageID, info: options.info ?? { playbackState: 'playing', rate: 1, duration: { flags: 1, value: 120000, timescale: 1000, epoch: 0 }, position: { flags: 1, value: 6_711_083_000, timescale: 1_000_000_000, epoch: 0 } } });
          }
        } else if (path === '/play' || path === '/playback-info') reply(Buffer.alloc(0), 500); // tvOS 18+
        else reply();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { credentials, port: (server.address() as { port: number }).port, requests, commands, push, get eventConnected() { return eventConnected; }, get eventAcknowledged() { return eventAcknowledged; }, get timingPort() { return timingPort; }, get controlClosed() { return controlClosed; }, get eventClosed() { return eventSocket?.destroyed ?? false; }, async close() { for (const s of sockets) s.destroy(); await Promise.all([new Promise<void>(r => server.close(() => r())), new Promise<void>(r => events.close(() => r()))]); } };
}

const Playback = api.AirPlayPlaybackSession;

describe('AirPlay URL playback', () => {
  it('completes the CLI owner when only a playbackInfo reply reports stopped', async () => {
    const info = { playbackState: 'playing' };
    const fake = await receiver({ info });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const phases: string[] = [];
    try {
      const result = await runMediaPlayback(
        mediaArguments(['https://example.org/movie.mp4', '--timeout', '2']),
        async () => playback,
        phase => { phases.push(phase); if (phase === 'playing') info.playbackState = 'stopped'; },
      );
      expect(result).toEqual({ accepted: true, observedPlayback: true, reason: 'completed' });
      expect(phases).toEqual(['accepted', 'playing']);
      expect(playback.state).toBe('stopped');
    } finally { playback.close(); await fake.close(); }
  });

  it('cancels a pending timing bind when closing', async () => {
    const fake = await receiver(); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      const binding = (playback as unknown as { openTiming(address: string): Promise<void> }).openTiming('127.0.0.1');
      const result = binding.then(() => 'resolved', () => 'rejected');
      playback.close();
      expect(await Promise.race([result, new Promise(r => setTimeout(() => r('hung'), 100))])).toBe('rejected');
    } finally { playback.close(); await fake.close(); }
  });
  it('preserves strict malformed-length rejection in the shared parser', () => {
    expect(() => parseHTTPMessage(Buffer.from('RTSP/1.0 200 OK\r\nContent-Length: abc\r\n\r\n'))).toThrow('Invalid Content-Length');
  });
  it('encodes the setRate rate as a plist real', async () => {
    const fake = await receiver(); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.mp4');
      const setRate = fake.requests.filter(r => r.line === 'POST /command HTTP/1.1')[2].body.params as { data: Buffer };
      expect(setRate.data.includes(Buffer.from('233ff0000000000000', 'hex'))).toBe(true);
    } finally { playback.close(); await fake.close(); }
  });
  it.each([{ badCseq: true }, { emptyM4: true }])('rejects malformed authentication or RTSP correlation: %j', async options => {
    const fake = await receiver(options); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await expect(playback.playUrl('https://example.org/movie.mp4')).rejects.toThrow(/CSeq|M4/); }
    finally { playback.close(); await fake.close(); }
  });
  it('rejects plaintext left over when switching to encryption (#60)', async () => {
    const fake = await receiver({ trailingPlaintext: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await expect(playback.playUrl('https://example.org/movie.mp4')).rejects.toThrow(/plaintext/);
      expect(fake.requests.filter(r => r.line.startsWith('SETUP'))).toHaveLength(0);
    } finally { playback.close(); await fake.close(); }
  });
  it('rejects an oversized response before buffering its body', async () => {
    const fake = await receiver({ oversize: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await expect(playback.playUrl('https://example.org/movie.mp4')).rejects.toThrow(/large|limit/); }
    finally { playback.close(); await fake.close(); }
  }, 10000);
  it('keeps playback alive with feedback and stops feedback after close', async () => {
    const fake = await receiver(); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const feedback = () => fake.requests.filter(r => r.line === 'POST /feedback RTSP/1.0').length;
    // Only the 2 s heartbeat interval is faked; sockets and request timeouts keep real clocks.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await playback.playUrl('https://example.org/movie.mp4');
      expect(feedback()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => expect(feedback()).toBe(2));
      playback.close();
      await vi.advanceTimersByTimeAsync(4000);
      await new Promise(r => setTimeout(r, 20));
      expect(feedback()).toBe(2);
    } finally { vi.useRealTimers(); playback.close(); await fake.close(); }
  }, 10000);
  it('times out an unanswered receiver request and tears down', async () => {
    const fake = await receiver({ holdStatus: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.mp4');
      // Fake only timeouts after setup so the 5 s playbackInfo wait doesn't run in real time.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const status = expect(playback.getStatus()).rejects.toThrow(/Timeout/);
      await vi.advanceTimersByTimeAsync(5000);
      await status;
      await expect(playback.getStatus()).rejects.toThrow(/Timeout/);
    } finally { vi.useRealTimers(); playback.close(); await fake.close(); }
  }, 10000);
  it('rejects duplicate Content-Length before parser last-header handling', async () => {
    const fake = await receiver({ duplicateLength: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await expect(playback.playUrl('https://example.org/movie.mp4')).rejects.toThrow(/Duplicate/); }
    finally { playback.close(); await fake.close(); }
  }, 10000);
  it('rejects an accepted URL that never starts and closes both connections (#45)', async () => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await expect(playback.playUrl('https://example.org/missing.mp4', 0, { startupTimeoutMs: 100 }))
        .rejects.toThrow(/Timeout waiting for playback to start/);
      await vi.waitFor(() => expect([fake.controlClosed, fake.eventClosed]).toEqual([true, true]));
      await expect(playback.getStatus()).rejects.toThrow(/Timeout waiting for playback to start/);
    } finally { playback.close(); await fake.close(); }
  });
  it.each(['playing', 'paused'])('waits through loading for %s and cancels the startup deadline', async state => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let completed = false;
    const startup = playback.playUrl('https://example.org/movie.mp4', 0, { startupTimeoutMs: 10000 })
      .then(() => { completed = true; });
    startup.catch(() => {});
    try {
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('setRate'), { interval: 5 });
      fake.push({ type: 'playbackState', name: 'loading' });
      await vi.waitFor(() => expect(playback.state).toBe('loading'), { interval: 5 });
      expect(completed).toBe(false);
      fake.push({ type: 'playbackState', name: state });
      await startup;
      await vi.advanceTimersByTimeAsync(10001);
      expect([playback.state, fake.controlClosed, fake.eventClosed]).toEqual([state, false, false]);
    } finally { playback.close(); vi.useRealTimers(); await fake.close(); }
  });
  it('accepts an immediate receiver start without losing the event', async () => {
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.mp4', 0, { startupTimeoutMs: 500 });
      expect(await playback.getStatus()).toMatchObject({ state: 'playing', rate: 1 });
    } finally { playback.close(); await fake.close(); }
  });
  it.each(['stopped', 'error', 'close', 'disconnect'])('rejects startup on %s without waiting for the deadline', async outcome => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const expected = outcome === 'error' ? /42.*MediaError/ : /closed|stopped/;
    const rejected = expect(playback.playUrl('https://example.org/movie.mp4', 0, { startupTimeoutMs: 10000 }))
      .rejects.toThrow(expected);
    try {
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('setRate'), { interval: 5 });
      if (outcome === 'close') playback.close();
      else if (outcome === 'disconnect') await fake.close();
      else if (outcome === 'error') fake.push({ type: 'error', error: { code: 42, domain: 'MediaError' } });
      else fake.push({ type: 'playbackState', name: 'stopped' });
      await rejected;
      await vi.waitFor(() => expect([fake.controlClosed, fake.eventClosed]).toEqual([true, true]));
    } finally { playback.close(); await fake.close(); }
  });
  it.each([0, -1, 0.5, NaN, Infinity, 0x80000000])('rejects invalid startup timeout %s before opening a connection', async startupTimeoutMs => {
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await expect(playback.playUrl('https://example.org/movie.mp4', 0, { startupTimeoutMs })).rejects.toThrow(/startupTimeoutMs/);
      await expect(playback.playFile('/not-a-file', 0, { startupTimeoutMs })).rejects.toThrow(/startupTimeoutMs/);
      expect(fake.eventConnected).toBe(false);
      expect(fake.requests).toEqual([]);
    } finally { playback.close(); await fake.close(); }
  });
  it.each([-1, NaN, Infinity, Number.MAX_SAFE_INTEGER])('rejects invalid local position %s before preparing media', async position => {
    const playback = new Playback('127.0.0.1', 7000, {} as api.HAPCredentials);
    try {
      await expect(playback.playFile('/not-a-file.mp4', position, { address: '127.0.0.1' })).rejects.toThrow(/Position/);
    } finally { playback.close(); }
  });

  it.each(['', 'auto', null])('rejects invalid local delivery %s before preparing media', async delivery => {
    const playback = new Playback('127.0.0.1', 7000, {} as api.HAPCredentials);
    try {
      // Exercise invalid options supplied by JavaScript callers.
      const options = { address: '127.0.0.1', delivery } as unknown as api.AirPlayFilePlaybackOptions;
      await expect(playback.playFile('/not-a-file.mp4', 0, options)).rejects.toThrow(/delivery/);
    } finally { playback.close(); }
  });

  it.each([['movie.MP4', undefined], ['movie.bin', 'hls']] as const)(
    'serves %s as HLS until receiver completion (delivery: %s)', async (name, delivery) => {
      const directory = await mkdtemp(join(tmpdir(), 'atv-playback-hls-'));
      const file = join(directory, name);
      const fake = await receiver({ info: { readyToPlay: false } });
      const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
      const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nsegment-000000.m4s\n#EXT-X-ENDLIST\n';
      let output = '';
      remuxSpawn.mockImplementationOnce((_command: string, _args: string[], options: { cwd: string }) => {
        output = options.cwd;
        const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
        void Promise.all([
          writeFile(join(output, 'index.m3u8'), playlist),
          writeFile(join(output, 'init.mp4'), 'initialization'),
          writeFile(join(output, 'segment-000000.m4s'), 'video'),
        ]).then(() => child.emit('close', 0, null));
        return child;
      });
      try {
        await writeFile(file, 'input MP4');
        await playback.playFile(file, 1.5, { address: '127.0.0.1', delivery });
        const item = fake.commands[0].item as Record<string, unknown>;
        const url = String(item['Content-Location']);
        expect(item['Start-Position']).toEqual({ value: 1500, timescale: 1000, flags: 1, epoch: 0 });
        expect(await (await fetch(url)).text()).toBe(playlist);
        expect(await (await fetch(new URL('segment-000000.m4s', url))).text()).toBe('video');
        expect((await fetch(new URL('source.mp4', url))).status).toBe(404);
        expect(existsSync(join(output, 'source.mp4'))).toBe(false);
        expect(await playback.getStatus()).toEqual({ state: 'idle' });
        expect((await fetch(url, { method: 'HEAD' })).status).toBe(200);
        fake.push({ type: 'playbackState', name: 'stopped' });
        await vi.waitFor(() => expect(playback.state).toBe('stopped'), { interval: 5 });
        await expect(fetch(url)).rejects.toThrow();
        await vi.waitFor(() => expect(existsSync(output)).toBe(false), { interval: 5 });
      } finally {
        playback.close(); await fake.close(); await rm(directory, { recursive: true, force: true });
        remuxSpawn.mockReset();
      }
    },
  );

  it('cancels a preparing HLS session without connecting to the receiver', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-playback-hls-abort-'));
    const file = join(directory, 'movie.mp4');
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const child = Object.assign(new EventEmitter(), {
      stderr: new PassThrough(),
      kill: vi.fn((signal: string) => { queueMicrotask(() => child.emit('close', null, signal)); return true; }),
    });
    let output = '';
    remuxSpawn.mockImplementationOnce((_command: string, _args: string[], options: { cwd: string }) => {
      output = options.cwd;
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    try {
      await writeFile(file, 'input MP4');
      const pending = playback.playFile(file, 0, { address: '127.0.0.1' });
      const rejected = expect(pending).rejects.toThrow(/closed/);
      await once(child, 'spawn');
      playback.close();
      await rejected;
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(fake.requests).toEqual([]);
      expect(existsSync(output)).toBe(false);
    } finally {
      playback.close(); await fake.close(); await rm(directory, { recursive: true, force: true });
      remuxSpawn.mockReset();
    }
  });

  it('closes the temporary local-file listener when playback never starts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-startup-timeout-'));
    const file = join(directory, 'media.bin');
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await writeFile(file, 'abcdef');
      await expect(playback.playFile(file, 0, { address: '127.0.0.1', startupTimeoutMs: 100 }))
        .rejects.toThrow(/Timeout waiting for playback to start/);
      const item = fake.commands[0].item;
      expect(item).toBeTypeOf('object');
      if (!item || typeof item !== 'object' || !('Content-Location' in item)) throw new Error('Missing queued media URL');
      const url = String(item['Content-Location']);
      await expect(fetch(url)).rejects.toThrow();
      await vi.waitFor(() => expect([fake.controlClosed, fake.eventClosed]).toEqual([true, true]));
    } finally { playback.close(); await fake.close(); await rm(directory, { recursive: true, force: true }); }
  });
  it('exports a dedicated playback session', () => expect(Playback).toBeTypeOf('function'));
  it('authenticates, queues the URL over the tvOS 26 remote-control stream and reads status from events', async () => {
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.mp4');
      expect(fake.eventConnected).toBe(true);
      const [setup, stream] = fake.requests.filter(r => r.line.startsWith('SETUP'));
      expect(setup.body.timingProtocol).toBe('NTP');
      expect(setup.body.timingPort).toBeGreaterThan(0);
      expect(setup.body.isRemoteControlOnly).toBeUndefined();
      expect(stream.body.streams).toEqual([expect.objectContaining({ type: 130, controlType: 1 })]);
      expect(fake.requests.findIndex(r => r.line.startsWith('RECORD'))).toBeLessThan(fake.requests.indexOf(stream));
      expect(fake.requests.some(r => r.line.startsWith('POST /play ') || r.line.startsWith('GET /playback-info'))).toBe(false);
      const command = fake.requests.find(r => r.line === 'POST /command HTTP/1.1')!;
      expect(command.headers['x-apple-streamid']).toBe('1');
      expect(command.headers['x-apple-session-id']).toMatch(/^[A-F0-9-]{36}$/);
      expect(fake.commands.map(c => c.type)).toEqual(['insertPlayQueueItem', 'setProperty', 'setRate']);
      expect(fake.commands[0].item).toMatchObject({ mediaType: 'file', 'Content-Location': 'https://example.org/movie.mp4' });
      // 6.7e9 ns is an 8-byte bplist int (as tvOS sends past ~4.3 s); it must not wrap to 32 bits.
      expect(await playback.getStatus()).toEqual({ state: 'playing', duration: 120, position: 6.711083, rate: 1 });
      expect(fake.commands.at(-1)).toMatchObject({ type: 'playbackInfo', kind: 'request' });
      expect(fake.eventAcknowledged).toBe(true);
      const udp = createSocket('udp4');
      try {
        const replies: Buffer[] = []; udp.on('message', packet => replies.push(packet));
        // 32-byte packets that are not RTP timing requests (type 0x52 or 0xd2) get no reply.
        const ignored = Buffer.alloc(32); ignored[0] = 0x80; ignored[1] = 0xd3; ignored.writeUInt32BE(999, 24);
        udp.send(ignored, fake.timingPort, '127.0.0.1');
        await new Promise(r => setTimeout(r, 30));
        expect(replies).toEqual([]);
        const request = Buffer.alloc(32); request[0] = 0x80; request[1] = 0xd2; request.writeUInt32BE(123, 24);
        const response = new Promise<Buffer>((resolve, reject) => { udp.once('message', resolve); udp.once('error', reject); });
        udp.send(request, fake.timingPort, '127.0.0.1');
        const packet = await response;
        expect(packet[1]).toBe(0xd3); expect(packet.readUInt16BE(2)).toBe(7); expect(packet.readUInt32BE(8)).toBe(123); expect(packet.readUInt32BE(24)).toBeGreaterThan(2208988800);
      } finally { udp.close(); }
      playback.close(); playback.close();
    } finally { playback.close(); await fake.close(); }
  });
  it.each([{ rejectAuth: true }, { commandCode: 500 }])('rejects receiver failures and closes its socket: %j', async options => {
    const fake = await receiver(options); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await expect(playback.playUrl('https://example.org/movie.mp4')).rejects.toThrow(/403|500/); await new Promise(r => setTimeout(r, 10)); expect(fake.controlClosed).toBe(true); }
    finally { playback.close(); await fake.close(); }
  });
  it('reports receiver playback errors and releases the session', async () => {
    const fake = await receiver({ info: { error: { code: 42, domain: 'MediaError' } } }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await playback.playUrl('https://example.org/movie.mp4'); await expect(playback.getStatus()).rejects.toThrow(/42.*MediaError/); }
    finally { playback.close(); await fake.close(); }
  });
  it('rejects connection loss instead of reporting successful playback', async () => {
    const fake = await receiver({ dropStatus: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await playback.playUrl('https://example.org/movie.mp4'); await expect(playback.getStatus()).rejects.toThrow(/closed|lost/); }
    finally { playback.close(); await fake.close(); }
  });

  it('close rejects both an in-flight and queued status request', async () => {
    const fake = await receiver({ holdStatus: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.mp4');
      const first = expect(playback.getStatus()).rejects.toThrow(/closed/);
      const second = expect(playback.getStatus()).rejects.toThrow(/closed/);
      await new Promise(r => setTimeout(r, 10)); playback.close();
      await Promise.all([first, second]);
    } finally { playback.close(); await fake.close(); }
  });
  it('addresses successive seeks to the original queue item and restores its playing rate', async () => {
    const fake = await receiver({ info: { playbackState: 'playing', rate: 1.5 } });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.m3u8');
      const { uuid } = fake.commands[0].item as { uuid: string };
      expect(uuid).toMatch(/^[A-F0-9-]{36}$/);
      await playback.requestSeek(12.345);
      await playback.requestSeek(0);
      expect(fake.commands.slice(3)).toEqual([12345, 0].flatMap((value, index) => [
        expect.objectContaining({ type: 'playbackInfo' }),
        { type: 'seek', item: { uuid }, SeekID: index + 1, time: { value, timescale: 1000, flags: 1, epoch: 0 } },
        { type: 'setRate', rate: 1.5 },
      ]));
    } finally { playback.close(); await fake.close(); }
  });

  it('rejects overlapping seeks before a second status reply can reorder the targets', async () => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.m3u8');
      const first = playback.requestSeek(12);
      await expect(playback.requestSeek(20)).rejects.toThrow(/already in progress/);
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('playbackInfo'));
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: 'paused' } });
      await first;
      expect(fake.commands.slice(3).map(c => c.type)).toEqual(['playbackInfo', 'seek']);
      expect(fake.commands.at(-1)?.time).toMatchObject({ value: 12000 });
    } finally { playback.close(); await fake.close(); }
  });

  it('does not resume paused media or send invalid or out-of-session seeks', async () => {
    const fake = await receiver({ info: { playbackState: 'paused', rate: 0 } });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await expect(playback.requestSeek(1)).rejects.toThrow(/active playback/);
      await playback.playUrl('https://example.org/movie.m3u8');
      for (const invalid of [-1, NaN, Infinity, Number.MAX_VALUE]) {
        await expect(playback.requestSeek(invalid)).rejects.toThrow(/Position/);
      }
      await playback.requestSeek(5);
      playback.close();
      await expect(playback.requestSeek(2)).rejects.toThrow(/active playback/);
      expect(fake.commands.slice(3).map(c => c.type)).toEqual(['playbackInfo', 'seek']);
    } finally { playback.close(); await fake.close(); }
  });

  it.each([5, 36, 54])('checks the paused seek on remote resume at %i seconds', async resumed => {
    const info = { playbackState: 'paused', rate: 0, position: { flags: 1, value: 5, timescale: 1 } };
    const fake = await receiver({ info });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.m3u8', 0, { startupTimeoutMs: 1000 });
      await playback.requestSeek(36);
      expect(fake.commands.at(-1)).toMatchObject({ type: 'seek', time: { value: 36000 } });
      info.playbackState = 'playing';
      info.position.value = resumed;
      info.rate = 1;
      fake.push({ type: 'playbackState', name: 'playing' });
      fake.push({ type: 'playbackState', name: 'playing' });
      await vi.waitFor(() => expect(fake.commands.filter(c => c.type === 'playbackInfo')).toHaveLength(2));
      await playback.getStatus();
      const seeks = fake.commands.filter(c => c.type === 'seek');
      expect(seeks).toHaveLength(resumed === 5 ? 2 : 1);
      expect(seeks.at(-1)).toMatchObject({ time: { value: 36000 } });
    } finally { playback.close(); await fake.close(); }
  });

  it.each([['paused', 'paused'], ['stopped', 'stopped'], ['paused', 'playing']] as const)('does not correct a stale resume reply after %s then %s', async (name, finalState) => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const position = { value: 5, flags: 1, timescale: 1 };
    try {
      await playback.playUrl('https://example.org/movie.m3u8');
      const pending = playback.requestSeek(36);
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('playbackInfo'));
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: 'paused', position } });
      await pending;
      fake.push({ type: 'playbackState', name: 'playing' });
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('playbackInfo'));
      fake.push({ type: 'playbackState', name });
      if (finalState !== name) fake.push({ type: 'playbackState', name: finalState });
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: 'playing', position, rate: 1 } });
      await vi.waitFor(() => expect(playback.state).toBe(finalState));
      const barrier = playback.getStatus();
      await vi.waitFor(() => expect(fake.commands.filter(c => c.type === 'playbackInfo')).toHaveLength(3));
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: name } });
      await barrier;
      expect(fake.commands.filter(c => c.type === 'seek')).toHaveLength(1);
    } finally { playback.close(); await fake.close(); }
  });

  it('leaves a buffering item queued without issuing a seek', async () => {
    const fake = await receiver({ info: { readyToPlay: false } });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.m3u8');
      await expect(playback.requestSeek(7)).rejects.toThrow(/not ready/);
      expect((await playback.getStatus()).state).toBe('idle');
      expect(fake.commands.some(c => c.type === 'seek')).toBe(false);
    } finally { playback.close(); await fake.close(); }
  });

  // A start position is sent as the item Start-Position CMTime; 0 omits it.
  it.each([[12.5, { value: 12500, timescale: 1000, flags: 1, epoch: 0 }], [0, undefined]])('sends start position %s as Start-Position', async (position, expected) => {
    const fake = await receiver(); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await playback.playUrl('https://example.org/movie.mp4', position); expect((fake.commands[0].item as Record<string, unknown>)['Start-Position']).toEqual(expected); }
    finally { playback.close(); await fake.close(); }
  });
  // getStatus keeps its original playing/paused/idle contract; idle covers loading (no duration yet) and stopped.
  it.each([['paused', 'paused'], ['loading', 'idle'], ['stopped', 'idle']] as const)('reports receiver playbackState %s as %s', async (playbackState, state) => {
    const fake = await receiver({ info: { playbackState, rate: 0 } }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await playback.playUrl('https://example.org/movie.mp4'); expect(await playback.getStatus()).toEqual({ state, rate: 0 }); }
    finally { playback.close(); await fake.close(); }
  });
  it.each(['playing', 'paused'])('accepts status-only %s confirmation during startup', async state => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const started = playback.playUrl('https://example.org/movie.m3u8', 0, { startupTimeoutMs: 1000 });
    void started.catch(() => {});
    try {
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('setRate'));
      const status = playback.getStatus();
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('playbackInfo'));
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: state } });
      expect((await status).state).toBe(state);
      await started;
      expect(localPlayback(fake.credentials.serverLTPK)).toBe(playback);
    } finally { playback.close(); await fake.close(); }
  });

  it('recognizes status-only playback and never revives a stopped owner on delayed events', async () => {
    const fake = await receiver({ holdStatus: true });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const key = fake.credentials.serverLTPK;
    try {
      await playback.playUrl('https://example.org/movie.m3u8');
      const status = playback.getStatus();
      await vi.waitFor(() => expect(fake.commands.at(-1)?.type).toBe('playbackInfo'));
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: 'playing' } });
      await status;
      expect(localPlayback(key)).toBe(playback);
      fake.push({ type: 'playbackState', name: 'stopped' });
      fake.push({ type: 'playbackState', name: 'playing' });
      const late = playback.getStatus();
      await vi.waitFor(() => expect(fake.commands.filter(c => c.type === 'playbackInfo')).toHaveLength(2));
      fake.push({ kind: 'response', messageID: fake.commands.at(-1)!.messageID, info: { playbackState: 'playing' } });
      await late;
      expect(playback.state).toBe('stopped');
      expect(localPlayback(key)).toBeUndefined();
    } finally { playback.close(); await fake.close(); }
  });

  it('reports idle while the queued item is not ready (no playbackState yet, as tvOS sends at startup)', async () => {
    const fake = await receiver({ info: { readyToPlay: false, item: { uuid: 'ITEM' } } }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await playback.playUrl('https://example.org/movie.mp4'); expect(await playback.getStatus()).toEqual({ state: 'idle' }); }
    finally { playback.close(); await fake.close(); }
  });
  it('reports a pushed end of playback without polling', async () => {
    const fake = await receiver({ holdStatus: true }); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playUrl('https://example.org/movie.mp4');
      fake.push({ type: 'playbackState', name: 'stopped', reason: 'ended' });
      await vi.waitFor(() => expect(playback.state).toBe('stopped'), { interval: 5 });
    } finally { playback.close(); await fake.close(); }
  });
  it.each(['file:///private/movie.mp4', 'not-a-url'])('rejects unsupported URL before connecting: %s', async url => {
    const fake = await receiver(); const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try { await expect(playback.playUrl(url)).rejects.toThrow(/HTTP|URL/); expect(fake.requests).toHaveLength(0); }
    finally { playback.close(); await fake.close(); }
  });
  it('owns the CLI file server through range fetches and closes it on interruption', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-cli-local-media-'));
    const path = join(directory, 'a movie with spaces.bin');
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    const controller = new AbortController();
    let observed!: () => void;
    const playing = new Promise<void>(resolve => { observed = resolve; });
    try {
      await writeFile(path, 'abcdef');
      const pending = runMediaPlayback(mediaArguments([path, '--address', '127.0.0.1'], 'file'),
        async () => playback, phase => { if (phase === 'playing') observed(); }, controller.signal).catch(error => error);
      await playing;
      const url = (fake.commands.find(command => command.type === 'insertPlayQueueItem')!.item as Record<string, unknown>)['Content-Location'] as string;
      const response = await fetch(url, { headers: { Range: 'bytes=1-3' } });
      expect([response.status, response.headers.get('content-range'), await response.text()]).toEqual([206, 'bytes 1-3/6', 'bcd']);
      const unrelated = await fetch(new URL('/another-file', url));
      expect(unrelated.status).toBe(404);
      await unrelated.arrayBuffer();
      controller.abort();
      expect(await pending).toMatchObject({ code: 'cancelled', accepted: true, observedPlayback: true });
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      controller.abort();
      playback.close();
      await fake.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('serves a direct MP4 with exact GET, HEAD, and single-range semantics until explicit close', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-local-media-'));
    const file = join(directory, 'media.mp4');
    const fake = await receiver({ info: { readyToPlay: false, item: { uuid: 'ITEM' } } });
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await writeFile(file, 'abcdef');
      await playback.playFile(file, 1.5, { address: '127.0.0.1', delivery: 'direct' });
      const url = String((fake.commands[0].item as Record<string, unknown>)['Content-Location']);
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/);
      expect((fake.commands[0].item as Record<string, unknown>)['Start-Position']).toEqual({ value: 1500, timescale: 1000, flags: 1, epoch: 0 });
      expect(await playback.getStatus()).toEqual({ state: 'idle' });
      const full = await fetch(url);
      expect([full.status, await full.text(), full.headers.get('content-length'), full.headers.get('accept-ranges'), full.headers.get('content-type')]).toEqual([200, 'abcdef', '6', 'bytes', 'application/octet-stream']);
      expect(await Promise.all([fetch(url).then(response => response.text()), fetch(url).then(response => response.text())])).toEqual(['abcdef', 'abcdef']);
      const head = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=1-3' } });
      expect([head.status, await head.text(), head.headers.get('content-length'), head.headers.get('content-range')]).toEqual([200, '', '6', null]);
      for (const [range, status, body, contentRange] of [
        ['bytes=1-3', 206, 'bcd', 'bytes 1-3/6'],
        ['bytes=4-', 206, 'ef', 'bytes 4-5/6'],
        ['bytes=-2', 206, 'ef', 'bytes 4-5/6'],
        ['bytes=4-99', 206, 'ef', 'bytes 4-5/6'],
      ] as Array<[string, number, string, string]>) {
        const response = await fetch(url, { headers: { Range: range } });
        expect([response.status, await response.text(), response.headers.get('content-range'), response.headers.get('content-length')]).toEqual([status, body, contentRange, String(body.length)]);
      }
      for (const range of ['bytes=2-1', 'bytes=0-1,3-4', 'bytes=-0', 'items=0-1', 'bytes=9-']) {
        const response = await fetch(url, { headers: { Range: range } });
        expect([response.status, response.headers.get('content-range')]).toEqual([416, 'bytes */6']);
      }
      expect((await fetch(`${url}?token=leak`)).status).toBe(404);
      expect((await fetch(`${new URL(url).origin}/not-the-token`)).status).toBe(404);
      expect((await fetch(url, { method: 'POST' })).status).toBe(405);
      playback.close();
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      playback.close(); await fake.close(); await rm(directory, { recursive: true, force: true });
    }
  });
  it('waits for the owned file listener and snapshot cleanup before stop completes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-owned-file-'));
    const file = join(directory, 'media');
    const fake = await receiver();
    const device = {
      name: 'Synthetic', address: '127.0.0.1', port: fake.port, model: 'AppleTV6,2', deviceId: 'test',
      airplayTxt: { osvers: '26.6', features: '0x1,0x30042' },
    };
    const session = new api.DeviceSession(device, { credentials: { airplay: fake.credentials }, transports: {} });
    let removing!: () => void;
    const cleanupStarted = new Promise<void>(resolve => { removing = resolve; });
    let release!: () => void;
    const cleanupAllowed = new Promise<void>(resolve => { release = resolve; });
    const remove = fs.rm;
    const cleanup = vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
      if (String(args[0]).includes('node-atv-media-')) {
        removing();
        await cleanupAllowed;
      }
      return remove(...args);
    });
    try {
      await writeFile(file, 'abcdef');
      await session.connect();
      const playback = await session.playFile(file, 0, { address: '127.0.0.1' });
      const url = String((fake.commands[0].item as Record<string, unknown>)['Content-Location']);
      let stopped = false;
      const stopping = playback.stop().then(() => { stopped = true; });
      await cleanupStarted;
      expect(stopped).toBe(false);
      expect(session.activeStream).toBe(playback);
      await expect(fetch(url)).rejects.toThrow();
      release();
      await stopping;
      expect(session.activeStream).toBeUndefined();
    } finally {
      release();
      await session.close();
      cleanup.mockRestore();
      await fake.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('rejects unsafe local inputs and cleans the listener on playback failure, file mutation, and receiver completion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-local-media-'));
    const file = join(directory, 'media.bin');
    const failed = await receiver({ commandCode: 500 });
    const failedPlayback = new Playback('127.0.0.1', failed.port, failed.credentials);
    try {
      await writeFile(file, 'abcdef');
      await expect(failedPlayback.playFile(directory, 0, { address: '127.0.0.1' })).rejects.toThrow(/regular file/);
      await expect(failedPlayback.playFile(file, 0, { address: '0.0.0.0' })).rejects.toThrow(/concrete/);
      await expect(failedPlayback.playFile(file, 0, { address: '127.0.0.1' })).rejects.toThrow(/500/);
      const failedUrl = String((failed.commands[0].item as Record<string, unknown>)['Content-Location']);
      await expect(fetch(failedUrl)).rejects.toThrow();
    } finally {
      failedPlayback.close(); await failed.close();
    }
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await playback.playFile(file, 0, { address: '127.0.0.1' });
      const url = String((fake.commands[0].item as Record<string, unknown>)['Content-Location']);
      await writeFile(file, 'changed');
      expect([ (await fetch(url)).status, await (await fetch(url)).text() ]).toEqual([200, 'abcdef']);
      expect(await playback.getStatus()).toMatchObject({ state: 'playing' });
    } finally {
      playback.close(); await fake.close();
    }
    const completed = await receiver();
    const completionPlayback = new Playback('127.0.0.1', completed.port, completed.credentials);
    try {
      await writeFile(file, 'abcdef');
      await completionPlayback.playFile(file, 0, { address: '127.0.0.1' });
      const url = String((completed.commands[0].item as Record<string, unknown>)['Content-Location']);
      completed.push({ type: 'playbackState', name: 'stopped', reason: 'ended' });
      await vi.waitFor(() => expect(completionPlayback.state).toBe('stopped'), { interval: 5 });
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      completionPlayback.close(); await completed.close(); await rm(directory, { recursive: true, force: true });
    }
  });
  it('brackets an IPv6 local-file URL', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-local-media-'));
    const file = join(directory, 'media.bin');
    const fake = await receiver();
    const playback = new Playback('127.0.0.1', fake.port, fake.credentials);
    try {
      await writeFile(file, 'abcdef');
      await playback.playFile(file, 0, { address: '::1' });
      expect((fake.commands[0].item as Record<string, unknown>)['Content-Location']).toMatch(/^http:\/\/\[::1\]:\d+\//);
    } finally {
      playback.close(); await fake.close(); await rm(directory, { recursive: true, force: true });
    }
  });
});

it('pins playback timing replies to the TCP peer and negotiated port, ignoring send failures', async () => {
  const playback = new Playback('127.0.0.1', 7000, {} as api.HAPCredentials);
  const state = playback as unknown as { openTiming(address: string): Promise<void>; timing: import('node:dgram').Socket; timingPeer?: { address: string; port?: number }; closed: boolean };
  state.timingPeer = { address: '127.0.0.1', port: 1234 };
  await state.openTiming('127.0.0.1');
  const send = vi.spyOn(state.timing, 'send').mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback !== 'function') throw new Error('Missing timing send error callback');
    callback(new Error('UDP unreachable'));
  });
  const request = Buffer.alloc(32); request[0] = 0x80; request[1] = 0xd2;
  try {
    state.timing.emit('message', request, { address: '127.0.0.2', port: 1234 });
    state.timing.emit('message', request, { address: '127.0.0.1', port: 1235 });
    expect(send).not.toHaveBeenCalled();
    expect(() => state.timing.emit('message', request, { address: '127.0.0.1', port: 1234 })).not.toThrow();
    expect(send).toHaveBeenCalledOnce(); expect(state.closed).toBe(false);
  } finally { send.mockRestore(); playback.close(); }
});
it.each(['encrypt', 'write'])('cleans a synchronous playback %s failure immediately', async failure => {
  const playback = new Playback('127.0.0.1', 7000, {} as api.HAPCredentials);
  const state = playback as any;
  state.socket = { write: () => { if (failure === 'write') throw new Error('sync failure'); }, destroy: vi.fn() };
  state.cipher = { encrypt: () => { if (failure === 'encrypt') throw new Error('sync failure'); return Buffer.alloc(0); } };
  try {
    await expect(state.request('POST', '/feedback', 'RTSP/1.0')).rejects.toThrow('sync failure');
    expect(state.pending).toBeUndefined(); expect(state.closed).toBe(true);
  } finally { playback.close(); }
});
it('binds IPv6 timing and brackets IPv6 Host and RTSP URI', async () => {
  const playback = new Playback('::1', 7000, {} as api.HAPCredentials);
  const state = playback as any;
  try {
    await state.openTiming('::1');
    expect(state.timing.address().family).toBe('IPv6');
    let sent = '';
    state.socket = { localAddress: 'fe80::2%en0', write: (data: Buffer) => { sent = data.toString(); }, destroy: vi.fn() };
    expect(state.uri).toMatch(/^rtsp:\/\/\[fe80::2%25en0\]\//);
    void state.request('POST', '/feedback', 'RTSP/1.0').catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    expect(sent).toContain('Host: [::1]:7000\r\n');
  } finally { playback.close(); }
});
