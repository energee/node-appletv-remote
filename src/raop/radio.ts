/** Explicit live HTTP audio and ICY demultiplexing, outside the RAOP packet sender. */
import { Readable } from 'node:stream';
import { InputResources, decodeAudio, httpAudio, pcmFrames } from './input.js';
import { PACKET_BYTES } from './packets.js';
import type { RaopInput } from './input.js';
import type { RaopPcmSource, RaopStream, RaopStreamOptions } from './stream.js';

export interface IcyMetadata {
  /** Station-provided StreamTitle; an empty string explicitly clears the previous title. */
  title: string;
}

export interface RaopRadioOptions extends Omit<RaopStreamOptions, 'duration'> {
  /** Encoded MP3/AAC/FLAC/etc via FFmpeg (default), or exact PCM16LE stereo 44.1 kHz. */
  format?: 'encoded' | 'pcm';
  /** Deadline for response headers and each demanded network read; default 15 seconds. */
  stallTimeoutMs?: number;
  /** Synchronous observer, called only when StreamTitle changes. May run before receiver setup. */
  onMetadata?: (metadata: IcyMetadata) => void;
}

export interface RaopRadioInput extends Omit<RaopInput, 'duration' | 'metadataFile'> {
  readonly live: true;
  /** No estimated/invented duration for a live source. */
  duration?: never;
  station?: string;
}

function parseIcyMetadata(bytes: Buffer): IcyMetadata | undefined {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = bytes.toString('latin1'); }
  text = text.replace(/\0+$/, '').trim();
  // ICY stations commonly leave apostrophes inside titles unescaped; only '; terminates a value.
  const field = /\s*([A-Za-z][A-Za-z0-9_-]*)='((?:\\.|[^\\])*?)'(?:;|$)/y;
  let position = 0;
  let title: string | undefined;
  while (position < text.length) {
    field.lastIndex = position;
    const match = field.exec(text);
    if (!match) throw new Error('Malformed ICY metadata');
    position = field.lastIndex;
    if (match[1].toLowerCase() === 'streamtitle') title = match[2].replace(/\\(['\\])/g, '$1');
  }
  if (title === undefined) return undefined;
  if (Buffer.byteLength(title) > 4096) throw new Error('ICY title exceeds RAOP metadata limit');
  return { title };
}

/** Length bytes and blocks may be split at any byte boundary. Metadata is never yielded. */
export async function* stripIcyMetadata(chunks: AsyncIterable<Buffer>, interval: number, onMetadata: (metadata: IcyMetadata) => void): AsyncIterable<Buffer> {
  let audioLeft = interval;
  let metadata: Buffer | undefined;
  let metadataOffset = 0;
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      if (audioLeft > 0) {
        const end = offset + Math.min(audioLeft, chunk.length - offset);
        audioLeft -= end - offset;
        yield chunk.subarray(offset, end);
        offset = end;
      } else if (metadata) {
        const copied = Math.min(metadata.length - metadataOffset, chunk.length - offset);
        chunk.copy(metadata, metadataOffset, offset, offset + copied);
        metadataOffset += copied; offset += copied;
        if (metadataOffset === metadata.length) {
          const parsed = parseIcyMetadata(metadata);
          if (parsed) onMetadata(parsed);
          metadata = undefined; audioLeft = interval;
        }
      } else {
        const length = chunk[offset++] * 16;
        if (length === 0) audioLeft = interval;
        else { metadata = Buffer.allocUnsafe(length); metadataOffset = 0; }
      }
    }
  }
  if (metadata || audioLeft === 0) throw new Error('Truncated ICY metadata');
}

/** Only a pending read is timed: a paused/backpressured consumer is not a network stall. */
async function* radioReads(body: Readable, resources: InputResources, timeout: number): AsyncIterable<Buffer> {
  const iterator = body[Symbol.asyncIterator]();
  for (;;) {
    resources.signal.throwIfAborted();
    const timer = setTimeout(() => resources.fail(new Error('Live radio stalled')), timeout);
    let next: IteratorResult<Buffer>;
    try { next = await iterator.next(); }
    finally { clearTimeout(timer); }
    if (next.done) return;
    yield next.value;
  }
}

