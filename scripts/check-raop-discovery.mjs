import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

function txt(service) {
  return Object.fromEntries(Object.entries(service.txt ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
}

function mac(value) {
  const compact = value?.replaceAll(':', '').toLowerCase();
  return /^[a-f0-9]{12}$/.test(compact ?? '') ? compact : undefined;
}

function raopIdentity(service) {
  return mac(/^([a-f0-9]{12})@.+$/i.exec(service.name ?? '')?.[1]);
}

function sameEndpoint(service, device) {
  return service.port === device.raopPort && (service.addresses ?? []).includes(device.raopAddress);
}

function validAddress(address) {
  if (typeof address !== 'string') return false;
  const [ip, scope] = address.split('%');
  if (isIP(ip) === 4) return !scope && Number(ip.split('.')[0]) < 224 && !/^(0\.|127\.|169\.254\.)/.test(ip);
  return isIP(ip) === 6 && ip !== '::' && ip !== '::1' && !/^ff/i.test(ip) && (!/^fe[89ab]/i.test(ip) || !!scope);
}

function safeField(value, kind) {
  if (value === undefined) return { status: 'missing' };
  // Unknown product strings can embed a user-assigned name or serial; never echo them.
  const pattern = kind === 'model' ? /^(?:AppleTV|AudioAccessory|AirPort)\d{1,3},\d{1,3}$/ : /^\d{1,4}(?:\.\d{1,4}){1,3}$/;
  return pattern.test(value) && !isIP(value) ? { status: 'advertised', value } : { status: 'withheld' };
}

function tokenCapability(record, key, expected) {
  if (record[key] === undefined) return 'missing';
  return record[key].split(',').map(value => value.trim()).includes(expected);
}

function capabilities(record) {
  const match = /^0x([a-f0-9]{1,8})(?:,0x([a-f0-9]{1,8}))?$/i.exec(record.ft ?? record.features ?? '0x0');
  const bits = match ? BigInt(`0x${match[1]}`) | (BigInt(`0x${match[2] ?? '0'}`) << 32n) : undefined;
  const profile = bits === undefined ? 'unknown' : bits & ((1n << 38n) | (1n << 48n)) ? 'airplay2' : 'legacy';
  const statusFields = [record.sf, record.flags].filter(value => value !== undefined);
  const validFlags = statusFields.every(value => /^(?:0x)?[a-f0-9]{1,8}$/i.test(value));
  const flags = validFlags ? statusFields.reduce((value, flag) => value | parseInt(flag, 16), 0) : undefined;
  return {
    featureRecord: record.ft === undefined && record.features === undefined ? 'missing' : match ? 'valid' : 'malformed',
    featureBits: bits === undefined ? undefined : [38, 40, 43, 48].filter(bit => bits & (1n << BigInt(bit))),
    advertisedProfile: profile,
    statusRecord: !statusFields.length ? 'missing' : validFlags ? 'valid' : 'malformed',
    legacyPinRequired: profile === 'airplay2' ? 'not-applicable' : flags === undefined || profile === 'unknown' ? 'unknown' : !!(flags & 0x208),
    passwordRequired: flags === undefined ? 'unknown' : !!(flags & 0x80) || (record.pw !== undefined && record.pw !== 'false'),
    accessControlRequired: record.act === '2' || record.acl === '1',
    pcm: tokenCapability(record, 'cn', '0'), unencrypted: tokenCapability(record, 'et', '0'),
    udp: tokenCapability(record, 'tp', 'UDP'),
    pcmFormat: ['sr', 'ss', 'ch'].map((key, index) => record[key] === undefined ? 'missing' : record[key] === ['44100', '16', '2'][index]),
    metadata: ['0', '1', '2'].map(value => tokenCapability(record, 'md', value)),
  };
}

// Never include exception text: even a dependency error can contain an endpoint or TXT value.
function selection(device, RaopStream) {
  if (!device) return { status: 'missing' };
  if (!device.raopTxt || typeof device.raopTxt !== 'object') return { status: 'missing-txt' };
  try {
    const stream = new RaopStream(device.raopAddress, device.raopPort, device.raopTxt);
    return { status: 'constructor-accepted', profile: stream.profile };
  } catch {
    return { status: 'constructor-rejected' };
  }
}

/** Pure report generation; raw advertisements and identities never leave this function. */
export function discoveryReport(services, devices, RaopStream) {
  // Repeated identical replies are normal; conflicting variants remain visible.
  const unique = new Map();
  for (const service of services) {
    const record = txt(service);
    const key = JSON.stringify([service.type, service.name, service.host, service.port,
      [...(service.addresses ?? [])].sort(), Object.entries(record).sort(([a], [b]) => a.localeCompare(b))]);
    unique.set(key, { ...service, txt: record });
  }
  const records = [...unique.values()];
  const airplay = records.filter(service => service.type === 'airplay');
  const raop = records.filter(service => service.type === 'raop');
  const results = raop.map((service, index) => {
    const identity = raopIdentity(service);
    const candidates = airplay.filter(other => identity && mac(other.txt.deviceid) === identity);
    const fallback = airplay.filter(other => (service.host && service.host.toLowerCase() === other.host?.toLowerCase()) ||
      (service.addresses ?? []).some(address => other.addresses?.includes(address)));
    const matches = devices.filter(device => sameEndpoint(service, device));
    const matching = matches.length === 1 ? matches[0] : undefined;
    const joined = matching && matching.port > 0;
    const association = {
      identityCandidates: candidates.length,
      endpointOrHostCandidates: fallback.length,
      status: 'unverified',
    };
    if (candidates.length > 1 || fallback.length > 1) association.status = 'ambiguous';
    else if (candidates.length === 1 && matching) {
      const expected = candidates[0];
      association.status = joined && expected.port === matching.port &&
        expected.addresses?.includes(matching.address) && mac(matching.deviceId) === identity
        ? 'consistent-unauthenticated' : 'mismatch';
    } else if (!candidates.length && !fallback.length && matching && !joined) association.status = 'raop-only-observed';
    else if (joined) association.status = 'joined-without-unique-identity-evidence';
    const advertised = capabilities(service.txt);
    const selected = selection(matching, RaopStream);
    return {
      receiver: index + 1,
      model: safeField(service.txt.am ?? (candidates.length === 1 ? candidates[0].txt.model : undefined), 'model'),
      softwareVersion: safeField(service.txt.vs ?? (candidates.length === 1 ? candidates[0].txt.srcvers : undefined), 'version'),
      scanServiceTypes: !matching ? [] : joined ? ['_raop._tcp', '_airplay._tcp'] : ['_raop._tcp'],
      association,
      observedIdentityVariants: raop.filter(other => identity && raopIdentity(other) === identity).length,
      scanResult: matches.length === 0 ? 'missing' : matches.length === 1 ? 'unique-endpoint-match' : 'ambiguous-duplicate',
      endpoint: {
        advertisedAddressUsable: (service.addresses ?? []).some(validAddress),
        advertisedPortValid: Number.isInteger(service.port) && service.port > 0 && service.port <= 65535,
        scanAddressUsable: matching ? validAddress(matching.raopAddress) : 'unverified',
        scanTxtMatchesAdvertisement: matching ? JSON.stringify(Object.entries(txt({ txt: matching.raopTxt })).sort()) === JSON.stringify(Object.entries(service.txt).sort()) : 'unverified',
        reachability: 'not-tested',
      },
      capabilities: advertised,
      raopStream: selected,
      profileComparison: selected.status === 'constructor-accepted' && advertised.advertisedProfile !== 'unknown'
        ? selected.profile === advertised.advertisedProfile ? 'consistent' : 'mismatch' : 'unverified',
    };
  });
  return {
    schemaVersion: 1,
    scope: 'Read-only mDNS observation and RaopStream construction; no connection, pairing or playback.',
    observation: raop.length ? 'raop-observed' : 'no-raop-observed-not-proof-of-absence',
    observedServices: { raop: raop.length, airplay: airplay.length },
    unmatchedScanRaopResults: devices.filter(device => device.raopPort !== undefined && !raop.some(service => sameEndpoint(service, device))).length,
    results,
    physicalChecks: 'Operator must identify the intended model/version locally, repeat for HomePod and legacy hardware, and assess missing/duplicate/incorrect joins. No authenticated identity, reachability, sleep, authentication or audible playback claim is made.',
  };
}

async function main(args) {
  if (args.includes('--help')) {
    console.log('Usage: node scripts/check-raop-discovery.mjs [--timeout-ms 5000..60000]\nRead-only multicast discovery; outputs only sanitized JSON. Build dist first.');
    return;
  }
  const timeout = args.length === 0 ? 5000 : args.length === 2 && args[0] === '--timeout-ms' && /^\d+$/.test(args[1]) ? Number(args[1]) : NaN;
  if (!Number.isInteger(timeout) || timeout < 5000 || timeout > 60000) throw new Error('invalid-arguments');
  const [{ Bonjour }, { scan }, { RaopStream }] = await Promise.all([
    import('bonjour-service'), import('../dist/discovery.js'), import('../dist/raop/stream.js'),
  ]);
  const bonjour = new Bonjour();
  const services = [];
  const browsers = [];
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  let retries = [];
  try {
    for (const type of ['raop', 'airplay']) {
      browsers.push(bonjour.find({ type, protocol: 'tcp' }, service => services.push({ ...service, type })));
    }
    retries = [1000, 3000].map(ms => setTimeout(() => browsers.forEach(browser => browser.update()), ms));
    const devices = await scan({ timeout, signal: controller.signal });
    console.log(JSON.stringify(discoveryReport(services, devices, RaopStream), null, 2));
  } finally {
    retries.forEach(clearTimeout);
    browsers.forEach(browser => browser.stop());
    bonjour.destroy();
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    console.error('RAOP discovery check failed; no raw error details emitted. Check arguments, built dist and local mDNS access.');
    process.exitCode = 1;
  });
}
