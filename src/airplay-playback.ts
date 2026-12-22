/** Authenticated AirPlay 2 URL playback over the tvOS 18+ remote-control queue. */
import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { randomUUID, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream, promises as fs, type ReadStream, type Stats } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { lookup } from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { isIP, isIPv6, type Socket } from 'node:net';
import bplistCreator from 'bplist-creator';
import { parseBuffer } from 'bplist-parser';
import { connectSocket, hostForURL, parseHTTPMessage, type ParsedHTTP } from './connection.js';
import { openLocalHls } from './local-hls.js';
import { ownPlayback } from './local-playback.js';
import { PairVerify } from './auth/pair-verify.js';
import type { HAPCredentials } from './auth/types.js';
import { controllerInfo, type ControllerInfo } from './controller.js';
import { HAPSession } from './util/hap-session.js';
import { hkdfSha512 } from './util/crypto.js';
import { timingReply } from './raop/packets.js';
import { randomMac, senderSetupBody } from './raop/airplay2.js';

/** Control/status/event messages are bounded, not media payloads (passed as parseHTTPMessage's body cap). */
const MAX_REPLY_BYTES = 1024 * 1024;


/** bplist-creator exposes Real at runtime, but its bundled declaration omits it. */
const PlistReal = (bplistCreator as typeof bplistCreator & { Real: new (value: number) => object }).Real;

/** Receiver status; idle means no playing or paused item (startup buffering, unreachable media, or ended). */
export interface AirPlayPlaybackStatus {
  state: 'playing' | 'paused' | 'idle';
  duration?: number;
  position?: number;
  rate?: number;
}

/** Optional confirmation that the receiver leaves startup buffering. */
export interface AirPlayPlaybackOptions {
  /** Wait for a playing/paused event, rejecting and closing on timeout. Omit to resolve on queue acceptance. */
  startupTimeoutMs?: number;
}

/** Controls the temporary, single-file HTTP listener created by {@link AirPlayPlaybackSession.playFile}. */
export interface AirPlayFilePlaybackOptions extends AirPlayPlaybackOptions {
  /** MP4 video defaults to HLS remuxing via FFmpeg. Use direct to serve the original bytes. */
  delivery?: 'hls' | 'direct';
  /** Concrete local IPv4 or IPv6 address to advertise and bind. Defaults to the route to the receiver. */
  address?: string;
}

function validatePlaybackOptions(options: AirPlayPlaybackOptions): void {
  const timeout = options.startupTimeoutMs;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 0x7fffffff)) {
    throw new Error('startupTimeoutMs must be an integer from 1 to 2147483647');
  }
}

interface ByteRange { start: number; end: number; }

function parseRange(value: string | undefined, size: number): ByteRange | undefined {
  if (!value) return;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2]) || size === 0) throw new Error('Invalid range');
  if (!match[1]) {
    const length = Number(match[2]);
    if (!Number.isSafeInteger(length) || length < 1) throw new Error('Invalid range');
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start > requestedEnd || start >= size) throw new Error('Invalid range');
  return { start, end: Math.min(requestedEnd, size - 1) };
}

/** Shared by the modern and legacy temporary-file providers; not re-exported from the package. */
export async function localMediaAddress(host: string, port: number, address: string | undefined, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (address !== undefined) {
    if (address.includes('%') || !isIP(address) || address === '0.0.0.0' || (isIP(address) === 6 && /^[.:0]+$/.test(address))) throw new Error('Local media address must be a concrete unscoped IP address');
    return address;
  }
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abort = () => rejectAbort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const remote = await Promise.race([lookup(host), aborted]);
    signal.throwIfAborted();
    const socket = createSocket(remote.family === 6 ? 'udp6' : 'udp4');
    try {
      const connected = once(socket, 'connect', { signal });
      socket.connect(port, remote.address);
      await connected;
      return socket.address().address;
    } finally { socket.close(); }
  } finally { signal.removeEventListener('abort', abort); }
}

