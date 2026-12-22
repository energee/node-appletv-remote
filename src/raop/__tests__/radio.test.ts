import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRaopInput, openRaopRadio, streamRaopRadio } from '../../index.js';
import { stripIcyMetadata } from '../radio.js';
import type { IcyMetadata, RaopPcmSource, RaopRadioOptions } from '../../index.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler); servers.push(server);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port');
  return `http://127.0.0.1:${address.port}/radio`;
}

function metadata(text: string, encoding: BufferEncoding = 'utf8'): Buffer {
  const bytes = Buffer.from(text, encoding);
  const padded = Buffer.alloc(Math.ceil(bytes.length / 16) * 16);
  bytes.copy(padded);
  return Buffer.concat([Buffer.from([padded.length / 16]), padded]);
}

async function* fragmented(bytes: Buffer): AsyncIterable<Buffer> {
  for (const byte of bytes) yield Buffer.from([byte]);
}

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function iterator(source: RaopPcmSource): AsyncIterator<Buffer, undefined> {
  if (Buffer.isBuffer(source)) throw new Error('Expected live source');
  return source[Symbol.asyncIterator]();
}

describe('ICY demultiplexing', () => {
  it('strips metadata split at every byte, including empty blocks and Latin-1 titles', async () => {
    const updates: IcyMetadata[] = [];
    const bytes = Buffer.concat([
      Buffer.from('abcd'), metadata("StreamTitle='Artist - Song';StreamUrl='https://private.invalid/';"),
      Buffer.from('efgh'), Buffer.from([0]),
      Buffer.from('ijkl'), metadata("StreamTitle='Café's song';", 'latin1'), Buffer.from('mn'),
    ]);
    const audio = await collect(stripIcyMetadata(fragmented(bytes), 4, value => updates.push(value)));
    expect(audio.toString()).toBe('abcdefghijklmn');
    expect(updates).toEqual([{ title: 'Artist - Song' }, { title: "Café's song" }]);
  });

  it.each([
    { block: Buffer.from([1, 0]), message: 'Truncated ICY metadata' },
    { block: metadata("StreamTitle='broken"), message: 'Malformed ICY metadata' },
    { block: Buffer.alloc(0), message: 'Truncated ICY metadata' },
  ])('fails safely on $message without emitting metadata as audio', async ({ block, message }) => {
    const chunks: Buffer[] = [];
    await expect((async () => {
      for await (const chunk of stripIcyMetadata(fragmented(Buffer.concat([Buffer.from('abcd'), block])), 4, () => {})) chunks.push(chunk);
    })()).rejects.toThrow(message);
    expect(Buffer.concat(chunks).toString()).toBe('abcd');
  });

  it('does not pull ahead of a backpressured consumer', async () => {
    let pulls = 0;
    async function* producer() {
      for (let count = 0; count < 100; count++) { pulls++; yield Buffer.from('abcd'); yield Buffer.from([0]); }
    }
    const source = stripIcyMetadata(producer(), 4, () => {})[Symbol.asyncIterator]();
    expect((await source.next()).value?.toString()).toBe('abcd');
    expect(pulls).toBe(1);
    await source.return?.();
  });
});

