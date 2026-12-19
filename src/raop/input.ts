/** Owned finite input adapters. Decoding stays outside the paced RAOP packet sender. */
import { spawn } from 'node:child_process';
import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { wavPcm } from './wav.js';
import { extractRaopMetadata } from './metadata.js';
import type { RaopPcmSource, RaopStream, RaopStreamOptions } from './stream.js';

const MAX_CHUNK = 65536;
const MAX_STDERR = 8192;
export const FFMPEG_MISSING = 'ffmpeg is required for this input. Install ffmpeg, or use raw .pcm or PCM16 stereo 44100 Hz .wav input.';

export interface RaopInputOptions {
  signal?: AbortSignal;
  /** Explicit values override local-file tags, including duration zero and empty text. */
  metadata?: RaopStreamOptions['metadata'];
  duration?: number;
}

export interface RaopInput {
  source: RaopPcmSource;
  metadata?: RaopStreamOptions['metadata'];
  duration?: number;
  /** Local finite input eligible for tag extraction. Never contains a remote URL. */
  metadataFile?: string;
  /** Resolves on a source failure, including one occurring before consumption begins. */
  failure: Promise<Error>;
  /** Idempotently stop owned streams and await decoder exit. Always call in finally. */
  close(): Promise<void>;
}

/** Shared ownership for adapters; closing also interrupts an outstanding source read. */
export class InputResources {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly failure: Promise<Error>;
  private report!: (error: Error) => void;
  private cleanup: (() => void | Promise<void>)[] = [];
  private closed?: Promise<void>;
  private readonly abort = () => { void this.close(this.parent?.reason); };
  constructor(private readonly parent?: AbortSignal) {
    this.failure = new Promise(resolve => { this.report = resolve; });
    parent?.throwIfAborted();
    parent?.addEventListener('abort', this.abort, { once: true });
  }
  own(cleanup: () => void | Promise<void>): void { this.cleanup.push(cleanup); }
  ownReadable(readable: Readable): void {
    this.own(() => { readable.destroy(); });
    readable.on('error', error => { if (!this.signal.aborted) this.fail(error); });
  }
  fail(error: Error): void { this.report(error); void this.close(error); }
  close(reason: unknown = new Error('Audio input closed')): Promise<void> {
    if (!this.closed) {
      this.parent?.removeEventListener('abort', this.abort);
      this.controller.abort(reason);
      // Run every disposer immediately, before awaiting any child exit.
      this.closed = Promise.all(this.cleanup.splice(0).map(dispose => dispose())).then(() => undefined);
    }
    return this.closed;
  }
  wrap(chunks: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
    const resources = this;
    return (async function* () {
      try {
        resources.signal.throwIfAborted();
        for await (const chunk of chunks) {
          resources.signal.throwIfAborted();
          yield chunk;
        }
        resources.signal.throwIfAborted();
      } catch (error) {
        if (resources.signal.aborted) throw resources.signal.reason;
        resources.report(error as Error);
        throw error;
      } finally { await resources.close(); }
    })();
  }
}

/** Inspect RIFF structure and PCM parameters without buffering audio. */
function wavProbe(path: string): { wellFormed: boolean; compatible: boolean } {
  const fd = openSync(path, 'r');
  try {
    const length = fstatSync(fd).size;
    const header = Buffer.alloc(12);
    if (length < 20 || readSync(fd, header, 0, 12, 0) !== 12 ||
        header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8, 12) !== 'WAVE') return { wellFormed: false, compatible: false };
    const end = header.readUInt32LE(4) + 8;
    if (end > length || end < 12) return { wellFormed: false, compatible: false };
    let position = 12; let format: Buffer | undefined; let dataSize: number | undefined;
    while (position + 8 <= end) {
      const chunk = Buffer.alloc(8);
      if (readSync(fd, chunk, 0, 8, position) !== 8) return { wellFormed: false, compatible: false };
      const size = chunk.readUInt32LE(4); const next = position + 8 + size + size % 2;
      if (next > end || next < position) return { wellFormed: false, compatible: false };
      const id = chunk.toString('latin1', 0, 4);
      if (id === 'fmt ' && !format && size >= 16 && size <= 1024) {
        format = Buffer.alloc(16);
        if (readSync(fd, format, 0, 16, position + 8) !== 16) return { wellFormed: false, compatible: false };
      } else if (id === 'data' && format && dataSize === undefined) dataSize = size;
      position = next;
    }
    if (position !== end || !format || dataSize === undefined) return { wellFormed: false, compatible: false };
    return { wellFormed: true, compatible: compatibleFormat(format) && dataSize % 4 === 0 };
  } finally { closeSync(fd); }
}

