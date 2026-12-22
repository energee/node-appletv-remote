import assert from 'node:assert/strict';
import { test } from 'vitest';
import { discoveryReport } from './check-raop-discovery.mjs';
import { RaopStream } from '../src/raop/stream.ts';

const legacy = { cn: '0,1', et: '0', tp: 'UDP', sr: '44100', ss: '16', ch: '2', am: 'AirPort10,115', vs: '105.1' };
function receiver(record = legacy) {
  return { type: 'raop', name: 'AABBCCDDEEFF@Private Room', host: 'private.local', addresses: ['192.0.2.20'], port: 5000, txt: record };
}
function device(service, overrides = {}) {
  return { name: 'Private Room', deviceId: 'AA:BB:CC:DD:EE:FF', address: service.addresses[0], port: 0,
    raopAddress: service.addresses[0], raopPort: service.port, raopTxt: service.txt, ...overrides };
}
function report(services, devices) { return discoveryReport(services, devices, RaopStream); }
function result(service = receiver(), overrides = {}) { return report([service], [device(service, overrides)]).results[0]; }

test('RAOP-only legacy endpoint uses the real constructor without streaming', () => {
  const evidence = result();
  assert.equal(evidence.association.status, 'raop-only-observed');
  assert.equal(evidence.raopStream.profile, 'legacy');
  assert.equal(evidence.profileComparison, 'consistent');
  assert.equal(evidence.endpoint.reachability, 'not-tested');
  assert.equal(evidence.endpoint.scanTxtMatchesAdvertisement, true);
});

test('legacy PIN bits do not impose legacy pairing on modern receivers', () => {
  assert.equal(result(receiver({ ft: '0x0,0x10000', flags: '0x244' })).capabilities.legacyPinRequired, 'not-applicable');
  assert.equal(result(receiver({ ...legacy, flags: '0x208' })).capabilities.legacyPinRequired, true);
});

test('HomePod association agrees with identity, AirPlay endpoint and actual AP2 profile', () => {
  const service = receiver({ ft: '0x0,0x10000', am: 'AudioAccessory5,1', vs: '900.1' });
  const airplay = { type: 'airplay', host: service.host, addresses: service.addresses, port: 7000, txt: { deviceid: 'AA:BB:CC:DD:EE:FF' } };
  const evidence = report([service, airplay], [device(service, { port: 7000 })]).results[0];
  assert.equal(evidence.association.status, 'consistent-unauthenticated');
  assert.equal(evidence.raopStream.profile, 'airplay2');
  assert.deepEqual(evidence.capabilities.featureBits, [48]);
  assert.equal(evidence.profileComparison, 'consistent');
});

test('missing and duplicate scan results cannot become verified', () => {
  const service = receiver();
  assert.equal(report([service], []).results[0].scanResult, 'missing');
  assert.deepEqual(report([service], []).results[0].scanServiceTypes, []);
  const duplicate = report([service], [device(service), device(service)]).results[0];
  assert.equal(duplicate.scanResult, 'ambiguous-duplicate');
  assert.equal(duplicate.profileComparison, 'unverified');
  assert.equal(report([], []).observation, 'no-raop-observed-not-proof-of-absence');
  assert.equal(report([], [device(service)]).unmatchedScanRaopResults, 1);
});

test('conflicting AirPlay candidates and wrong merges are distinct from playback', () => {
  const service = receiver();
  const airplay = { type: 'airplay', name: 'Private', addresses: service.addresses, port: 7000, txt: { deviceid: 'AA:BB:CC:DD:EE:FF' } };
  assert.equal(report([service, airplay, { ...airplay, port: 7001 }], [device(service)]).results[0].association.status, 'ambiguous');
  assert.equal(report([service, airplay], [device(service, { port: 7000, deviceId: '11:22:33:44:55:66' })]).results[0].association.status, 'mismatch');
  assert.equal(report([service, airplay], [device(service)]).results[0].association.status, 'mismatch');
});

test('identical replies collapse but conflicting capabilities do not', () => {
  const service = receiver();
  const evidence = report([service, { ...service }, { ...service, txt: { ...legacy, et: '1' } }], [device(service)]);
  assert.equal(evidence.observedServices.raop, 2);
  assert.equal(evidence.results[0].observedIdentityVariants, 2);
  assert.equal(evidence.results[1].endpoint.scanTxtMatchesAdvertisement, false);
});

test('IPv6 discovery usability is separate from IPv4-only constructor acceptance', () => {
  const service = { ...receiver(), addresses: ['fe80::1234%en0'] };
  const evidence = result(service);
  assert.equal(evidence.endpoint.advertisedAddressUsable, true);
  assert.equal(evidence.raopStream.status, 'constructor-rejected');
  assert.equal(result({ ...service, addresses: ['fe80::1234'] }).endpoint.scanAddressUsable, false);
  assert.equal(result(receiver(), { raopPort: 65536 }).scanResult, 'missing');
});

test('wrong scan TXT can select a different real profile and is reported separately', () => {
  const evidence = result(receiver(), { raopTxt: { ft: '0x0,0x40' } });
  assert.equal(evidence.raopStream.profile, 'airplay2');
  assert.equal(evidence.endpoint.scanTxtMatchesAdvertisement, false);
  assert.equal(evidence.profileComparison, 'mismatch');
});

test('malformed flags, unsupported audio and missing TXT do not imply a selected profile', () => {
  for (const changes of [{ sf: 'private-secret' }, { ft: 'bad' }, { ft: '0x0,0x800' }, { et: '1' }, { acl: '1' }]) {
    assert.equal(result(receiver({ ...legacy, ...changes })).raopStream.status, 'constructor-rejected');
  }
  assert.equal(result(receiver(), { raopTxt: undefined }).raopStream.status, 'missing-txt');
  assert.equal(result(receiver({ ...legacy, sf: 'bad secret' })).capabilities.statusRecord, 'malformed');
});

test('outputs withhold identifiers, addresses, arbitrary TXT and unsafe model/version strings', () => {
  const service = receiver({ ...legacy, am: 'PrivateOwner', vs: 'PrivateSoftware', secret: 'super-secret', ft: 'PrivateFeature' });
  const output = JSON.stringify(report([service], [device(service)]));
  for (const secret of ['PrivateOwner', 'PrivateSoftware', 'super-secret', 'PrivateFeature', 'Private Room', 'private.local', '192.0.2.20', 'AABBCCDDEEFF', 'AA:BB:CC:DD:EE:FF']) {
    assert.equal(output.includes(secret), false, secret);
  }
  assert.deepEqual(result(service).model, { status: 'withheld' });
  assert.deepEqual(result(receiver({ cn: '0' })).softwareVersion, { status: 'missing' });
});

test('dotted numeric version fields cannot disclose an IP address', () => {
  const service = receiver({ ...legacy, vs: '192.0.2.20' });
  const evidence = report([service], [device(service)]);
  assert.deepEqual(evidence.results[0].softwareVersion, { status: 'withheld' });
  assert.equal(JSON.stringify(evidence).includes('192.0.2.20'), false);

  const airplay = {
    type: 'airplay', name: 'Private Room', port: 7000,
    addresses: service.addresses, txt: { deviceid: 'AA:BB:CC:DD:EE:FF', srcvers: '10.0.0.1' },
  };
  delete service.txt.vs;
  const fallback = report([service, airplay], [device(service)]);
  assert.deepEqual(fallback.results[0].softwareVersion, { status: 'withheld' });
  assert.equal(JSON.stringify(fallback).includes('10.0.0.1'), false);
});
