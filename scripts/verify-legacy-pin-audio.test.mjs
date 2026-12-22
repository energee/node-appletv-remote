import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  quietSample, runAudioChecks, safeFailure, selectReceiver, VerificationFailure,
} from './raop-hardware-common.mjs';
import { runLegacyPinVerification, validateLegacyPinReceiver } from './verify-legacy-pin-audio.mjs';

function receiver(overrides = {}) {
  return {
    raopAddress: '192.0.2.10', raopPort: 5000,
    raopTxt: { cn: '0,1', et: '0', tp: 'UDP', sr: '44100', ss: '16', ch: '2', sf: '0x208', ...overrides },
  };
}

function operator({ decline, audible = 'yes' } = {}) {
  const secrets = ['192.0.2.10', '5000', '1234'];
  const output = [];
  return {
    output,
    async secret() { return secrets.shift(); },
    async ask(prompt) {
      if (prompt.startsWith('Physical receiver model')) return 'Example Receiver A1';
      if (prompt.startsWith('Receiver software')) return '1.2.3';
      if (decline && prompt.includes(decline)) return 'no';
      if (prompt.startsWith('Was the quiet')) return audible;
      return 'yes';
    },
    write(text) { output.push(text); },
  };
}

function dependencies(io, { failure, secondFailure } = {}) {
  const seed = Buffer.alloc(32, 0x57);
  const calls = [];
  let streams = 0;
  const transport = { destroy() { calls.push('destroy'); } };
  class LegacyPairSetup {
    async start() { calls.push('pair-start'); }
    async finish(pin) {
      assert.equal(pin, '1234');
      calls.push('pair-finish');
      if (failure) throw failure;
      return { clientId: 'private-client-id', seed };
    }
  }
  class RaopStream {
    async stream(source, options) {
      streams++;
      assert.deepEqual(Object.keys(options).sort(), ['legacySeed', 'signal']);
      assert.equal(options.legacySeed, seed);
      assert.ok(seed.some(byte => byte !== 0));
      calls.push(`stream-${streams}`);
      const iterator = source[Symbol.asyncIterator]();
      try {
        await iterator.next();
        if (streams === 2 && secondFailure) throw secondFailure;
        await iterator.next();
        if (streams === 2) {
          await new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          });
        } else {
          while (!(await iterator.next()).done) { /* Consume finite fixture without playback. */ }
        }
      } finally { await iterator.return(); }
    }
    setVolume() { assert.fail('Volume commands are forbidden'); }
  }
  return {
    seed, calls,
    args: {
      io,
      createPairTransport() { calls.push('transport'); return transport; },
      library: { async scan() { calls.push('scan'); return [receiver()]; }, LegacyPairSetup, RaopStream },
    },
  };
}

test('known sample is finite stereo PCM16LE, bounded low amplitude with faded ends', () => {
  const sample = quietSample();
  assert.equal(sample.length, 44100 * 3 * 4);
  let peak = 0;
  for (let offset = 0; offset < sample.length; offset += 4) {
    const left = sample.readInt16LE(offset);
    assert.equal(left, sample.readInt16LE(offset + 2));
    peak = Math.max(peak, Math.abs(left));
  }
  assert.ok(peak >= 160 && peak <= 165);
  assert.equal(sample.readInt16LE(0), 0);
  assert.equal(sample.readInt16LE(sample.length - 4), 0);
});

test('eligibility rejects modern, password, ACL, malformed and incompatible PCM advertisements', () => {
  assert.equal(validateLegacyPinReceiver(receiver()).flags, '0x208');
  assert.equal(validateLegacyPinReceiver(receiver({ sf: '0x8', flags: '0x200' })).flags, '0x208');
  for (const txt of [
    { ft: '0x0,0x40' }, { ft: '0x0,0x10000' }, { ft: '0x0,0x100' },
    { pw: 'true' }, { sf: '0x288' }, { sf: '0' }, { sf: 'bad-flags' },
    { cn: '1' }, { et: '1' }, { tp: 'TCP' }, { sr: '48000' }, { ss: '24' }, { ch: '1' },
    { act: '2' }, { acl: '1' }, { features: '0x0', ft: '0x1' }, { flags: 'bad-flags' }, { flags: '0x80' },
  ]) assert.throws(() => validateLegacyPinReceiver(receiver(txt)), VerificationFailure);
});

