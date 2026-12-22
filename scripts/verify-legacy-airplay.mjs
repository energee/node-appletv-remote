import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

const HELP = `Usage: node scripts/verify-legacy-airplay.mjs --config /private/run.json
Runs actual legacy URL playback ONLY on the explicitly authorized receiver.
Requires built dist. Reads optional existing FileStorage credentials without saving.
Never pairs, discovers devices, retries, sends /stop, or prints raw errors/URLs.
See docs/audio-and-playback.md for config and remaining physical checks.`;

export function validateConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid config');
  const allowed = ['authorized', 'legacy', 'host', 'port', 'url', 'finiteMedia', 'duration', 'position', 'runMs', 'pollMs', 'storePath', 'device', 'model', 'os', 'mediaFormat', 'capabilities'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unknown config field');
  if (value.authorized !== true || value.legacy !== true || value.finiteMedia !== true) throw new Error('Explicit authorization, legacy selection and finite media required');
  if (!isIP(value.host ?? '') || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new Error('Explicit IP and port required');
  let url;
  try { url = new URL(value.url); } catch { throw new Error('HTTP(S) media URL required'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\r\n\0]/.test(value.url)) throw new Error('HTTP(S) URL without credentials required');
  const config = { position: 0, runMs: 20000, pollMs: 1000, ...value };
  if (!Number.isFinite(config.duration) || config.duration <= 0 || !Number.isFinite(config.position) || config.position < 0 || config.position > config.duration) throw new Error('Known duration and valid start position required');
  if (!Number.isInteger(config.runMs) || config.runMs < 100 || config.runMs > 60000 || !Number.isInteger(config.pollMs) || config.pollMs < 100 || config.pollMs > config.runMs) throw new Error('Run must be 100..60000ms; poll must be 100ms..runMs');
  if ((config.storePath === undefined) !== (config.device === undefined) || (config.storePath !== undefined && (typeof config.storePath !== 'string' || !config.storePath || typeof config.device !== 'string' || !config.device))) throw new Error('storePath and device must be supplied together');
  for (const key of ['model', 'os', 'mediaFormat']) {
    if (config[key] !== undefined && (typeof config[key] !== 'string' || !/^[a-z\d .,_()+/-]{1,80}$/i.test(config[key]))) throw new Error('Invalid operator evidence label');
  }
  if (config.capabilities !== undefined && (!config.capabilities || typeof config.capabilities !== 'object' || Array.isArray(config.capabilities) || Object.entries(config.capabilities).some(([key, value]) => !['features', 'ft', 'flags', 'sf', 'vv', 'srcvers'].includes(key) || typeof value !== 'string' || !/^[a-f\dx., -]{1,80}$/i.test(value)))) throw new Error('Only numeric capability fields may be recorded');
  return config;
}

export function classifyError(error) {
  const message = String(error?.message ?? '');
  if (/authentication rejected/.test(message)) return 'http-401-authentication-rejected';
  const status = /request failed: (\d{3})\b/.exec(message);
  if (status) return `http-${status[1]}`;
  if (/timeout/i.test(message)) return 'request-timeout';
  if (/plist/.test(message)) return 'invalid-status-or-event-plist';
  if (/closed/.test(message)) return 'session-closed';
  return 'operation-failed-details-withheld';
}

export async function loadLegacyCredentials(config, FileStorage) {
  if (!config.storePath) return undefined;
  const store = new FileStorage(config.storePath);
  await store.load();
  const stored = store.get(config.device)?.credentials?.raop;
  if (!stored) throw new Error('Existing legacy credentials required');
  return { clientId: stored.clientId, seed: Buffer.from(stored.seed, 'hex') };
}

export async function verifyLegacyPlayback(input, dependencies, signal) {
  const config = validateConfig(input);
  const { Session, FileStorage, now = () => performance.now(), sleep = delay } = dependencies;
  const started = now();
  const report = {
    issue: 82, mode: config.storePath ? 'existing-legacy-seed' : 'password-free',
    operatorReported: { model: config.model ?? null, os: config.os ?? null, mediaFormat: config.mediaFormat ?? null, capabilities: config.capabilities ?? null },
    requested: { positionSeconds: config.position, durationSeconds: config.duration, relativeStart: config.position / config.duration, runMs: config.runMs },
    outcome: 'not-started', timeline: [], cleanup: {},
    missingEvidence: [
      'Visible playback and visible relative starting frame require operator confirmation.',
      'Public API does not expose reverse notices or raw HTTP challenge fields; no reverse-event receipt or challenge scheme is claimed.',
      'close() releases local resources but sends no /stop; receiver playback cessation and remote teardown require operator confirmation.',
      'Operator labels and capability fields are declarations, not authenticated discovery evidence.',
    ],
  };
  function record(event, details = {}) { report.timeline.push({ elapsedMs: Math.max(0, Math.round(now() - started)), event, ...details }); }
  let session;
  let credentials;
  let timer;
  let canceled = signal?.aborted ?? false;
  let deadline = false;
  function cancel() { canceled = true; session?.close(); }
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    credentials = await loadLegacyCredentials(config, FileStorage);
    if (canceled) { report.outcome = 'interrupted'; return report; }
    if (now() - started >= config.runMs) { deadline = true; return report; }
    session = new Session(config.host, config.port, credentials);
    timer = setTimeout(() => { deadline = true; session.close(); }, Math.max(0, config.runMs - (now() - started)));
    record('play-requested');
    await session.playUrl(config.url, config.position, { duration: config.duration });
    record('play-accepted', { reverseUpgrade: 'accepted', legacyPairVerify: credentials ? 'completed-before-play-by-session-contract' : 'not-requested' });
    report.outcome = 'accepted-not-visually-confirmed';
    while (!canceled && !deadline && now() - started < config.runMs) {
      const status = await session.getStatus();
      const sample = {};
      if (['playing', 'paused', 'idle', 'loading', 'stopped'].includes(status.state)) sample.state = status.state;
      for (const key of ['position', 'duration', 'rate']) if (Number.isFinite(status[key])) sample[key] = status[key];
      record('xml-status', sample);
      if (report.firstPosition === undefined && sample.position !== undefined) {
        report.firstPosition = {
          seconds: sample.position,
          deltaFromRequestedSeconds: sample.position - config.position,
          observedRelative: sample.duration > 0 ? sample.position / sample.duration : null,
          note: 'Polling delay and receiver buffering apply; not proof of a visible starting frame.',
        };
      }
      if (sample.state === 'stopped') break;
      const remaining = config.runMs - (now() - started);
      if (remaining > 0) await sleep(Math.min(config.pollMs, remaining), undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
    }
  } catch (error) {
    report.outcome = 'failed';
    record('failure', { category: classifyError(error) });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (session) {
      session.close();
      record('close-called');
      report.cleanup.localCloseCalled = true;
      // The public API rejects after close; this is not a remote socket/stop assertion.
      try { await session.getStatus(); report.cleanup.postCloseStatusRejected = false; }
      catch { report.cleanup.postCloseStatusRejected = true; }
    }
    credentials?.seed.fill(0);
    if (canceled) report.outcome = 'interrupted';
    else if (deadline) report.outcome = 'deadline-reached';
    if (!report.timeline.some(entry => entry.event === 'xml-status')) report.missingEvidence.push('No XML status sample was obtained.');
    if (!report.timeline.some(entry => entry.event === 'play-accepted')) report.missingEvidence.push('URL acceptance, reverse upgrade and any requested seed verification were not jointly completed.');
  }
  return report;
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--help') { console.log(HELP); return; }
  if (process.argv.length !== 4 || process.argv[2] !== '--config') throw new Error('Invalid arguments');
  const file = await open(process.argv[3], 'r');
  let config;
  try {
    if ((await file.stat()).size > 65536) throw new Error('Config too large');
    config = validateConfig(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
  const { LegacyAirPlayPlaybackSession } = await import('../dist/legacy-airplay-playback.js');
  const { FileStorage } = await import('../dist/storage.js');
  const controller = new AbortController();
  function interrupt() { controller.abort(); }
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const report = await verifyLegacyPlayback(config, { Session: LegacyAirPlayPlaybackSession, FileStorage }, controller.signal);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = ['accepted-not-visually-confirmed', 'deadline-reached'].includes(report.outcome) && report.timeline.some(entry => entry.event === 'play-accepted') ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('Verifier could not start; check config, existing store and built dist. No raw error details emitted.'); process.exitCode = 1; });
}
