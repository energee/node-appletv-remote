import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawned.spawn }));
import { openLocalHls } from '../local-hls.js';

class FakeChild extends EventEmitter {
  stderr = new PassThrough();
  directory = '';
  kill = vi.fn((signal: string) => {
    queueMicrotask(() => this.emit('close', null, signal));
    return true;
  });
}
const directories: string[] = [];
const handles: Array<{ close(): Promise<void> }> = [];
const playlist = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1.0,\nsegment-000000.m4s\n#EXT-X-ENDLIST\n';
const segment = Buffer.from('fragmented media');
const init = Buffer.from('initialization');

afterEach(async () => {
  await Promise.all(handles.splice(0).map(handle => handle.close()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.resetAllMocks();
  vi.useRealTimers();
});

function input(): string {
  const directory = mkdtempSync(join(tmpdir(), 'atv-hls-test-'));
  directories.push(directory);
  const path = join(directory, 'source.mp4');
  writeFileSync(path, 'mock remux input');
  return path;
}

function prepare(run = (child: FakeChild) => {
  writeFileSync(join(child.directory, 'index.m3u8'), playlist);
  writeFileSync(join(child.directory, 'init.mp4'), init);
  writeFileSync(join(child.directory, 'segment-000000.m4s'), segment);
  child.emit('close', 0, null);
}): FakeChild {
  const child = new FakeChild();
  spawned.spawn.mockImplementationOnce((_command: string, _args: string[], options: { cwd: string }) => {
    child.directory = options.cwd;
    directories.push(options.cwd);
    queueMicrotask(() => { child.emit('spawn'); run(child); });
    return child;
  });
  return child;
}

async function rawStatus(url: string, path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = request(new URL(url), { path }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
}

describe('openLocalHls', () => {
  it('serves a private VOD playlist and exact segments with GET and HEAD, then removes everything on close', async () => {
    const child = prepare();
    const onError = vi.fn();
    const handle = await openLocalHls(input(), '127.0.0.1', new AbortController().signal, onError);
    handles.push(handle);
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}\/index\.m3u8$/);
    const response = await fetch(handle.url);
    expect([response.status, response.headers.get('content-type'), response.headers.get('content-length'), await response.text()])
      .toEqual([200, 'application/vnd.apple.mpegurl', String(Buffer.byteLength(playlist)), playlist]);
    const segmentUrl = new URL('segment-000000.m4s', handle.url);
    const media = await fetch(segmentUrl);
    expect([media.status, media.headers.get('content-type'), media.headers.get('content-length')]).toEqual([200, 'video/mp4', String(segment.length)]);
    expect(Buffer.from(await media.arrayBuffer())).toEqual(segment);
    const initUrl = new URL('init.mp4', handle.url);
    expect(Buffer.from(await (await fetch(initUrl)).arrayBuffer())).toEqual(init);
    for (const [url, length, type] of [[handle.url, Buffer.byteLength(playlist), 'application/vnd.apple.mpegurl'], [segmentUrl.href, segment.length, 'video/mp4'], [initUrl.href, init.length, 'video/mp4']] as const) {
      const head = await fetch(url, { method: 'HEAD' });
      expect([head.status, head.headers.get('content-length'), head.headers.get('content-type'), await head.text()]).toEqual([200, String(length), type, '']);
    }
    const post = await fetch(handle.url, { method: 'POST' });
    expect([post.status, post.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
    const firstClose = handle.close();
    expect(handle.close()).toBe(firstClose);
    await firstClose;
    expect(existsSync(child.directory)).toBe(false);
    await expect(fetch(handle.url)).rejects.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not serve sibling files, ungenerated segments, decoded paths, queries, or absolute request targets', async () => {
    const child = prepare();
    const source = input();
    const handle = await openLocalHls(source, '127.0.0.1', new AbortController().signal, vi.fn());
    handles.push(handle);
    writeFileSync(join(child.directory, 'secret'), 'not media');
    writeFileSync(join(child.directory, 'segment-000001.m4s'), 'created after remux');
    const base = new URL(handle.url).pathname.replace(/index\.m3u8$/, '');
    for (const path of [
      '/index.m3u8', '/wrong-token/index.m3u8', `${base}secret`, `${base}segment-000001.m4s`,
      `${base}../index.m3u8`, `${base}%2e%2e/index.m3u8`, `${base}%69ndex.m3u8`,
      `${base}index.m3u8?extra=1`, `${base}segment-000000.m4s/extra`, `${base}${source}`,
      `http://example.invalid${base}index.m3u8`,
    ]) expect(await rawStatus(handle.url, path)).toBe(404);
  });

  it('brackets an IPv6 listener address in the advertised playlist URL', async () => {
    prepare();
    const handle = await openLocalHls(input(), '::1', new AbortController().signal, vi.fn());
    handles.push(handle);
    expect(handle.url).toMatch(/^http:\/\/\[::1\]:\d+\//);
    expect(await (await fetch(handle.url)).text()).toBe(playlist);
  });

  it('does not start work for an already aborted request', async () => {
    const controller = new AbortController();
    const reason = new Error('already cancelled');
    controller.abort(reason);
    await expect(openLocalHls(input(), '127.0.0.1', controller.signal, vi.fn())).rejects.toBe(reason);
    expect(spawned.spawn).not.toHaveBeenCalled();
  });

  it('rejects unsafe source types and wildcard addresses before starting ffmpeg', async () => {
    const source = input();
    const directory = directories[0];
    const signal = new AbortController().signal;
    await expect(openLocalHls(directory, '127.0.0.1', signal, vi.fn())).rejects.toThrow(/regular file/);
    await expect(openLocalHls('https://example.invalid/movie.mp4', '127.0.0.1', signal, vi.fn())).rejects.toThrow();
    for (const address of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::0', 'fe80::1%lo0', 'example.invalid']) {
      await expect(openLocalHls(source, address, signal, vi.fn())).rejects.toThrow(/concrete/);
    }
    expect(spawned.spawn).not.toHaveBeenCalled();
  });

  it('cleans failed remux output and preserves useful bounded ffmpeg diagnostics', async () => {
    const child = prepare(child => {
      writeFileSync(join(child.directory, 'partial.m4s'), 'partial');
      child.stderr.write('invalid MP4 ' + 'x'.repeat(20000));
      child.emit('close', 1, null);
    });
    const onError = vi.fn();
    const failure = await openLocalHls(input(), '127.0.0.1', new AbortController().signal, onError).catch(error => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/^ffmpeg exited with code 1: invalid MP4 /);
    expect((failure as Error).message.length).toBeLessThan(8300);
    expect(existsSync(child.directory)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a missing ffmpeg and removes its temporary directory', async () => {
    const child = prepare(child => {
      child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
      child.emit('close', null, null);
    });
    await expect(openLocalHls(input(), '127.0.0.1', new AbortController().signal, vi.fn())).rejects.toThrow(/ffmpeg is required/);
    expect(existsSync(child.directory)).toBe(false);
  });

  it('cleans its source snapshot when spawning ffmpeg throws synchronously', async () => {
    const failure = new Error('cannot spawn');
    let directory = '';
    spawned.spawn.mockImplementationOnce((_command: string, _args: string[], options: { cwd: string }) => {
      directory = options.cwd;
      directories.push(directory);
      throw failure;
    });
    await expect(openLocalHls(input(), '127.0.0.1', new AbortController().signal, vi.fn())).rejects.toBe(failure);
    expect(existsSync(directory)).toBe(false);
  });

  it('terminates a remux whose diagnostic stream fails and preserves the failure', async () => {
    const failure = new Error('stderr failed');
    const child = prepare(child => child.stderr.emit('error', failure));
    await expect(openLocalHls(input(), '127.0.0.1', new AbortController().signal, vi.fn())).rejects.toBe(failure);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(existsSync(child.directory)).toBe(false);
  });

  it('removes all prepared files if the listener cannot bind', async () => {
    const child = prepare();
    await expect(openLocalHls(input(), '203.0.113.1', new AbortController().signal, vi.fn())).rejects.toThrow();
    expect(existsSync(child.directory)).toBe(false);
  });

  it('does not return a URL for empty or incomplete ffmpeg output', async () => {
    const child = prepare(child => child.emit('close', 0, null));
    await expect(openLocalHls(input(), '127.0.0.1', new AbortController().signal, vi.fn())).rejects.toThrow(/playable HLS/);
    expect(existsSync(child.directory)).toBe(false);
  });

  it('kills a pending remux on abort and waits for cleanup before rejecting with the original reason', async () => {
    const child = prepare(() => {});
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const onError = vi.fn();
    const opening = openLocalHls(input(), '127.0.0.1', controller.signal, onError);
    const rejected = expect(opening).rejects.toBe(reason);
    await once(child, 'spawn');
    controller.abort(reason);
    await rejected;
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(existsSync(child.directory)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('escalates cancellation when ffmpeg ignores SIGTERM and cleans up after it exits', async () => {
    const child = prepare(() => {});
    child.kill.mockImplementation(signal => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', null, signal));
      return true;
    });
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const opening = openLocalHls(input(), '127.0.0.1', controller.signal, vi.fn());
    const rejected = expect(opening).rejects.toBe(reason);
    await once(child, 'spawn');
    vi.useFakeTimers();
    controller.abort(reason);
    expect(existsSync(child.directory)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(existsSync(child.directory)).toBe(false);
  });

  it('closes an already published URL on abort without reporting normal cancellation as an error', async () => {
    const child = prepare();
    const controller = new AbortController();
    const onError = vi.fn();
    const handle = await openLocalHls(input(), '127.0.0.1', controller.signal, onError);
    handles.push(handle);
    controller.abort();
    await handle.close();
    expect(existsSync(child.directory)).toBe(false);
    await expect(fetch(handle.url)).rejects.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports asynchronous serving failures and tears down the listener and files', async () => {
    const child = prepare();
    let report!: (error: Error) => void;
    const reported = new Promise<Error>(resolve => { report = resolve; });
    const handle = await openLocalHls(input(), '127.0.0.1', new AbortController().signal, report);
    handles.push(handle);
    await rm(join(child.directory, 'segment-000000.m4s'));
    await expect(fetch(new URL('segment-000000.m4s', handle.url))).rejects.toThrow();
    expect(await reported).toMatchObject({ code: 'ENOENT' });
    expect(existsSync(child.directory)).toBe(false);
    await expect(fetch(handle.url)).rejects.toThrow();
  });
});