/** Shared temporary-file implementation, internal to the playback providers. */
export class LocalFileServer {
  private readonly server: Server;
  private readonly streams = new Set<ReadStream>();
  private listening = false;
  private closed = false;
  private cleanup?: Promise<void>;

  private constructor(
    private readonly snapshot: string,
    private readonly directory: string,
    private readonly stat: Stats,
    private readonly token: string,
    private readonly onError: (error: Error) => void,
  ) {
    this.server = createServer((request, response) => { void this.respond(request, response); });
    this.server.on('error', error => {
      if (this.listening && !this.closed) { this.close(); this.onError(error); }
    });
  }

  static async open(path: string, address: string, onError: (error: Error) => void, signal: AbortSignal): Promise<LocalFileServer> {
    signal.throwIfAborted();
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let directory: string | undefined;
    try {
      signal.throwIfAborted();
      const before = await file.stat();
      if (!before.isFile()) throw new Error('Local media path must be a regular file');
      directory = await fs.mkdtemp(join(tmpdir(), 'node-atv-media-'));
      const snapshot = join(directory, 'media');
      await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(snapshot, { mode: 0o600 }), { signal });
      const after = await file.stat();
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('Local media file changed while opening');
      const stat = await fs.stat(snapshot);
      const server = new LocalFileServer(snapshot, directory, stat, randomBytes(32).toString('base64url'), onError);
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown) => {
          signal.removeEventListener('abort', abort);
          server.server.removeListener('error', finish);
          if (error !== undefined) reject(error);
          else { server.listening = true; resolve(); }
        };
        const abort = () => {
          server.server.close(() => {});
          finish(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        server.server.once('error', finish);
        if (signal.aborted) { abort(); return; }
        server.server.listen({ host: address, port: 0 }, () => finish());
      });
      await file.close();
      return server;
    } catch (error) {
      await file.close().catch(() => {});
      if (directory) await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  get url(): string {
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Local media listener is not available');
    return `http://${hostForURL(address.address)}:${address.port}/${this.token}`;
  }

  close(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    this.closed = true;
    for (const stream of this.streams) stream.destroy();
    this.streams.clear();
    this.cleanup = new Promise<void>(resolve => this.server.close(() => resolve()))
      .then(() => fs.rm(this.directory, { recursive: true, force: true }));
    void this.cleanup.catch(() => {});
    this.server.closeAllConnections();
    return this.cleanup;
  }

  private async respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.closed) { response.destroy(); return; }
    if (request.url !== `/${this.token}`) { response.writeHead(404).end(); return; }
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    const range = request.method === 'GET' ? (() => {
      try { return parseRange(request.headers.range, this.stat.size); }
      catch { return null; }
    })() : undefined;
    if (range === null) { response.writeHead(416, { 'Content-Range': `bytes */${this.stat.size}` }).end(); return; }
    const length = range ? range.end - range.start + 1 : this.stat.size;
    response.writeHead(range ? 206 : 200, {
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(length),
      ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${this.stat.size}` } : {}),
    });
    if (request.method === 'HEAD') { response.end(); return; }
    const stream = createReadStream(this.snapshot, { start: range?.start ?? 0, end: range?.end });
    this.streams.add(stream);
    const stop = () => stream.destroy();
    request.once('aborted', stop); response.once('close', stop);
    stream.once('close', () => { this.streams.delete(stream); request.removeListener('aborted', stop); response.removeListener('close', stop); });
    stream.once('error', error => { response.destroy(error); this.close(); this.onError(error); });
    stream.pipe(response);
  }
}

/**
 * Seconds from a CMTime dict ({ value, timescale, flags }); undefined unless flags marks it valid.
 * Nanosecond values pass 2^32 within seconds; bplist-parser >= 0.5 is required to decode them as 64-bit.
 */
function cmTime(time: unknown): number | undefined {
  const { value, timescale, flags } = (time ?? {}) as Record<string, unknown>;
  if (typeof value !== 'number' || typeof timescale !== 'number' || timescale <= 0 || !(Number(flags) & 1)) return undefined;
  return value / timescale;
}

interface MediaTime { value: number; timescale: number; flags: number; epoch: number }

function mediaTime(seconds: number): MediaTime {
  const value = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(value)) {
    throw new Error('Position must be non-negative seconds representable in milliseconds');
  }
  return { value, timescale: 1000, flags: 1, epoch: 0 };
}

/** One URL playback session. Keep it open while playing; close stops playback and frees all resources. */
export class AirPlayPlaybackSession extends EventEmitter<{ close: [error?: Error]; end: [] }> {
  private socket?: Socket;
  private events?: Socket;
  private timing?: DatagramSocket;
  private timingPeer?: { address: string; port?: number };
  private cancelTimingBind?: () => void;
  private cipher?: HAPSession;
  private encrypted: Buffer = Buffer.alloc(0);
  private plain: Buffer = Buffer.alloc(0);
  private pending?: { resolve: (reply: ParsedHTTP) => void; reject: (error: Error) => void };
  private heartbeat?: ReturnType<typeof setInterval>;
  private cseq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private started = false;
  private closed = false;
  private readonly cancellation = new AbortController();
  private readonly sessionId = randomUUID().toUpperCase();
  /** Stream ID from the type-130 SETUP; addresses every /command. */
  private streamId = '';
  /** Last playbackState pushed on the event channel (loading/playing/paused/stopped). */
  private pushedState?: string;
  private playbackStarted = false;
  private startupWaiter?: { resolve: () => void; reject: (error: Error) => void };
  private messageId = 0;
  private itemId?: string;
  private seekId = 0;
  private seeking = false;
  /** playbackInfo requests awaiting their event-channel response, by messageID; close() rejects them. */
  private infoWaiters = new Map<number, { resolve: (info: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private readonly dacp = randomBytes(8).toString('hex');
  private readonly rtspId = Math.floor(Math.random() * 0xffffffff);
  private failure?: Error;
  private localFile?: LocalFileServer | Awaited<ReturnType<typeof openLocalHls>>;
  private cleanup: Promise<void> = Promise.resolve();
  private pausedSeek?: { from: number; target: MediaTime };
  private resumeGeneration = 0;
  private releaseOwner?: () => void;


  private readonly controller: ControllerInfo;

  constructor(private host: string, private port: number, private credentials: HAPCredentials, controller?: ControllerInfo) {
    super();
    this.controller = controllerInfo(controller);
  }

  /**
   * Queue one local regular file through an opaque, temporary HTTP URL. The receiver must be able
   * to reach the selected LAN address; this serves bytes only and does not transcode media.
   */
  async playFile(path: string, position = 0, options: AirPlayFilePlaybackOptions = {}): Promise<void> {
    validatePlaybackOptions(options);
    mediaTime(position);
    if (options.delivery !== undefined && options.delivery !== 'hls' && options.delivery !== 'direct') {
      throw new Error('delivery must be hls or direct');
    }
    if (this.started || this.closed) throw new Error('Playback session already started or closed');
    this.started = true;
    try {
      const address = options.address ?? await routedAddress(this.host, this.port, this.cancellation.signal);
      if (address.includes('%') || !isIP(address) || address === '0.0.0.0' || (isIP(address) === 6 && /^[.:0]+$/.test(address))) throw new Error('Local media address must be a concrete unscoped IP address');
      const hls = options.delivery ? options.delivery === 'hls' : extname(path).toLowerCase() === '.mp4';
      const signal = this.cancellation.signal;
      const onError = (error: Error) => this.fail(error);
      this.localFile = hls
        ? await openLocalHls(path, address, signal, onError)
        : await LocalFileServer.open(path, address, onError, signal);
      signal.throwIfAborted();
      this.started = false;
      await this.playUrl(this.localFile.url, position, options);
    } catch (error) {
      if (!this.closed) this.started = false;
      await (this.localFile?.close() ?? this.cleanup); this.localFile = undefined;
      throw error;
    }
  }

  /**
   * Queue an HTTP(S) media URL; position is seconds. By default resolves on acceptance.
   * With startupTimeoutMs, waits for receiver-confirmed playing/paused or rejects and closes.
   */
  async playUrl(url: string, position = 0, options: AirPlayPlaybackOptions = {}): Promise<void> {
    validatePlaybackOptions(options);
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('Invalid media URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Media URL must use HTTP or HTTPS');
    const start = position === 0 ? {} : { 'Start-Position': mediaTime(position) };
    if (this.started || this.closed) throw new Error('Playback session already started or closed');
    this.started = true;
    try {
      const socket = await connectSocket(this.host, this.port, undefined, this.cancellation.signal);
      if (this.closed) { socket.destroy(); throw new Error('Playback session closed'); }
      this.socket = socket;
      socket.on('data', (data: Buffer) => this.receive(data));
      socket.on('error', error => this.fail(error));
      socket.on('close', () => { if (!this.closed) this.fail(new Error('Playback connection closed')); });
      const keys = await new PairVerify(this.host, this.port, this.credentials, {
        post: async (path, body) => (await this.request('POST', path, 'HTTP/1.1', body, { 'X-Apple-HKP': '3', 'Content-Type': 'application/octet-stream', 'User-Agent': 'AirPlay/320.20' })).body,
        destroy() {}, // Playback owns the socket after verification.
      }).verify();
      // Leftover plaintext would prefix the first decrypted reply unauthenticated (#60).
      if (this.plain.length) throw new Error('Playback cannot switch to encryption: unparsed plaintext buffered');
      this.cipher = new HAPSession(keys.outputKey, keys.inputKey);
      if (this.closed) throw new Error('Playback session closed');
      this.timingPeer = { address: socket.remoteAddress! };
      await this.openTiming(socket.localAddress!);
      if (this.closed) throw new Error('Playback session closed');
      const mac = randomMac();
      const setup = await this.request('SETUP', this.uri, 'RTSP/1.0', senderSetupBody(mac, this.timing!.address().port, this.controller));
      const setupInfo = parseBuffer(setup.body)[0] as Record<string, unknown>;
      const eventPort = setupInfo.eventPort;
      const timingPort = setupInfo.timingPort;
      if (timingPort !== undefined) {
        if (typeof timingPort !== 'number' || !Number.isInteger(timingPort) || timingPort < 1 || timingPort > 65535) throw new Error('SETUP invalid timingPort');
        this.timingPeer!.port = timingPort;
      }
      if (typeof eventPort !== 'number' || !Number.isInteger(eventPort) || eventPort < 1 || eventPort > 65535) throw new Error('SETUP missing valid eventPort');
      const eventCipher = new HAPSession(
        await hkdfSha512(keys.sharedSecret, 'Events-Salt', 'Events-Read-Encryption-Key', 32),
        await hkdfSha512(keys.sharedSecret, 'Events-Salt', 'Events-Write-Encryption-Key', 32));
      const events = await connectSocket(this.host, eventPort, undefined, this.cancellation.signal);
      if (this.closed) { events.destroy(); throw new Error('Playback session closed'); }
      this.events = events;
      let encrypted: Buffer = Buffer.alloc(0), plain: Buffer = Buffer.alloc(0);
      events.on('data', (data: Buffer) => {
        try {
          encrypted = Buffer.concat([encrypted, data]);
          const decoded = eventCipher.decryptAvailable(encrypted); encrypted = Buffer.from(decoded.rest);
          plain = Buffer.concat([plain, decoded.plaintext]);
          let message: ParsedHTTP | null;
          while ((message = parseHTTPMessage(plain, MAX_REPLY_BYTES))) {
            plain = Buffer.from(plain.subarray(message.totalSize));
            const protocol = message.startLine.split(' ')[2];
            if (!['RTSP/1.0', 'HTTP/1.1'].includes(protocol)) throw new Error('Invalid event request');
            this.handleEvent(message.body);
            events.write(eventCipher.encrypt(Buffer.from(`${protocol} 200 OK\r\nContent-Length: 0\r\nAudio-Latency: 0\r\n${message.headers.cseq ? `CSeq: ${message.headers.cseq}\r\n` : ''}${message.headers.server ? `Server: ${message.headers.server}\r\n` : ''}\r\n`)));
          }
        } catch (error) { this.fail(error as Error); }
      });
      events.on('error', error => this.fail(error));
      events.on('close', () => { if (!this.closed) this.fail(new Error('Playback event connection closed')); });
      await this.request('POST', '/feedback', 'RTSP/1.0');
      await this.request('RECORD', this.uri, 'RTSP/1.0');
      // tvOS 18+ answers the older /play + /playback-info flow with 500. URL playback now queues an item over a
      // remote-control stream; state is pushed on the event channel.
      const stream = parseBuffer((await this.request('SETUP', this.uri, 'RTSP/1.0', bplistCreator({ streams: [{
        type: 130, controlType: 1, channelID: randomUUID().toUpperCase(), clientUUID: randomUUID().toUpperCase(),
        clientTypeUUID: 'A6B27562-B43A-4F2D-B75F-82391E250194',
      }] }))).body)[0] as { streams?: Array<{ streamID?: unknown }> };
      const streamId = stream?.streams?.[0]?.streamID;
      if (typeof streamId !== 'number' && typeof streamId !== 'string') throw new Error('SETUP missing remote-control streamID');
      this.streamId = String(streamId);
      const uuid = randomUUID().toUpperCase();
      await this.command({ type: 'insertPlayQueueItem', item: { uuid, mediaType: 'file', 'Content-Location': parsed.href, ...start } });
      await this.command({ type: 'setProperty', property: 'actionAtItemEnd', value: 1 });
      await this.command({ type: 'setRate', rate: new PlistReal(1) });
      this.itemId = uuid;
      this.heartbeat = setInterval(() => {
        if (!this.pending) void this.request('POST', '/feedback', 'RTSP/1.0').catch(error => this.fail(error));
      }, 2000);
      if (options.startupTimeoutMs !== undefined) await this.waitForStartup(options.startupTimeoutMs);
    } catch (error) { this.fail(error as Error); throw error; }
  }

  private async waitForStartup(timeout: number): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('Playback session closed');
    if (this.playbackStarted) return;
    if (this.pushedState === 'stopped') throw new Error('Playback stopped before starting');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error(`Timeout waiting for playback to start (${timeout} ms)`)), timeout);
      this.startupWaiter = {
        resolve: () => { clearTimeout(timer); this.startupWaiter = undefined; resolve(); },
        reject: error => { clearTimeout(timer); this.startupWaiter = undefined; reject(error); },
      };
    });
  }

  /** Last pushed playbackState, or a polled terminal stopped state; finer than getStatus().state, with no round trip. */
  get state(): string | undefined { return this.pushedState; }

  /**
   * Experimental absolute seek in seconds. Resolves on command acceptance, not a confirmed
   * position change. Check getStatus() separately. Tested with HLS on AppleTV6,2 (tvOS 26.6.1).
   */
  async requestSeek(position: number): Promise<void> {
    const time = mediaTime(position);
    if (this.failure) throw this.failure;
    if (this.closed || !this.itemId) throw new Error('No active playback item');
    // playbackInfo replies can arrive out of order, even though individual writes are serialized.
    if (this.seeking) throw new Error('Playback seek already in progress');
    this.seeking = true;
    try {
      const { state, rate, position: from } = await this.getStatus();
      if (state === 'idle' || this.pushedState === 'stopped') throw new Error('Playback item is not ready to seek');
      this.pausedSeek = state === 'paused' && from !== undefined ? { from, target: time } : undefined;
      await this.sendSeek(this.itemId, time, state === 'playing' ? rate : undefined);
    } finally {
      this.seeking = false;
    }
  }

  // tvOS can show the requested frame while paused, then resume from the pre-seek
  // position on a remote Play. Only correct an observed rollback, once per seek.
  private async checkResume(from: number, target: MediaTime): Promise<void> {
    const seekId = this.seekId;
    const generation = this.resumeGeneration;
    const { position, state, rate } = await this.getStatus();
    if (this.closed || this.seeking || seekId !== this.seekId || generation !== this.resumeGeneration || this.pushedState !== 'playing') return;
    if (state !== 'playing' || position === undefined || !this.itemId) return;
    // Allow one second of progress after Play. A third position may be another controller's seek.
    if (Math.abs(position - from) <= 1 && Math.abs(position - target.value / target.timescale) > 1) {
      await this.sendSeek(this.itemId, target, rate);
    }
  }

  private async sendSeek(uuid: string, time: MediaTime, rate?: number): Promise<void> {
    try {
      await this.command({ type: 'seek', time, item: { uuid }, SeekID: ++this.seekId });
      // Some receivers stay in loading without the current rate. Never resume a paused item.
      if (rate !== undefined && rate > 0 && this.pushedState !== 'paused' && this.pushedState !== 'stopped') {
        await this.command({ type: 'setRate', rate: new PlistReal(rate) });
      }
    } catch (error) { this.fail(error as Error); throw error; }
  }

  /** Ask the receiver for playbackInfo over /command; rejects protocol/media errors and closes the failed session. */
  async getStatus(): Promise<AirPlayPlaybackStatus> {
    if (this.failure) throw this.failure;
    if (!this.socket || !this.cipher) throw new Error('Playback session not connected');
    const messageID = ++this.messageId;
    try {
      const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timeout waiting for playbackInfo')), 5000);
        this.infoWaiters.set(messageID, { resolve: info => { clearTimeout(timer); resolve(info); }, reject: error => { clearTimeout(timer); reject(error); } });
      });
      reply.catch(() => {}); // Observed below; avoids an unhandled rejection if the command itself fails first.
      await this.command({ type: 'playbackInfo', kind: 'request', messageID });
      const info = await reply;
      if (info.error) { const error = info.error as Record<string, unknown>; throw new Error(`Playback error ${error.code ?? 'unknown'} (${error.domain ?? 'unknown domain'})`); }
      // Before the queued item is ready, tvOS replies { readyToPlay: false, item } with no playbackState.
      const received = info.playbackState ?? 'loading';
      if (typeof received !== 'string' || !['loading', 'playing', 'paused', 'stopped'].includes(received)) throw new Error('Invalid playback state');
      const state = received === 'playing' || received === 'paused' ? received : 'idle';
      if (info.rate !== undefined && (typeof info.rate !== 'number' || !Number.isFinite(info.rate))) throw new Error('Invalid playback rate');
      if (received === 'stopped') {
        this.pushedState = 'stopped';
        this.endItem();
      } else if (state !== 'idle' && !this.closed && this.pushedState !== 'stopped') {
        // Some receivers confirm playback only in a playbackInfo response.
        this.releaseOwner ??= ownPlayback(this.credentials.serverLTPK, this);
        this.playbackStarted = true;
        this.startupWaiter?.resolve();
      }
      return { state, duration: cmTime(info.duration), position: cmTime(info.position), rate: info.rate as number | undefined };
    } catch (error) { this.fail(error as Error); throw error; }
    finally { this.infoWaiters.delete(messageID); }
  }

  /** Decode one event-channel /command: params.data holds a nested bplist (state push or playbackInfo reply). */
  private handleEvent(body: Buffer): void {
    if (!body.length) return;
    const data = (parseBuffer(body)[0] as { params?: { data?: unknown } } | undefined)?.params?.data;
    if (!Buffer.isBuffer(data)) return; // updateInfo and other receiver notices carry no nested data.
    const event = parseBuffer(data)[0] as Record<string, unknown>;
    if (event.kind === 'response' && typeof event.messageID === 'number') this.infoWaiters.get(event.messageID)?.resolve(event.info as Record<string, unknown> ?? {});
    else if (event.type === 'error') {
      const error = event.error as Record<string, unknown> | undefined;
      this.fail(new Error(`Playback error ${error?.code ?? 'unknown'} (${error?.domain ?? 'unknown domain'})`));
    }
    else if (event.type === 'playbackState' && typeof event.name === 'string') {
      // This sender owns one item. A late event cannot revive a finished queue.
      if (this.closed || this.pushedState === 'stopped') return;
      if (event.name !== 'playing') this.resumeGeneration++;
      this.pushedState = event.name;
      if (event.name === 'stopped') this.endItem();
      if (event.name === 'playing' && this.pausedSeek) {
        const { from, target } = this.pausedSeek;
        this.pausedSeek = undefined;
        void this.checkResume(from, target).catch(error => this.fail(error));
      }
      if (event.name === 'playing' || event.name === 'paused') {
        this.releaseOwner ??= ownPlayback(this.credentials.serverLTPK, this);
        this.playbackStarted = true;
        this.startupWaiter?.resolve();
      } else if (event.name === 'stopped' && this.startupWaiter) {
        this.fail(new Error('Playback stopped before starting'));
      }
    }
  }

  /** POST a remote-control command; the receiver expects its plist nested as params.data. */
  private command(data: Record<string, unknown>): Promise<ParsedHTTP> {
    return this.request('POST', '/command', 'HTTP/1.1', bplistCreator({ params: { data: bplistCreator(data) } }),
      { 'X-Apple-ProtocolVersion': '1', 'X-Apple-Session-ID': this.sessionId, 'X-Apple-StreamID': this.streamId });
  }

  private closeLocalFile(): void {
    if (!this.localFile) return;
    this.cleanup = this.localFile.close();
    this.localFile = undefined;
    void this.cleanup.catch(error => { this.failure ??= error; });
  }

  private endItem(): void {
    this.releaseOwner?.();
    this.releaseOwner = undefined;
    this.resumeGeneration++;
    this.pausedSeek = undefined;
    this.closeLocalFile();
    if (!this.closed) queueMicrotask(() => this.emit('end'));
  }

  /** Stop by closing the dedicated connection; idempotent. */
  close(): Promise<void> {
    if (this.closed) return this.cleanup;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    const reason = this.failure ?? new Error('Playback session closed');
    this.cancellation.abort(reason);
    this.pending?.reject(reason);
    this.pending = undefined;
    this.startupWaiter?.reject(reason);
    for (const waiter of this.infoWaiters.values()) waiter.reject(reason);
    this.infoWaiters.clear();
    this.endItem();
    this.socket?.destroy(); this.events?.destroy();
    this.socket = undefined; this.events = undefined;
    this.cancelTimingBind?.(); this.cancelTimingBind = undefined;
    this.timing?.close(); this.timing = undefined;
    this.emit('close', this.failure);
    return this.cleanup;
  }

  private fail(error: Error): void { this.failure ??= error; this.close(); }
  private get uri(): string {
    if (!this.socket || this.closed) throw this.failure ?? new Error('Playback session closed');
    return `rtsp://${hostForURL(this.socket.localAddress ?? '')}/${this.rtspId}`;
  }

  /** Reply to the connected peer (and negotiated port, if present); optional UDP sends cannot fail playback. */
  private async openTiming(address: string): Promise<void> {
    if (this.closed) throw new Error('Playback session closed');
    const timing = createSocket(isIPv6(address) ? 'udp6' : 'udp4'); this.timing = timing;
    timing.on('message', (data, remote) => {
      const peer = this.timingPeer;
      if (this.closed || !peer || remote.address !== peer.address || (peer.port !== undefined && remote.port !== peer.port)) return;
      const now = Date.now();
      const reply = timingReply(data, now, now);
      if (reply) timing.send(reply, remote.port, remote.address, () => {});
    });
    timing.on('error', error => this.fail(error));
    await new Promise<void>((resolve, reject) => {
      this.cancelTimingBind = () => reject(this.failure ?? new Error('Playback session closed'));
      timing.once('error', reject);
      timing.bind(0, address, () => {
        timing.removeListener('error', reject);
        this.cancelTimingBind = undefined;
        resolve();
      });
    });
  }

  /** Serialize HTTP and RTSP requests so feedback cannot consume another request's reply. */
  private request(method: string, path: string, protocol: string, body?: Buffer, headers: Record<string, string> = {}): Promise<ParsedHTTP> {
    const operation = this.queue.then(() => new Promise<ParsedHTTP>((resolve, reject) => {
      if (this.closed || !this.socket) { reject(this.failure ?? new Error('Playback session closed')); return; }
      const cseq = ++this.cseq;
      const timer = setTimeout(() => this.fail(new Error(`Timeout waiting for ${method} ${path}`)), 5000);
      this.pending = { resolve: reply => {
        clearTimeout(timer); this.pending = undefined;
        if (!/^HTTP\/1\.[01] |^RTSP\/1\.0 /.test(reply.startLine)) { reject(new Error('Invalid AirPlay response')); return; }
        if (protocol === 'RTSP/1.0' && reply.headers.cseq !== String(cseq)) { reject(new Error('AirPlay CSeq mismatch')); return; }
        const code = Number(reply.startLine.split(' ')[1]);
        if (!Number.isInteger(code) || code < 200 || code >= 300) reject(new Error(`AirPlay ${code} from ${path}`)); else resolve(reply);
      }, reject: error => { clearTimeout(timer); this.pending = undefined; reject(error); } };
      const allHeaders = { Host: `${hostForURL(this.host, false)}:${this.port}`, Connection: 'keep-alive', 'User-Agent': 'AirPlay/550.10', CSeq: String(cseq), 'DACP-ID': this.dacp, 'Active-Remote': String(this.rtspId), 'Client-Instance': this.dacp, ...(body ? { 'Content-Type': 'application/x-apple-binary-plist' } : {}), ...headers, 'Content-Length': String(body?.length ?? 0) };
      const message = Buffer.concat([Buffer.from(`${method} ${path} ${protocol}\r\n${Object.entries(allHeaders).map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n`), body ?? Buffer.alloc(0)]);
      try { this.socket.write(this.cipher ? this.cipher.encrypt(message) : message, error => { if (error) this.fail(error); }); }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    }));
    this.queue = operation.catch(() => {});
    return operation;
  }

  private receive(data: Buffer): void {
    try {
      if (this.cipher) {
        this.encrypted = Buffer.concat([this.encrypted, data]);
        const decoded = this.cipher.decryptAvailable(this.encrypted); this.encrypted = Buffer.from(decoded.rest);
        this.plain = Buffer.concat([this.plain, decoded.plaintext]);
      } else this.plain = Buffer.concat([this.plain, data]);
      let reply: ParsedHTTP | null;
      while ((reply = parseHTTPMessage(this.plain, MAX_REPLY_BYTES))) { this.plain = Buffer.from(this.plain.subarray(reply.totalSize)); this.pending?.resolve(reply); }
    } catch (error) { this.fail(error as Error); }
  }
}
