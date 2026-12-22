/** Explicit, prevalidated sequential commands; no shell parsing, replay, or rollback. */
import { setTimeout as delay } from 'node:timers/promises';
import type { DeviceSession, SessionConnectionEvent, SessionOperation } from '../session.js';
import { commandDefinition, validateCommandSyntax } from './commands.js';

interface CommandResult { data: Record<string, unknown>; deviceId?: string }
export interface CommandPlan {
  device?: string;
  operations: readonly SessionOperation[];
  run(session: DeviceSession): Promise<CommandResult | void>;
  privateResult: boolean;
}
type Step = { command: string; args: string[] } | { command: 'delay'; milliseconds: number };
export interface ChainResult { index: number; command: string; data: Record<string, unknown> }

export class ChainFailure extends Error {
  constructor(readonly index: number, readonly results: ChainResult[], cause: unknown, readonly exitCode = 1) {
    super(`Chain failed at index ${index}`, { cause });
  }
}

/** Each step is an argv array; quoted strings and newlines are JSON values, never shell code. */
export function parseChain(value: string): Step[] {
  if (Buffer.byteLength(value) > 1024 * 1024) throw new Error('Invalid chain: maximum input is 1 MiB');
  let input: unknown;
  try { input = JSON.parse(value); } catch { throw new Error('Invalid chain JSON'); }
  if (!Array.isArray(input) || input.length < 1 || input.length > 64) throw new Error('Invalid chain: expected 1..64 argv arrays');
  let delayTotal = 0;
  return input.map((argv: unknown, index): Step => {
    try {
      if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string')) throw new Error('Invalid chain step: expected a nonempty string array');
      if (argv[0] === 'delay') {
        if (argv.length !== 2 || !/^\d+$/.test(argv[1])) throw new Error('Invalid delay: expected integer milliseconds');
        const milliseconds = Number(argv[1]);
        delayTotal += milliseconds;
        if (milliseconds > 60000 || delayTotal > 300000) throw new Error('Invalid delay: maximum 60000 ms per step and 300000 ms total');
        return { command: 'delay', milliseconds };
      }
      validateCommandSyntax(argv);
      if (!commandDefinition(argv).chain) throw new Error('Invalid chain: command is interactive, indefinite, offline, or uses a separate session');
      return { command: argv[0], args: argv };
    } catch (error) { throw new ChainFailure(index, [], error); }
  });
}

interface ChainOptions {
  signal?: AbortSignal;
  prepare(argv: string[], signal: AbortSignal): Promise<CommandPlan>;
  connect(operations: readonly SessionOperation[], signal: AbortSignal, privateResult: boolean, register: (session: DeviceSession) => void): Promise<DeviceSession>;
}

export async function runChain(steps: Step[], options: ChainOptions): Promise<{ results: ChainResult[] }> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const results: ChainResult[] = [];
  let active: DeviceSession | undefined;
  let index = 0;
  let exitCode = 1;
  // The package targets ES2022, before Promise.withResolvers is available.
  let rejectAbort!: (error: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  // Observe immediately, including an interruption between two awaited operations.
  void aborted.catch(() => {});
  const cancel = () => {
    rejectAbort(signal.reason);
    void active?.close();
  };
  const interrupt = () => { exitCode = 130; controller.abort(new Error('Command cancelled')); };
  const terminate = () => { exitCode = 143; controller.abort(new Error('Command cancelled')); };
  const connection = (event: SessionConnectionEvent) => {
    if (event.state === 'lost') controller.abort(new Error('Control transport closed'));
  };
  const register = (session: DeviceSession) => {
    active = session;
    session.on('connection', connection);
    if (signal.aborted) void session.close();
  };
  signal.addEventListener('abort', cancel, { once: true });
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    signal.throwIfAborted();
    const plans: Array<CommandPlan | undefined> = [];
    // Prepare every operation before credential loading, discovery, connection, or mutation.
    for (index = 0; index < steps.length; index++) {
      const step = steps[index];
      if ('milliseconds' in step) { plans.push(undefined); continue; }
      const plan = await options.prepare(step.args, signal);
      if (plan.device !== undefined) throw new Error('Invalid chain: device selector belongs after the chain, not inside a step');
      plans.push(plan);
    }
    index = 0;
    const operations = [...new Set(plans.flatMap(plan => plan?.operations ?? []))];
    if (!operations.length) throw new Error('Invalid chain: at least one device command is required');
    const session = await Promise.race([options.connect(operations, signal, plans.some(plan => plan?.privateResult), register), aborted]);
    for (index = 0; index < steps.length; index++) {
      signal.throwIfAborted();
      const step = steps[index];
      let data: Record<string, unknown>;
      if ('milliseconds' in step) {
        await delay(step.milliseconds, undefined, { signal });
        data = { milliseconds: step.milliseconds };
      } else {
        const result = await Promise.race([plans[index]!.run(session), aborted]);
        if (!result) throw new Error('Command produced no result');
        data = result.data;
      }
      signal.throwIfAborted();
      results.push({ index, command: step.command, data });
    }
    return { results };
  } catch (error) {
    throw new ChainFailure(index, results, signal.aborted ? signal.reason : error, exitCode);
  } finally {
    signal.removeEventListener('abort', cancel);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
    active?.removeListener('connection', connection);
    await active?.close();
  }
}
