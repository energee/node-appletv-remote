import { pathToFileURL } from 'node:url';
import {
  confirm, createTerminalIO, runAudioChecks, safeFailure, selectReceiver, VerificationFailure,
} from './raop-hardware-common.mjs';

/** Strictly PIN-only. Password mode belongs to a separate explicit scenario (#81). */
export function validateLegacyPinReceiver(device) {
  const txt = device.raopTxt;
  if (!txt) throw new VerificationFailure('legacy-capabilities');
  if (txt.ft !== undefined && txt.features !== undefined && txt.ft !== txt.features) {
    throw new VerificationFailure('ambiguous-auth-flags');
  }
  const rawFeatures = txt.ft ?? txt.features ?? '0x0';
  const parts = /^0x([\da-f]{1,8})(?:,0x([\da-f]{1,8}))?$/i.exec(rawFeatures);
  const rawFlags = [txt.sf ?? '0x0', txt.flags ?? '0x0'];
  if (!parts || rawFlags.some(value => !/^(?:0x)?[\da-f]{1,8}$/i.test(value))) {
    throw new VerificationFailure('legacy-flags');
  }
  const features = BigInt(`0x${parts[1]}`) | (BigInt(`0x${parts[2] ?? '0'}`) << 32n);
  const flags = rawFlags.reduce((combined, value) => (combined | Number.parseInt(value, 16)) >>> 0, 0);
  const modern = (1n << 38n) | (1n << 40n) | (1n << 43n) | (1n << 48n);
  if (features & modern || !(flags & 0x208) || flags & 0x80 || (txt.pw !== undefined && txt.pw !== 'false') ||
      (txt.act !== undefined && txt.act !== '0') || (txt.acl !== undefined && txt.acl !== '0')) {
    throw new VerificationFailure('not-legacy-pin-only');
  }
  for (const key of ['cn', 'et']) {
    if (!/^\d+(?:\s*,\s*\d+)*$/.test(txt[key] ?? '') || !txt[key].split(',').map(item => item.trim()).includes('0')) {
      throw new VerificationFailure('legacy-pcm-capabilities');
    }
  }
  if (!/^(?:UDP|TCP)(?:\s*,\s*(?:UDP|TCP))*$/.test(txt.tp ?? '') ||
      !txt.tp.split(',').map(item => item.trim()).includes('UDP') ||
      txt.sr !== '44100' || txt.ss !== '16' || txt.ch !== '2') {
    throw new VerificationFailure('legacy-pcm-capabilities');
  }
  return {
    cn: txt.cn, et: txt.et, tp: txt.tp, sr: txt.sr, ss: txt.ss, ch: txt.ch,
    flags: `0x${flags.toString(16)}`, features: `0x${features.toString(16)}`, pw: false,
  };
}

export async function runLegacyPinVerification({ library, createPairTransport, io }) {
  let stage = 'selection';
  let transport;
  let seed;
  let evidence;
  try {
    io.write('Legacy PIN verification only. Trusted LAN required; audio/control are unencrypted. No volume commands, storage, or retries.');
    const device = await selectReceiver(library.scan, io, validateLegacyPinReceiver);
    const capabilities = validateLegacyPinReceiver(device);
    // Constructor validation has no network side effects; reject before starting pairing.
    new library.RaopStream(device.raopAddress, device.raopPort, device.raopTxt);
    const model = await io.ask('Physical receiver model (no name, serial, address or other identifier): ');
    const software = await io.ask('Receiver software version: ');
    if (!/^[A-Za-z][A-Za-z0-9 .,_()-]{0,63}$/.test(model) || !/^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,47}$/.test(software)) {
      throw new VerificationFailure('model-software-required');
    }
    evidence = { model, software, capabilities };
    io.write(JSON.stringify({ receiver: evidence }));
    await confirm(io, 'The exact endpoint is your intended physical legacy PIN receiver, and pairing is authorized?');
    stage = 'pair-start';
    transport = createPairTransport(device.raopAddress, device.raopPort);
    const pairing = new library.LegacyPairSetup(device.raopAddress, device.raopPort, transport);
    await pairing.start();
    stage = 'pair-finish';
    let pin = await io.secret('Receiver PIN (hidden; one attempt): ');
    try {
      if (!/^\d{4}$/.test(pin)) throw new VerificationFailure('pin-format');
      ({ seed } = await pairing.finish(pin));
    } finally { pin = ''; }
    transport.destroy();
    transport = undefined;
    stage = 'audio';
    const checks = await runAudioChecks({
      createSender: () => new library.RaopStream(device.raopAddress, device.raopPort, device.raopTxt),
      auth: { legacySeed: seed },
      io,
    });
    return {
      issue: 157,
      receiver: evidence,
      pairing: 'completed',
      pairVerify: 'accepted-before-audio-source-progress',
      checks,
      outcome: Object.values(checks).every(value => value === true) ? 'operator-confirmed' : 'physical-checks-not-confirmed',
      teardown: 'library-settled-best-effort-not-a-wire-capture',
    };
  } catch (error) {
    const failure = error instanceof VerificationFailure ? error : new VerificationFailure(stage, error);
    return { issue: 157, ...(evidence ? { receiver: evidence } : {}), ...safeFailure(failure) };
  } finally {
    seed?.fill(0);
    transport?.destroy();
  }
}

async function main() {
  if (process.argv.length !== 2) {
    process.stdout.write('Usage: node scripts/verify-legacy-pin-audio.mjs\nInteractive terminal only; no receiver, PIN, seed or password arguments. Build dist first.\n');
    process.exitCode = process.argv.length === 3 && process.argv[2] === '--help' ? 0 : 1;
    return;
  }
  let io;
  try {
    io = createTerminalIO();
    const library = await import('../dist/index.js');
    const { PersistentHttp } = await import('../dist/util/http.js');
    const result = await runLegacyPinVerification({
      library,
      io,
      createPairTransport: (host, port) => new PersistentHttp(host, port, {
        'User-Agent': 'AirPlay/320.20', Connection: 'keep-alive',
        'Content-Type': 'application/x-apple-binary-plist',
      }),
    });
    io.write(JSON.stringify(result, null, 2));
    if (result.outcome !== 'operator-confirmed') process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify(safeFailure(error))}\n`);
    process.exitCode = 1;
  } finally { io?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