function compatibleFormat(format: Buffer): boolean {
  return format.readUInt16LE(0) === 1 && format.readUInt16LE(2) === 2 &&
    format.readUInt32LE(4) === 44100 && format.readUInt16LE(14) === 16;
}

/** Yield bounded complete PCM16 stereo frames, retaining at most three pending bytes. */
export async function* pcmFrames(chunks: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
  let remainder: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    if (!Buffer.isBuffer(chunk)) throw new Error('PCM source must yield Buffers');
    const input = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
    const complete = input.length - input.length % 4;
    for (let offset = 0; offset < complete; offset += MAX_CHUNK) yield input.subarray(offset, Math.min(offset + MAX_CHUNK, complete));
    remainder = Buffer.from(input.subarray(complete));
  }
  if (remainder.length) throw new Error('PCM source ended mid-frame');
}

/** Fetch owns its request and body. Errors never include credentials, paths or URL queries. */
export async function httpAudio(url: string, resources: InputResources, headers?: Record<string, string>): Promise<{ body: Readable; headers: Headers }> {
  let response: Response;
  try { response = await fetch(url, { signal: resources.signal, headers }); }
  catch {
    resources.signal.throwIfAborted();
    throw new Error('Unable to fetch audio');
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Unable to fetch audio: HTTP ${response.status}`);
  }
  const body = Readable.fromWeb(response.body as ReadableStream, { highWaterMark: MAX_CHUNK });
  resources.own(() => { body.destroy(); });
  body.on('error', () => {
    if (!resources.signal.aborted) resources.fail(new Error('Audio HTTP connection failed'));
  });
  return { body, headers: response.headers };
}

/** Feed remote bytes through stdin so FFmpeg never receives a secret-bearing URL. */
export async function decodeAudio(input: string | Readable, resources: InputResources, live = false): Promise<AsyncIterable<Buffer>> {
  const piped = typeof input !== 'string';
  const probe = live ? ['-probesize', '65536', '-analyzeduration', '1000000'] : [];
  const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', ...probe, '-i', piped ? 'pipe:0' : input,
    '-f', 's16le', '-ar', '44100', '-ac', '2', 'pipe:1'], { stdio: [piped ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  const stderr = Buffer.allocUnsafe(MAX_STDERR);
  let stderrLength = 0; let startupError: Error | undefined; let exitError: Error | undefined;
  let exited = false; let stopping = false;
  let killTimer: NodeJS.Timeout | undefined;
  child.stderr!.on('data', (data: Buffer) => {
    stderrLength += data.copy(stderr, stderrLength, 0, MAX_STDERR - stderrLength);
  });
  child.stdout!.on('error', error => { if (!stopping) resources.fail(error); });
  const started = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error: NodeJS.ErrnoException) => {
      startupError = error.code === 'ENOENT' ? new Error(FFMPEG_MISSING) : new Error('Unable to start audio decoder');
      reject(startupError);
      resources.fail(startupError);
    });
  });
  const finished = new Promise<void>(resolve => child.once('close', (code, terminationSignal) => {
    exited = true;
    clearTimeout(killTimer);
    if (!startupError && !stopping && (code !== 0 || typeof terminationSignal === 'string')) {
      // Decoder diagnostics can contain URLs embedded in playlists or tags. Redact them too.
      const diagnostic = stderr.toString('utf8', 0, stderrLength).trim().replace(/https?:\/\/[^\s]+/gi, '[redacted URL]');
      exitError = new Error(`ffmpeg exited ${terminationSignal ? `from ${terminationSignal}` : `with code ${code}`}${diagnostic ? `: ${diagnostic}` : ''}`);
      resources.fail(exitError);
    }
    resolve();
  }));
  resources.own(() => {
    stopping = true;
    if (piped) { input.unpipe(child.stdin!); input.destroy(); child.stdin!.destroy(); }
    child.stdout!.destroy(); child.stderr!.destroy();
    if (!exited) {
      child.kill('SIGTERM');
      if (!exited) { killTimer = setTimeout(() => { child.kill('SIGKILL'); }, 1000); killTimer.unref(); }
    }
    return finished;
  });
  if (piped) {
    input.on('error', () => { if (!stopping) resources.fail(new Error('Audio decoder input failed')); });
    // A decoder can reject malformed bytes before stdin drains. Its exit diagnostic is authoritative.
    child.stdin!.on('error', () => {});
    input.pipe(child.stdin!);
  }
  await started;
  resources.signal.throwIfAborted();
  return (async function* () {
    yield* pcmFrames(child.stdout!);
    await finished;
    resources.signal.throwIfAborted();
    if (exitError) throw exitError;
  })();
}

/** Inspect at most 64 KiB of a remote WAV header, then replay those bytes without losing data. */
async function remoteSource(body: Readable, resources: InputResources): Promise<AsyncIterable<Buffer>> {
  const iterator = body[Symbol.asyncIterator]();
  const prefix = Buffer.allocUnsafe(MAX_CHUNK);
  let length = 0;
  let tail: Buffer | undefined;
  let compatible = false;
  let position = 12;
  while (length < MAX_CHUNK) {
    const next = await iterator.next();
    if (next.done) break;
    const copied = Math.min(next.value.length, MAX_CHUNK - length);
    next.value.copy(prefix, length, 0, copied);
    length += copied;
    if (copied < next.value.length) tail = next.value.subarray(copied);
    if (length < 12) continue;
    if (prefix.toString('ascii', 0, 4) !== 'RIFF' || prefix.toString('ascii', 8, 12) !== 'WAVE') break;
    let haveFormat = false;
    while (position + 8 <= length) {
      const size = prefix.readUInt32LE(position + 4);
      if (prefix.toString('ascii', position, position + 4) === 'fmt ') {
        if (size >= 16 && position + 24 > length) break;
        compatible = size >= 16 && compatibleFormat(prefix.subarray(position + 8, position + 24));
        haveFormat = true;
        break;
      }
      position += 8 + size + size % 2;
    }
    if (haveFormat) break;
  }
  const replay = Readable.from((async function* () {
    if (length) yield prefix.subarray(0, length);
    if (tail?.length) yield tail;
    while (true) { const next = await iterator.next(); if (next.done) return; yield next.value; }
  })(), { objectMode: false, highWaterMark: MAX_CHUNK });
  resources.ownReadable(replay);
  if (compatible) return wavPcm(replay);
  return decodeAudio(replay, resources);
}

/** Open finite local PCM/WAV/MP3/FLAC or HTTP(S) audio. `pcm:` explicitly selects remote raw PCM. */
export async function openRaopInput(input: string, options: RaopInputOptions | AbortSignal = {}): Promise<RaopInput> {
  const settings = 'aborted' in options ? { signal: options } : options;
  const resources = new InputResources(settings.signal);
  let metadataFile: string | undefined;
  try {
    let source: AsyncIterable<Buffer>;
    const rawRemote = /^pcm:https?:\/\//i.test(input);
    if (rawRemote || /^https?:\/\//i.test(input)) {
      const { body, headers } = await httpAudio(rawRemote ? input.slice(4) : input, resources);
      if (headers.has('icy-metaint')) throw new Error('ICY audio requires openRaopRadio, not a finite input');
      source = rawRemote ? pcmFrames(body) : await remoteSource(body, resources);
    } else if (input.toLowerCase().endsWith('.pcm')) {
      const readable = createReadStream(input, { highWaterMark: MAX_CHUNK });
      resources.ownReadable(readable);
      source = pcmFrames(readable);
    } else if (input.toLowerCase().endsWith('.wav')) {
      const wav = wavProbe(input);
      if (wav.compatible) {
        const readable = createReadStream(input, { highWaterMark: MAX_CHUNK });
        resources.ownReadable(readable);
        source = wavPcm(readable);
      } else source = await decodeAudio(input, resources);
      if (wav.wellFormed) metadataFile = input;
    } else {
      source = await decodeAudio(input, resources);
      metadataFile = input;
    }
    const extracted = metadataFile ? await extractRaopMetadata(metadataFile, settings.metadata) : undefined;
    resources.signal.throwIfAborted();
    return {
      source: resources.wrap(source), metadataFile,
      metadata: extracted?.metadata ?? settings.metadata,
      duration: settings.duration ?? extracted?.duration,
      failure: resources.failure, close: () => resources.close(),
    };
  } catch (error) { await resources.close(); throw error; }
}

/** Own the adapter even when receiver validation/setup fails before its first source read. */
export async function streamRaopInput(receiver: Pick<RaopStream, 'stream'>, input: string, options: RaopStreamOptions = {}): Promise<void> {
  const source = await openRaopInput(input, options);
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  // Source failure during receiver setup must interrupt setup, not wait for the first read.
  void source.failure.then(error => controller.abort(error));
  try {
    await receiver.stream(source.source, { ...options, metadata: source.metadata, duration: source.duration, signal: controller.signal });
  } finally {
    options.signal?.removeEventListener('abort', abort);
    await source.close();
  }
}
