# Library guide

The `AppleTV` API in depth: pairing, remote control, now-playing state, Companion features, connection lifecycle, gestures, audio routing and events. DMAP and audio streaming have their own pages.

## Controller description

Pass a `ControllerInfo` separately from receiver details. The client snapshots
it at construction. Use a non-sensitive label: the receiver can display it
and standalone MRP sends device information before authentication.

```typescript
const controller = { name: 'Desk remote', model: 'Tablet' };
const remote = new AppleTV(device, controller);
// Or, with previously stored credentials:
const session = new DeviceSession(device, { credentials, controller });
```

All fields are optional, nonblank strings of at most 128 UTF-8 bytes without
control characters. Omitted fields retain their protocol defaults. Companion
uses `name` for pairing and `name` and `model` for session registration. MRP
uses both and `osBuildVersion`. AirPlay 2 SETUP also accepts `osName` and
`osVersion`; `AirPlayPlaybackSession` and `RaopStream` take the description
as their fourth constructor argument. Legacy RAOP does not send it. DMAP
pairing retains its own `name` option.

A new label does not change a pairing ID, key, receiver name or trust decision.
Reconnect with the same credentials and a new description to change what the
client sends. This does not rename a pairing already saved on the receiver.

## Find and pair

```typescript
import { scan, AppleTV } from 'node-appletv-remote';

const [device] = await scan({ timeout: 5000 });
// or stop as soon as the TV you want shows up:
// await scan({ until: (d) => d.name === 'Living Room' });
const atv = new AppleTV(device);


// AirPlay pairing: a PIN appears on the TV
const pairing = await atv.startPairing();
const credentials = await pairing.finish(pin);

// Companion pairing (optional, for apps, accounts and power state)
const companionPairing = await atv.startCompanionPairing();
const companionCredentials = await companionPairing.finish(pin);
```
`scan()` repeats its multicast queries 1 s and 3 s after starting, so one lost reply no longer hides
a device; keep `timeout` above 3000 ms to get both repeats.

When you already know an address, keep ordinary multicast browsing and query that host's mDNS
endpoint directly:

```typescript
const devices = await scan({ hosts: ['192.0.2.20', 'fe80::1234%en0'], timeout: 5000 });
```

`hosts` accepts only nonempty IP literals. IPv6 link-local literals require an interface scope
such as `%en0`; scoped addresses are preserved. Targeted discovery sends DNS-SD mDNS questions
to UDP port 5353, including the QU bit, and also accepts valid multicast-style replies. It does
not use recursive DNS, bypass routing/firewall/NAT/client-isolation limits, or prove that a
device is reachable, awake, or trusted. Discovery records are unauthenticated: complete normal
pairing and cryptographic connection verification before trusting a result.

Targeted discovery closes its UDP sockets and retry timer with the scan. Closing
during asynchronous socket setup cannot restart querying or leave a retry timer alive.
The per-scan record cache respects TTL expiration and the one-second cache-flush/goodbye
grace period; it is not a persistent device cache. Refreshes and goodbyes still apply
when its bounded capacity prevents adding a new record. Missing target responses do
not suppress ordinary multicast results or prove a device absent/asleep.

### Supplemental Bonjour receiver hints

Discovery also queries `_device-info._tcp` and `_airport._tcp`: multicast
metadata browsing uses IPv4 mDNS, and `hosts` queries handle both IPv4 and IPv6.
`device.bonjourMetadata` exposes only allowlisted `model` and `firmwareVersion`
hints. A supplemental model fills a missing protocol model but never replaces
one advertised by AirPlay, RAOP or Companion. AirPort's packed `waMA` properties
can supply its explicit MAC association and `syVs` firmware version; raw TXT and
unrelated configuration fields are not exposed.

Supplemental records never create a device, add a control protocol, change an
endpoint or merge two receivers. An association must identify exactly one existing
AirPlay/RAOP receiver group by explicit MAC, hostname or advertised address.
TXT-only `_device-info` records without a host/address can also associate when
**both** the instance name and response sender match an existing receiver's
advertised name/address. Names or response senders alone are not identity.
Collisions and conflicting hint values are ignored. Out-of-order metadata is kept
within the scan; TTL expiration and the one-second goodbye grace remove stale hints.

These are unauthenticated discovery hints, not verified hardware identity, model
capabilities, sleep-proxy attribution, physical receiver verification or evidence of
control/media support. Metadata-only services lacking an unambiguous association
are intentionally not returned as controllable devices. Supplemental behavior is
covered by synthetic DNS/Bonjour fixtures; no additional hardware evidence is claimed.

### Can a scan identify a sleeping Apple TV?

