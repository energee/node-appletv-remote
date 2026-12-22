#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  createTerminalIO, runAudioChecks, safeFailure, selectReceiver,
} from './raop-hardware-common.mjs';

const HELP = `Usage: node scripts/verify-homepod-transient.mjs

Operator-only HomePod/HomePod mini transient RAOP check (#77).
Build dist first (npm run build). Requires an interactive terminal and explicit
permission before discovery and each short, quiet synthetic audio sample.
No credentials, files, volume writes, pairing persistence, or live input.
Receiver volume must be set safely by the operator. Nothing is saved.
Output separates library outcomes from unverified/manual hardware observations.
`;

/** Advertisement checks are eligibility hints, never authenticated model proof. */
export function validateHomePod(device) {
  const txt = device.raopTxt ?? {};
  const model = device.model === 'Unknown' || !device.model ? txt.am : device.model;
  if (!/^(?:AudioAccessory\d+,\d+|HomePod(?: mini)?)$/i.test(model ?? '')) {
    throw new Error('Select a HomePod or HomePod mini advertisement, not an Apple TV or generic receiver.');
  }
  const match = /^0x([\da-f]{1,8})(?:,0x([\da-f]{1,8}))?$/i.exec(txt.ft ?? txt.features ?? '');
  if (!match) throw new Error('Receiver has no valid RAOP feature advertisement.');
  const features = BigInt(`0x${match[1]}`) | (BigInt(`0x${match[2] ?? '0'}`) << 32n);
  const airplay2 = features & ((1n << 38n) | (1n << 48n));
  const transient = features & ((1n << 43n) | (1n << 48n));
  if (!airplay2 || !transient) throw new Error('Receiver does not advertise AirPlay 2 transient eligibility.');
  let status = 0;
  for (const value of [txt.sf ?? '0x0', txt.flags ?? '0x0']) {
    if (!/^(?:0x)?[\da-f]{1,8}$/i.test(value)) throw new Error('Receiver has invalid status flags.');
    status |= Number.parseInt(value, 16);
  }
  if ((txt.pw !== undefined && txt.pw !== 'false') || (status & 0x80) || txt.act === '2' || txt.acl === '1') {
    throw new Error('Password-protected or access-controlled receivers are not eligible for this check.');
  }
}

export function parseSoftwareVersion(value) {
  const version = value.trim();
  if (!/^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?(?: \([A-Za-z0-9]{4,16}\))?$/.test(version)) {
    throw new Error('Enter only a software version, optionally followed by its build in parentheses.');
  }
  return version;
}

/** Dependency injection keeps local tests completely offline. */
export async function verifyHomePod({ scan, RaopStream, io, select = selectReceiver, checks = runAudioChecks }) {
  io.write('No credentials will be loaded or saved. This check never changes receiver volume.');
  io.write('Use an idle, ungrouped HomePod you control on a trusted LAN. Lower its volume physically first.');
  const device = await select(scan, io, validateHomePod);
  validateHomePod(device);
  const modelAnswer = await io.ask('Confirm physical model: enter HomePod or HomePod mini: ');
  if (!['HomePod', 'HomePod mini'].includes(modelAnswer)) throw new Error('Physical HomePod model confirmation required.');
  const software = parseSoftwareVersion(await io.ask('Software version from the Home app (for example 26.2 or 26.2 (23K55)): '));
  if (await io.ask('Confirm idle/ungrouped receiver, trusted LAN, and manually lowered safe volume: type SAFE: ') !== 'SAFE') {
    throw new Error('Safe physical setup was not confirmed.');
  }
  const outcomes = await checks({
    createSender: () => new RaopStream(device.raopAddress, device.raopPort, device.raopTxt),
    auth: {},
    io,
  });
  const observations = {};
  for (const [key, prompt] of [
    ['receiverAvailableAfterRuns', 'Is the receiver idle and available after both runs?'],
    ['noNewPairingObserved', 'After checking the receiver/Home app, is no new persistent pairing observable?'],
  ]) {
    const answer = await io.ask(`${prompt} yes/no/unknown: `);
    if (!['yes', 'no', 'unknown'].includes(answer)) throw new Error('Answer yes, no, or unknown.');
    observations[key] = answer;
  }
  const confirmed = ['completion', 'cancellation', 'audibleCompletion', 'stoppedAfterCompletion',
    'audibleCancellation', 'stoppedAfterCancellation'].every(key => outcomes[key] === true) &&
    Object.values(observations).every(answer => answer === 'yes');
  return {
    issue: 77,
    outcome: confirmed ? 'operator-confirmed' : 'physical-checks-not-confirmed',
    authentication: 'transient-without-credentials',
    operatorReportedHardware: { model: modelAnswer, software },
    automated: {
      completion: outcomes.completion,
      cancellation: outcomes.cancellation,
      volumeWrites: 'not-requested',
      credentialStorage: 'not-used',
    },
    manual: {
      audibleCompletion: outcomes.audibleCompletion,
      stoppedAfterCompletion: outcomes.stoppedAfterCompletion,
      audibleCancellation: outcomes.audibleCancellation,
      stoppedAfterCancellation: outcomes.stoppedAfterCancellation,
      ...observations,
      safeReceiverVolume: 'operator-confirmed; no volume command tested',
      cleanRemoteTeardown: 'not-proven-by-stream-settlement',
    },
  };
}

export async function main(args = process.argv.slice(2)) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(HELP);
    return;
  }
  if (args.length) throw new Error('No arguments accepted; use --help. Receiver selection is interactive only.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('An interactive terminal is required; refusing discovery or playback.');
  const io = createTerminalIO();
  try {
    const { scan, RaopStream } = await import('../dist/index.js');
    const report = await verifyHomePod({ scan, RaopStream, io });
    console.log(JSON.stringify(report, null, 2));
    if (report.outcome !== 'operator-confirmed') process.exitCode = 1;
  } finally {
    io.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(safeFailure(error));
    process.exitCode = 1;
  });
}