/** Open a one-shot live HTTP(S) station. EOF/disconnect/stall is failure, never a reconnect. */
export async function openRaopRadio(url: string, options: RaopRadioOptions = {}): Promise<RaopRadioInput> {
  if (!/^https?:\/\//i.test(url)) throw new Error('Live radio requires an HTTP(S) URL');
  if ('duration' in options) throw new Error('Live radio does not have a finite duration');
  const timeout = options.stallTimeoutMs ?? 15000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error('Radio stall timeout must be a positive millisecond integer');
  if (options.format !== undefined && options.format !== 'encoded' && options.format !== 'pcm') throw new Error('Unsupported radio format');
  const resources = new InputResources(options.signal);
  const headerTimer = setTimeout(() => resources.fail(new Error('Live radio response stalled')), timeout);
  resources.own(() => { clearTimeout(headerTimer); });
  try {
    const { body, headers } = await httpAudio(url, resources, { 'Icy-MetaData': '1' });
    clearTimeout(headerTimer);
    const rawInterval = headers.get('icy-metaint');
    let interval: number | undefined;
    if (rawInterval !== null) {
      interval = Number(rawInterval);
      if (!/^\d+$/.test(rawInterval) || !Number.isSafeInteger(interval) || interval < 1) throw new Error('Invalid ICY metadata interval');
    }
    const station = headers.get('icy-name') ?? undefined;
    let lastTitle: string | undefined;
    const observe = (metadata: IcyMetadata) => {
      if (metadata.title === lastTitle) return;
      lastTitle = metadata.title;
      options.onMetadata?.(metadata);
    };
    const reads = radioReads(body, resources, timeout);
    const audio = interval === undefined ? reads : stripIcyMetadata(reads, interval, observe);
    const live = (async function* () {
      yield* audio;
      throw new Error('Live radio stream ended');
    })();
    let source: AsyncIterable<Buffer>;
    if (options.format === 'pcm') source = pcmFrames(live);
    else {
      const encoded = Readable.from(live, { objectMode: false, highWaterMark: 65536 });
      resources.ownReadable(encoded);
      source = await decodeAudio(encoded, resources, true);
    }
    return {
      live: true, station, metadata: options.metadata,
      source: resources.wrap(source), failure: resources.failure, close: () => resources.close(),
    };
  } catch (error) { await resources.close(); throw error; }
}

/**
 * Prime exactly one RAOP packet. Every later pull happens after RECORD, so metadata
 * can be delivered through the public active-playback API without a readiness hook.
 */
async function* playbackSource(source: RaopPcmSource, publish: () => Promise<void>): AsyncIterable<Buffer> {
  if (Buffer.isBuffer(source)) throw new Error('Expected live audio source');
  const firstPacket = Buffer.allocUnsafe(PACKET_BYTES);
  let filled = 0;
  for await (const chunk of source) {
    let offset = 0;
    if (filled < firstPacket.length) {
      offset = Math.min(firstPacket.length - filled, chunk.length);
      chunk.copy(firstPacket, filled, 0, offset); filled += offset;
      if (filled < firstPacket.length) continue;
      yield firstPacket;
    }
    await publish();
    if (offset < chunk.length) yield chunk.subarray(offset);
  }
}

/** Stream live radio with latest-only ICY title updates and guaranteed source teardown. */
export async function streamRaopRadio(receiver: Pick<RaopStream, 'stream' | 'setMetadata'>, url: string, options: RaopRadioOptions = {}): Promise<void> {
  let pending: IcyMetadata | undefined;
  const input = await openRaopRadio(url, {
    ...options,
    onMetadata(metadata) { pending = metadata; options.onMetadata?.(metadata); },
  });
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  let sourceError: Error | undefined;
  void input.failure.then(error => { sourceError = error; controller.abort(error); });
  const publish = async () => {
    const metadata = pending; pending = undefined;
    if (metadata && options.metadata?.title === undefined) {
      await receiver.setMetadata({ ...options.metadata, title: metadata.title });
    }
  };
  // Do not forward adapter-only settings (or a duration supplied by untyped callers).
  const { format, stallTimeoutMs, onMetadata, ...streamOptions } = options;
  try {
    await receiver.stream(playbackSource(input.source, publish), { ...streamOptions, signal: controller.signal });
  } catch (error) { throw sourceError ?? error; }
  finally {
    options.signal?.removeEventListener('abort', abort);
    await input.close();
  }
}