No. A sleep proxy can answer for a device, but `scan()` cannot attribute an
individual answer to a proxy. Even an mDNS OWNER option is ambiguous:
[Apple's responder](https://github.com/apple-oss-distributions/mDNSResponder/blob/d4658af3f5f291311c6aee4210aa6d39bda82bbe/mDNSCore/mDNS.c#L14252-L14258)
also sends it after a host wakes or joins a network. Keep power unknown when
you only have discovery data. Use `fetchPowerState()` on an authenticated
connection for the receiver's reported state; `Off` does not identify who
answered the DNS query.

### Headless multi-service setup

```ts
import { scan, FileStorage, planSetup, setupDevice } from 'node-appletv-remote';

const devices = await scan();
const device = devices.find(d => d.deviceId === selectedDeviceId);
if (!device) throw new Error('Selected device not found');
const store = new FileStorage('/private/path/atv.json');
await store.load();
const plan = planSetup(device, store);
const result = await setupDevice({
  device, store, signal: cancellation.signal,
  decide: async step => approvedProtocols.includes(step.protocol) ? 'pair' : 'skip',
  pin: async (step, request) => {
    if (request.direction === 'enter-on-device') {
      await showPinOnYourUI(request.pin); // DMAP: enter this PIN on the TV
      return undefined;
    }
    return askPinInYourUI(step.protocol); // enter the TV's PIN in your application
  },
});
```

The caller selects a device and approves each missing service, including optional or
unknown policies. Existing credentials are verified, never automatically replaced;
disabled/unsupported services are skipped. Credentials stay separate by protocol.
AirPlay and Companion use read-only pair-verify, standalone MRP opens an authenticated
session, and DMAP logs in without issuing playback/control commands. New DMAP pairing
requires `localAddress` (this controller's IPv4); verifying saved DMAP credentials
does not. Legacy RAOP PIN pairing returns a seed and
is reported `paired-unverified`; AirPlay 2 RAOP uses AirPlay HAP setup instead.

No storage is opened implicitly. Supply an already loaded `store` to save verified
services one at a time, or receive secrets via `onCredentials` without persistence.
A later failure produces `partial` without rolling back earlier successful services.
A failed verification or save preserves prior credentials; save failure also restores
in-memory state. A failed existing credential is reported, not erased or silently
re-paired. `onProgress` and results contain no PINs, keys or raw transport errors.

Abort via `signal`, or return `cancel` from `decide`. Remaining services become
`cancelled`; active transports are closed and late UI responses cannot save anything.
A save already started is allowed to finish; cancellation cannot undo a committed
service. Every service closes its driver, including failures. `driver` supports custom
transports with the same cleanup/verification contract. Never log `onCredentials`
values or PIN callback arguments.

### Advertised pairing policy

`device.services` contains independent `airplay`, `raop`, `companion`, `mrp` and
`dmap` policies for advertised services. `pairing` is `unsupported`, `disabled`,
`not-needed`, `optional`, `mandatory` or `unknown`; `password` is `required`,
`not-required` or `unknown`; `enabled` is a boolean or `unknown`. A listening
port does not prove authentication requirements or usability. Missing or malformed
TXT flags and conflicting status aliases remain unknown. AirPlay access-control restrictions and disabled
standalone MRP remain separate from receiver-password requirements.

These unauthenticated advertisements are planning hints, not authorization.
`not-needed` does not mean every operation works without authentication. A receiver
password is not an on-screen pairing PIN or a HAP credential. Saved credentials
are protocol-specific local configuration and are not reflected in advertised
policy; verify them with the device before relying on them.

### Targeted discovery interoperability

Same-link DNS datagrams were captured privately from the owned Node UDP sockets;
raw TXT, identifiers and network addresses are not published here.

| Responder | Exercised network | Decoded services |
| --- | --- | --- |
| AppleTV6,2 | IPv4 and scoped link-local IPv6 | AirPlay, Companion, RAOP |
| Roku 7104X | IPv4 and IPv6 | AirPlay |
| Vizio E65u-D3 | IPv4 | AirPlay |

All target questions carried QU. The observed target replies came from UDP 5353,
used ten-second record TTLs and did not set cache-flush, consistent with
[RFC 6762 §6.7](https://www.rfc-editor.org/rfc/rfc6762.html#section-6.7)
for queries sent from an ephemeral port. A controlled UDP responder separately
proved actual multicast replies, TTL expiry, cache-flush grace and preservation of
unaffected AAAA records. Scoped Darwin reply addresses were exercised on the native
IPv6 path, not inferred from an IPv4-only fixture.
Apple and Roku packets arrived on the ephemeral query sockets. Vizio packets also
reached the port-5353 listener; UDP receive metadata does not identify the destination
IP, so those packets are not asserted to be multicast. Vizio supplied no AAAA record
in this run.

These are application-layer DNS captures, not Ethernet/IP captures or sleep-proxy
evidence. Routed/subnet-isolated interoperability remains unverified; no result
here establishes NAT traversal, receiver control/media support or cryptographic trust.


### Read-only physical RAOP discovery check (#158)

From a source checkout, build once and run on the receiver's LAN:

```sh
npm run build
node scripts/check-raop-discovery.mjs --timeout-ms 10000 > raop-discovery.json
```

This performs only multicast discovery and constructs `RaopStream` from the returned
endpoint/TXT. It does **not** call `stream()`, connect to a receiver, pair, read
credentials, change volume, or play audio. The JSON is an observation, not hardware
verification performed by this project. Repeat separately with HomePod/HomePod mini
and a legacy receiver present. No RAOP result means “not observed”, not absent.

An independent AirPlay/RAOP browse runs alongside the library scan. Ephemeral receiver
numbers have no stable identity across runs. `association` reports candidate counts
and agreement between the RAOP instance MAC, AirPlay device ID and the scan's AirPlay
endpoint, without printing any of them. `consistent-unauthenticated` is only agreement
between advertisements, never authenticated identity or proof of the intended device.
Host/address-only joins, missing results, duplicate scan endpoints, conflicting record
variants and ambiguous candidates remain distinct. Normal identical mDNS repeats are
deduplicated. The two concurrent browsers can receive different packets; missing or
unmatched observations require a repeat and local investigation, not an automatic
incorrect-merge verdict. `raop-only-observed` means no associated AirPlay advertisement
was observed during that window, not proof the receiver never advertises AirPlay.

Endpoint usability means a syntactically usable unicast address and valid port,
not TCP/RTSP reachability. Scoped link-local IPv6 can be usable for discovery while
the real `RaopStream` constructor rejects it because streaming currently requires IPv4.
The report compares a bounded, decoded capability summary to the **actual constructor's**
profile; rejected construction and mismatched scan TXT remain explicit. Constructor
acceptance does not exercise stream-time authentication/access checks or prove playback.

Only allowlisted Apple product model forms and dotted numeric advertised versions
are emitted. Unknown model strings are withheld rather than risking user names or
serials. The version comes from RAOP `vs`, or matching AirPlay `srcvers`; this is an
advertised server version, **not necessarily the installed OS version**. Missing and
withheld fields are explicit. Locally confirm the intended physical model and installed
software version through the receiver's UI, then record only nonidentifying product/OS
details alongside the report. Names, addresses, identifiers, raw TXT and exception
messages are not output; advertisements remain in memory only. The artifact still
describes product capabilities on your LAN; review it before sharing.

Physical acceptance remains outstanding until an operator checks both hardware classes,
confirms the intended receiver locally, verifies the correct association when both
services exist (or the legacy RAOP-only result), and investigates missing, duplicate or
incorrect merges separately from authentication and audible playback. Sleep-proxy
attribution is not attempted.

Focused offline report checks (no build required):

```sh
npx vitest run scripts/check-raop-discovery.test.mjs
```

## Device information

`device.deviceInfo` from `scan()` and `atv.deviceInfo` on `AppleTV` expose
`friendlyModel`, `rawModel`, `osFamily`, `version`, `build`, `hardwareAddress`
and `outputIdentifier` when known. Unknown fields are omitted, not guessed.
Known Apple TV/HomePod identifiers have friendly model names; an unrecognized
model retains its raw identifier without inventing a generation or OS.

Each field has a `sources` entry: `advertised` or `authenticated`. Discovery
prefers the AirPlay model, then Companion, standalone MRP `ModelName`, then RAOP;
OS versions use AirPlay
`osvers`, never the AirPlay software `srcvers`. Standalone MRP supplies its
advertised build. After an authenticated MRP connection, DeviceInfo and its
updates override only the fields actually supplied (localized model, build,
and output identifier). Missing updates retain earlier evidence. The snapshot
is last-observed metadata, not a connectivity or freshness guarantee.

Hardware addresses use a valid advertised AirPlay MAC, then standalone MRP
`MacAddress`, then the RAOP instance MAC. Bluetooth addresses are not relabeled
as Ethernet/Wi-Fi. Output identifiers
use advertised `psi`, then authenticated `clusterID` or `deviceUID`. They do not
replace `deviceId`, advertised aliases, grouping or `airplayPsi`: keep using
the latter for discovery-based routing. MACs, output IDs and aliases can identify
a household or device across sessions; redact them before sharing snapshots.
No connection or pairing occurs when reading discovery information.
AirPlay connection progress normally includes endpoints. Pass `logProgress: false`
to `AppleTV.connect(credentials, options)` or in `DeviceSession` options when building
privacy-preserving reports; this does not suppress connection errors or change setup.

## Optional storage

Storage is opt-in: existing explicit credentials never cause filesystem access. Call
`load()` before lookup/update and `save()` when the application decides a successful
pairing or hint update should persist. `FileStorage` is JSON with atomic same-directory
replacement and mode `0600`; it is **not a keychain**. One writer per file is supported.

```typescript
import { FileStorage } from 'node-appletv-remote';

const storage = new FileStorage('.atv-storage.json');
await storage.load();
storage.setHap(device.deviceId, 'airplay', credentials, [device.deviceId, ...device.identifiers]);
await storage.save();
const credentialsAgain = storage.hap(device.deviceId, 'airplay');
```

Records separate protocol credentials (`airplay`, `mrp`, `companion`, `raop`, `dmap`)
from unauthenticated endpoint hints. Keys and aliases match case-insensitively. An alias
may repeat within one record but cannot belong to two records; advertisements never
authorize transferring a stored secret to a different identity.

`resolveConnection(key, protocol, explicitOptions)` applies explicit values over that
protocol's stored settings over nonsecret endpoint hints. It does not connect or pair:
pass the resolved endpoint, credentials and supported settings to the chosen controller.
Only AirPlay/MRP consume `settleMs`; only DMAP pairing consumes the legacy
`controllerName` display setting. Unset fields do not erase existing credentials or
settings. Use `removeCredential(key, protocol)`, `removeSettings(key, protocol)` or
`remove(key)` for explicit deletion. These methods also accept a known alias.

### Typed protocol settings

`DeviceSettings` maps each protocol to its supported options:

- AirPlay and standalone MRP: `endpoint` and nonnegative `settleMs`.
- Companion: `endpoint`.
- DMAP: `endpoint` and the legacy pairing display `controllerName`.
- RAOP (including AirPlay 2 audio): `endpoint` and `streaming`, containing
  `protocolVersion` (`'auto'`, `'1'`, or `'2'`), `timingPort`, and `controlPort`.

Canonical endpoints contain `address` and `port`; legacy per-protocol fields such
as `mrpAddress`/`mrpPort` remain readable. New typed writes reject unsupported keys,
URL/password-style addresses, invalid values, and conflicting local ports. Local UDP
ports are integers from 0 to 65535; 0 requests an ephemeral bind, and two equal nonzero
ports are invalid. Selecting a version never bypasses authentication or capability
checks. No passwords, transient-auth opt-ins or trust policy are persisted as settings.

`setSettings` updates only the selected service, merging nested endpoint/streaming
fields while retaining other services, credentials and forward adapter metadata.
It changes memory only: call `save()` explicitly to persist. `undefined` fields are
not deletion; use `removeSettings` to reset a whole service, or CLI `settings reset`
to remove one documented override.

`resolveSettings(keyOrAlias, protocol, perCallOptions)` returns **only supported
non-secret settings**, never credentials or unknown adapter fields. Precedence is
library defaults (MRP settle 0 ms; automatic streaming and ephemeral UDP ports),
persisted settings, then defined per-call options. Nested fields merge separately.
Conflicts are checked again after merging. Resolution does not modify or save the
record. Endpoint discovery hints remain a lower-priority input to
`resolveConnection`; explicit endpoints override persisted canonical and legacy
endpoint fields. The CLI retains its own 500 ms settle default and environment override.

```typescript
// The existing, already loaded store can use FileStorage, MemoryStorage or CustomStorage.
storage.setSettings(device.deviceId, 'raop', {
  streaming: { protocolVersion: 'auto', timingPort: 6000, controlPort: 6001 },
});
await storage.save(); // omit to keep this change session-local
const { streaming } = storage.resolveSettings(device.deviceId, 'raop', {
  streaming: { timingPort: 0 }, // explicit per-call override; controlPort remains 6001
});
await sender.stream(source, { ...streaming, credentials, signal });

const connection = storage.resolveConnection(device.deviceId, 'airplay', {
  settleMs: 25, endpoint: { port: 7000 },
});
// AppleTV consumes the resolved endpoint and settle delay; credentials stay separate.
const client = new AppleTV({ ...device, ...connection.endpoint });
await client.connect(new Credentials(connection.credentials!), { settleMs: connection.settleMs });
```

The CLI uses the same resolver for control endpoints, settle delays and DMAP pairing;
`raop-stream --device` validates settings before opening its source and passes the
selected record's typed streaming settings to the sender. Controller display metadata (`ControllerInfo`,
including model and OS fields) is a separate per-client API, not receiver connection
preferences or credentials. The legacy DMAP display name does not change pairing keys.

Version 1 retains unrecognized document, record, credential and hint metadata on rewrite.
The settings map accepts only supported protocol names. Known fields still undergo
validation. Unknown versions, malformed credentials
and invalid document shapes (including JSON `null`, `false`, `0` and `""`) reject on
load rather than being reset. Only an adapter result of `undefined` means absent storage
(`FileStorage` returns it for a missing file). A failed reload leaves the previous
in-memory document and unsaved changes intact. A failed save preserves the prior file,
removes its temporary replacement and leaves the in-memory changes dirty for retry.

A custom JSON backend needs only two asynchronous operations; no subclass or SDK is required:

```typescript
import { CustomStorage } from 'node-appletv-remote';

function storageFor(backend: {
  read(): Promise<string | undefined>;
  write(value: string): Promise<void>;
}) {
  return new CustomStorage({
    load: async () => {
      const value = await backend.read();
      return value === undefined ? undefined : JSON.parse(value);
    },
    save: async document => backend.write(JSON.stringify(document)),
  });
}
```

The backend controls its own security and write guarantees; `CustomStorage` supplies
the same schema validation, identity rules, dirty tracking and explicit-save contract.


## Routed sessions

`DeviceSession` configures independent clients with credentials keyed by their actual pairing
carrier. It does not convert AirPlay keys into standalone MRP or Companion keys. Explicit
credentials cause no storage access. Construct the session before connecting when initial
events matter:

```typescript
import { DeviceSession } from 'node-appletv-remote';

const session = new DeviceSession(device, {
  credentials: { airplay: credentials, companion: companionCredentials },
  transports: { airplay: {}, companion: { required: false } },
  preferences: { wake: 'companion' },
});
session.on('nowPlaying', info => console.log(info.toString()));
session.on('connection', event => console.log(event.protocol, event.state));
session.on('transportError', ({ protocol, error }) => console.error(protocol, error.message));
await session.connect();
try {
  await session.execute('play');
  await session.execute('appList');
  console.log(await session.execute('getNowPlaying'));
} finally {
  await session.close();
}
```

`connectDevice(device, options)` is the convenience form returning an already-ready session.
`execute(operation, ...arguments)` retains the underlying `AppleTV` argument/result types;
`sendKeyCommand` and exported `KEY_OPERATIONS` use the same policy. A DMAP provider rejects
hold/double-tap before transmission instead of silently performing a single action.

Playback/metadata/queue/artwork/routing prefer an eligible AirPlay MRP tunnel, then enabled
standalone MRP. Shared navigation/media/volume operations can next select Companion, then
an implemented DMAP operation. Apps, accounts, text and touch prefer Companion. Power prefers MRP,
which reports sleep in DeviceInfo; a sleeping Apple TV HD rejects every Companion power request.
DMAP normalizes `getNowPlaying` through its existing state request; it does not implement
MRP queue/routing. Known AppleTV1–3 models never become modern AirPlay tunnels.

`preferences` are strict operation overrides: an unimplemented or unconfigured choice rejects
before setup; an unavailable override does not choose another protocol. Without an override,
known unsupported/unavailable implementations are excluded before transmission. `unknown`
means no device evidence, not no implementation. Selection occurs once per call; errors,
timeouts and disconnects after dispatch propagate without replay on another protocol.

Omitting `transports` opens eligible credential-bearing providers. Explicit entries default to
required; required setup failure closes the whole attempt, while optional failure emits
`connection: failed` and `transportError`. `operations: ['getNowPlaying']` limits setup to
providers selected for those operations, as used by one-shot CLI commands.

`session.featureSnapshot()` returns a typed record keyed by every exported `SESSION_OPERATIONS`
name, including controls, now-playing/queue/artwork reads, text/focus, touch, apps, accounts,
power and output routing. Each entry has `availability` and, where configured, `provider`.
It uses the same routing and evidence as `featureAvailability(operation)` without opening
sockets or probing actions. `supported` means positive runtime evidence; `unknown` means an
implemented operation lacks evidence; `unavailable` means configured but not currently usable;
`unsupported` means no configured implementation or all ready candidates explicitly reject support.
An unknown feature may work; an implemented metadata or input API is not automatically supported.

The provider is the currently selected route, or the first configured candidate when none is
usable; it does not promise dispatch success. Unconfigured implementations have no provider.
Snapshots describe only the current session (including `operations` setup limits), not every
service the device might offer. Each call returns detached data. Re-read on `featureAvailability`
or `connection` events; capability updates, transport loss and close invalidate earlier evidence.

There is one authoritative source per normalized state event, independent of action availability.
Setup state is coalesced until that source is ready. Loss invalidates its cached state and
availability; later calls may choose another already-ready provider. DMAP terminal authentication
loss participates in that invalidation. `connection` distinguishes `ready`, unexpected `lost`,
intentional `closed`, and optional setup `failed`. `close()` cancels setup and owned transports,
detaches forwarding, and is idempotent. Sessions are single-use and add no reconnect or cross-protocol retry.

Verification uses encrypted MRP/Companion fixtures, a real TCP standalone-MRP peer, and a
local HTTP DMAP peer. On AppleTV6,2 / tvOS 26.6, one public `DeviceSession` read MRP
now-playing state (idle) alongside Companion app lists, text focus, and an explicitly
Companion-routed power read. A separate Companion-only session (`port: 0`, Companion
credentials only) returned app lists, focus, and power with no MRP provider opened.
Physical legacy DMAP and standalone-MRP interoperability remains unverified.

## Remote control

```typescript
await atv.connect(credentials); // MRP remains preferred when both transports are open
await atv.up();                 // also down, left, right, select, menu, home, topMenu
await atv.playPause();          // also play, pause, stop, next, previous
await atv.skipForward();        // MRP app default; Companion 10 seconds; or skipBackward(30)
await atv.setPosition(120);     // MRP only
await atv.setShuffle(ShuffleState.Songs); // MRP only
await atv.setRepeat(RepeatState.All);     // MRP only
await atv.setVolume(40);        // 0–100; also volumeUp, volumeDown
await atv.wake();               // also suspend
```

With only `connectCompanion(companionCredentials)`, navigation (except `topMenu`), `playPause`, play/pause/next/previous, skip, volume buttons, absolute volume, wake, and suspend use encrypted, acknowledged Companion requests. `stop`, absolute seek, shuffle/repeat, output routing, and now-playing APIs remain MRP-only. Companion HID actions retain single-tap, double-tap, and one-second hold semantics. A completed Companion request means only that the TV accepted the request; navigation, playback, volume, and power state are observational and are not changed optimistically.

Explicit skip intervals must be finite and positive; invalid values reject before
either protocol writes. Companion skips carry signed float64 seconds and default to
ten seconds. Companion `wake()` and `suspend()` each send one acknowledged release-only
`_hidC` request (`_hBtS: 2`, Wake 13 / Sleep 12), not a navigation press/release pair.
They accept no hold/double-tap modifier. MRP-only wake and System Sleep HID remain unchanged.

Companion `suspend()` checks `FetchAttentionState` before sending Sleep. During wake,
tvOS can still report asleep briefly, then report `On` before it accepts Sleep.
On AppleTV6,2 and AppleTV5,3 running tvOS 26.6.1, Sleep was acknowledged but ignored
in raw state 2. Both reached state 3 about 5.5 seconds after Wake. The client waits
through state 2 and, after its own Wake, the initial asleep reading. It stops waiting
after six seconds of polling because state 2 can also mean a persistent screensaver.
Only status reads repeat, never the Sleep command.

To opt into confirmation, use `await atv.setPowerState(PowerState.On, { timeoutMs: 5000,
signal })` (or `PowerState.Off`). `DeviceSession` exposes the same typed helper through
`session.execute('setPowerState', PowerState.On, { timeoutMs: 5000, signal })`; strict
routing preferences can select its provider. Existing `wake()`/`suspend()` still resolve on
dispatch acknowledgement, not state confirmation.
For `Off`, the timeout includes the readiness check. Allow room for wake and
confirmation (for example, `timeoutMs: 10000`). Cancellation or timeout before
dispatch prevents a delayed Sleep from being sent.

`PowerWaitOptions.timeoutMs` must be positive and finite (at most 2147483647 ms);
`signal` cancels only the wait, not a command already sent. Observation is installed before
subscription/dispatch. Success requires both dispatch completion and the selected transport's
target-state report, including reports received before the reply. Unknown/unchanged non-target
status cannot confirm success. Rejections, timeout and disconnect remove listeners/timers,
propagate without retry, and never update power optimistically.

By default a preexisting cache is not confirmation: a new report is required, even if the
cached value already matches. For an already-satisfied state, explicitly set `maxAgeMs`
to a finite nonnegative cache lifetime; a matching observation from the same live transport
within that lifetime resolves without sending another command. Stale/unknown cache cannot
short-circuit. A new matching report may repeat the cached value without emitting a public
`powerState` change. Concurrent waits have independent deadlines and cancellation.
Reported power is the receiver's logical state, **not proof of panel, front-light, or
HDMI-CEC behavior**.

Recognized `SystemStatus`/`TVSystemStatus` notices with missing/non-map content or
missing/invalid state reset power to `Unknown` rather than retaining stale On/Off.
Valid state mapping is unchanged: 1 is Off, 2/3/4 are On. Companion close also
invalidates its observed state.

An independently encrypted TCP peer with injected session keys exercised HID
press/release, error propagation, float64 volume, no optimistic state changes and
malformed-status invalidation. That fixture does not prove pairing or physical effects.

On AppleTV6,2 running tvOS 26.6.1, two [Companion-only sleep/wake cycles](https://github.com/energee/node-appletv-remote/issues/84)
worked without MRP. `TVSystemStatus` reported Off 124 ms and 100 ms after `suspend()`,
and On 906 ms and 905 ms after `wake()`. The operator confirmed the front light
and picture matched all four transitions. Fresh `fetchPowerState()` readings
after 5.5 seconds agreed. Repeated wake left the device On, Home worked after wake,
and repeated sleep on a fresh Companion connection left the device Off.

On the same model running tvOS 26.6, an earlier release-only sleep request was
acknowledged but the device remained awake. The cause is unknown. Check the
reported state separately; the library does not automatically retry power commands.

### Companion-only navigation and playback

On AppleTV6,2 running tvOS 26.6.1, [Companion-only testing](https://github.com/energee/node-appletv-remote/issues/83)
confirmed Home and all four directions on the Home Screen, plus `play()` and `pause()`
in Plex. While paused, both `skipBackward()` and `skipBackward(10)` moved the same
video from 1:00 to 0:50. Both forward variants returned it to 1:00 without resuming.
During playback, `skipBackward()` replayed about ten seconds and playback continued.
The earlier tvOS 26.6 case where Plex acknowledged a backward skip without moving
did not recur. Next and previous were not tested in this session.

No `_iMC` media-control event arrived during the test. Media and volume availability
remained `unknown` even though the observed playback commands worked. No volume
commands were sent. In an earlier AirPods test, one acknowledged `volumeDown()`
**increased** perceived volume. Do not use repeated decrements as a safety limit
or rely on a cached level to confirm the direction.

## Media results, state and runtime availability

`play`, `pause`, `stop`, `next`, `previous`, seek, shuffle, repeat and skip commands
wait for the reply carrying the request's identifier (5 s timeout; matched by identifier only).
Nonzero `sendError` rejects with both numeric codes; handler status is diagnostic
context, not an independent rejection gate. Explicit
nonzero envelope `errorCode` also rejects; an absent `sendError` or an absent
`SendCommandResult` extension both count as success (NoError). A single `playPause` tap
uses MRP TogglePlayPause. For a locally owned AirPlay video on the same authenticated
receiver, Companion-only toggle reads the sender's status and issues Play or Pause;
MRP `stop()` closes the local sender when AirPlay is the current app. External senders
remain in control of their own queues: tvOS may pause instead of ending them.
HID keys (including double taps and holds) only report successful writes, not
device acknowledgments. Correct concurrent result matching depends on the MRP
transport's request correlation.

`getNowPlaying()`, `nowPlaying` and the `nowPlaying` event share `NowPlayingInfo`.
The numeric timing getters retain their legacy `0` defaults. `hasDuration`,
`hasElapsedTime`, and `hasPlaybackRate` distinguish a source-supplied finite value
(including zero) from missing timing. JSON CLI results use `null` for the latter.
While connected, `getNowPlaying()` returns the received selected-player snapshot
without sending a queue request when it has explicit playback state (including
unknown/stopped), a queue (including an empty queue), or direct now-playing fields.
A SetNowPlayingClient/SetNowPlayingPlayer routing selection must also have arrived
in this connection; the legacy first-state fallback does not qualify for cache bypass.
Client/player identity and supported commands alone do not qualify, except that a selected
empty client (an idle TV's empty SetNowPlayingClient) with no selected player resolves as nothing playing. If no selected-player
state has arrived, it still requests a queue reply and propagates the 10 s timeout
or transport error. After a routing selection, a successful reply resolves with the
selected player's snapshot (nothing playing if that player has no state), even when the
reply lands on another player. Without a routing selection, a reply without state for the
model's current player rejects with `No active-player state received`. It does not force a refresh
or wait for a future push, and a push during a pending request does not hide that
request's timeout. A successful queue reply may still establish legacy unrouted state
for compatibility, but it must contain state for the model's current player; an
empty/unrelated reply cannot validate an earlier unrouted push.
`getState()` remains the raw correlated SetState queue-request API,
even with a cached snapshot; queue calls retain their response dependency.
Queue metadata uses its current `location`; item updates merge by identifier.
Direct state updates retain omitted fields; a changed `uniqueIdentifier` clears
old-track metadata. Runtime evidence is discarded on disconnect/reconnect. Inactive players stay separate until
an active client/player message selects them; an empty `SetNowPlayingClient` selects the
empty-bundle client, so an idle TV reports nothing playing. `hasPlayback` distinguishes absent
metadata from paused/stopped playback; `playbackState` retains the device's explicit
state (unknown if not reported), except that Playing with a reported rate of 0 reads as Paused
(Plex on tvOS 26.6 keeps reporting Playing after a pause). `playerIdentifier` and `appBundleIdentifier`
identify the selected player. Position is a snapshot, not extrapolated. CLI state uses the same summary as
`NowPlayingInfo.toString()` (percentage progress rather than its former time-pair
formatter). Metadata-free explicit Playing/Paused/Interrupted/Seeking states are
printed as their reported state, not "Absent." The raw `playbackQueue` and `supportedCommands` events still expose
messages from any player; normalized `nowPlaying` is active-player-only.
`NowPlayingInfo` normalizes queue metadata when MRP supplies it: `mediaType`
(`MediaType.Audio` or `MediaType.Video`), `mediaSubType` (`Music`, `Podcast`,
`AudioBook`, or `ITunesU`), `seriesName`, optional `seasonNumber` and
`episodeNumber`, `genre`, `contentIdentifier`, direct `uniqueIdentifier`, and
the four separate optional `iTunesStore*Identifier` fields. Media type describes
the selected queue item, not the application's bundle. `seriesName` is a series
label, not an episode title. Text fields are `''` when unknown; optional
numbers, enums, and identifiers are `undefined`. Store identifiers are lossless
strings, including decoded 64-bit values. Unknown and unrecognized wire enums
remain `undefined`. DMAP supplies only its existing genre/shuffle/repeat fields;
the MRP-only fields remain unknown. Normalized values always come from the
selected client/player: inactive players' metadata is cached until selected,
then replacement queues, changed direct item IDs, removals, and reconnects clear
the old selected snapshot.
The JSON CLI exposes these same fields in `state` results and normalized `playback`
events, using stable string enum names and `null` for missing optional metadata; the
library retains its numeric enum values and `undefined` optionals. A direct item-ID
change clears the previous item's queue metadata, but does not discard a replacement
queue delivered in that same update.


```typescript
const availability = atv.featureAvailability('play');
atv.on('featureAvailability', () => {
  console.log(atv.featureAvailability('setVolume'));
});
```

Availability is `supported` (advertised and enabled), `unavailable` (advertised but
currently disabled), `unsupported` (missing from a received MRP command list), or
`unknown` (no runtime evidence). On a Companion-only connection, `_iMC` media-control
flags provide supported/unavailable evidence for play, pause, next, previous, skip, and
volume; navigation and play/pause stay unknown because `_iMC` has no defined flags for
them. A volume-capable `_iMC` update requests the reported volume and emits `volume` only
for a finite 0–1 reply. Availability is advisory and may change at any time; device
errors still reject. The event has no payload: re-query capabilities relevant to your
application.

**Volume on tvOS 26 (#39):** on the tested devices `volume` stayed `undefined` and the
`volume` event never fired when the TV offered no absolute volume, and `setVolume` sent
but changed nothing. Check `featureAvailability('setVolume')` first. On tvOS 26.6 one
tested Apple TV reports volume control unavailable (most likely because the TV's volume is not
under its control over CEC or IR; not confirmed), and another reports relative only (`volumeUp`/`volumeDown` supported, `setVolume`
unsupported). Both answer a GetVolume request with 0 for every output UID, even an unknown
one, and their UpdateOutputDevice descriptors carry no volume.

**Initial volume (#31):** tvOS sends VolumeDidChange only on a change, so over MRP the library
asks with GetVolume once `featureAvailability('setVolume')` is `supported` and fills in
`volume` (emitting `volume`) right after connecting; a later VolumeDidChange still updates it.
With AirPods (AppleTV6,2, tvOS 26.6) and a HomePod (AppleTV14,1) the reply matched the
level shown on the TV. A reply of 0 is ignored, because one came back while
AirPods were attaching, so an output that really is at 0 stays `undefined` until its volume
changes. A failed or ignored query is retried on the next MRP message, normally a capability
update. Detaching and reattaching AirPods pushes capability changes and VolumeDidChange (a
brief 6.25%, then the real level). When the output loses absolute volume (for example, AirPods
detach and audio returns to TV speakers), `volume` becomes `undefined` and `volume` is emitted
with `undefined`; the next absolute output is queried again.

**Idle Apple TV state (#10):** when no app has a loaded item, an Apple TV (seen on
both tested models) answers the queue request with a typeless
reply carrying our identifier and `errorCode` 35 ("Could not find the specified now
playing client"). A typed request now rejects on such a reply instead of waiting out
its 10 s timeout; the rejection carries `errorCode`. `getNowPlaying()` treats 35 as
nothing playing (or the pushed state, if it arrived first); `getState()`,
`requestPlaybackQueue()` and `requestArtwork()` reject. Hardware-checked
while playing, paused and after `stop`: queue replies and pushed state both work
once an app has a loaded item. With nothing loaded, an Apple TV may send no reply at all
to `play`, so that command still times out after 5 s.

The handshake sends ClientUpdatesConfig, GetKeyboardSession and
GetVolumeControlCapabilities without waiting for their replies. Media commands and the legacy heartbeat correlate replies by identifier;
queue requests additionally require the SetState type, except that a same-identifier
error reply also settles them (#10).

### Artwork identity, caching and privacy

`AppleTV.requestArtwork(width = 400, height = 400)` still returns `Buffer | null`.
`requestArtworkInfo({ width, height, signal, remote })` adds a structured result:
`{ id, bytes, mimeType, width?, height?, source }`, or `null` for absent/unrecognized
artwork. `DeviceSession.execute('requestArtworkInfo', options)` supports MRP providers.
Size hints are non-negative integers. If exactly one MRP hint is `0`, the positive
hint sets both bounds. The default for an omitted library option is still 400.
Receivers may ignore them. MIME/dimensions come from PNG/JPEG/GIF/WebP headers, then
device-reported dimensions when unknown; images are not decoded or authenticated.

The opaque ID is scoped to device/item and the advertised artwork identifier,
falling back to the image bytes. Each client keeps at most eight device-artwork
entries and 16 MiB, keyed by selected app/player/item and requested dimensions;
individual images are capped at 4 MiB. Unknown-item results, misses and URL results
are not cached. Item changes, track metadata updates and disconnect clear the cache; disconnect also
cancels pending artwork operations. Returned buffers are independent of cached
storage. Abort stops waiting and prevents fallback/cache insertion; an already-sent
MRP queue request may still finish in the transport.

External artwork URLs are **never fetched by default**, including the Buffer API.
Callers must explicitly authorize exact HTTPS origins on each structured request:

```typescript
const image = await atv.requestArtworkInfo({
  width: 600, height: 0, signal: controller.signal,
  remote: { allowedOrigins: ['https://images.example.com'], maxBytes: 1024 * 1024, timeoutMs: 3000 },
});
```

Fallback uses only the current item's `metadata.artworkURL`, not file URLs or URL
templates, and only when embedded artwork is absent/unrecognized. It rejects
userinfo, non-HTTPS/non-443 URLs, fragments, redirects, compressed responses and
non-public destinations. DNS results must all be public IPv4 and the checked
address is pinned to the request; IPv6-only hosts are intentionally unsupported.
The complete download, including DNS, defaults to five seconds (maximum 30 s)
and 4 MiB; callers may lower either limit. Invalid/disallowed URLs, network/policy
failures and cancellation reject rather than silently fetching elsewhere.
No pairing credentials, cookies, authorization headers or device request headers
are forwarded. The authorized server still learns the client's IP and the
artwork URL (which can reveal listening/viewing activity); choose a trusted origin.
URL results are not cached, so a later caller cannot bypass a stricter policy.

Hardware has not been exercised for this API; image metadata, cache behavior and
network restrictions are covered by isolated tests.

### MRP diagnostics

Register `mrpDiagnostic` **before** `connect()` on an existing `AppleTV` instance.
Import `MRPDiagnostic` as a type from `node-appletv-remote` when annotating listeners.
Use a bounded capture connection; its in-memory token map keeps the 1024 most recently used identifiers (LRU), so recurring client/player tokens stay stable while request identifiers churn.
The event emits only relevant init/state message types (including the
GetVolumeControlCapabilities request, volume capability replies and changes, the GetVolume
request and reply, and tvOS 26
types 104/105), direction, opaque
connection-local request/client/player tokens, and `matchedRequest` on receives
(type plus identifier match before dispatch). Missing identifiers remain omitted;
no default route is invented. Tokens allow equality comparisons within a connection,
not identification across devices/sessions. It excludes CryptoPairing, keys, auth
frames, device names/addresses, keyboard text, metadata, artwork and item identifiers.
Send entries indicate an attempt, not successful receipt by the TV. Diagnostic
observer exceptions are reported with a fixed message, never their error content,
and do not interrupt protocol delivery. No trace is persisted by the library. This is not a
raw packet dump; do not share the separate `message`/`playbackQueue` payloads or logs
from verbose auth tooling.

## Apps, accounts and power (Companion)

```typescript
await atv.connectCompanion(companionCredentials);

const apps = await atv.appList();            // [{ name, bundleId }]
await atv.launchApp('com.netflix.Netflix');  // or a URL: 'https://youtube.com/watch?v=...'

const accounts = await atv.accountList();    // [{ name, id }]
await atv.switchAccount(accounts[0].id);

await atv.fetchPowerState();                 // PowerState.On / Off / Unknown
atv.subscribePowerState();                   // then listen for 'powerState'
// With only MRP connected, power comes from DeviceInfo.logicalDeviceCount (0 asleep), pushed on every sleep/wake.

await atv.guide();  // also channelUp, channelDown, pageUp, pageDown, screensaver

// Text input into the focused field; each resolves with the field's resulting text
await atv.setText('apple tv');               // 'apple tv'
await atv.insertText(' remote');             // 'apple tv remote'
await atv.getText();                         // read without editing
await atv.clearText();                       // ''

// Is a text field focused? import { KeyboardFocusState } from 'node-appletv-remote'
atv.textFocusState;                          // KeyboardFocusState.Focused / Unfocused / Unknown
atv.on('textFocusState', (state) => {});     // fires when focus changes (session opened by connectCompanion)
await atv.fetchTextFocusState();             // re-ask the TV; also updates atv.textFocusState
```

Text input uses Companion RTI: restart the text session (`_tiStop`/`_tiStart`), read the session UUID and current text from the reply, then send `_tiC` edits. A tested Apple TV ignored the older MRP `TextInputMessage`, so text input now needs `connectCompanion()`, and it rejects with `No text field is focused` instead of silently succeeding. `deleteText()` still sends the MRP Delete action.

Text focus comes from the same RTI session: a `_tiStart` reply carries a `_tiD` archive only while a text field is focused. `connectCompanion()` sends `_tiStart` after remote-service and TVRC initialization, because the TV pushes `_tiStarted`/`_tiStopped` events only to clients with an open RTI session; a TV that rejects it just emits `companionError` and leaves the state `unknown`. Every `_tiStart` reply (from connect, `fetchTextFocusState()` or a text edit) and every `_tiStarted`/`_tiStopped` event updates `textFocusState`, which emits only on change. It starts as `unknown` and returns to `unknown` when Companion closes. This is fixture-tested only; whether a given tvOS version pushes these events to this client is not hardware-verified (tracked in #30). The MRP `keyboard` event is separate and only fires on devices that still send KeyboardMessage.

`connectCompanion()` sends `_systemInfo` after pair-verify. Without it, a tested Apple TV answers app, account and power requests with "No request handler", so a rejected `_systemInfo` fails the connect. It registers the existing touch/`com.apple.tvremoteservices` session before `TVRCSessionStart` (`ProtocolVersionKey` `1.2`), as required by [pyatv #2855](https://github.com/postlund/pyatv/pull/2855). Registration failure rejects setup rather than exposing an unusable client. Older TVs may reject `TVRCSessionStart`, which remains best effort. The touch session's `_sessionStop` can return "Session not found" when an AirPlay/MRP connection is also open; `stopTouch()` treats that as already stopped. Verified on hardware ([tested models](https://github.com/energee/node-appletv-remote/blob/main/README.md#tested-on)).

## Connection and request lifecycle

MRP requests match the outgoing message UUID and, when one is given, the expected response type
(media commands match by UUID only), so concurrent
same-type replies can arrive out of order. Unsolicited updates remain visible as events;
the DeviceInfo handshake separately accepts a type-based, identifierless response.
HTTP/RTSP setup replies have a fixed 5-second timeout; MRP replies default to 5 seconds. RTSP replies match
CSeq; Companion replies match their transfer ID.

Transport loss, authentication failure, decrypt failure, or write errors invalidate the
connection and reject pending requests, including pre-authentication waiters. AirPlay
reports errors from control, event, and data channels through `error`; Companion uses
`companionError` on AppleTV. AppleTV forwards `error` only when observed; pending operations still reject without an error listener. Register a listener to observe asynchronous failures. The FEEDBACK
heartbeat never overlaps another heartbeat. The CLI registers an AirPlay error listener before
setup and reports asynchronous transport errors instead of crashing. Low-level connection
classes emit `error` only when a listener exists; pending work still rejects and `close`
still fires without one. There is no automatic reconnect or retry.

`await atv.close()` shuts down local sockets without RTSP TEARDOWN. If touch was started,
it first cancels the gesture and attempts Companion touch/session cleanup (an unfinished touch startup is abandoned, not awaited); that cleanup
is best-effort: failures are ignored and close still closes both transports and resolves (call `stopTouch()` first to observe
teardown errors; both are retained there in an AggregateError). Without touch registrations, socket shutdown is immediate. Explicit close resets runtime availability once and notifies after both transports are cleared.
Repeated close is safe. A second connect on
an open or connecting connection rejects. Close cancels pending TCP setup as well as
protocol waiters; await the canceled setup promise before reusing a low-level connection
instance. AppleTV can install a replacement immediately; stale instance events and failures
cannot clear it or forward stale state/events into it. In-flight MRP decoding is discarded
when its session closes, even if the transport instance reconnects. Messages batched in one
DataStream frame are handled in order, each after the previous finishes. State listeners run before
request waiters resume (also when a listener throws); user listener exceptions are not
swallowed as decode failures. Socket-dispatched listener exceptions surface as uncaught
exceptions, not unhandled promise rejections.
Intentional close suppresses late write errors. Synchronous Companion write failures throw
as well as terminating the session. Invalid HTTP/RTSP
Content-Length values, headers over 64 KiB, bodies or DataStream frames over 16 MiB, and acknowledgment encryption/write failures terminate the session
rather than hanging or escaping socket callbacks. DataStream sizes smaller than the 32-byte
header reject instead of leaving a non-progressing receive loop. `close` (or `companionClose`) fires only
after the matching `connect` (or `companionConnect`); a failed or canceled setup reports only through its rejected promise. Failed setup
does not leave a command-capable AppleTV connection. A queue-request timeout is not proof that
nothing is playing; only the device's error 35 reply is (#10).

## Button actions, gestures, and audio routing

These library APIs are protocol-tested; MRP button modes, touch swipes and output add/remove were exercised on hardware (#30). The CLI exposes them as `command <key> [action]`, `click`, `swipe` and `output`.

```typescript
await atv.up('doubleTap');
await atv.home('hold'); // same one-second hold as homeHold()
await atv.guide('hold'); // Companion buttons also accept actions

// Companion must be connected. Touch/service registration starts lazily.
await atv.touchAction(100, 100, TouchAction.Press);
await atv.touchAction(500, 100, TouchAction.Hold);
await atv.touchAction(500, 100, TouchAction.Release);
await atv.click('doubleTap');
await atv.swipe(100, 500, 900, 500, 250, abortController.signal);
await atv.stopTouch(); // close() also releases and stops registrations

console.log(atv.outputDevices); // current selected outputs [{ name, identifier }]
atv.on('outputDevices', devices => console.log(devices));
const [speaker] = await scan({ filter: d => d.name === 'Kitchen' });
await atv.addOutputDevices([speaker.airplayPsi!]); // the speaker's AirPlay psi
await atv.removeOutputDevices([speaker.airplayPsi!]);
await atv.setOutputDevices([speaker.airplayPsi!]);
```

Import `TouchAction` from the package; `InputAction` and `OutputDevice` are exported types. HID button methods accept `'singleTap'` (default), `'doubleTap'`, or `'hold'`. MRP taps preserve the existing 50ms press and flush; each double tap repeats that complete sequence, and hold lasts 1000ms. Existing Companion button taps release immediately; touch clicks use 20ms taps or 1000ms holds and phase 5. Media commands, wake/suspend, skip commands, and the fixed `home_hold` alias reject non-default action arguments to `sendKeyCommand`.

Touch coordinates must be integers in 0..1000; swipes require an integer duration of 1..60000ms and interpolate at 16ms intervals. Hold/release require an active press. Overlapping high-level gestures and a second press without release are rejected. Close/stop also cancel held clicks; close both connections before explicitly reconnecting Companion. Abort rejects the swipe and releases its finger while still connected; disconnect invalidates local session state rather than pretending to send cleanup on a dead connection. Gesture completion means events were transmitted, not that a visible Apple TV action was confirmed.

Output listing reflects DeviceInfo/DeviceInfoUpdate selected groups, not discovery of available speakers. Routing IDs are each receiver's AirPlay `psi` TXT value, exposed by `scan()` as `airplayPsi`; on tvOS 26 its MAC-style `deviceid` and its `pi` are ignored and the operation times out. IDs must be unique nonempty strings; only `setOutputDevices([])` accepts an empty list. One routing operation may be pending at a time. Routing sends `ModifyOutputContextRequest` (message type 48, protobuf extension 52), with both regular and cluster-aware device IDs. Types 65 (`UpdateOutputDevice`) and 66 (`RemoveOutputDevices`) are not routing acknowledgements; unsolicited messages of these types neither confirm nor reject an operation. A nonzero envelope error rejects routing only when its identifier matches the outgoing UUID, regardless of message type. Routing resolves once the reported group matches the operation (immediately if it already does; for `set`, the reporting group leader is not counted unless requested), and rejects on failed transmission/connection close or lack of confirmation within five seconds. It never optimistically changes the output list. A successful write or non-error envelope alone is not confirmation.

Button actions, touch clicks and swipes, cancellation release, and output add/remove are hardware-verified; `setOutputDevices` and UUID-correlated routing errors are not (see [Status](../README.md#status)). No hardware or stored credentials are accessed by the regression tests.

## Events

```typescript
atv.on('nowPlaying', (info) => console.log(info.toString()));  // NowPlayingInfo
atv.on('volume', (level) => {});           // 0–100; undefined when absolute volume is lost
atv.on('powerState', (state) => {});       // after subscribePowerState()
atv.on('supportedCommands', (cmds) => {}); // SupportedCommand[]
atv.on('playbackQueue', (queue) => {});
atv.on('keyboard', (kb) => {});            // MRP KeyboardMessage focus (older tvOS)
atv.on('textFocusState', (state) => {});   // Companion RTI focus; KeyboardFocusState, after connectCompanion()
atv.on('message', (msg) => {});            // every raw MRP message; not sanitized
atv.on('mrpDiagnostic', (d: MRPDiagnostic) => {}); // opt in before connect; safe routing tokens
atv.on('close', () => {});
atv.on('error', (err) => {});
```

`Message.type` is the numeric discriminator sent on the wire, even when `MessageType`
does not name it, so `toString()` shows `Unknown(n)` with the real number. A message
without a type field also reports type 0 (`Unknown(0)`); test `'type' in msg.payload`
to tell it from a real type 0. tvOS 26
also sends `PlayerClientProperties` (104, extension 86), `OriginClientProperties`
(105, extension 87), `UpdateOutputDevice` (65, extension 69, identity and volume
descriptor fields only) and a `uniqueIdentifier` UUID on every envelope (field 85).
A message with no type field, only `identifier` and `uniqueIdentifier`, also arrives on
connect.
