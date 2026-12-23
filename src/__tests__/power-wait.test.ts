/** Report confirmation is independent of dispatch replies and never proves panel/CEC state. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppleTV, PowerState } from '../appletv.js';
import { AirPlayConnection } from '../connection.js';
import { CompanionConnection } from '../companion/connection.js';
import { Credentials } from '../credentials.js';
import { MessageType } from '../mrp/messages.js';

// Drive node:timers/promises with the same clock as the confirmation deadline.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  }),
}));

const credentials = new Credentials({ clientId: 'test', serverId: 'server', clientLTSK: Buffer.alloc(32), clientLTPK: Buffer.alloc(32), serverLTPK: Buffer.alloc(32) });
const device = { name: 'Synthetic', address: 'offline', port: 7000, companionPort: 1234, deviceId: 'test', model: 'test' };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function fixture(protocol: 'mrp' | 'companion') {
  const tv = new AppleTV(device);
  let connection!: AirPlayConnection | CompanionConnection;
  const prototype = protocol === 'mrp' ? AirPlayConnection.prototype : CompanionConnection.prototype;
  vi.spyOn(prototype, 'connect').mockImplementation(async function (this: AirPlayConnection | CompanionConnection) { connection = this; });
  const requests = vi.spyOn(CompanionConnection.prototype, 'sendRequest').mockImplementation(async id =>
    new Map([['_c', new Map(id === '_sessionStart' ? [['_sid', 42]] : [])]]));
  vi.spyOn(CompanionConnection.prototype, 'sendMessage').mockImplementation(() => {});
  const messages = vi.spyOn(AirPlayConnection.prototype, 'sendMRPMessage').mockResolvedValue(undefined);
  if (protocol === 'mrp') await tv.connect(credentials); else await tv.connectCompanion(credentials);
  requests.mockClear(); messages.mockClear();
  const report = (state: PowerState) => {
    if (protocol === 'mrp') connection.emit('mrp-message', {
      type: MessageType.DeviceInfo, '.deviceInfoMessage': { logicalDeviceCount: state === PowerState.On ? 1 : 0 },
    });
    else connection.emit('event', { identifier: 'SystemStatus', data: new Map([['_c', new Map(state === PowerState.Unknown ? [] : [['state', state === PowerState.On ? 3 : 1]])]]) });
  };
  const intercept = (effect: () => Promise<void>) => {
    if (protocol === 'mrp') messages.mockImplementationOnce(effect);
    else requests.mockImplementationOnce(async () => { await effect(); return new Map(); });
  };
  return { tv, connection, report, intercept, dispatch: protocol === 'mrp' ? messages : requests };
}

describe.each(['mrp', 'companion'] as const)('%s confirmed power', protocol => {
  it('retains an event before the reply but still propagates a dispatch rejection', async () => {
    const f = await fixture(protocol);
    let acknowledge!: () => void;
    f.intercept(async () => {
      f.report(PowerState.On);
      await new Promise<void>(resolve => { acknowledge = resolve; });
    });
    let complete = false;
    const waiting = f.tv.setPowerState(PowerState.On, { timeoutMs: 100 }).then(() => { complete = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(complete).toBe(false);
    expect(f.tv.powerState).toBe(PowerState.On);
    acknowledge(); await waiting;
    expect(complete).toBe(true);
    f.intercept(async () => { f.report(PowerState.On); throw new Error('denied'); });
    await expect(f.tv.setPowerState(PowerState.On, { timeoutMs: 100 })).rejects.toThrow('denied');
    await f.tv.close();
  });

  it('keeps a finite deadline even when the target report arrives but dispatch never replies', async () => {
    const f = await fixture(protocol);
    let acknowledge!: () => void;
    f.intercept(async () => {
      f.report(PowerState.On);
      await new Promise<void>(resolve => { acknowledge = resolve; });
    });
    const waiting = f.tv.setPowerState(PowerState.On, { timeoutMs: 100 });
    const rejected = expect(waiting).rejects.toThrow('Timed out');
    await vi.advanceTimersByTimeAsync(100); await rejected;
    expect(vi.getTimerCount()).toBe(0);
    acknowledge();
    await f.tv.close();
  });

  it('does not confuse acknowledgement or stale/same cached state with a fresh report', async () => {
    const f = await fixture(protocol);
    f.report(PowerState.On);
    await vi.advanceTimersByTimeAsync(50);
    const waiting = f.tv.setPowerState(PowerState.On, { timeoutMs: 100, maxAgeMs: 10 });
    const rejected = expect(waiting).rejects.toThrow('Timed out');
    await vi.advanceTimersByTimeAsync(100); await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(f.tv.powerState).toBe(PowerState.On);
    const changes = vi.fn(); f.tv.on('powerState', changes);
    const same = f.tv.setPowerState(PowerState.On, { timeoutMs: 100 });
    f.report(PowerState.On);
    await same;
    expect(changes).not.toHaveBeenCalled();
    await f.tv.close();
  });

  it('accepts explicitly fresh already-satisfied state without dispatch and rejects invalid deadlines', async () => {
    const f = await fixture(protocol);
    f.report(PowerState.On);
    await f.tv.setPowerState(PowerState.On, { timeoutMs: 100, maxAgeMs: 10 });
    expect(f.dispatch).not.toHaveBeenCalled();
    await expect(f.tv.setPowerState(PowerState.On, { timeoutMs: Infinity })).rejects.toThrow('timeoutMs');
    expect(f.dispatch).not.toHaveBeenCalled();
    await f.tv.close();
  });

  it('cleans observers on abort and disconnect and never sends an already-aborted command', async () => {
    const f = await fixture(protocol);
    const baseline = f.connection.listenerCount('close');
    const controller = new AbortController();
    const wait = f.tv.setPowerState(PowerState.On, { timeoutMs: 100, signal: controller.signal });
    controller.abort(new Error('cancelled'));
    await expect(wait).rejects.toThrow('cancelled');
    expect(f.connection.listenerCount('close')).toBe(baseline);
    f.dispatch.mockClear();
    await expect(f.tv.setPowerState(PowerState.On, { timeoutMs: 100, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(f.dispatch).not.toHaveBeenCalled();
    const lost = f.tv.setPowerState(PowerState.On, { timeoutMs: 100 });
    f.connection.emit('close');
    await expect(lost).rejects.toThrow('Connection closed');
    expect(f.connection.listenerCount('close')).toBe(baseline);
    await f.tv.close();
  });

  it('rejects old-connection cache and late reports after reconnect', async () => {
    const f = await fixture(protocol);
    f.report(PowerState.On);
    const old = f.connection;
    await f.tv.close();
    if (protocol === 'mrp') await f.tv.connect(credentials); else await f.tv.connectCompanion(credentials);
    let complete = false;
    const waiting = f.tv.setPowerState(PowerState.On, { timeoutMs: 100, maxAgeMs: 1000 }).then(() => { complete = true; });
    if (protocol === 'mrp') old.emit('mrp-message', { type: MessageType.DeviceInfo, '.deviceInfoMessage': { logicalDeviceCount: 1 } });
    else old.emit('event', { identifier: 'SystemStatus', data: new Map([['_c', new Map([['state', 3]])]]) });
    await vi.advanceTimersByTimeAsync(0);
    expect(complete).toBe(false);
    f.report(PowerState.On); await waiting;
    await f.tv.close();
  });

  it('does not restore power from an event whose raw listener closes its transport', async () => {
    const f = await fixture(protocol);
    f.tv.once(protocol === 'mrp' ? 'message' : 'companionEvent', () => f.connection.emit('close'));
    f.report(PowerState.On);
    expect(f.tv.powerState).toBe(PowerState.Unknown);
    await f.tv.close();
  });

  it('waits for reported sleep without optimistically changing power', async () => {
    const f = await fixture(protocol);
    f.report(PowerState.On);
    const waiting = f.tv.setPowerState(PowerState.Off, { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tv.powerState).toBe(PowerState.On);
    f.report(PowerState.Off);
    await vi.advanceTimersByTimeAsync(50);
    await waiting;
    expect(f.tv.powerState).toBe(PowerState.Off);
    await f.tv.close();
  });
});

describe('Companion sleep during wake', () => {
  async function waking() {
    const f = await fixture('companion');
    let state = 2;
    const sleepStates: number[] = [];
    vi.mocked(CompanionConnection.prototype.sendRequest).mockImplementation(async (id, content) => {
      if (id === '_hidC' && content.get('_hidC') === 12) sleepStates.push(state);
      return new Map([['_c', new Map([['state', state]])]]);
    });
    return { ...f, sleepStates, status: (next: number) => { state = next; } };
  }

  it('waits through stale asleep and transitional On before sending Sleep once', async () => {
    const f = await waking();
    f.status(1);
    await f.tv.wake();
    const pending = f.tv.suspend();
    await vi.advanceTimersByTimeAsync(500);
    f.status(2);
    expect(await f.tv.fetchPowerState()).toBe(PowerState.On);
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.sleepStates).toEqual([]);
    f.status(3);
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect(f.sleepStates).toEqual([3]);
    expect(f.tv.powerState).toBe(PowerState.On);
    await f.tv.close();
  });

  it('guards fresh sessions and ignores an Off report during preparation', async () => {
    const f = await waking();
    let complete = false;
    const pending = f.tv.setPowerState(PowerState.Off, { timeoutMs: 7000 }).then(() => { complete = true; });
    f.report(PowerState.Off);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.sleepStates).toEqual([]);
    f.status(3);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.sleepStates).toEqual([3]);
    expect(complete).toBe(false);
    f.report(PowerState.Off);
    await pending;
    await f.tv.close();
  });

  it('does not put the receiver to sleep after a newer wake request', async () => {
    const f = await waking();
    const pending = f.tv.suspend();
    const rejected = expect(pending).rejects.toThrow('superseded');
    await vi.advanceTimersByTimeAsync(100);
    await f.tv.wake();
    f.status(3);
    await vi.advanceTimersByTimeAsync(250);
    await rejected;
    expect(f.sleepStates).toEqual([]);
    await f.tv.close();
  });

  it('honors a new wake between the final readiness read and Sleep dispatch', async () => {
    const f = await waking();
    f.status(3);
    let wake: Promise<void> | undefined;
    vi.mocked(CompanionConnection.prototype.sendMessage).mockImplementationOnce(() => { wake = f.tv.wake(); });
    await expect(f.tv.setPowerState(PowerState.Off, { timeoutMs: 7000 })).rejects.toThrow('superseded');
    await wake;
    expect(f.sleepStates).toEqual([]);
    await f.tv.close();
  });

  it('does not start another status read when the screensaver window expires', async () => {
    const f = await waking();
    const start = performance.now();
    vi.mocked(CompanionConnection.prototype.sendRequest).mockImplementation(async (id, content, timeout) => {
      if (id === 'FetchAttentionState') {
        const remaining = 6000 - (performance.now() - start);
        expect(remaining).toBeGreaterThan(0);
        expect(timeout).toBeLessThanOrEqual(remaining);
      } else if (content.get('_hidC') === 12) {
        f.sleepStates.push(2);
      }
      return new Map([['_c', new Map([['state', 2]])]]);
    });
    const pending = f.tv.suspend();
    await vi.advanceTimersByTimeAsync(6000);
    await pending;
    expect(f.sleepStates).toEqual([2]);
    await f.tv.close();
  });

  it.each(['timeout', 'abort', 'close'] as const)('never dispatches after %s while waiting', async reason => {
    const f = await waking();
    const controller = new AbortController();
    const pending = f.tv.setPowerState(PowerState.Off, { timeoutMs: 500, signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow({ timeout: 'Timed out', abort: 'cancelled', close: 'Connection closed' }[reason]);
    await vi.advanceTimersByTimeAsync(100);
    if (reason === 'abort') controller.abort(new Error('cancelled'));
    if (reason === 'close') await f.tv.close();
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    f.status(3);
    await vi.advanceTimersByTimeAsync(7000);
    expect(f.sleepStates).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await f.tv.close();
  });
});

it('does not let a stale Companion status reply refresh a replacement connection cache', async () => {
  const f = await fixture('companion');
  let release!: (reply: Map<string, Map<string, number>>) => void;
  vi.mocked(CompanionConnection.prototype.sendRequest).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const query = f.tv.fetchPowerState();
  await f.tv.close();
  await f.tv.connectCompanion(credentials);
  release(new Map([['_c', new Map([['state', 3]])]]));
  await expect(query).rejects.toThrow('connection changed');
  expect(f.tv.powerState).toBe(PowerState.Unknown);
  await f.tv.close();
});

it('cancels one concurrent wait without removing another observer', async () => {
  const f = await fixture('companion');
  const controller = new AbortController();
  const first = f.tv.setPowerState(PowerState.On, { timeoutMs: 100, signal: controller.signal });
  const second = f.tv.setPowerState(PowerState.On, { timeoutMs: 100 });
  controller.abort(new Error('cancelled'));
  await expect(first).rejects.toThrow('cancelled');
  f.report(PowerState.On);
  await second;
  expect(vi.getTimerCount()).toBe(0);
  await f.tv.close();
});

it('ignores unknown Companion reports until the requested state is observed', async () => {
  const f = await fixture('companion');
  let complete = false;
  const waiting = f.tv.setPowerState(PowerState.On, { timeoutMs: 100 }).then(() => { complete = true; });
  f.report(PowerState.Unknown);
  await vi.advanceTimersByTimeAsync(0);
  expect(complete).toBe(false);
  f.report(PowerState.On); await waiting;
  await f.tv.close();
});
