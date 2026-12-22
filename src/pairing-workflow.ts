/** Headless setup orchestration. No discovery selection, terminal I/O or implicit persistence. */
import type { DiscoveredDeviceInfo } from './discovery.js';
import type { HAPCredentials } from './auth/types.js';
import { DeviceStorage, type Protocol } from './storage.js';
import type { ServicePolicy } from './service-policy.js';
import { PairSetup } from './auth/pair-setup.js';
import { PairVerify } from './auth/pair-verify.js';
import { CompanionPairSetup } from './companion/pair-setup.js';
import { CompanionConnection } from './companion/connection.js';
import { LegacyMRPConnection } from './mrp/legacy-connection.js';
import { DmapPairing } from './dmap/pairing.js';
import { DmapClient } from './dmap/client.js';
import { RaopStream } from './raop/stream.js';
import { LegacyPairSetup } from './auth/legacy-pair-setup.js';
import { PersistentHttp } from './util/http.js';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export type SetupCredentials = HAPCredentials | { guid: string } | { clientId: string; seed: Buffer };
export interface SetupStep { protocol: Protocol; policy: ServicePolicy; configured: boolean; }
export interface SetupPin { direction: 'enter-on-controller' | 'enter-on-device'; pin?: string; }
export interface SetupDriver {
  begin(): Promise<SetupPin>;
  finish(pin?: string): Promise<SetupCredentials>;
  /** Read-only authentication; omitted when separate verification is unsupported. */
  verify?(credentials: SetupCredentials): Promise<void>;
  close(): void | Promise<void>;
}
export type SetupStatus = 'verified' | 'paired-unverified' | 'skipped' | 'failed' | 'cancelled';
export type SetupPhase = 'pairing' | 'verifying' | 'saving' | SetupStatus;
export interface SetupServiceResult { protocol: Protocol; status: SetupStatus; persisted: boolean; reason?: string; }
export interface SetupResult { status: 'complete' | 'partial' | 'failed' | 'cancelled'; services: SetupServiceResult[]; }
export interface SetupOptions {
  /** Explicitly selected device, never the first scan result. */
  device: DiscoveredDeviceInfo;
  /** Caller must load its store first. Omit to return credentials only through onCredentials. */
  store?: DeviceStorage;
  protocols?: readonly Protocol[];
  signal?: AbortSignal;
  localAddress?: string;
  controllerName?: string;
  decide(step: SetupStep): Promise<'pair' | 'skip' | 'cancel'>;
  pin(step: SetupStep, request: SetupPin): Promise<string | undefined>;
  onProgress?(step: SetupStep, phase: SetupPhase): void;
  onCredentials?(protocol: Protocol, credentials: SetupCredentials): void;
  /** Override a transport for embedding or testing; each returned driver is always closed. */
  driver?(step: SetupStep): SetupDriver;
}

const ports: Record<Protocol, keyof DiscoveredDeviceInfo> = { airplay: 'port', companion: 'companionPort', mrp: 'mrpPort', dmap: 'dmapPort', raop: 'raopPort' };
function recordKey(device: DiscoveredDeviceInfo, store?: DeviceStorage): string {
  const keys = new Set([device.deviceId, ...(device.identifiers ?? [])].flatMap(alias => store?.get(alias)?.key ?? []));
  if (keys.size > 1) throw new Error('Selected device aliases match multiple stored identities');
  return keys.values().next().value ?? device.deviceId;
}
/** Plan only advertised endpoints; saved credentials never change advertised access policy. */
export function planSetup(device: DiscoveredDeviceInfo, store?: DeviceStorage, protocols?: readonly Protocol[]): SetupStep[] {
  const record = store?.get(recordKey(device, store));
  return (protocols ?? Object.keys(ports) as Protocol[]).filter((protocol, index, values) => values.indexOf(protocol) === index && !!device[ports[protocol]])
    .map(protocol => ({ protocol, configured: !!record?.credentials?.[protocol], policy: device.services?.[protocol] ?? {
      protocol, pairing: 'unknown', password: 'unknown', enabled: protocol === 'mrp' && device.mrpEnabled === false ? false : 'unknown',
    } }));
}