test('selection requires exact unique endpoint and consent before discovery', async () => {
  const io = operator({ decline: 'Discover' });
  await assert.rejects(selectReceiver(() => assert.fail('No discovery after refusal'), io, validateLegacyPinReceiver));
  await assert.rejects(selectReceiver(async () => [receiver(), receiver()], operator(), validateLegacyPinReceiver),
    error => error.stage === 'endpoint-not-unique');
  await assert.rejects(selectReceiver(async () => [{ ...receiver(), raopAddress: '192.0.2.11' }], operator(), validateLegacyPinReceiver));
});

test('PIN pairing, separate completion/cancellation, safe options and seed cleanup', async () => {
  const io = operator();
  const { args, seed, calls } = dependencies(io);
  const result = await runLegacyPinVerification(args);
  assert.equal(result.outcome, 'operator-confirmed');
  assert.deepEqual(result.checks, {
    completion: true, audibleCompletion: true, stoppedAfterCompletion: true,
    cancellation: true, audibleCancellation: true, stoppedAfterCancellation: true,
  });
  assert.ok(calls.indexOf('pair-finish') < calls.indexOf('stream-1'));
  assert.ok(calls.includes('stream-2'));
  assert.ok(seed.every(byte => byte === 0));
  const report = JSON.stringify([result, io.output]);
  for (const secret of ['1234', 'private-client-id', '192.0.2.10', seed.toString('hex')]) assert.ok(!report.includes(secret));
});

test('declining pairing has no pairing side effects', async () => {
  const { args, calls } = dependencies(operator({ decline: 'pairing is authorized' }));
  const result = await runLegacyPinVerification(args);
  assert.equal(result.stage, 'operator-declined');
  assert.deepEqual(calls, ['scan']);
});

test('each stream requires consent, with seed cleanup on either refusal', async () => {
  for (const mode of ['completion', 'cancellation']) {
    const { args, seed, calls } = dependencies(operator({ decline: `Run ${mode}:` }));
    const result = await runLegacyPinVerification(args);
    assert.equal(result.stage, 'operator-declined');
    assert.ok(seed.every(byte => byte === 0));
    assert.ok(!calls.includes(mode === 'completion' ? 'stream-1' : 'stream-2'));
  }
});

test('negative audibility stays distinct from successful protocol lifecycle', async () => {
  const { args } = dependencies(operator({ audible: 'no' }));
  const result = await runLegacyPinVerification(args);
  assert.equal(result.outcome, 'physical-checks-not-confirmed');
  assert.equal(result.checks.completion, true);
  assert.equal(result.checks.cancellation, true);
  assert.equal(result.checks.audibleCompletion, false);
  assert.equal(result.checks.audibleCancellation, false);
});

test('pair rejection records only stage/status and never retries or streams', async () => {
  const { args, calls } = dependencies(operator(), { failure: new Error('HTTP 403 from /pair-setup-pin PRIVATE') });
  const result = await runLegacyPinVerification(args);
  assert.equal(result.stage, 'pair-finish');
  assert.equal(result.status, 403);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  assert.deepEqual(calls, ['scan', 'transport', 'pair-start', 'pair-finish', 'destroy']);
});

test('cancellation setup failure is not mislabeled as successful cancellation; seed wiped', async () => {
  const { args, seed } = dependencies(operator(), { secondFailure: new Error('RAOP ANNOUNCE: 401 PRIVATE') });
  const result = await runLegacyPinVerification(args);
  assert.equal(result.outcome, 'not-verified');
  assert.equal(result.stage, 'cancellation-stream');
  assert.equal(result.status, 401);
  assert.ok(seed.every(byte => byte === 0));
});

test('caller cannot smuggle volume or arbitrary options into shared streaming', async () => {
  await assert.rejects(runAudioChecks({ createSender() { assert.fail('No sender'); }, auth: { volume: 1 }, io: operator() }),
    error => error.stage === 'unsafe-stream-options');
  assert.deepEqual(safeFailure(new Error('PIN seed raw receiver traffic')), { outcome: 'not-verified', stage: 'operation-failed' });
});

test('entry refuses arguments and noninteractive operation before importing dist', () => {
  const script = fileURLToPath(new URL('./verify-legacy-pin-audio.mjs', import.meta.url));
  for (const args of [[], ['--pin', 'PRIVATE'], ['--help']]) {
    const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(child.status, args[0] === '--help' ? 0 : 1);
    assert.ok(!`${child.stdout}${child.stderr}`.includes('PRIVATE'));
    if (!args.length) assert.equal(JSON.parse(child.stdout).stage, 'terminal-required');
  }
});