describe('live HTTP radio', () => {
  it('requests ICY, strips fragmented metadata, deduplicates titles and has no duration', async () => {
    const updates: IcyMetadata[] = [];
    let header: string | undefined;
    const bytes = Buffer.concat([
      Buffer.alloc(4, 1), metadata("StreamTitle='First';"),
      Buffer.alloc(4, 2), metadata("StreamTitle='First';"),
      Buffer.alloc(4, 3), metadata("StreamTitle='';"), Buffer.alloc(4, 4),
    ]);
    const url = await serve(async (request, response) => {
      header = request.headers['icy-metadata'] as string;
      response.writeHead(200, { 'icy-metaint': '4', 'icy-name': 'Loopback station' });
      for (let offset = 0; offset < bytes.length; offset += 3) { if (response.destroyed) return; response.write(bytes.subarray(offset, offset + 3)); await new Promise<void>(resolve => setImmediate(resolve)); }
    });
    const input = await openRaopRadio(url, { format: 'pcm', onMetadata: value => updates.push(value) });
    const source = iterator(input.source);
    const output: Buffer[] = [];
    while (Buffer.concat(output).length < 16) output.push((await source.next()).value!);
    expect(Buffer.concat(output)).toEqual(Buffer.concat([Buffer.alloc(4, 1), Buffer.alloc(4, 2), Buffer.alloc(4, 3), Buffer.alloc(4, 4)]));
    expect(updates).toEqual([{ title: 'First' }, { title: '' }]);
    expect(header).toBe('1');
    expect(input.live).toBe(true); expect(input.station).toBe('Loopback station');
    expect(input.duration).toBeUndefined();
    await input.close();
  });

  it('rejects invalid intervals, finite ICY use, and any live duration', async () => {
    const url = await serve((_request, response) => { response.writeHead(200, { 'icy-metaint': '0' }); response.end(); });
    await expect(openRaopRadio(url, { format: 'pcm' })).rejects.toThrow('Invalid ICY metadata interval');
    await expect(openRaopInput(url)).rejects.toThrow('ICY audio requires openRaopRadio');
    await expect(openRaopRadio(url, { duration: 1 } as unknown as RaopRadioOptions)).rejects.toThrow('Live radio does not have a finite duration');
  });

  it('treats clean EOF as failure and never reconnects', async () => {
    let requests = 0;
    const url = await serve((_request, response) => { requests++; response.end(Buffer.alloc(4)); });
    const input = await openRaopRadio(url, { format: 'pcm' });
    await expect(collect(input.source as AsyncIterable<Buffer>)).rejects.toThrow('Live radio stream ended');
    expect(requests).toBe(1);
  });

  it('times out demanded reads but not a paused consumer', async () => {
    const url = await serve((_request, response) => { response.write(Buffer.alloc(4)); });
    const input = await openRaopRadio(url, { format: 'pcm', stallTimeoutMs: 30 });
    const source = iterator(input.source);
    expect((await source.next()).value).toEqual(Buffer.alloc(4));
    let failure: Error | undefined;
    void input.failure.then(error => { failure = error; });
    await delay(60);
    expect(failure).toBeUndefined();
    await expect(source.next()).rejects.toThrow('Live radio stalled');
    await input.close();
  });

  it('times out stalled response headers and closes an explicitly unconsumed source', async () => {
    const stalled = await serve(() => {});
    await expect(openRaopRadio(stalled, { format: 'pcm', stallTimeoutMs: 30 })).rejects.toThrow('Live radio response stalled');
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const url = await serve((_request, response) => { response.on('close', disconnected); response.write(Buffer.alloc(4)); });
    const input = await openRaopRadio(url, { format: 'pcm' });
    await input.close();
    await input.close();
    await closed;
  });

  it('closes malformed live metadata without yielding its bytes as PCM', async () => {
    const url = await serve((_request, response) => {
      response.writeHead(200, { 'icy-metaint': '4' });
      response.end(Buffer.concat([Buffer.alloc(4, 7), metadata("StreamTitle='bad")]));
    });
    const input = await openRaopRadio(url, { format: 'pcm' });
    const source = iterator(input.source);
    expect((await source.next()).value).toEqual(Buffer.alloc(4, 7));
    await expect(source.next()).rejects.toThrow('Malformed ICY metadata');
    await input.close();
  });

  it('cancels a pending read and tears down the request', async () => {
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const url = await serve((_request, response) => { response.on('close', disconnected); response.write(Buffer.alloc(4)); });
    const controller = new AbortController();
    const input = await openRaopRadio(url, { format: 'pcm', signal: controller.signal });
    const source = iterator(input.source); await source.next();
    const pending = expect(source.next()).rejects.toThrow('caller stopped');
    controller.abort(new Error('caller stopped')); await pending;
    await input.close(); await closed;
  });

  it('reports a server disconnect rather than successful EOF', async () => {
    let disconnect!: () => void;
    const url = await serve((_request, response) => { disconnect = () => response.destroy(); response.write(Buffer.alloc(4)); });
    const input = await openRaopRadio(url, { format: 'pcm' });
    const source = iterator(input.source); await source.next();
    const pending = expect(source.next()).rejects.toThrow('Audio HTTP connection failed');
    disconnect(); await pending; await input.close();
  });

  it.each([undefined, 'Explicit'])('coalesces startup titles after receiver readiness, preserving override %s', async (title) => {
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const url = await serve((_request, response) => {
      response.on('close', disconnected);
      response.writeHead(200, { 'icy-metaint': '352' });
      response.write(Buffer.concat([
        Buffer.alloc(352), metadata("StreamTitle='First';"),
        Buffer.alloc(352), metadata("StreamTitle='Second';"),
        Buffer.alloc(352), metadata("StreamTitle='Latest';"),
        Buffer.alloc(352), metadata("StreamTitle='Latest';"), Buffer.alloc(352),
      ]));
    });
    let active = false;
    const setMetadata = vi.fn(async () => { expect(active).toBe(true); });
    const receiver = {
      setMetadata,
      async stream(source: RaopPcmSource) {
        const output = iterator(source);
        expect((await output.next()).value?.length).toBe(1408);
        active = true;
        await output.next();
        await output.return?.();
      },
    };
    await streamRaopRadio(receiver, url, { format: 'pcm', ...(title === undefined ? {} : { metadata: { title } }) });
    if (title === undefined) {
      expect(setMetadata).toHaveBeenCalledExactlyOnceWith({ title: 'Latest' });
    } else expect(setMetadata).not.toHaveBeenCalled();
    await closed;
  });

  it('preserves an explicit title and releases a source after early receiver failure', async () => {
    const url = await serve((_request, response) => { response.write(Buffer.alloc(4)); });
    const receiver = { stream: vi.fn(async () => { throw new Error('receiver setup failed'); }), setMetadata: vi.fn() };
    await expect(streamRaopRadio(receiver, url, { format: 'pcm', metadata: { title: 'Explicit' } })).rejects.toThrow('receiver setup failed');
    expect(receiver.setMetadata).not.toHaveBeenCalled();
  });
});

const decoderAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000 }).status === 0;
it.skipIf(!decoderAvailable)('decodes actual MP3 over a live ICY HTTP stream and closes the decoder on cancellation', async () => {
  const encoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '0.2', '-write_xing', '0', '-id3v2_version', '0', '-f', 'mp3', 'pipe:1'], { timeout: 3000, maxBuffer: 1024 * 1024 });
  expect(encoded.status).toBe(0);
  const interval = encoded.stdout.length;
  const url = await serve((_request, response) => {
    response.writeHead(200, { 'icy-metaint': String(interval), 'content-type': 'audio/mpeg' });
    const block = metadata("StreamTitle='Real MP3';");
    response.write(Buffer.concat(Array.from({ length: 32 }, () => Buffer.concat([encoded.stdout, block]))));
  });
  const updates = vi.fn();
  const controller = new AbortController();
  const input = await openRaopRadio(url, { signal: controller.signal, onMetadata: updates, stallTimeoutMs: 2000 });
  const source = iterator(input.source);
  const first = await source.next();
  expect(first.value?.length).toBeGreaterThan(0);
  expect(first.value!.length % 4).toBe(0);
  expect(first.value!.some(byte => byte !== 0)).toBe(true);
  expect(updates).toHaveBeenCalledWith({ title: 'Real MP3' });
  controller.abort(new Error('stop actual decoder'));
  await input.close();
  await expect(source.next()).rejects.toThrow('stop actual decoder');
});