function defaultDriver(step: SetupStep, options: SetupOptions): SetupDriver {
  const { device, signal } = options;
  const protocol = step.protocol;
  if (protocol === 'dmap') {
    let pairing: DmapPairing | undefined;
    const client = new DmapClient(device);
    return {
      async begin() {
        if (!options.localAddress) throw new Error('DMAP pairing requires this controller\'s local IPv4 address');
        const pin = String(randomInt(0, 10000)).padStart(4, '0');
        pairing = new DmapPairing({ name: options.controllerName ?? 'Node ATV Remote', address: options.localAddress, pin });
        await pairing.start();
        return { direction: 'enter-on-device', pin };
      },
      async finish() {
        for (;;) {
          signal?.throwIfAborted();
          try { return { guid: pairing!.finish() }; }
          catch (error) { if (!(error instanceof Error) || error.message !== 'DMAP remote is not paired') throw error; }
          await delay(100, undefined, { signal });
        }
      },
      async verify(credentials) {
        if (!('guid' in credentials)) throw new Error('DMAP requires a pairing GUID');
        await client.connect(credentials.guid);
      },
      async close() { client.close(); await pairing?.close(); },
    };
  }
  if (protocol === 'raop') {
    // Legacy seeds are not HAP credentials; never silently run this flow on AirPlay 2.
    if (step.policy.pairing !== 'mandatory' || !device.raopTxt || !/^(?:0x)?[\da-f]+$/i.test(device.raopTxt.sf ?? device.raopTxt.flags ?? '')) {
      throw new Error('RAOP setup requires an explicitly advertised legacy PIN pairing policy; use AirPlay setup for HAP receivers');
    }
    if (new RaopStream(device.raopAddress ?? device.address, device.raopPort!, device.raopTxt).profile !== 'legacy') {
      throw new Error('AirPlay 2 RAOP uses AirPlay HAP setup, not a legacy seed');
    }
    const http = new PersistentHttp(device.raopAddress ?? device.address, device.raopPort!, {
      'User-Agent': 'AirPlay/320.20', Connection: 'keep-alive', 'Content-Type': 'application/x-apple-binary-plist',
    });
    let closed = false;
    const pairing = new LegacyPairSetup(device.raopAddress ?? device.address, device.raopPort!, {
      post(path, body) {
        if (closed) return Promise.reject(new Error('Setup cancelled'));
        return http.post(path, body);
      },
      destroy() { http.destroy(); },
    });
    return {
      async begin() { await pairing.start(); return { direction: 'enter-on-controller' }; },
      finish: pin => pairing.finish(pin!),
      close() { closed = true; http.destroy(); },
    };
  }
  if (protocol === 'companion') {
    const pairing = new CompanionPairSetup(device.companionAddress ?? device.address, device.companionPort!);
    let connection: CompanionConnection | undefined;
    return {
      async begin() { await pairing.start(); return { direction: 'enter-on-controller' }; },
      finish: pin => pairing.finish(pin!),
      async verify(credentials) { connection = new CompanionConnection(device.companionAddress ?? device.address, device.companionPort!, credentials as HAPCredentials); await connection.connect(); },
      close() { pairing.destroy(); connection?.close(); },
    };
  }
  if (protocol === 'mrp') {
    const placeholder: HAPCredentials = { clientId: '', serverId: '', clientLTSK: Buffer.alloc(0), clientLTPK: Buffer.alloc(0), serverLTPK: Buffer.alloc(0) };
    const pairingConnection = new LegacyMRPConnection(device.mrpAddress ?? device.address, device.mrpPort!, placeholder);
    let pairing: PairSetup | undefined;
    let connection: LegacyMRPConnection | undefined;
    return {
      async begin() { pairing = await pairingConnection.startPairing(); return { direction: 'enter-on-controller' }; },
      finish: pin => pairing!.finish(pin!),
      async verify(credentials) { connection = new LegacyMRPConnection(device.mrpAddress ?? device.address, device.mrpPort!, credentials as HAPCredentials); await connection.connect(); },
      close() { pairingConnection.close(); connection?.close(); },
    };
  }
  const http = new PersistentHttp(device.address, device.port);
  let closed = false;
  const transport = {
    post(path: string, body: Buffer) {
      if (closed) return Promise.reject(new Error('Setup cancelled'));
      return http.post(path, body);
    },
    destroy() { http.destroy(); },
  };
  const pairing = new PairSetup(device.address, device.port, transport);
  return {
    async begin() { await pairing.start(); return { direction: 'enter-on-controller' }; },
    finish: pin => pairing.finish(pin!),
    async verify(credentials) {
      const keys = await new PairVerify(device.address, device.port, credentials as HAPCredentials, transport).verify();
      keys.sharedSecret.fill(0); keys.inputKey.fill(0); keys.outputKey.fill(0);
    },
    close() { closed = true; http.destroy(); },
  };
}

