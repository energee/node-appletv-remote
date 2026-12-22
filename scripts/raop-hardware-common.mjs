import { Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { isIPv4 } from 'node:net';

const SAMPLE_RATE = 44100;
const PACKET_BYTES = 1408;

export class VerificationFailure extends Error {
  constructor(stage, cause) {
    super('Hardware verification did not complete');
    this.stage = stage;
    const match = /^(?:HTTP (\d{3}) from \/pair-|RAOP [A-Z]+: (\d{3})(?: |$)|Legacy pair-setup failed: wrong PIN or receiver rejected the proof \(HTTP (\d{3})\))/.exec(cause instanceof Error ? cause.message : '');
    const status = match?.slice(1).find(Boolean);
    if (status) this.status = Number(status);
  }
}

/** A real terminal is mandatory: secrets must never enter shell arguments or echoed input. */
export function createTerminalIO() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new VerificationFailure('terminal-required');
  let active;
  async function question(prompt, hidden) {
    process.stdout.write(prompt);
    const output = new Writable({
      write(chunk, encoding, callback) {
        if (!hidden) process.stdout.write(chunk, encoding);
        callback();
      },
    });
    const reader = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    active = reader;
    try {
      return await new Promise((resolve, reject) => {
        let answered = false;
        reader.once('SIGINT', () => reader.close());
        reader.once('close', () => { if (!answered) reject(new VerificationFailure('operator-canceled')); });
        reader.question('', answer => { answered = true; resolve(answer); });
      });
    } finally {
      reader.close();
      output.end();
      active = undefined;
      if (hidden) process.stdout.write('\n');
    }
  }
  return {
    ask: prompt => question(prompt, false),
    secret: prompt => question(prompt, true),
    write: text => process.stdout.write(`${text}\n`),
    close() { active?.close(); },
  };
}

export async function confirm(io, prompt) {
  if (await io.ask(`${prompt} Type yes: `) !== 'yes') throw new VerificationFailure('operator-declined');
}

/** Select only the operator's exact endpoint, never the first eligible advertisement. */
export async function selectReceiver(scan, io, validate) {
  const address = await io.secret('Trusted receiver IPv4 address (hidden): ');
  const rawPort = await io.secret('Advertised RAOP port (hidden): ');
  const port = Number(rawPort);
  if (!isIPv4(address) || !/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535) {
    throw new VerificationFailure('endpoint-invalid');
  }
  await confirm(io, 'Discover on this trusted LAN and select only that exact RAOP endpoint?');
  const devices = await scan({ timeout: 5000 });
  const matches = devices.filter(device => device.raopAddress === address && device.raopPort === port);
  if (matches.length !== 1) throw new VerificationFailure('endpoint-not-unique');
  validate(matches[0]);
  return matches[0];
}

/** Three seconds, 440 Hz, -46 dBFS peak; 10 ms fades avoid boundary clicks. */
export function quietSample() {
  const frames = SAMPLE_RATE * 3;
  const sample = Buffer.alloc(frames * 4);
  const amplitude = 32767 * 10 ** (-46 / 20);
  const fade = SAMPLE_RATE / 100;
  for (let frame = 0; frame < frames; frame++) {
    const envelope = Math.min(1, frame / fade, (frames - 1 - frame) / fade);
    const value = Math.round(amplitude * envelope * Math.sin(2 * Math.PI * 440 * frame / SAMPLE_RATE));
    sample.writeInt16LE(value, frame * 4);
    sample.writeInt16LE(value, frame * 4 + 2);
  }
  return sample;
}

/** Receiver-controlled errors can contain secrets; expose no raw message or stack. */
export function safeFailure(error) {
  if (!(error instanceof VerificationFailure)) return { outcome: 'not-verified', stage: 'operation-failed' };
  return { outcome: 'not-verified', stage: error.stage, ...(error.status ? { status: error.status } : {}) };
}

/** Reusable for explicit PIN, transient, or a separately implemented password scenario. */
export async function runAudioChecks({ createSender, auth, io }) {
  if (!auth || Object.keys(auth).some(key => !['legacySeed', 'password', 'credentials'].includes(key))) {
    throw new VerificationFailure('unsafe-stream-options');
  }
  const sample = quietSample();
  const result = {};
  for (const mode of ['completion', 'cancellation']) {
    await confirm(io, `Run ${mode}: receiver manually set to a safe low level, correct output selected, everyone ready?`);
    const controller = new AbortController();
    const cancelReason = new Error('Requested verification cancellation');
    const timeoutReason = new Error('Verification deadline');
    let timer;
    let pulled = 0;
    let returned = false;
    let cancellationRequested = false;
    const source = {
      async *[Symbol.asyncIterator]() {
        try {
          for (let offset = 0; offset < sample.length; offset += PACKET_BYTES) {
            pulled++;
            // The first pull precedes TCP setup. The second follows the first UDP send.
            if (mode === 'cancellation' && pulled === 2) {
              timer = setTimeout(() => {
                cancellationRequested = true;
                controller.abort(cancelReason);
              }, 2000);
            }
            yield sample.subarray(offset, offset + PACKET_BYTES);
          }
        } finally { returned = true; }
      },
    };
    const interrupt = () => controller.abort(new VerificationFailure('operator-canceled'));
    const deadline = setTimeout(() => controller.abort(timeoutReason), 30000);
    const oldError = console.error;
    const oldWarn = console.warn;
    console.error = console.warn = () => {};
    process.once('SIGINT', interrupt);
    try {
      try {
        await createSender().stream(source, { ...auth, signal: controller.signal });
        if (mode === 'cancellation') throw new VerificationFailure('cancellation-not-rejected');
      } catch (error) {
        if (!(mode === 'cancellation' && cancellationRequested && error === cancelReason)) {
          if (controller.signal.reason instanceof VerificationFailure) throw controller.signal.reason;
          throw new VerificationFailure(`${mode}-stream`, error);
        }
      }
      // Iterator cleanup is requested during stream teardown and settles on a microtask.
      await Promise.resolve();
      if (pulled < 2 || !returned) throw new VerificationFailure(`${mode}-source-cleanup`);
      result[mode] = true;
    } finally {
      clearTimeout(timer);
      clearTimeout(deadline);
      process.removeListener('SIGINT', interrupt);
      console.error = oldError;
      console.warn = oldWarn;
      controller.abort();
    }
    result[mode === 'completion' ? 'audibleCompletion' : 'audibleCancellation'] =
      await io.ask('Was the quiet sample audibly heard on the selected physical receiver? Type yes or no: ') === 'yes';
    if (mode === 'completion') {
      result.stoppedAfterCompletion = await io.ask('Did audio end normally with no continuing tone? Type yes or no: ') === 'yes';
    } else {
      result.stoppedAfterCancellation = await io.ask('After allowing buffered audio to drain, did audio stop cleanly? Type yes or no: ') === 'yes';
    }
  }
  return result;
}
