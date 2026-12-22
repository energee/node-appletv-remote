import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { scan, type DiscoveredDeviceInfo } from '../discovery.js';
import { FileStorage, type DeviceRecord, type Protocol } from '../storage.js';
import { DeviceSession, isSessionEndpointEligible, supportsSessionOperation, type ControlProtocol, type SessionConnectionEvent, type SessionCredentials, type SessionOperation } from '../session.js';
import type { FeatureAvailability } from '../appletv.js';
import { deviceInfoData, selectInfoDevice, type DeviceInfoData } from './info.js';

const CONTROL_PROTOCOLS: readonly ControlProtocol[] = ['airplay', 'mrp', 'companion', 'dmap'];
const PROTOCOLS: readonly Protocol[] = [...CONTROL_PROTOCOLS, 'raop'];
const packageMetadata: { version: string } = createRequire(import.meta.url)('../../package.json');
const libraryVersion = packageMetadata.version;
interface FeatureSnapshotSession {
  featureSnapshot?: () => Readonly<Partial<Record<SessionOperation, { availability: FeatureAvailability; provider?: ControlProtocol }>>>;
}
interface Finding { code: string; message: string; protocol?: Protocol }
interface Hypothesis extends Finding { nextStep: string }
interface DiagnosticService {
  protocol: Protocol;
  advertised: boolean;
  configuredEndpoint: boolean;
  enabled: boolean | 'unknown';
  pairing: DeviceInfoData['services'][number]['pairing'];
  password: DeviceInfoData['services'][number]['password'];
  credentials: 'configured' | 'missing' | 'unknown';
  check: 'not-requested' | 'pending' | 'cancelled' | 'ineligible' | 'missing-credentials' | 'not-supported' | 'ready' | 'failed' | 'lost';
}
export interface DiagnosticReport {
  schemaVersion: 1;
  redacted: true;
  runtime: { node: string; platform: string; arch: string; library: string };
  consent: { connectionChecks: boolean };
  discovery: { state: 'observed' | 'failed'; devicesObserved: number; selected: boolean };
  storage: 'loaded' | 'unavailable';
  decoder: { ffmpeg: 'available' | 'missing' | 'unavailable' };
  services: DiagnosticService[];
  operation: { name: SessionOperation | null; candidates: ControlProtocol[]; selectedProvider: ControlProtocol | null; availability: FeatureAvailability; selectionEvidence: 'unobserved' | 'feature-snapshot' };
  observations: Finding[];
  hypotheses: Hypothesis[];
}
export interface DiagnosticOptions {
  selector?: string;
  connect: boolean;
  operation?: SessionOperation;
  storageFile: string;
  signal?: AbortSignal;
  register?: (session: DeviceSession) => void;
}
/** Validate before I/O, and never put user-supplied strings into diagnostic error output. */
export function diagnosticArguments(args: readonly string[]): Pick<DiagnosticOptions, 'selector' | 'connect' | 'operation'> {
  let selector: string | undefined;
  let connect = false;
  let operation: SessionOperation | undefined;
  const usage = 'Usage: atv diagnostics [device] [--connect] [--operation <operation>]';
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--connect' && !connect) connect = true;
    else if (argument === '--operation' && operation === undefined) {
      const value = args[++index] as SessionOperation | undefined;
      if (!value || !CONTROL_PROTOCOLS.some(protocol => supportsSessionOperation(protocol, value))) throw new Error(usage);
      operation = value;
    } else if (!argument.startsWith('--') && argument.trim() && selector === undefined) selector = argument;
    else throw new Error(usage);
  }
  return { selector, connect, operation };
}

/** Classify observations without ever copying exception text, stacks, URLs or identifiers. */
function connectionFailure(error: unknown, protocol?: Protocol): Finding {
  const value = error instanceof Error ? error : undefined;
  const code = value && 'code' in value ? value.code : undefined;
  if (code === 'ETIMEDOUT' || /timed? ?out|timeout/i.test(value?.message ?? '')) {
    return { code: 'connection_timeout', message: 'The connection check timed out.', protocol };
  }
  if (/authentication|pair.?verify|signature|credential|expired|unauthorized|forbidden|\b40[13]\b/i.test(value?.message ?? '')) {
    return { code: 'authentication_failed', message: 'Authentication or receiver identity verification failed.', protocol };
  }
  if (code === 'ECONNREFUSED') return { code: 'connection_refused', message: 'The endpoint refused the connection.', protocol };
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { code: 'network_unreachable', message: 'The network endpoint was unreachable.', protocol };
  return { code: 'connection_failed', message: 'The connection check failed; private error details were omitted.', protocol };
}

