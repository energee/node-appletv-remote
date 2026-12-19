/** Interactive adapter over the headless setup workflow. Never prints stored credentials. */
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { scan } from '../discovery.js';
import { planSetup, setupDevice, type SetupOptions, type SetupResult } from '../pairing-workflow.js';
import type { DeviceStorage } from '../storage.js';

export interface WizardIO {
  interactive: boolean;
  write(message: string): void;
  ask(question: string, options: { signal: AbortSignal; secret?: boolean }): Promise<string>;
}
export interface WizardOptions {
  io: WizardIO;
  storagePath: string;
  loadStore(): Promise<DeviceStorage>;
  signal: AbortSignal;
  discover?: typeof scan;
  setup?: (options: SetupOptions) => Promise<SetupResult>;
}

/** Refuse automation rather than hanging or consuming piped PINs. PIN entry is not echoed. */
export function terminalWizardIO(interrupt: () => void): WizardIO {
  return {
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    write(message) { process.stdout.write(message + '\n'); },
    async ask(question, { signal, secret }) {
      let muted = false;
      const output = new Writable({ write(chunk, _encoding, callback) { if (!muted) process.stdout.write(chunk); callback(); } });
      const readline = createInterface({ input: process.stdin, output, terminal: true });
      // Raw-mode Ctrl+C belongs to readline, not the process signal handler.
      readline.on('SIGINT', interrupt);
      readline.once('close', interrupt);
      try {
        const answer = readline.question(question, { signal });
        muted = !!secret;
        return await answer;
      } finally {
        readline.removeListener('SIGINT', interrupt);
        readline.removeListener('close', interrupt);
        readline.close(); output.end();
        if (secret) process.stdout.write('\n');
      }
    },
  };
}

/** Choose one device, approve missing services and print only stable, nonsecret outcomes. */
export async function runWizard(options: WizardOptions): Promise<SetupResult | undefined> {
  const { io, signal } = options;
  if (!io.interactive) throw new Error('atv wizard requires an interactive terminal; use the library setupDevice API for headless setup');
  signal.throwIfAborted();
  io.write('Scanning for devices...');
  const devices = await (options.discover ?? scan)({ timeout: 5000, signal });
  if (!devices.length) { io.write('No devices found.'); return undefined; }
  devices.forEach((device, index) => io.write(`${index + 1}. ${device.name} (${device.address}) [${device.model}]`));
  const choice = (await io.ask('Select device number (q to cancel): ', { signal })).trim();
  if (choice.toLowerCase() === 'q') { io.write('Setup cancelled.'); return undefined; }
  const selected = /^\d+$/.test(choice) ? devices[Number(choice) - 1] : undefined;
  if (!selected) throw new Error('Invalid device selection');
  const store = await options.loadStore();
  const plan = planSetup(selected, store);
  io.write(`Setup for ${selected.name}. Credentials will be saved to ${options.storagePath} (plaintext, not a keychain).`);
  for (const step of plan) {
    io.write(`${step.protocol}: ${step.configured ? 'configured; verify existing credentials' : 'not configured'}; pairing ${step.policy.pairing}; password ${step.policy.password}; enabled ${step.policy.enabled}`);
  }
  io.write('Receiver passwords are not pairing PINs. Existing credentials will not be replaced.');
  const setupOptions: SetupOptions = {
    device: selected, store, signal,
    async decide(step) {
      const decision = (await io.ask(`Set up ${step.protocol} (${step.policy.pairing})? [y/N/q]: `, { signal })).trim().toLowerCase();
      if (decision === 'q') return 'cancel';
      if (decision !== 'y' && decision !== 'yes') return 'skip';
      if (step.protocol === 'dmap') {
        setupOptions.localAddress = (await io.ask('Local IPv4 address of THIS computer for DMAP callbacks: ', { signal })).trim();
      }
      return 'pair';
    },
    async pin(step, request) {
      if (request.direction === 'enter-on-device') {
        io.write(`Enter PIN ${request.pin} on the selected Apple TV for ${step.protocol}; waiting for its callback.`);
        return undefined;
      }
      return (await io.ask(`Enter the PIN shown on the selected Apple TV for ${step.protocol} (not its receiver password): `, { signal, secret: true })).trim();
    },
    onProgress(step, phase) {
      if (phase === 'pairing' || phase === 'verifying' || phase === 'saving') io.write(`${step.protocol}: ${phase}...`);
    },
  };
  const result = await (options.setup ?? setupDevice)(setupOptions);
  io.write(`Setup ${result.status}:`);
  for (const service of result.services) io.write(`  ${service.protocol}: ${service.status}${service.persisted ? ' (saved)' : ''}${service.reason ? ` [${service.reason}]` : ''}`);
  if (result.status === 'partial' || result.status === 'failed' || result.status === 'cancelled') {
    io.write('Successful pairings were preserved. Run atv wizard again to verify existing setup and finish missing services.');
  }
  return result;
}
