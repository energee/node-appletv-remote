import { expect, it, vi, afterEach } from 'vitest';
import { servicePolicy } from '../service-policy.js';
import { scan } from '../discovery.js';
const callbacks = vi.hoisted(() => new Map<string, (service: object) => void>());
vi.mock('bonjour-service', () => ({ Bonjour: class {
  find({ type }: { type: string }, callback: (service: object) => void) { callbacks.set(type, callback); return { stop() {} }; }
  destroy() {}
} }));
afterEach(() => vi.useRealTimers());
it('keeps missing and malformed flags unknown rather than inferring from a port', () => {
  for (const protocol of ['airplay', 'raop', 'companion', 'mrp', 'dmap'] as const) {
    expect(servicePolicy(protocol, {})).toMatchObject({ pairing: 'unknown', password: 'unknown', enabled: 'unknown' });
  }
  for (const sf of ['', '0x8junk', '-8', '8.0']) expect(servicePolicy('airplay', { sf }).pairing).toBe('unknown');
  expect(servicePolicy('companion', { rpfl: 'oops' }).pairing).toBe('unknown');
});
it('separates access restrictions, PIN pairing and passwords', () => {
  expect(servicePolicy('airplay', { sf: '0x8' })).toMatchObject({ pairing: 'mandatory', password: 'not-required' });
  expect(servicePolicy('airplay', { sf: '0x80' })).toMatchObject({ pairing: 'not-needed', password: 'required' });
  expect(servicePolicy('airplay', { acl: '1', pw: 'true' })).toMatchObject({ pairing: 'disabled', password: 'required', enabled: 'unknown' });
  expect(servicePolicy('airplay', { act: '2', sf: '0' }).pairing).toBe('unsupported');
  expect(servicePolicy('airplay', { act: '17', sf: '0' }).pairing).toBe('unknown');
  expect(servicePolicy('airplay', { sf: 'bad!', flags: '0', pw: 'maybe' })).toMatchObject({ pairing: 'unknown', password: 'unknown' });
  expect(servicePolicy('companion', { rpfl: '0x4004' }).pairing).toBe('disabled');
  expect(servicePolicy('companion', { rpfl: '0x4000' }).pairing).toBe('mandatory');
  expect(servicePolicy('mrp', { allowpairing: 'YES' }, true).pairing).toBe('optional');
});
it.each(['airplay', 'raop'] as const)('keeps conflicting %s status aliases unknown independently', protocol => {
  expect(servicePolicy(protocol, { sf: '0', flags: '8' })).toMatchObject({ pairing: 'unknown', password: 'not-required' });
  expect(servicePolicy(protocol, { sf: '0', flags: '80' })).toMatchObject({ pairing: 'not-needed', password: 'unknown' });
  expect(servicePolicy(protocol, { sf: '80', flags: 'invalid' })).toMatchObject({ pairing: 'unknown', password: 'unknown' });
  expect(servicePolicy(protocol, { sf: '8', flags: '200' })).toMatchObject({ pairing: 'mandatory', password: 'not-required' });
  expect(servicePolicy(protocol, { sf: '0', flags: '80', pw: 'true' }).password).toBe('required');
});
it('reports independent mixed-service policies on the discovered device', async () => {
  vi.useFakeTimers();
  const pending = scan({ timeout: 10 });
  const common = { host: 'tv.local', name: 'TV', addresses: ['192.0.2.1'] };
  callbacks.get('airplay')!({ ...common, port: 7000, txt: { sf: '0x80', acl: '1' } });
  callbacks.get('companion-link')!({ ...common, port: 49152, txt: { rpfl: '0x4000' } });
  callbacks.get('mediaremotetv')!({ ...common, port: 49153, txt: { SystemBuildVersion: '19A1', AllowPairing: 'YES' } });
  await vi.advanceTimersByTimeAsync(10);
  expect((await pending)[0].services).toMatchObject({
    airplay: { pairing: 'disabled', password: 'required', enabled: 'unknown' },
    companion: { pairing: 'mandatory', password: 'unknown' },
    mrp: { pairing: 'disabled', enabled: false },
  });
});