/** Abort waits for uncooperative UI callbacks too; their late results cannot trigger writes. */
async function cancellable<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return operation();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason ?? new Error('Setup cancelled')); signal.addEventListener('abort', abort, { once: true }); });
  try { return await Promise.race([operation(), cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Sequential, per-service commits: failure never replaces an existing credential. */
export async function setupDevice(options: SetupOptions): Promise<SetupResult> {
  const { device, store, signal } = options;
  const key = recordKey(device, store);
  const steps = planSetup(device, store, options.protocols);
  const services: SetupServiceResult[] = [];
  let cancelled = signal?.aborted ?? false;
  for (const step of steps) {
    let driver: SetupDriver | undefined;
    let result: SetupServiceResult = { protocol: step.protocol, status: 'skipped', persisted: false };
    const progress = (phase: SetupPhase) => options.onProgress?.(step, phase);
    try {
      if (cancelled || signal?.aborted) { cancelled = true; result.status = 'cancelled'; }
      else if (step.policy.enabled === false) result.reason = 'advertised-unavailable';
      else if (step.configured && step.protocol === 'raop' && !options.driver) result.reason = 'configured-verification-unsupported';
      else if (step.configured) {
        driver = options.driver?.(step) ?? defaultDriver(step, options);
        progress('verifying');
        const credential = storedCredential(store!, key, step.protocol);
        if (driver.verify) { await cancellable(() => driver!.verify!(credential), signal); result.status = 'verified'; }
        else result.reason = 'configured-verification-unsupported';
      } else if (['disabled', 'unsupported'].includes(step.policy.pairing)) result.reason = 'advertised-unavailable';
      else {
        const decision = await cancellable(() => options.decide(step), signal);
        if (decision === 'cancel') { cancelled = true; result.status = 'cancelled'; }
        else if (decision === 'skip') result.reason = 'operator';
        else {
          driver = options.driver?.(step) ?? defaultDriver(step, options);
          progress('pairing');
          const request = await cancellable(() => driver!.begin(), signal);
          const pin = await cancellable(() => options.pin(step, request), signal);
          if (request.direction === 'enter-on-controller' && !/^\d{4}$/.test(pin ?? '')) throw new Error('Pairing requires a four-digit on-screen PIN');
          const credential = await cancellable(() => driver!.finish(pin), signal);
          if (driver.verify) { progress('verifying'); await cancellable(() => driver!.verify!(credential), signal); }
          signal?.throwIfAborted();
          if (store) {
            progress('saving');
            signal?.throwIfAborted();
            await persistCredential(store, key, device, step.protocol, credential);
            result.persisted = true;
          }
          options.onCredentials?.(step.protocol, credential);
          result.status = driver.verify ? 'verified' : 'paired-unverified';
        }
      }
    } catch {
      // Transport errors may contain credentials or PINs; expose a stable, secret-free reason.
      cancelled ||= signal?.aborted ?? false;
      result.status = cancelled ? 'cancelled' : 'failed';
      result.reason = cancelled ? 'cancelled' : 'pairing-or-verification-failed';
    } finally {
      if (driver) {
        try { await driver.close(); }
        catch { result.status = 'failed'; result.reason = 'cleanup-failed'; }
      }
    }
    cancelled ||= signal?.aborted ?? false;
    services.push(result);
    progress(result.status);
  }
  const successes = services.some(service => service.status === 'verified' || service.status === 'paired-unverified');
  const failures = services.some(service => service.status === 'failed');
  let status: SetupResult['status'] = 'complete';
  if (cancelled) status = 'cancelled';
  else if (failures) status = successes ? 'partial' : 'failed';
  return { status, services };
}

function storedCredential(store: DeviceStorage, key: string, protocol: Protocol): SetupCredentials {
  const credentials = store.get(key)!.credentials!;
  if (protocol === 'dmap') return credentials.dmap!;
  if (protocol === 'raop') return { clientId: credentials.raop!.clientId, seed: Buffer.from(credentials.raop!.seed, 'hex') };
  return store.hap(key, protocol)!;
}
async function persistCredential(store: DeviceStorage, key: string, device: DiscoveredDeviceInfo, protocol: Protocol, credentials: SetupCredentials): Promise<void> {
  const prior = store.get(key);
  try {
    const record = prior ?? { key, aliases: [device.deviceId, ...(device.identifiers ?? [])] };
    store.upsert({ ...record, hints: { ...record.hints, name: device.name, model: device.model, address: device.address, port: device.port,
      companionPort: device.companionPort, companionAddress: device.companionAddress, mrpPort: device.mrpPort, mrpAddress: device.mrpAddress,
      mrpEnabled: device.mrpEnabled, dmapPort: device.dmapPort, dmapAddress: device.dmapAddress, raopPort: device.raopPort, raopAddress: device.raopAddress } });
    if (protocol === 'dmap') store.upsert({ ...store.get(key)!, credentials: { dmap: credentials as { guid: string } } });
    else if (protocol === 'raop') { const legacy = credentials as { clientId: string; seed: Buffer }; store.upsert({ ...store.get(key)!, credentials: { raop: { clientId: legacy.clientId, seed: legacy.seed.toString('hex') } } }); }
    else store.setHap(key, protocol, credentials as HAPCredentials);
    await store.save();
  } catch (error) {
    // Roll back the caller's in-memory state as well as preserving the last saved document.
    store.remove(key);
    if (prior) store.upsert(prior);
    throw error;
  }
}
