import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openLocalHls } from '../local-hls.js';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!ffmpegAvailable)('local HLS with ffmpeg', () => {
  it.each([true, false])('remuxes a seekable progressive MP4 into playable VOD HLS (audio: %s)', async audio => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-hls-ffmpeg-'));
    const path = join(directory, '-source with spaces.mp4');
    let handle: { close(): Promise<void> } | undefined;
    try {
      // Leaving moov at the end exercises seekable input rather than fast-start-only pipe input.
      const generated = spawnSync('ffmpeg', [
        '-nostdin', '-hide_banner', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=size=32x32:rate=2:duration=1',
        ...(audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
        '-t', '1', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p',
        ...(audio ? ['-c:a', 'aac'] : []), path,
      ], { encoding: 'utf8', timeout: 5000 });
      expect(generated.status, generated.stderr).toBe(0);
      const onError = vi.fn();
      const opened = await openLocalHls(path, '127.0.0.1', new AbortController().signal, onError);
      handle = opened;
      const response = await fetch(opened.url);
      const playlist = await response.text();
      expect(response.status).toBe(200);
      expect(playlist).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
      expect(playlist).toContain('#EXT-X-ENDLIST');
      expect(playlist).toContain('#EXT-X-MAP:URI="init.mp4"');
      const init = Buffer.from(await (await fetch(new URL('init.mp4', opened.url))).arrayBuffer());
      const segments = playlist.split(/\r?\n/).filter(line => line && !line.startsWith('#'));
      expect(segments).not.toEqual([]);
      for (const segment of segments) {
        expect(segment).toMatch(/^segment-\d{6,}\.m4s$/);
        const media = await fetch(new URL(segment, opened.url));
        expect(media.status).toBe(200);
        const decoded = spawnSync('ffmpeg', [
          '-nostdin', '-hide_banner', '-f', 'mov', '-i', 'pipe:0', '-c', 'copy', '-f', 'null', '-',
        ], { input: Buffer.concat([init, Buffer.from(await media.arrayBuffer())]), encoding: 'utf8', timeout: 5000 });
        expect(decoded.status, decoded.stderr).toBe(0);
        expect(decoded.stderr).toMatch(/Video: h264/);
        if (audio) expect(decoded.stderr).toMatch(/Audio: aac/);
        else expect(decoded.stderr).not.toMatch(/Audio:/);
      }
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await handle?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a disguised remote playlist without fetching its referenced URL', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'atv-hls-untrusted-'));
    let requests = 0;
    const remote = createServer((_request, response) => { requests++; response.end('not media'); });
    try {
      await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
      const address = remote.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener');
      const path = join(directory, 'disguised.mp4');
      await writeFile(path, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:${address.port}/secret.ts\n#EXT-X-ENDLIST\n`);
      const onError = vi.fn();
      await expect(openLocalHls(path, '127.0.0.1', new AbortController().signal, onError)).rejects.toThrow(/ffmpeg exited/);
      expect(requests).toBe(0);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>(resolve => remote.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
});