/** Read-only local checks plus optional authenticated handshakes. No operation is dispatched. */
export async function diagnose(options: DiagnosticOptions): Promise<DiagnosticReport> {
  const decoder = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 1000 });
  let decoderAvailability: DiagnosticReport['decoder']['ffmpeg'] = 'unavailable';
  if (decoder.status === 0) decoderAvailability = 'available';
  else if (decoder.error && 'code' in decoder.error && decoder.error.code === 'ENOENT') decoderAvailability = 'missing';
  const report: DiagnosticReport = {
    schemaVersion: 1, redacted: true,
    runtime: { node: process.versions.node, platform: process.platform, arch: process.arch, library: libraryVersion },
    consent: { connectionChecks: options.connect },
    discovery: { state: 'observed', devicesObserved: 0, selected: false }, storage: 'loaded',
    decoder: { ffmpeg: decoderAvailability },
    services: [], operation: { name: options.operation ?? null, candidates: [], selectedProvider: null, availability: 'unknown', selectionEvidence: 'unobserved' },
    observations: [], hypotheses: [],
  };
  if (report.decoder.ffmpeg !== 'available') {
    report.observations.push({ code: 'decoder_unavailable', message: 'The optional ffmpeg decoder is not available.' });
    report.hypotheses.push({ code: 'decoder_required', message: 'Encoded audio input may require ffmpeg; compatible PCM/WAV does not.', nextStep: 'Install ffmpeg on PATH if encoded input is needed.' });
  }
  let device: DiscoveredDeviceInfo | undefined;
  try {
    const devices = await scan({ timeout: 5000, signal: options.signal });
    report.discovery.devicesObserved = devices.length;
    try {
      device = selectInfoDevice(devices, options.selector);
      report.discovery.selected = true;
    } catch (error) {
      const ambiguous = error instanceof Error && /ambiguous/.test(error.message);
      report.observations.push({ code: ambiguous ? 'ambiguous_selector' : 'device_not_observed', message: ambiguous ? 'More than one device matches the selection.' : 'No matching device was observed during discovery.' });
      report.hypotheses.push({ code: 'discovery_selection', message: ambiguous ? 'The selector may not uniquely identify one receiver.' : 'Missing discovery does not prove the receiver is absent or asleep.', nextStep: ambiguous ? 'Use an exact identifier from a private atv scan.' : 'Check the network interface, multicast permissions, firewall and client isolation; try atv scan --host with a known IP.' });
    }
  } catch {
    report.discovery.state = 'failed';
    report.observations.push({ code: 'discovery_failed', message: 'Discovery failed; private error details were omitted.' });
    report.hypotheses.push({ code: 'discovery_network', message: 'Local network permissions or interface configuration may prevent discovery.', nextStep: 'Check network access, then retry discovery on the receiver network.' });
  }
  const store = new FileStorage(options.storageFile);
  let record: DeviceRecord | undefined;
  try {
    await store.load();
    const aliases = device ? [device.deviceId, ...(device.identifiers ?? [])].map(value => value.toLowerCase()) : [];
    const needle = options.selector?.toLowerCase();
    const records = store.records().filter(candidate => device
      ? [candidate.key, ...candidate.aliases].some(alias => aliases.includes(alias.toLowerCase()))
      : needle !== undefined && [candidate.key, ...candidate.aliases].some(alias => alias.toLowerCase() === needle));
    if (records.length === 1) record = records[0];
    if (records.length > 1) report.observations.push({ code: 'ambiguous_credentials', message: 'Discovery aliases match more than one credential record; no credentials were selected.' });
  } catch {
    report.storage = 'unavailable';
    report.observations.push({ code: 'storage_unavailable', message: 'Credential storage could not be loaded; private error details were omitted.' });
    report.hypotheses.push({ code: 'storage_access', message: 'Storage permissions or document validation may have failed.', nextStep: 'Inspect the local versioned credential file privately; diagnostics never rewrites or imports it.' });
  }
  const advertised = device ? deviceInfoData(device).services : [];
  const configured = device ? { ...device } : undefined;
  if (configured && record) {
    const airplay = record.settings?.airplay?.endpoint;
    const mrp = record.settings?.mrp?.endpoint;
    const companion = record.settings?.companion?.endpoint;
    const dmap = record.settings?.dmap?.endpoint;
    const address = configured.address;
    configured.address = airplay?.address ?? address;
    configured.port = airplay?.port ?? configured.port;
    configured.mrpAddress = mrp?.mrpAddress ?? mrp?.address ?? configured.mrpAddress ?? address;
    configured.mrpPort = mrp?.mrpPort ?? mrp?.port ?? configured.mrpPort;
    configured.companionAddress = companion?.companionAddress ?? companion?.address ?? configured.companionAddress ?? address;
    configured.companionPort = companion?.companionPort ?? companion?.port ?? configured.companionPort;
    configured.dmapAddress = dmap?.dmapAddress ?? dmap?.address ?? configured.dmapAddress ?? address;
    configured.dmapPort = dmap?.dmapPort ?? dmap?.port ?? configured.dmapPort;
  }
  const credentials: SessionCredentials = record ? {
    airplay: store.hap(record.key, 'airplay'), mrp: store.hap(record.key, 'mrp'),
    companion: store.hap(record.key, 'companion'), dmap: record.credentials?.dmap?.guid,
  } : {};
  const transports: Partial<Record<ControlProtocol, { required: false }>> = {};
  for (const protocol of PROTOCOLS) {
    const evidence = advertised.find(service => service.protocol === protocol);
    let present: DiagnosticService['credentials'] = 'missing';
    if (report.storage === 'unavailable') present = 'unknown';
    else if (record?.credentials?.[protocol]) present = 'configured';
    const control = protocol !== 'raop';
    const eligible = control && configured !== undefined && isSessionEndpointEligible(configured, protocol);
    const service: DiagnosticService = { protocol, advertised: evidence !== undefined,
      configuredEndpoint: !!record?.settings?.[protocol]?.endpoint,
      enabled: evidence?.enabled ?? 'unknown', pairing: evidence?.pairing ?? 'unknown', password: evidence?.password ?? 'unknown', credentials: present,
      check: 'not-requested' };
    if (options.connect) {
      if (!control) service.check = 'not-supported';
      else if (!eligible) service.check = 'ineligible';
      else if (present !== 'configured') service.check = 'missing-credentials';
      else {
        service.check = 'pending';
        transports[protocol] = { required: false };
      }
    }
    if (eligible && present === 'configured' && (!options.operation || supportsSessionOperation(protocol, options.operation))) report.operation.candidates.push(protocol);
    report.services.push(service);
  }
  if (!advertised.length) report.observations.push({ code: 'no_services', message: 'No services were observed for a selected receiver; no connection can be checked without an endpoint.' });
  if (!record && device && report.storage !== 'unavailable') {
    report.observations.push({ code: 'credentials_missing', message: 'No credential record matches the selected discovery identity.' });
    report.hypotheses.push({ code: 'credentials_configuration', message: 'Credentials may not be configured in the versioned store for this identity.', nextStep: 'Check the selected receiver and existing credential configuration; use explicit pairing only if needed.' });
  }
  if (options.operation && !report.operation.candidates.length) {
    report.operation.availability = 'unavailable';
    report.observations.push({ code: 'no_operation_provider', message: 'No eligible configured provider implements the requested operation.' });
    report.hypotheses.push({ code: 'operation_configuration', message: 'The operation may require another advertised protocol or its own credentials.', nextStep: 'Review the service and credential evidence; do not treat an absent provider as a device capability rejection.' });
  }
  if (!options.connect || !configured || !Object.keys(transports).length) return report;
  if (options.signal?.aborted) {
    for (const service of report.services) if (service.check === 'pending') service.check = 'cancelled';
    return report;
  }
  const session = new DeviceSession(configured, { credentials, transports, logProgress: false, settleMs: 0 });
  options.register?.(session);
  session.on('connection', (event: SessionConnectionEvent) => {
    const service = report.services.find(entry => entry.protocol === event.protocol)!;
    if (event.state === 'ready') service.check = 'ready';
    else if (event.state === 'failed' || event.state === 'lost') {
      service.check = event.state;
      report.observations.push(connectionFailure(event.error, event.protocol));
    }
  });
  const abort = () => { void session.close(); };
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    report.observations.push({ code: 'connection_timeout', message: 'Connection checks exceeded the ten-second limit.' });
    abort();
  }, 10000);
  try {
    options.signal?.throwIfAborted();
    await session.connect();
    if (options.operation) {
      report.operation.availability = session.featureAvailability(options.operation);
      // Newer feature implementations expose selected-provider evidence without probing a command.
      const compatibleSession: DeviceSession & FeatureSnapshotSession = session;
      const snapshot = compatibleSession.featureSnapshot?.();
      const feature = snapshot?.[options.operation];
      if (feature) {
        report.operation.selectedProvider = feature.provider ?? null;
        report.operation.availability = feature.availability;
        report.operation.selectionEvidence = 'feature-snapshot';
      }
    }
  } catch (error) {
    if (options.operation) report.operation.availability = 'unavailable';
    if (!report.services.some(service => service.check === 'failed' || service.check === 'lost')) report.observations.push(connectionFailure(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    await session.close();
    for (const service of report.services) {
      if (service.check === 'pending') service.check = options.signal?.aborted ? 'cancelled' : 'failed';
    }
  }
  if (report.observations.some(finding => finding.code === 'authentication_failed')) {
    report.hypotheses.push({ code: 'credential_validity', message: 'Stored credentials may be expired, revoked, or associated with another receiver; expiry cannot be proven by this check.', nextStep: 'Verify the receiver identity and its pairing settings; explicitly pair again only after reviewing existing configuration.' });
  }
  if (report.observations.some(finding => ['connection_refused', 'network_unreachable', 'connection_timeout', 'connection_failed'].includes(finding.code))) {
    report.hypotheses.push({ code: 'endpoint_reachability', message: 'A stale endpoint, network isolation, service policy or receiver state may prevent connection.', nextStep: 'Refresh discovery and inspect local routing/firewall settings; do not infer power state from this failure.' });
  }
  return report;
}

export function formatDiagnostics(report: DiagnosticReport): string {
  const lines = [`Diagnostics (redacted, schema ${report.schemaVersion})`,
    `Runtime: node ${report.runtime.node}; ${report.runtime.platform}/${report.runtime.arch}; library ${report.runtime.library}`,
    `Discovery: ${report.discovery.state}; ${report.discovery.devicesObserved} device(s); selected=${report.discovery.selected}`,
    `Credential storage: ${report.storage}; optional ffmpeg: ${report.decoder.ffmpeg}`,
    `Connection checks: ${report.consent.connectionChecks ? 'explicitly authorized' : 'not requested'}`,
    'Service evidence:'];
  for (const service of report.services) lines.push(`  ${service.protocol}: advertised=${service.advertised}; configuredEndpoint=${service.configuredEndpoint}; enabled=${service.enabled}; pairing=${service.pairing}; password=${service.password}; credentials=${service.credentials}; check=${service.check}`);
  if (report.operation.name) lines.push(`Operation ${report.operation.name}: candidates=${report.operation.candidates.join(', ') || 'none'}; selected=${report.operation.selectedProvider ?? 'unobserved'}; availability=${report.operation.availability}`);
  lines.push('Observed findings:');
  for (const finding of report.observations) lines.push(`  ${finding.protocol ? `${finding.protocol}: ` : ''}${finding.code}: ${finding.message}`);
  if (!report.observations.length) lines.push('  none');
  lines.push('Hypotheses and next steps (not established facts):');
  for (const hypothesis of report.hypotheses) lines.push(`  ${hypothesis.message} Next: ${hypothesis.nextStep}`);
  if (!report.hypotheses.length) lines.push('  none');
  lines.push('No pairing, control operation, raw capture or upload was performed. Addresses, identifiers, tokens, URLs and content are omitted.');
  return lines.join('\n');
}
