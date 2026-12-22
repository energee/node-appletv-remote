import { afterEach, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { runWizard, terminalWizardIO, type WizardIO } from '../cli/wizard.js';
import { setupDevice, type SetupDriver } from '../pairing-workflow.js';
import { DiscoveredDevice } from '../discovery.js';
import { MemoryStorage } from '../storage.js';
afterEach(() => vi.restoreAllMocks());
const credentials = { clientId: 'secret-client', serverId: 'secret-server', clientLTSK: Buffer.alloc(32, 1), clientLTPK: Buffer.alloc(32, 2), serverLTPK: Buffer.alloc(32, 3) };
const devices = ['First', 'Second'].map((name, index) => new DiscoveredDevice({ name, address: `192.0.2.${index + 1}`, deviceId: name, port: 7000, companionPort: 49152, model: 'AppleTV6,2' }));
function ui(answers: string[]) {
  const messages: string[] = [];
  const io: WizardIO = { interactive: true, write: message => messages.push(message), ask: vi.fn(async (question, { signal }) => {
    signal.throwIfAborted(); messages.push(question);
    const answer = answers.shift(); if (answer === undefined) throw new Error('Unexpected question'); return answer;
  }) };
  return { io, messages };
}
function transport(fail = false): SetupDriver {
  return {
    async begin() { return { direction: 'enter-on-controller' }; },
    async finish() { if (fail) throw new Error('Failed PIN 1234 secret-client'); return credentials; },
    async verify() {}, close: vi.fn(),
  };
}
it('selects the requested device among multiple results, explains PIN direction and hides secrets', async () => {
  const store = new MemoryStorage(); await store.load();
  const { io, messages } = ui(['2', 'y', '1234', 'n']);
  const result = await runWizard({ io, storagePath: '/private/atv.json', signal: new AbortController().signal, loadStore: async () => store,
    discover: async () => devices, setup: options => setupDevice({ ...options, driver: () => transport() }) });
  expect(result?.services.map(service => service.status)).toEqual(['verified', 'skipped']);
  expect(store.hap('Second', 'airplay')).toEqual(credentials); expect(store.get('First')).toBeUndefined();
  expect(messages.join('\n')).toContain('/private/atv.json'); expect(messages.join('\n')).toContain('PIN shown on the selected Apple TV');
  expect(messages.join('\n')).not.toMatch(/1234|secret-client|secret-server/);
});
it('summarizes a later pairing failure and resumes without re-prompting for the saved service', async () => {
  const store = new MemoryStorage(); await store.load();
  const first = ui(['1', 'y', '1234', 'y', '1234']);
  const signal = new AbortController().signal;
  const result = await runWizard({ io: first.io, storagePath: '/private/atv.json', signal, loadStore: async () => store, discover: async () => devices,
    setup: options => setupDevice({ ...options, driver: step => transport(step.protocol === 'companion') }) });
  expect(result?.status).toBe('partial'); expect(first.messages.join('\n')).toContain('companion: failed');
  expect(first.messages.join('\n')).not.toContain('Failed PIN');
  const resumed = ui(['1', 'y', '5678']);
  const resumedResult = await runWizard({ io: resumed.io, storagePath: '/private/atv.json', signal, loadStore: async () => store, discover: async () => devices,
    setup: options => setupDevice({ ...options, driver: () => transport() }) });
  expect(resumedResult?.status).toBe('complete');
  expect(resumed.messages.join('\n')).toContain('airplay: configured'); expect(resumed.messages.join('\n')).not.toContain('Set up airplay');
  expect(store.hap('First', 'companion')).toEqual(credentials);
});
it('rejects non-TTY input before discovering or opening the store', async () => {
  const { io } = ui([]); io.interactive = false;
  const discover = vi.fn(); const loadStore = vi.fn();
  await expect(runWizard({ io, discover, loadStore, signal: new AbortController().signal, storagePath: 'private' })).rejects.toThrow('interactive terminal');
  expect(discover).not.toHaveBeenCalled(); expect(loadStore).not.toHaveBeenCalled();
});
it('keeps an interrupted PIN attempt out of storage and prints cancellation outcomes', async () => {
  const store = new MemoryStorage(); await store.load();
  const controller = new AbortController(); const { io, messages } = ui(['1', 'y']);
  const ask = io.ask;
  io.ask = async (question, options) => { if (options.secret) { controller.abort(); throw new Error('interrupted'); } return ask(question, options); };
  const driver = transport();
  const result = await runWizard({ io, storagePath: 'private', signal: controller.signal, loadStore: async () => store, discover: async () => devices,
    setup: options => setupDevice({ ...options, driver: () => driver }) });
  expect(result?.status).toBe('cancelled'); expect(store.records()).toEqual([]); expect(driver.close).toHaveBeenCalledOnce();
  expect(messages.join('\n')).toContain('Setup cancelled');
});
it.each([
  ['Ctrl+C', '\u0003'],
  ['EOF', '\u0004'],
])('cancels active setup on terminal %s and releases its driver', async (_name, key) => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  const controller = new AbortController();
  const io = terminalWizardIO(() => controller.abort());
  const store = new MemoryStorage(); await store.load();
  const driver = transport();
  let asking!: () => void;
  const ready = new Promise<void>(resolve => { asking = resolve; });
  const pending = setupDevice({
    device: devices[0], store, protocols: ['airplay'], signal: controller.signal, driver: () => driver,
    decide: async () => 'pair',
    pin() {
      const answer = io.ask('PIN: ', { signal: controller.signal, secret: true });
      asking();
      return answer;
    },
  });
  await ready;
  input.write(key);
  const result = await pending;
  expect(result.status).toBe('cancelled');
  expect(driver.close).toHaveBeenCalledOnce();
  expect(store.records()).toEqual([]);
  expect(output).not.toContain('secret-client');
  input.destroy();
});
it('hides terminal PIN keystrokes without cancelling a completed answer', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  const controller = new AbortController();
  const io = terminalWizardIO(() => controller.abort());
  const answer = io.ask('PIN: ', { signal: controller.signal, secret: true });
  input.write('1234\r');
  expect(await answer).toBe('1234');
  expect(output).not.toContain('1234');
  expect(controller.signal.aborted).toBe(false);
  input.destroy();
});
it('allows explicit quit without loading credentials or opening pairing transports', async () => {
  const { io } = ui(['q']); const loadStore = vi.fn(); const setup = vi.fn();
  await runWizard({ io, storagePath: 'private', signal: new AbortController().signal, loadStore, setup, discover: async () => devices });
  expect(loadStore).not.toHaveBeenCalled(); expect(setup).not.toHaveBeenCalled();
});
