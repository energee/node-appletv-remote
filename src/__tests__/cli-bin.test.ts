/** Exercise the compiled executable, including npm-style bin symlinks, without device I/O. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

let directory: string;
let executable: string;
beforeAll(() => {
  const build = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc'], { encoding: 'utf8' });
  expect(build.status, build.stderr || build.stdout).toBe(0);
  const scratch = process.env.ATV_TEST_TMPDIR ?? resolve('node_modules/.cache');
  mkdirSync(scratch, { recursive: true });
  directory = mkdtempSync(join(scratch, 'cli-bin-'));
  executable = join(directory, 'atv');
  symlinkSync(resolve('dist/cli/index.js'), executable);
}, 60000);
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

it('sorts the offline timeline stably and never renders untrusted strings', () => {
  const timestamp = '2026-02-03T12:00:00.000Z';
  const secret = '\x1b[2J<private>https://private/?token=secret';
  const event = { timestamp, version: 1, type: 'event', command: 'connection', deviceId: secret,
    data: { state: 'connected', transport: 'mrp', message: secret } };
  const input = ['x'.repeat(2 ** 20 + 1), '{', JSON.stringify({ ...event, version: 9 }),
    JSON.stringify({ ...event, timestamp: '2026-02-04T00:00:00Z', command: secret, data: { state: secret } }),
    JSON.stringify(event), JSON.stringify({ ...event, command: 'text', data: { value: secret } })].join('\n');
  const result = spawnSync(process.execPath, [executable, 'log', '-'], { input, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(`${timestamp}\tevent\tconnection\tmrp\tconnected\n` +
    `${timestamp}\tevent\ttext\t-\t-\n2026-02-04T00:00:00.000Z\tevent\tother\t-\t-\n` +
    'Skipped 3 invalid, oversized or unsupported records\n');
});

it('combines inclusive time, source, event and error filters on file captures', () => {
  const path = join(directory, 'capture.jsonl');
  const time = '2026-01-01T00:00:00Z';
  const event = { version: 1, type: 'event', timestamp: time, command: 'connection-error',
    data: { transport: 'companion', code: 'transport_error' } };
  writeFileSync(path, [event, { ...event, type: 'error' }, { ...event, command: 'connection' },
    { ...event, timestamp: '2026-01-01T00:00:01Z' }, { ...event, data: { source: 'mrp' } }]
    .map(record => JSON.stringify(record)).join('\r\n'));
  const result = spawnSync(process.execPath, [executable, 'log', path, '--errors', '--event', 'connection-error',
    '--protocol', 'companion', '--from', time, '--to', time], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe('2026-01-01T00:00:00.000Z\tevent\tconnection-error\tcompanion\ttransport_error\n');
});

it('shows only unexpected disconnects in error views and skips impossible dates', () => {
  const timestamp = '2026-03-02T00:00:00Z';
  const event = { version: 1, type: 'event', timestamp, command: 'connection-close',
    data: { transport: 'mrp', intentional: false } };
  const input = [event, { ...event, data: { ...event.data, intentional: true } },
    { ...event, timestamp: '2026-02-30T00:00:00Z' }].map(record => JSON.stringify(record)).join('\n');
  const result = spawnSync(process.execPath, [executable, 'log', '--errors', '--protocol', 'mrp'], { input, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe('2026-03-02T00:00:00.000Z\tevent\tconnection-close\tmrp\t-\n' +
    'Skipped 1 invalid, oversized or unsupported records\n');
});

it('runs help through an npm-style symlink', () => {
  const result = spawnSync(process.execPath, [executable, '--help'], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('atv seek');
});
it.each([['seek', 'invalid'], ['text', 'set'], ['command', 'constructor']])('reports invalid %s through an npm-style symlink', (...args) => {
  const result = spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/^Error:/);
  expect(result.stdout).not.toContain('Connecting');
});

it('emits a parseable JSON result through an npm-style symlink', () => {
  const result = spawnSync(process.execPath, [executable, '--json', '--help'], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toMatchObject({
    version: 1,
    type: 'result',
    command: 'help',
    data: { schemaVersion: 1 },
  });
});

it('parses global JSON before rejecting invalid arguments', () => {
  const result = spawnSync(process.execPath, [executable, '--json', 'seek', 'invalid'], { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toMatchObject({
    version: 1,
    type: 'error',
    command: 'seek',
    data: { code: 'invalid_arguments' },
  });
});

it('exits after device selection even when the caller keeps stdin open', async () => {
  const loader = join(directory, 'discovery-loader.mjs');
  writeFileSync(loader, `
    export async function load(url, context, nextLoad) {
      if (url.endsWith('/dist/discovery.js')) {
        return { format: 'module', shortCircuit: true, source:
          'export * from ' + JSON.stringify(url + '?actual') +
          '; export async function scan() { return [{ toString() { return "Fixture TV"; } }]; }' };
      }
      return nextLoad(url, context);
    }
  `);
  const child = spawn(process.execPath, ['--loader', loader, executable, 'pair'], {
    env: { ...process.env, HOME: directory }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000,
  });
  let output = '';
  let errors = '';
  let answered = false;
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdout.on('data', chunk => {
    output += chunk;
    if (!answered && output.includes('Select device number:')) {
      answered = true;
      child.stdin.write('0\n'); // Deliberately do not close the caller's input pipe.
    }
  });
  try {
    const [code] = await once(child, 'exit');
    expect(code, errors).toBe(0);
    expect(output).toContain('Invalid selection.');
  } finally {
    child.stdin.destroy();
    child.kill();
  }
}, 10000);
