import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openRaopInput, streamRaopInput } from '../../index.js';

const servers: Server[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port');
  return `http://127.0.0.1:${address.port}`;
}

function wave(payload: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + payload.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22); header.writeUInt32LE(44100, 24); header.writeUInt32LE(176400, 28);
  header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(payload.length, 40);
  return Buffer.concat([header, payload]);
}

async function collect(source: AsyncIterable<Buffer> | Buffer): Promise<Buffer> {
  if (Buffer.isBuffer(source)) return source;
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('finite public RAOP adapters', () => {
  it('streams HTTP WAV without decoding and never invents remote metadata', async () => {
    const payload = Buffer.alloc(70000, 0x65);
    const url = await serve((_request, response) => { response.setHeader('Content-Type', 'audio/wav'); response.end(wave(payload)); });
    const input = await openRaopInput(`${url}/track.wav`);
    expect(input.metadata).toBeUndefined();
    expect(input.duration).toBeUndefined();
    expect(await collect(input.source)).toEqual(payload);
    await input.close();
  });

  it('preserves explicit local metadata fields and duration zero', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'raop-public-input-'));
    directories.push(directory);
    const file = join(directory, 'tone.wav');
    writeFileSync(file, wave(Buffer.alloc(1764)));
    const input = await openRaopInput(file, { metadata: { title: '', artist: 'Override' }, duration: 0 });
    expect(input.metadata).toMatchObject({ title: '', artist: 'Override' });
    expect(input.duration).toBe(0);
    expect(await collect(input.source)).toEqual(Buffer.alloc(1764));
  });

  it('rejects HTTP failures without reflecting URL secrets', async () => {
    const url = await serve((_request, response) => { response.writeHead(403); response.end('not authorized'); });
    await expect(openRaopInput(`${url}/private?token=secret`)).rejects.toThrow('Unable to fetch audio: HTTP 403');
  });

  it('rejects truncated WAV and incomplete raw PCM frames', async () => {
    const url = await serve((request, response) => {
      response.end(request.url === '/wave' ? wave(Buffer.alloc(16)).subarray(0, 48) : Buffer.alloc(3));
    });
    const wav = await openRaopInput(`${url}/wave`);
    await expect(collect(wav.source)).rejects.toThrow('Invalid WAV: truncated');
    const pcm = await openRaopInput(`pcm:${url}/pcm`);
    await expect(collect(pcm.source)).rejects.toThrow('PCM source ended mid-frame');
  });

  it('aborts a pending HTTP body read and closes the connection', async () => {
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const url = await serve((_request, response) => {
      response.on('close', disconnected);
      response.write(Buffer.alloc(4));
    });
    const controller = new AbortController();
    const input = await openRaopInput(`pcm:${url}/audio`, controller.signal);
    const iterator = (input.source as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(Buffer.alloc(4));
    const stopped = expect(iterator.next()).rejects.toThrow('cancel audio');
    controller.abort(new Error('cancel audio'));
    await stopped;
    await input.close();
    await closed;
  });

  it('releases an unconsumed HTTP source when receiver setup fails', async () => {
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    const url = await serve((_request, response) => { response.on('close', disconnected); response.write(Buffer.alloc(4)); });
    const receiver = { stream: async () => { throw new Error('setup rejected'); } };
    await expect(streamRaopInput(receiver, `pcm:${url}/audio`)).rejects.toThrow('setup rejected');
    await closed;
  });

  it('rejects a pre-aborted call without opening a request', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    await expect(openRaopInput('http://127.0.0.1:1/', controller.signal)).rejects.toThrow('already cancelled');
  });
});
