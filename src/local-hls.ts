import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { isIP, isIPv6 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const MAX_STDERR = 8192;

/** Use a private, seekable snapshot with the MOV demuxer and external references disabled. */
async function remux(snapshot: string, directory: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const child = spawn('ffmpeg', [
    '-nostdin', '-hide_banner', '-v', 'error',
    '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
    '-i', snapshot,
    '-map', '0:V:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', '-c', 'copy',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', 'segment-%06d.m4s', 'index.m3u8',
  ], { cwd: directory, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let failure: Error | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (killTimer) return;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    killTimer.unref();
  };
  child.stderr!.on('data', (chunk: Buffer) => {
    if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8', 0, MAX_STDERR - stderr.length);
  });
  child.stderr!.on('error', (error: Error) => { failure = error; stop(); });
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      failure = error.code === 'ENOENT' ? new Error('ffmpeg is required for local MP4 playback. Install ffmpeg and try again.') : error;
    });
    child.once('close', (code, terminationSignal) => {
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`ffmpeg exited ${terminationSignal ? `from ${terminationSignal}` : `with code ${code}`}${stderr ? `: ${stderr.trim()}` : ''}`));
      else resolve();
    });
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try { await finished; }
  finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(killTimer);
  }
}

/** Materialize an MP4 as stream-copy VOD HLS, then serve only its generated playlist and segments. */
export async function openLocalHls(
  path: string,
  address: string,
  signal: AbortSignal,
  onError: (error: Error) => void,
): Promise<{ url: string; close(): Promise<void> }> {
  signal.throwIfAborted();
  if (address.includes('%') || !isIP(address) || address === '0.0.0.0' || (isIP(address) === 6 && /^[.:0]+$/.test(address))) {
    throw new Error('Local media address must be a concrete unscoped IP address');
  }
  let directory: string | undefined;
  let server: Server | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const streams = new Set<ReadStream>();
  const abort = () => { void close().catch(onError); };
  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    signal.removeEventListener('abort', abort);
    closing = (async () => {
      const stopped = [...streams].map(stream => new Promise<void>(resolve => {
        stream.once('close', resolve);
        stream.destroy();
      }));
      if (server) {
        await new Promise<void>(resolve => {
          server!.close(() => resolve());
          server!.closeAllConnections();
        });
      }
      await Promise.all(stopped);
      if (directory) await rm(directory, { recursive: true, force: true });
    })();
    return closing;
  }
  function fail(error: Error): void {
    if (closed) return;
    void close().then(() => onError(error), () => onError(error));
  }
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let snapshot: string;
    try {
      signal.throwIfAborted();
      const before = await file.stat();
      if (!before.isFile()) throw new Error('Local media path must be a regular file');
      directory = await mkdtemp(join(tmpdir(), 'node-atv-hls-'));
      snapshot = join(directory, 'source.mp4');
      await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(snapshot, { mode: 0o600 }), { signal });
      const after = await file.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Local media file changed while opening');
    } finally { await file.close(); }
    await remux(snapshot, directory, signal);
    await rm(snapshot);
    signal.throwIfAborted();
    const token = randomBytes(32).toString('base64url');
    const files = new Map<string, { path: string; size: number; type: string }>();
    for (const name of await readdir(directory)) {
      if (name !== 'index.m3u8' && name !== 'init.mp4' && !/^segment-\d{6,}\.m4s$/.test(name)) continue;
      const filePath = join(directory, name);
      const info = await stat(filePath);
      if (!info.isFile() || info.size === 0) throw new Error('ffmpeg produced an invalid HLS file');
      files.set(`/${token}/${name}`, { path: filePath, size: info.size, type: name === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
    }
    if (!files.has(`/${token}/index.m3u8`) || !files.has(`/${token}/init.mp4`) || files.size < 3) throw new Error('ffmpeg did not produce a playable HLS playlist');
    server = createServer((request, response) => {
      if (closed) { response.destroy(); return; }
      const file = files.get(request.url ?? '');
      if (!file) { response.writeHead(404).end(); return; }
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
      response.writeHead(200, { 'Content-Type': file.type, 'Content-Length': String(file.size) });
      if (request.method === 'HEAD') { response.end(); return; }
      const stream = createReadStream(file.path);
      streams.add(stream);
      const stop = () => stream.destroy();
      request.once('aborted', stop);
      response.once('close', stop);
      stream.once('close', () => {
        streams.delete(stream);
        request.removeListener('aborted', stop);
        response.removeListener('close', stop);
      });
      stream.once('error', error => { response.destroy(); fail(error); });
      stream.pipe(response);
    });
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        signal.removeEventListener('abort', cancel);
        server!.removeListener('error', finish);
        if (error !== undefined) reject(error);
        else resolve();
      };
      const cancel = () => finish(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      server!.once('error', finish);
      if (signal.aborted) { cancel(); return; }
      server!.listen({ host: address, port: 0, signal }, () => finish());
    });
    server.on('error', fail);
    signal.addEventListener('abort', abort, { once: true });
    signal.throwIfAborted();
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('Local HLS listener is not available');
    return { url: `http://${isIPv6(bound.address) ? `[${bound.address}]` : bound.address}:${bound.port}/${token}/index.m3u8`, close };
  } catch (error) {
    await close();
    throw error;
  }
}
