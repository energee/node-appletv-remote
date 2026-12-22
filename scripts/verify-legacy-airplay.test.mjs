import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyError, validateConfig, verifyLegacyPlayback } from './verify-legacy-airplay.mjs';

const config = { authorized: true, legacy: true, finiteMedia: true, host: '192.0.2.10', port: 7000, url: 'https://media.invalid/private.mp4?token=SECRET', duration: 120, position: 30, runMs: 200, pollMs: 100 };

function fixture(overrides = {}) {
  let time = 0;
  const calls = [];
  class Session {
    constructor(...args) { calls.push(['constructor', ...args]); }
    async playUrl(...args) { calls.push(['play', ...args]); }
    async getStatus() {
      if (this.closed) throw new Error('session closed');
      return { state: 'playing', position: 31, duration: 120, rate: 1, secret: 'SECRET' };
    }
    close() { this.closed = true; calls.push(['close']); }
  }
  return { calls, dependencies: { Session, now: () => time, sleep: async ms => { time += ms; }, ...overrides } };
}

test('requires explicit authorization, literal target and bounded finite media before construction', async () => {
  const invalid = [{ authorized: false }, { legacy: false }, { finiteMedia: false }, { host: 'receiver.local' }, { port: 0 }, { duration: Infinity }, { position: 121 }, { runMs: 60001 }, { pollMs: 0 }, { password: 'SECRET' }, { url: 'https://user:pass@media.invalid/a' }, { storePath: '/private/store' }, { capabilities: { deviceid: 'SECRET' } }];
  for (const change of invalid) {
    const { calls, dependencies } = fixture();
    await assert.rejects(verifyLegacyPlayback({ ...config, ...change }, dependencies));
    assert.equal(calls.length, 0);
  }
  assert.equal(validateConfig(config).position, 30);
});

test('records sanitized status and relative-position evidence without overstating playback or reverse events', async () => {
  const { calls, dependencies } = fixture();
  const report = await verifyLegacyPlayback(config, dependencies);
  assert.deepEqual(calls.find(call => call[0] === 'play').slice(1), [config.url, 30, { duration: 120 }]);
  assert.equal(report.requested.relativeStart, 0.25);
  assert.equal(report.firstPosition.deltaFromRequestedSeconds, 1);
  assert.equal(report.firstPosition.observedRelative, 31 / 120);
  assert.equal(report.outcome, 'accepted-not-visually-confirmed');
  assert.equal(report.timeline.filter(event => event.event === 'xml-status').length, 2);
  assert.equal(report.cleanup.postCloseStatusRejected, true);
  const output = JSON.stringify(report);
  for (const secret of ['SECRET', config.host, config.url]) assert.ok(!output.includes(secret));
  assert.ok(report.missingEvidence.some(item => item.includes('reverse notices')));
});

test('uses only the selected stored legacy credentials, never mutating storage, and clears seed', async () => {
  const storageCalls = [];
  class FileStorage {
    constructor(path) { storageCalls.push(['path', path]); }
    async load() { storageCalls.push(['load']); }
    get(device) { storageCalls.push(['get', device]); return { credentials: { raop: { clientId: '0123456789abcdef', seed: 'ab'.repeat(32) }, airplay: { secret: 'HAP' } } }; }
    save() { assert.fail('Storage must never be saved'); }
    upsert() { assert.fail('Storage must never be mutated'); }
  }
  const { calls, dependencies } = fixture({ FileStorage });
  const report = await verifyLegacyPlayback({ ...config, storePath: '/private/store', device: 'selected' }, dependencies);
  assert.deepEqual(storageCalls, [['path', '/private/store'], ['load'], ['get', 'selected']]);
  const credentials = calls[0][3];
  assert.equal(credentials.clientId, '0123456789abcdef');
  assert.ok(credentials.seed.equals(Buffer.alloc(32)));
  assert.equal(report.timeline.find(event => event.event === 'play-accepted').legacyPairVerify, 'completed-before-play-by-session-contract');
  assert.ok(!JSON.stringify(report).includes(credentials.clientId));
});

test('missing legacy pairing fails before opening a receiver and does not fall back to HAP', async () => {
  class FileStorage { async load() {} get() { return { credentials: { airplay: {} } }; } }
  const { calls, dependencies } = fixture({ FileStorage });
  const report = await verifyLegacyPlayback({ ...config, storePath: '/private/store', device: 'selected' }, dependencies);
  assert.equal(report.outcome, 'failed');
  assert.equal(calls.length, 0);
  assert.ok(report.missingEvidence.some(item => item.includes('No XML')));
});

test('HTTP rejection is sanitized, closes session and cannot become a successful playback claim', async () => {
  const { dependencies } = fixture();
  class Rejected extends dependencies.Session {
    async playUrl() { throw new Error('Legacy AirPlay authentication rejected (SECRET header)'); }
  }
  const report = await verifyLegacyPlayback(config, { ...dependencies, Session: Rejected });
  assert.equal(report.outcome, 'failed');
  assert.equal(report.timeline.find(event => event.event === 'failure').category, 'http-401-authentication-rejected');
  assert.equal(report.cleanup.localCloseCalled, true);
  assert.ok(!JSON.stringify(report).includes('SECRET'));
  assert.equal(classifyError(new Error('Legacy AirPlay request failed: 403 secret')), 'http-403');
});

test('status failure after acceptance still fails and releases the session', async () => {
  const { dependencies } = fixture();
  class BadStatus extends dependencies.Session {
    async getStatus() { throw new Error('Invalid playback-info plist SECRET'); }
  }
  const report = await verifyLegacyPlayback(config, { ...dependencies, Session: BadStatus });
  assert.equal(report.outcome, 'failed');
  assert.ok(report.timeline.some(event => event.event === 'play-accepted'));
  assert.equal(report.timeline.find(event => event.event === 'failure').category, 'invalid-status-or-event-plist');
  assert.equal(report.cleanup.localCloseCalled, true);
  assert.ok(report.missingEvidence.some(item => item.includes('No XML')));
  assert.ok(!JSON.stringify(report).includes('SECRET'));
});

test('wall deadline closes an in-flight start instead of waiting for protocol timeout', async () => {
  let rejectStart;
  let closed = 0;
  class Pending {
    playUrl() { return new Promise((resolve, reject) => { rejectStart = reject; }); }
    close() { closed++; rejectStart?.(new Error('session closed')); }
    async getStatus() { throw new Error('session closed'); }
  }
  const report = await verifyLegacyPlayback({ ...config, runMs: 100 }, { Session: Pending });
  assert.equal(report.outcome, 'deadline-reached');
  assert.ok(closed >= 1);
  assert.ok(!report.timeline.some(event => event.event === 'play-accepted'));
  assert.equal(report.cleanup.postCloseStatusRejected, true);
});

test('abort closes a pending start and pre-aborted runs never open a session', async () => {
  const controller = new AbortController();
  class Pending {
    playUrl() { return new Promise((resolve, reject) => { this.reject = reject; queueMicrotask(() => controller.abort()); }); }
    close() { this.reject?.(new Error('closed')); }
    async getStatus() { throw new Error('closed'); }
  }
  const report = await verifyLegacyPlayback(config, { Session: Pending }, controller.signal);
  assert.equal(report.outcome, 'interrupted');
  assert.equal(report.cleanup.localCloseCalled, true);
  const { calls, dependencies } = fixture();
  assert.equal((await verifyLegacyPlayback(config, dependencies, controller.signal)).outcome, 'interrupted');
  assert.equal(calls.length, 0);
});
