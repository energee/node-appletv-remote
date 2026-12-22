import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { parseSoftwareVersion, validateHomePod, verifyHomePod } from './verify-homepod-transient.mjs';

function receiver(overrides = {}) {
  return {
    model: 'AudioAccessory5,1', raopAddress: '192.0.2.8', raopPort: 7000,
    raopTxt: { ft: '0x0,0x10000' }, ...overrides,
  };
}

function terminal(answers) {
  return {
    ask: async () => {
      assert.ok(answers.length, 'Unexpected prompt');
      return answers.shift();
    },
    write() {},
  };
}

test('offline help succeeds while noninteractive playback and argument-based authorization fail', () => {
  const script = fileURLToPath(new URL('./verify-homepod-transient.mjs', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const help = invoke('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);
  const unattended = invoke();
  assert.equal(unattended.status, 1);
  assert.equal(unattended.stdout, '');
  const bypass = invoke('--yes');
  assert.equal(bypass.status, 1);
  assert.equal(bypass.stdout, '');
});

test('accepts eligible HomePod feature combinations and RAOP-only model hints', () => {
  validateHomePod(receiver());
  validateHomePod(receiver({ raopTxt: { features: '0x0,0x840' } }));
  validateHomePod(receiver({ model: 'Unknown', raopTxt: { am: 'AudioAccessory1,2', ft: '0x0,0x10000' } }));
});

test('rejects generic/Apple TV, legacy, ineligible, malformed, password and ACL advertisements', () => {
  for (const model of ['AppleTV14,1', 'Unknown', 'Speaker', 'HomePod\nforged']) {
    assert.throws(() => validateHomePod(receiver({ model })));
  }
  for (const raopTxt of [
    {}, { ft: '0x0,0x40' }, { ft: '0x0,0x800' }, { ft: '0x0,0x100000000' },
    { ft: '0x0,0x10000', pw: 'true' }, { ft: '0x0,0x10000', pw: '' },
    { ft: '0x0,0x10000', sf: '0x80' }, { ft: '0x0,0x10000', flags: '80' },
    { ft: '0x0,0x10000', sf: 'garbage' }, { ft: '0x0,0x10000', act: '2' },
    { ft: '0x0,0x10000', acl: '1' },
  ]) assert.throws(() => validateHomePod(receiver({ raopTxt })));
});

test('hardware report only accepts a version/build, not arbitrary pasted receiver output', () => {
  assert.equal(parseSoftwareVersion(' 26.2 (23K55) '), '26.2 (23K55)');
  assert.equal(parseSoftwareVersion('18.3.1'), '18.3.1');
  for (const value of ['192.168.1.1', 'serial=abcdef', '26.2\nSECRET', '26.2 (192.0.2.1)', '']) {
    assert.throws(() => parseSoftwareVersion(value));
  }
});

test('requires physical model, software and safe-volume confirmation before any sender', async () => {
  for (const answers of [[], ['Apple TV'], ['HomePod', 'secret'], ['HomePod', '26.2', 'no']]) {
    let checks = 0;
    await assert.rejects(verifyHomePod({
      scan: () => assert.fail('Discovery is owned by selector'),
      RaopStream: class { constructor() { assert.fail('Must not construct sender'); } },
      select: async () => receiver(), io: terminal([...answers]),
      checks: async () => { checks++; },
    }));
    assert.equal(checks, 0);
  }
});

test('revalidates selected receiver before physical prompts or playback', async () => {
  await assert.rejects(verifyHomePod({
    select: async () => receiver({ model: 'AppleTV14,1' }), io: terminal([]),
    checks: async () => assert.fail('Ineligible receiver must not play'),
  }), /HomePod/);
});

test('uses fresh transient-only senders and separates sanitized outcomes from manual evidence', async () => {
  const senders = [];
  const device = receiver({ name: 'private-name', deviceId: 'private-id' });
  class Sender {
    constructor(...args) { this.args = args; senders.push(this); }
  }
  const report = await verifyHomePod({
    scan: () => assert.fail('No real discovery'), RaopStream: Sender,
    io: terminal(['HomePod mini', '26.2', 'SAFE', 'yes', 'unknown']),
    select: async (_scan, _io, validate) => { validate(device); return device; },
    checks: async ({ createSender, auth }) => {
      assert.deepEqual(auth, {});
      assert.notEqual(createSender(), createSender());
      return {
        completion: true, cancellation: true,
        audibleCompletion: true, audibleCancellation: false,
        stoppedAfterCompletion: true, stoppedAfterCancellation: true,
        receiverError: 'private receiver text',
      };
    },
  });
  assert.deepEqual(senders[0].args, [device.raopAddress, device.raopPort, device.raopTxt]);
  assert.equal(report.authentication, 'transient-without-credentials');
  assert.equal(report.automated.volumeWrites, 'not-requested');
  assert.equal(report.manual.noNewPairingObserved, 'unknown');
  assert.equal(report.manual.audibleCompletion, true);
  assert.equal(report.outcome, 'physical-checks-not-confirmed');
  assert.equal(report.manual.cleanRemoteTeardown, 'not-proven-by-stream-settlement');
  const output = JSON.stringify(report);
  for (const privateValue of ['private-name', 'private-id', 'private receiver text', device.raopAddress]) {
    assert.ok(!output.includes(privateValue));
  }
});

test('hardware confirmation requires every stream and physical observation to pass', async () => {
  const passing = {
    completion: true, cancellation: true, audibleCompletion: true, audibleCancellation: true,
    stoppedAfterCompletion: true, stoppedAfterCancellation: true,
  };
  for (const failed of [undefined, ...Object.keys(passing), 'receiverAvailableAfterRuns', 'noNewPairingObserved']) {
    const outcomes = { ...passing };
    if (failed in outcomes) outcomes[failed] = false;
    const report = await verifyHomePod({
      select: async () => receiver(),
      io: terminal(['HomePod', '26.2', 'SAFE',
        failed === 'receiverAvailableAfterRuns' ? 'no' : 'yes',
        failed === 'noNewPairingObserved' ? 'unknown' : 'yes']),
      checks: async () => outcomes,
    });
    assert.equal(report.outcome, failed ? 'physical-checks-not-confirmed' : 'operator-confirmed', failed);
  }
});

test('does not turn stream failures into hardware success or ask for evidence after failure', async () => {
  const failure = new Error('private receiver error');
  await assert.rejects(verifyHomePod({
    select: async () => receiver(), io: terminal(['HomePod', '26.2', 'SAFE']),
    checks: async () => { throw failure; },
  }), error => error === failure);
});
