# Media URL playback and audio streaming

AirPlay 2 URL playback (`AirPlayPlaybackSession`), explicitly selected legacy HTTP URL playback (`LegacyAirPlayPlaybackSession`), and PCM audio streaming (`RaopStream`).

## Session-owned streaming

`DeviceSession` retains the standalone providers and adds `playUrl`, `playFile`, and
`streamPcm`. Use `transports: {}` for a streaming-only session without opening a
remote-control connection. Playback uses the AirPlay address/port and `credentials.airplay`;
PCM uses only `raopAddress`, `raopPort`, and `raopTxt`. Modern PCM reuses the same
receiver's AirPlay pairing, or explicit `credentials.raop.hap`. Legacy PCM accepts
only `credentials.raop.legacySeed` and/or `.password`; it never receives HAP keys.
Discovery associations are unauthenticated: callers must trust the selected receiver.

```typescript
import { connectDevice, wavPcm } from 'node-appletv-remote';
import { createReadStream } from 'node:fs';

const session = await connectDevice(device, {
  credentials: { airplay: credentials }, transports: {},
});
try {
  const cancel = new AbortController();
  const movie = await session.playFile('/media/movie.mp4', 0, {
    signal: cancel.signal, startupTimeoutMs: 15000,
  });
  // playUrl(url, seconds, options) has the same ownership/cancellation policy.
  console.log(await movie.getStatus());
  await movie.stop(); // also closes the temporary local-file listener

  const audio = session.streamPcm(wavPcm(createReadStream('/media/track.wav')), {
    volume: 50,
  });
  await audio.completion; // finite source, silence tail, and bounded teardown
} finally {
  await session.close();
}
```

Exactly one owned stream is allowed, including setup: overlapping attempts reject,
rather than interrupting or queueing behind the first. `activeStream` exposes its
handle. URL/file methods resolve on acceptance (or opt-in confirmed startup), not
completion. Their handle's `completion` settles on stop, confirmed end, or failure;
`idle` alone never proves completion. PCM returns its handle immediately and its
`completion` rejects on abort, authentication, source, or transport failure.
`stop()` waits for cleanup (PCM cancellation remains visible on `completion`).
An AbortSignal cancels setup as well as active playback. `session.close()` cancels
and cleans up owned resources even during setup; it is idempotent. Keep the session
open while playing. No failed operation is replayed or downgraded.

At this entry point URL/file playback uses modern AirPlay; standalone explicit
legacy HTTP playback remains available below.

### Active controls and externally started playback

While a stream is owned (including setup), generic `session.execute('stop')` stops
that stream. RAOP absolute `setVolume` and `setStreamMetadata` go only to its sender,
even if the session normally prefers Companion for volume. Accepted volume is a
sender setting, not receiver-observed volume. RAOP volume availability is `unknown`
until dispatch because the standalone sender may still be setting up; a rejected
command never falls back to Companion/MRP. URL playback does not expose volume.

Play, pause/resume, toggle, next/previous, skipping, seeking, shuffle/repeat, relative
volume, output routing, queue and artwork operations are unavailable for owned streams and reject
without dispatch to an unrelated app. Do not use `getState` (raw MRP state) for a
stream: `getNowPlaying` and `nowPlaying` return its normalized sender snapshot.
PCM metadata/duration come from stream options; Buffer sources additionally provide
sample-count duration. The PCM handle's `senderProgress` exposes the immutable
paced-frame snapshot independently of receiver state. `featureSnapshot()` reports
the stream's protocol for owned operations, not an unrelated control provider.
No receiver playback state, elapsed position or rate is
invented from a wall clock or source delivery. URL status is updated explicitly by
the playback handle's `getStatus()`. `idle` still does not release ownership.

`streamOwnership` emits the active handle, or `undefined` on release.
`featureAvailability` also notifies on both transitions, with `{ stream: 'raop' |
'airplay' | undefined }`; query individual operations for current availability.
Normal control-provider preferences and their latest snapshots resume after natural
completion, stop, setup failure, abort or close. Stale stream callbacks cannot
replace a later owner. Device power, navigation and text input remain device controls.

Externally started playback does not acquire session ownership: normal MRP/Companion
routing continues, and the session does not pretend it can stop a sender it does
not own. Closing a session only stops streams created through that session.

## Media URL playback (AirPlay 2)

```typescript
import { AirPlayPlaybackSession } from 'node-appletv-remote';

const playback = new AirPlayPlaybackSession(device.address, device.port, credentials);
try {
  await playback.playUrl('https://media.example/movie.mp4', 12.5); // start seconds
  const status = await playback.getStatus(); // playing / paused / idle, duration, position, rate
  // Keep this session open while playing; poll getStatus() as needed.
} finally {
  playback.close(); // stops playback; releases TCP, event, UDP timing and heartbeat resources
}
```

This is actual authenticated media playback, not `launchApp(url)`. The receiver must be able to fetch the HTTP(S) URL directly; web pages and app deep links are not media URLs. AirPlay HAP credentials are supplied by the caller; this API does not read credential files or pair automatically. Each session starts one URL and cannot be reused after closing. `playUrl` resolves when the receiver accepts the setup/play/rate requests, not when playback completes. `idle` means the receiver reports no duration and can also mean startup buffering, so it is not proof that playback ended.

To require receiver-confirmed startup instead, pass `playUrl(url, position, { startupTimeoutMs: 15000 })`.
The optional deadline starts after the queue/rate commands are accepted. `playing` or `paused` on the
authenticated event channel confirms startup; `loading`, `idle`, and HTTP 200 do not. A timeout,
receiver error event, connection loss, explicit `close()`, or `stopped` before startup rejects the
pending call and closes the session. Timeout means startup was not confirmed, not that the URL is
necessarily invalid. There is no retry or local URL probe. Omit the option to retain queue-accepted
semantics; this deadline does not bound total playback or replace the five-second request timeouts.
`startupTimeoutMs` must be an integer from 1 to 2147483647; invalid options reject before opening
sockets or local files. Receiver error events retain their code/domain in the error message and
also surface from subsequent `getStatus()` calls.

### Local files

`playFile(path, position?, { address?, startupTimeoutMs?, delivery? })` serves one local file
through a temporary, random HTTP URL. For `.mp4` video it uses `ffmpeg` on `PATH` to
remux the video and optional audio to HLS without re-encoding. Preparation needs
temporary space for a private copy of the source plus the complete HLS presentation;
the source copy is removed before playback starts.
Use `delivery: 'direct'` for the original bytes (the default for other extensions),
or `delivery: 'hls'` for an MP4 with a different name. The optional startup deadline
starts after preparation and queue acceptance. Failure closes the listener:

```typescript
const playback = new AirPlayPlaybackSession(device.address, device.port, credentials);
try {
  await playback.playFile('/media/movie.mp4', 12.5, { address: '192.168.1.20' });
  // Keep the session open while the receiver may fetch or seek the file.
} finally {
  playback.close();
}
```

The listener binds the supplied concrete local IPv4/IPv6 address or the interface
selected by the OS route to the receiver. The random URL grants access on the LAN:
do not log or share it. GET/HEAD serve only the generated playlist and segments or
the original file (with single-range support). Unsupported codecs are not converted.

The listener remains available while the receiver reports `loading`/`idle`, because that can be startup or re-fetching rather than completion. It is shut down on `close()`, playback/setup failure, listener/read errors, or a receiver-confirmed `stopped` state. If the receiver never confirms completion, the caller owns the session and must call `close()`.

`close()` also cancels local-file preparation, including an active FFmpeg remux, and aborts pending
control/event TCP setup. The pending playback call rejects and its owned streams, file
handles, and listener are closed; temporary snapshot removal follows listener shutdown.
Canceled setup never starts a later playback connection.

Timing replies are restricted to the connected TCP peer address and, when returned by SETUP, its timing port. Only 32-byte RTP timing requests (payload type `0x52`, or `0xd2` with the marker bit) are answered, whatever their first (version) byte; the reply echoes that byte. Other 32-byte packets get no reply. UDP timing-reply send errors are ignored; timing socket failures still close the session.

HTTP errors, connection loss, malformed status, and `playbackInfo` media errors reject and close the failed session. Background heartbeat failures close the session and surface on the next `getStatus`. Requests have a five-second timeout (including URL acceptance); receivers taking longer to probe media will fail. Replies are limited to 1 MiB; duplicate Content-Length framing headers and all Transfer-Encoding responses are rejected. A rejected queue command is surfaced immediately; the authenticated SETUP sequence is not retried.

The implementation uses same-socket HAP verification, NTP/event SETUP, feedback, RECORD, then a remote-control stream SETUP (type 130) whose `/command` requests queue the item (`insertPlayQueueItem`), set the rate and ask for `playbackInfo`; the receiver pushes state on the event channel. tvOS 18+ answers the older `/play` + `/playback-info` flow with HTTP 500. Stop closes the dedicated connection; it does not send a teardown command. Tests use a synthetic loopback receiver and generated keys; hardware results are below. IPv6 receivers are supported: the timing socket binds the matching family and the Host header and RTSP URI bracket the literal. Legacy AirPlay 1, mirroring, DRM, and transcoding are not supported.

### Known limitations

**Progressive MP4 does not play on Apple TV HD (AppleTV5,3) or Apple TV 4K 1st gen (AppleTV6,2) on
tvOS 26.6 (23L773). HLS plays.** Measured on both TVs in October 2026:

- With `playFile` in direct mode, the TV fetches the whole file (`Range: bytes=0-1`, then the rest) and makes the
  item current, but `playbackInfo` stays `readyToPlay: false` and the screen stays black. H.264
  Main/High with AAC-LC and faststart MP4s all behave the same, and so does `video/mp4` instead of
  `application/octet-stream`.
- With `playUrl` and a public MP4 (http or https), the TV does not fetch it. It sends the sender an
  `unhandledURL` request on the event channel (asking the sender to load the URL), which this library
  does not answer, and stays `loading`.
- Apple's HLS example stream (`img_bipbop_adv_example_fmp4/master.m3u8`) reaches `playing` on both.
- pyatv's tvOS 26 rework (robkochman `8144c77c`, from pyatv PR #2846) stalls the same way on these
  TVs; its testers report MP4 playing on Apple TV 4K (3rd gen) on tvOS 26.5 and 27.0.

Use HLS for these models. Answering `unhandledURL` by proxying the media through the sender may make
MP4 work; it is not implemented.
Unreachable or unsupported URLs may never produce a receiver error (#45); use `startupTimeoutMs`
to reject boundedly if the receiver never confirms startup.

### Experimental seeking (#44)

`await playback.requestSeek(30)` requests an absolute position in seconds on the
current playing or paused item. It checks `getStatus()` first, rejects while idle,
and re-sends a positive playing rate after the seek unless a pause or stop was observed.
Wait for each seek to finish before requesting another; overlapping seeks reject.
It neither requeues the URL nor restarts a paused item. When the receiver reports
resumed playback, the sender checks for a rollback to the old position and corrects
it once. Check subsequent `getStatus()`
positions: HTTP success alone does not mean the playhead moved.

On tvOS 26.6, earlier unscoped `seek` and `seekToTime` requests returned 200 without
a jump. The new request uses the original item UUID and a separate `SeekID`, following
[a smart-TV implementation](https://github.com/abdelaziz-mahdy/dart_cast/blob/ceca1fd82dab538f688dcf6748ab300e076d3222/lib/src/protocols/airplay/airplay_media_controller.dart#L552-L573).

On Apple TV 4K (AppleTV6,2) running tvOS 26.6.1, Apple's HLS sample jumped
from 48 seconds to 2:00 and continued playing. After pausing at 2:19, seeking
back to 0:30 displayed the new frame and kept playback paused. The position
remained at 30 seconds with rate zero for 24 seconds. An earlier run showed a
spinner despite correct status readings; it did not recur in the step-by-step
test. Receiver status alone does not confirm that a frame is visible.

## Legacy AirPlay URL playback (experimental, #82)

`LegacyAirPlayPlaybackSession` is a separate, explicitly selected HTTP protocol. It is
not a fallback from failed AirPlay 2 authentication or playback, and no TXT/version
heuristic selects it automatically. The receiver must fetch the HTTP(S) media URL itself.

```typescript
import { LegacyAirPlayPlaybackSession } from 'node-appletv-remote';

const playback = new LegacyAirPlayPlaybackSession(device.address, device.port);
try {
  await playback.playUrl('https://media.example/movie.mp4', 12.5, { duration: 120 });
  const status = await playback.getStatus();
} finally {
  playback.close();
}
```

Omit credentials only for a password-free receiver. For legacy PIN verification, pass
the caller-held `{ clientId, seed }` returned by `LegacyPairSetup` as the constructor's
third argument. The seed-derived two-message `/pair-verify` runs on the control socket
before `/play`; it reuses the legacy RAOP proof routine. HAP credentials are not interchangeable.
An unsupported verification reply or HTTP 401 fails closed; HTTP password Digest is
not implemented or inferred from the RAOP protection space.

`position` is seconds. A nonzero value requires known positive finite `duration` and
cannot exceed it; the sender converts to legacy `Start-Position` in `0..1`. Each
session accepts one URL, including during concurrent starts. `playUrl` resolves on
the receiver's HTTP acceptance, not confirmed startup or playback completion.

The separate reverse socket requests `PTTH/1.0` with `X-Apple-Purpose: event` and the
control connection's session identifier. Repeated `X-Apple-Session-ID` headers
or a different nonzero ID on an event fail the session. A missing or all-zero
ID is treated as unscoped.
It acknowledges documented video notices;
an active session's `stopped` notice closes both sockets after the acknowledgement.
Status comes from XML `/playback-info`. Frames are limited to 1 MiB, requests time
out after five seconds, and malformed/framing/connection errors fail the whole
session. Only the canonical external Apple plist DTD is accepted; internal subsets,
entities and binary plist bodies are rejected. There is no local-file server,
polling loop, `/rate` or `/scrub` API. `close()` releases local sockets and waiters;
it does not send `/stop` or guarantee the receiver's resulting playback state.

Actual TCP peers verify password-free play, XML status, fragmented/coalesced reverse
events, seed proof, rejection and cleanup. Physical password-free and PIN-paired
legacy receivers are still unverified; loopback acceptance does not establish a
receiver/media compatibility list. This does not change the tvOS 26.6 MP4 limitations above.

## RAOP and AirPlay 2 audio (experimental, partial #22)

`RaopStream` sends actual paced UDP audio, not a playback stub. It is a separate
one-shot API, not `AppleTV`/MRP playback. Two profiles are supported, automatically chosen from the
receiver's TXT record unless overridden per session: **legacy** receivers accepting unencrypted PCM/L16 over IPv4
UDP, with optional legacy PIN pair-verification, and **AirPlay 2 realtime** audio to
HAP-paired receivers (current Apple TVs), described below.
Hardware status: AirPlay 2 realtime audio, RAOP discovery and `wavPcm` are verified on the
[tested models](https://github.com/energee/node-appletv-remote/blob/main/README.md#tested-on); legacy receivers
and legacy PIN pairing are verified only against loopback tests. Session-only transient
pairing is implemented for eligible AirPlay 2 advertisements but HomePods and other receivers
needing transient pairing are not hardware-verified.
AirPlay 2 buffered audio, RSA/FairPlay/MFi authentication,
ALAC and multiroom are excluded. Live HTTP radio uses the explicit adapters below.
Legacy password authentication is library-only
and limited to the MD5/no-qop profile below. `atv raop-stream` wraps this PCM-only
API with finite input adapters: PIN-less legacy receivers need no selector; AirPlay 2
requires `--device <paired-selector>` for existing AirPlay HAP credentials. That option
rejects a legacy advertisement rather than ignoring the requested authentication.
There is no credential matching by IP, automatic pairing or second credential store.
The public `openRaopInput` and `streamRaopInput` adapters decode/resample other files and
HTTP(S) audio outside `RaopStream` using an installed `ffmpeg`.
Tag-readable finite local files, including MP3, FLAC and well-formed WAV, provide
metadata/artwork/duration before streaming. Raw PCM, remote inputs and malformed WAV
conversion paths do not invoke local-file tag parsing.

`extractRaopMetadata(path, explicit?)` returns `{ metadata, duration? }` for finite local
files using `music-metadata`. Explicit caller fields override extracted title, artist,
album, and artwork. Embedded artwork must be a structurally declared JPEG no larger
than 1 MiB; other or oversized covers are omitted, not converted or relabeled.
Pass the result as `RaopStream.stream(source, options)` options. Receiver `md`
capabilities gate text (`0`), artwork (`1`), and progress (`2`) before source ownership.
Initial progress and JPEG artwork are sent after SETUP and before RECORD with the
first RTP timestamp; text metadata is sent during active playback. Progress uses
rounded 44.1 kHz frame counts and wraps at 32 bits. `setMetadata()` updates text
and/or JPEG artwork during playback.
The existing tag dependency is ESM `music-metadata` (MIT); it is not an audio decoder.
Cover parsing is skipped there and read separately with bounded container lengths,
declared JPEG MIME/signature checks and a 1 MiB image limit. Explicit artwork avoids
reading an embedded cover. FFmpeg remains an external executable, not a bundled dependency.
Parser duration is an estimate, not necessarily sample-exact decoded duration; the
MP3 smoke fixture differed from gapless PCM by one encoded frame.

Compiled CLI loopback verification used actual FFmpeg and HTTP inputs, explicit paired
identity selection, independently decrypted PCM, text/JPEG/progress requests, SIGINT,
missing-credential cleanup and HTTP failure. Its discovery boundary was synthetic.
Separately, the actual paired CLI streamed local MP3, local FLAC and HTTP MP3 to
AppleTV6,2 / recorded tvOS 26.6; the operator confirmed all three were audible.
A native SIGINT run stopped active RTP transmission and closed its FFmpeg decoder.
These observations cover #79, not the broader HomePod/legacy receiver matrix or
receiver metadata display. One later replay failed discovery before sending audio;
successful audio runs do not imply discovery always succeeds.


On tvOS 26.6, text/artwork/progress requests were accepted without visible metadata
display. Protocol acceptance is not proof that a receiver displays the supplied tags.

`scan()` browses `_raop._tcp` and fills `raopAddress`, `raopPort` and `raopTxt` (see
[Discovery](internals.md#discovery-and-transport-selection)). End to end, discovering a receiver and
playing a WAV file takes only library calls:

```typescript
import { createReadStream } from 'node:fs';
import { scan, RaopStream, wavPcm } from 'node-appletv-remote';

const device = (await scan({ until: d => d.name === 'Living Room' && !!d.raopPort }))
  .find(d => d.name === 'Living Room' && d.raopPort);
if (!device) throw new Error('No RAOP receiver named Living Room');

// AirPlay 2 receivers (features bit 38/48, e.g. Apple TV): { credentials } from PairSetup / atv pair.
// Legacy PIN receivers (sf 0x8/0x200): { legacySeed } from LegacyPairSetup. PIN-less legacy: {}.
const auth = { credentials };
const sender = new RaopStream(device.raopAddress!, device.raopPort!, device.raopTxt!);
await sender.stream(wavPcm(createReadStream('tone.wav')), { ...auth, volume: 50 });
```

mDNS associations are not authenticated: a spoofed advertisement can supply any
endpoint and TXT record. You can also supply an explicit endpoint and TXT record.

Legacy receivers need an IPv4 endpoint and their actual `_raop._tcp` TXT record. Required
capabilities are `cn` containing `0` (PCM), `et` containing `0` (unencrypted), `tp`
containing `UDP`, `sr=44100`, `ss=16`, and `ch=2`.
`sf`/`flags` are parsed as hexadecimal: PIN/legacy-pairing bits `0x8`/`0x200`
require a caller-supplied `legacySeed` (from `LegacyPairSetup`, below).
`pw=true` or password bit `0x80` requires an explicit nonempty `stream(source, { password })`;
the option is rejected for AirPlay 2. Unsupported access modes `act=2`/`acl=1` and malformed
flags still fail closed before source ownership.
`ft`/`features` bits 40 or 43 without 38 or 48 fail closed in the constructor.
Text metadata additionally requires `md` containing `0`.
Other negotiation and non-200 responses fail closed (except optional feedback),
without reading stored credentials.

An explicitly supplied legacy password enables one Digest challenge on the first
`ANNOUNCE` even if the TXT record did not advertise a password. Authorization is
never sent preemptively.
Only the evidenced MD5/no-qop form is supported: the received realm and nonce, optional
opaque, exact method/URI, and username `iTunes` determine the response. The same ANNOUNCE
body is retried once on the same connection with a new CSeq; repeated 401 is an
authentication rejection, not proof that the password is wrong. Unsupported algorithms,
qop, charset, stale challenges, duplicate parameters or multiple challenges reject.
No later action is retried, and passwords/challenges are not persisted or logged.
Digest does not encrypt legacy audio or control: use only on a trusted LAN.
This path has independent RFC 2069 vectors and an authenticated, paced PCM loopback
smoke; audible interoperability and sanitized challenge capture on a compatible physical
receiver remain unverified (#81). The [legacy trace](https://nto.github.io/AirPlay.html#7-password-protection)
documents the challenge flow; the API does not add HAP, FairPlay, or ACL support.

`ft`/`features` bit 38 or 48 selects the AirPlay 2 profile instead (current Apple
TVs and HomePods). The legacy-only checks above (`cn`, `et`, `tp`, `sr`/`ss`/`ch`
and the `0x8`/`0x200` seed rule; Apple TVs advertise `flags=0x244`) do not apply to
it; password and access-control bits still fail closed. Retained HAP `credentials`
from `PairSetup` take precedence for AirPlay 2. Without them, the same profile must
also advertise bit 43 or 48 to permit transient pairing; ineligible advertisements
reject before source ownership. `credentials` on legacy receivers and `legacySeed`
on AirPlay 2 reject before source ownership. Verification errors never fall back
to another authentication mode.

Transient authentication runs `/pair-pin-start`, then only SRP pair-setup M1–M4 on
the same RTSP socket (HTTP/1.1 without CSeq, HKP 4, transient Flags `0x10`). No M5,
controller identity, long-term pairing or credential-file access occurs. The verified
SRP shared secret derives separate control/event keys and is zeroed after event-key
setup; session keys/counters are never reused across connections. The existing encrypted
SETUP, packet sealing, source cancellation and teardown path is shared with retained pairing.
An independent SRP/encrypted-RTSP loopback receiver verifies this flow and decrypts the
resulting PCM. Actual HomePod/HomePod mini audible playback, volume and cancellation
remain the physical acceptance gate for #77; an Apple TV or synthetic peer is not that proof.

**AirPlay 2 realtime audio** (audible with volume changes on the [tested models](https://github.com/energee/node-appletv-remote/blob/main/README.md#tested-on);
text metadata is accepted but nothing is shown on screen, even with the screen awake; other receivers and the details marked unverified below are untested on hardware). Pass the HAP `Credentials` that `PairSetup` (or `atv pair`) produced for
the receiver:

```typescript
const sender = new RaopStream(address, raopPort, raopTxt); // TXT with features bit 38 or 48
await sender.stream(createReadStream('track.pcm', { highWaterMark: 65536 }), { credentials, volume: 50 });
```

The sender answers NTP timing requests on its timing port from the start, because an
Apple TV queries it before replying to the base SETUP. On the same RTSP connection the
sender runs HAP pair-verify (HTTP/1.1
`/pair-verify` with `X-Apple-HKP: 3`, no CSeq), then encrypts all RTSP traffic with
the `Control-Salt` keys. A binary-plist base SETUP (`timingProtocol: NTP`, the
local timing port) returns `eventPort`; the sender connects the event channel with
`Events-Salt` keys, answers each of its requests with `200 OK`, and makes up to five
connect attempts in total, one second apart, while the connection is refused. A second
SETUP declares one realtime stream (`type: 0x60`, `ct: 1` PCM, `audioFormat: 0x800`, 352 frames per packet,
44,100 Hz, latency 11,025..88,200, a random 32-byte `shk`, and
`streamConnectionID` equal to the request-URI session id) and must return integer
`dataPort` and `controlPort` values in 1..65535. There is no ANNOUNCE or Transport
header. The `Session` header from that reply is used when present (validated like
legacy); otherwise `Session: 0` is sent, as receivers of this profile may omit it.
RECORD and FLUSH (with `RTP-Info`) follow. `POST /feedback` is sent once FLUSH (and any
initial volume/metadata) has been answered, then every two seconds, best effort (failures
are logged, at most one in flight). The reference sends the first feedback right after
RECORD without waiting for replies; this sender's RTSP requests are strictly serialized,
so putting feedback first would hold RECORD for up to 5 s on a receiver that ignores it.
The same serialization means an unanswered feedback request can delay `setVolume` or
`setMetadata` by up to 5 s. RECORD carries `Range: npt=0-` and FLUSH does not, as in the
legacy profile (the reference does the reverse; unverified which a receiver needs). A
receiver-chosen `Audio-Latency` on RECORD is accepted while the fixed 66,150-frame
send schedule is kept. Every audio packet is sealed with ChaCha20-Poly1305 using
`shk`, a per-stream 64-bit counter nonce and the RTP timestamp and SSRC as AAD; the
packet carries the 12-byte RTP header, ciphertext, tag and the counter's 8 bytes.
Resends repeat the stored sealed packet. Sync, timing, volume, text metadata,
cancellation and source handling are the same as legacy. Losing the event channel
(close, error, or a request the responder cannot decrypt or parse) fails the stream;
the reference instead logs per-message failures and ignores the channel closing, so
this is stricter and unverified on hardware. Teardown sends TEARDOWN, then closes the
RTSP and event connections and zeroes `shk`. Other key material is zeroed too: the
pair-verify shared secret and the plaintext stream SETUP body (which carries `shk`) as
soon as setup has used them, and the RTSP and event-channel session keys when their
connections close (also on setup failure).

```typescript
import { createReadStream } from 'node:fs';
import { RaopStream } from 'node-appletv-remote';

// address, raopPort and raopTxt come from scan() (device.raopAddress/raopPort/raopTxt).
const sender = new RaopStream(address, raopPort, raopTxt);
const cancellation = new AbortController();
await sender.stream(createReadStream('track.pcm', { highWaterMark: 65536 }), {
  signal: cancellation.signal,
  volume: 50,
  metadata: { title: 'Track', artist: 'Artist', album: 'Album' },
});
```

`RaopPcmSource` is a Buffer, Node Readable, or `AsyncIterable<Buffer>` containing
**non-empty raw signed PCM16 little-endian, stereo, 44.1 kHz, interleaved
left/right**, with no WAV header (use `wavPcm`, below, for WAV files). Inputs are
finite by default; live radio requires the explicit adapter below. Finite total length
must be divisible by four. Keep
Buffer input unchanged until completion. Async-iterable chunks must be nonempty
Buffers of at most 65,536 bytes; Node Readables are paused and read in bounded
pieces even if Node has coalesced larger internal buffers. Arbitrary sample/packet
boundaries are reassembled. Source staging retains one copied chunk plus one
1,408-byte PCM packet and does not pull another chunk until needed by the paced
consumer. Wire packets and the separately bounded 1,000-packet resend cache add
about 1.42 MB; RTSP headers and bodies each have a 64 KiB cap. Replies use the
shared `parseHTTPMessage` framing (duplicate Content-Length and any Transfer-Encoding
are rejected); the status line and a single matching CSeq are validated locally. Producer/Readable
internal buffering is additional and remains the producer's responsibility. Slow sources
or delayed event loops that fall more than 100 ms behind after playback starts are
resynchronized: pacing re-anchors to the current time and a fresh sync packet is sent,
so the lost time is skipped rather than flooded or aborted. This is not a live-source
jitter buffer; the receiver may hear a gap. Samples become
big-endian L16 on the wire, in 352-frame packets; the last packet is zero-padded. The sender
negotiates ANNOUNCE/SETUP/RECORD/FLUSH, requires UDP unicast receiver ports, and
uses a fixed 66,150-frame latency (1.5 seconds). For legacy receivers other returned
`Audio-Latency` values are rejected rather than silently assumed compatible.

**Sender now-playing.** `sender.nowPlaying` is an immutable snapshot, initially
`{ state: 'idle' }`. Subscribe with `sender.on('nowPlaying', snapshot => …)`.
Active snapshots contain `position` in seconds and available `title`, `album`,
`artist`, and explicitly supplied `duration`. Acknowledged `setMetadata` text updates merge
provided fields; omitted fields retain their values. Text is reflected before a separate
artwork request completes, even if that artwork request later fails. Artwork is not retained
in snapshots. State becomes active after RECORD/FLUSH, before audio starts, and
returns to an empty idle snapshot after EOF/drain, cancellation, or failure cleanup.
Unsubscribe with `off`; retaining an old snapshot is safe.

Position advances by the actual content frames in each successfully sent paced
audio packet (normally 352 frames, about 8 ms), not elapsed wall time or bytes read
ahead. Short final packets count only their content; packet padding and the
1.5-second silence drain tail do not count. Unknown duration remains absent rather
than being guessed; explicit duration is advisory and does not clamp source
progress. During source stalls position freezes. This is **source progress**, not
confirmed audible output: receiver latency, network loss, receiver buffering and
resynchronization can delay or interrupt what listeners hear. Active state during
drain means buffered audio may still be playing, not that receipt or audibility
has been acknowledged. Each one-shot instance starts idle without previous track data.

**WAV input.** `wavPcm(readable)` reads a RIFF/WAVE file and yields its `data` payload
as a `RaopPcmSource` (Buffers of at most 65,536 bytes). Only PCM16 (format 1) stereo
44.1 kHz WAV is accepted; any other `fmt ` throws
`Unsupported WAV: requires PCM16 stereo 44100 Hz`, and a malformed header, a `data`
chunk before `fmt `, or a file that ends before the declared data length throws an
`Invalid WAV` error. Other chunks (such as `LIST`) are skipped, honoring odd-size pad
bytes, and nothing after `data` is read. The Readable is destroyed when iteration
ends. Other formats need the finite adapters below (or an external converter).
The `atv raop-stream` CLI uses the same adapters; see [the CLI reference](cli.md).

### Live Internet radio

```ts
import { streamRaopRadio } from 'node-appletv-remote';

await streamRaopRadio(sender, 'https://radio.example.net/live.mp3', {
  signal: cancellation.signal,
  stallTimeoutMs: 15000,
  onMetadata: ({ title }) => updateDisplay(title),
});
```

`openRaopRadio(url, options?)` is the lower-level owned source API, with the same
`source`, `failure`, and async `close()` lifecycle as finite input. It returns
`live: true`, optional `station` from `icy-name`, and **no duration**. Do not pass a
duration; untyped callers doing so are rejected. Sources accept HTTP(S) streaming
responses, with or without Icecast `icy-metaint`. They request `Icy-MetaData: 1`
and remove interval length bytes and padded metadata before decoding—even when
every field is split across network reads. ICY StreamTitle changes are delivered
to `onMetadata`; UTF-8 and legacy Latin-1 are supported. Zero-length metadata blocks
are ignored; an empty StreamTitle clears the title. Malformed intervals, invalid
field syntax, oversized titles, and incomplete metadata blocks fail the source.

Encoded stations (MP3, AAC, FLAC and other formats supported by the installed FFmpeg)
require `ffmpeg` on PATH. Decoding uses bounded 64 KiB probing and a one-second
analysis window. For explicitly known raw PCM16LE stereo 44.1 kHz stations, use
`format: 'pcm'`; this path has no decoder dependency. Playlists, HLS/DASH,
non-HTTP legacy `ICY 200 OK` status lines, and reconnecting transports are not supported.
Use the station's direct HTTP(S) audio endpoint, not a playlist URL.

`streamRaopRadio` owns the source across receiver setup and playback. It sends the
latest ICY title through `setMetadata` only after RECORD, coalescing read-ahead updates
instead of queuing unbounded promises. Explicit `metadata.title` overrides station
titles; other explicit metadata fields are preserved. A receiver must support RAOP
text metadata for automatic title updates. `onMetadata` is synchronous and can run
before receiver setup; throwing from it fails and closes the source.

The default 15-second stall deadline applies to response headers and each demanded
network read, not time spent paused by downstream backpressure. Change it using a
positive `stallTimeoutMs`. EOF (even clean HTTP EOF), disconnect, malformed metadata,
and decoder failure reject playback, close the request/streams/decoder, and perform
receiver teardown. There is **no automatic reconnect or replay**; a new call is an
explicit new session. Abort or `await input.close()` interrupts pending reads and
stops the decoder using the finite adapter's bounded termination policy.

ICY metadata retains at most 4,080 bytes; PCM is emitted in chunks of at most 64 KiB.
Stream backpressure bounds HTTP/decoder read-ahead, and the existing RAOP packet
pacing is unchanged. The first-packet readiness staging in the convenience helper
adds only 1,408 bytes. Slow stations can produce audible gaps; the packet sender
re-anchors pacing rather than bursting a backlog. Live radio has loopback coverage,
not physical-receiver evidence.

### Finite audio adapters

```ts
import { streamRaopInput, openRaopInput } from 'node-appletv-remote';

await streamRaopInput(sender, 'track.flac', {
  signal: cancellation.signal,
  metadata: { title: 'Explicit title' }, // wins over local-file tags
  duration: 0, // explicit values, including zero, win over extracted duration
});

// For source inspection or custom receiver orchestration:
const input = await openRaopInput('https://example.net/track.wav', {
  signal: cancellation.signal,
});
try {
  await sender.stream(input.source, {
    metadata: input.metadata, duration: input.duration, signal: cancellation.signal,
  });
} finally {
  await input.close();
}
```

Local `.pcm` is raw PCM16LE stereo 44.1 kHz. Compatible local WAV and HTTP WAV with a
compatible `fmt ` within the first 64 KiB need no decoder. Other WAV, MP3, FLAC, and
HTTP(S) encoded audio require `ffmpeg` on PATH; missing decoder support is reported
before receiver setup. Use `pcm:https://…` only for HTTP raw PCM with that exact format.
Malformed WAV may be rejected by the decoder; truncated PCM ends with a partial-frame
error. Remote inputs do not invent tags or duration. Local tags/artwork reuse
`extractRaopMetadata`; explicit metadata fields and duration take precedence.

An adapter owns its HTTP request, file streams, and decoder, not the receiver. It is
one-shot. Always `await input.close()` in `finally`, even if receiver validation fails
before iteration; `streamRaopInput` does this automatically and interrupts receiver
setup on asynchronous source failure. Abort interrupts reads and decoding. Close
is idempotent, destroys streams, sends SIGTERM to an active decoder, and escalates
to SIGKILL after one second if necessary, awaiting child exit. Finite input ends
normally at EOF; this is not an Internet-radio API and ICY input is rejected.

PCM chunks are at most 64 KiB, the HTTP/decoder pipeline uses stream backpressure,
and decoder diagnostics retain at most 8 KiB. Remote URLs are never passed to FFmpeg;
HTTP errors and decoder URL diagnostics do not expose URL credentials or query secrets.
Local-file metadata extraction is not cancellable mid-parser call, but abort is checked
before returning ownership. No physical-receiver verification was performed for these adapters.

```typescript
import { createReadStream } from 'node:fs';
import { RaopStream, wavPcm } from 'node-appletv-remote';

await new RaopStream(address, raopPort, raopTxt).stream(wavPcm(createReadStream('tone.wav')), { volume: 50 });
```

**Per-session streaming settings.** `RaopStreamOptions` accepts
`protocolVersion?: 'auto' | '1' | '2'`, `timingPort?: number`, and
`controlPort?: number`. Omitted version or `'auto'` keeps TXT-based selection;
`'1'` requests legacy RAOP and `'2'` requests AirPlay 2 realtime (not buffered audio).
An explicit version overrides automatic selection only when the advertisement
supports that profile. Legacy mode still requires the advertised UDP/unencrypted
PCM16 stereo 44.1 kHz capabilities and excludes modern-only modes; AirPlay 2 still
requires its advertised feature bits. Password, legacy seed, HAP credentials,
transient eligibility, and access-control checks are unchanged. There is no
authentication downgrade or automatic retry with another version.
`sender.profile` reports automatic selection initially and the selected profile
after source ownership begins.

Timing/control ports are local UDP integers from 0 through 65535; omitted or 0
keeps ephemeral allocation. They must differ when both are nonzero. They are not
receiver ports and do not configure the TCP or audio-data UDP ports. Each socket
binds the local interface selected by the TCP route, and SETUP advertises the
**actual bound ports**, including OS-assigned ephemeral ports. Settings are only
for this `stream()` call; the sender does not read persisted/global settings.
Version and port validation occurs before source ownership. A bind conflict fails
with the socket role, local endpoint and OS error; already-created sockets and the
owned source are released on failure or cancellation. IPv4 endpoints remain
required, including for AirPlay 2; IPv6 and IPv4-mapped IPv6 literals are rejected.

```typescript
await sender.stream(pcm, {
  protocolVersion: '2', credentials,
  timingPort: 6001, controlPort: 6002,
});
```

The TCP route selects the local interface; all three UDP sockets bind only to
that address. Timing requests are accepted only after SETUP validates the receiver
address and timing port; requests before negotiation or from other ports are ignored.
SETUP must return `server_port` and `control_port`; an omitted `timing_port` defaults
to 0 (an explicit `timing_port=0` is treated the same), and
timing requests are then accepted from any port at the receiver address.
Playback uses monotonic deadlines, one-second RTP/NTP synchronization, NTP timing
replies anchored to the same monotonic clock as sync (wall-clock changes do not
step the session clock), and a bounded 1,000-packet retransmission cache. Requests are checked for
length/type and retransmissions are restricted to the negotiated control peer,
with at most 100 packets per request and per second. Optional timing/resend send
errors do not terminate audio. Abandoned RTSP replies are discarded so cancellation
can finish teardown.
Long event-loop or source stalls re-anchor pacing rather than flooding a receiver. A paced silence tail
keeps sync alive until buffered audio drains. `stream()` resolves after the tail
and bounded best-effort TEARDOWN; failures/cancellation reject and close all sockets,
timers and history. An instance cannot be reused. A supplied signal must be an
AbortSignal. Ownership begins after input, options, cancellation and one-shot validation: the caller must not consume a
streamed source concurrently. Rejection before ownership leaves the source with
the caller, who must close it. After ownership, every exit destroys the Readable or
requests the iterator's `return()`, including EOF; custom iterators should make
cleanup idempotent. Cancellation interrupts pending `next()` without
waiting for arbitrary producer code; unresolved `next()`/`return()` operations are
observed but cannot block socket teardown. A custom producer must make those
operations settle itself. Pass the caller's signal to producer I/O too if user cancellation
should interrupt it; the sender does not inject a signal into an arbitrary producer, but internal sender failures cannot abort that caller-owned signal;
use a caller-owned producer controller and abort it in the `stream()` rejection
handler/finally block to cancel producer I/O. Internal cancellation is private.
Pre-aborted calls reject with `Error('RAOP aborted')`; cancellation after ownership
preserves the supplied signal's reason (which can be any value), rather than
promising a uniform `AbortError` across all APIs.

Legacy keepalive probes `POST /feedback` once before audio (AirPlay 2 uses the
two-second cadence above instead). Only a 200 response
starts 25-second periodic feedback, with no overlapping feedback requests. Unsupported
feedback responses disable the initial probe or are best-effort during playback.
A periodic request that times out is logged to stderr with a
`[RAOP]` prefix and playback continues; transport loss and malformed replies still
terminate the stream.
Feedback and sync stop on EOF/drain, cancellation or failure. Receivers rejecting
feedback have no invented fallback keepalive; their long-stream idle-timeout
behavior remains unverified.

While playback is active, `setVolume(percent)` and `setMetadata({ title, album,
artist })` update the receiver. Volume is 0..100, maps linearly to -30..0 dB, and
zero sends -144 dB mute; decimal wire values are rounded to two places. Metadata uses UTF-8 DMAP `mlit`/`minm`/`asal`/`asar` tags
(maximum 4,096 bytes per field). Both methods reject outside an active session.

The L16 network byte order conversion is checked with independent byte fixtures.
Legacy pair-verify sends two raw `/pair-verify`
HTTP/1.1 POSTs before ANNOUNCE on the same socket, using AirPlay/320.20 and no CSeq.
Authentication accepts serialized HTTP replies without CSeq; audio setup and feedback
remain RTSP/1.0 with CSeq correlation. A canceled authentication request closes the
connection, so a late anonymous HTTP reply cannot satisfy a later request. Seed-derived X25519 and Ed25519 keys,
SHA-512-derived AES-CTR key/IV, and receiver ciphertext advancement before the
client signature. Supply `stream(source, { legacySeed })` only with a 32-byte seed
from prior **legacy AirPlay PIN pairing** (`LegacyPairSetup`); HAP `Credentials`, HAP `clientLTSK` and
DMAP GUIDs are not interchangeable. No key/credential files are read automatically.
This legacy exchange proves the client's paired key to the
receiver, does not verify a receiver identity, and enables no transport encryption;
use only on a trusted LAN. Tests use synthetic keys, a verifying loopback peer,
and independent public legacy verification byte vectors.

**Legacy PIN pairing** produces that seed once per receiver. `start()` makes the receiver
show a PIN; `finish(pin)` runs the three `/pair-setup-pin` steps (SRP-6a, RFC 5054 2048-bit
group, SHA-1, username = client id, password = PIN; then the client's new Ed25519 public key,
AES-128-GCM encrypted under the SRP session key) and returns `{ clientId, seed }`:

```typescript
import { LegacyPairSetup, RaopStream } from 'node-appletv-remote';

const pairing = new LegacyPairSetup(device.raopAddress!, device.raopPort!);
await pairing.start();                          // the receiver displays a PIN
const { clientId, seed } = await pairing.finish(pinFromUser);
// Persist clientId and seed yourself; the seed is a secret, like a password.

await new RaopStream(device.raopAddress!, device.raopPort!, device.raopTxt!)
  .stream(source, { legacySeed: seed });
```

A wrong PIN rejects with `Legacy pair-setup failed: wrong PIN or receiver rejected the
proof (HTTP <status>)`, and a receiver proof that does not match rejects too; the HTTP
connection is closed when `finish()` settles. The pairing requests go out without
`X-Apple-HKP` (that header selects HAP pairing instead). Pairing authenticates the PIN
holder to the receiver, but later legacy pair-verify still authenticates only the client
and encrypts nothing, so the trusted-LAN caveat above applies. Tests use a loopback
receiver built on fast-srp-hap's `SrpServer` and fixed SRP vectors with leading-zero `A`
and `S`; **legacy PIN pairing is unverified on hardware** (hardware check H3).

### Operator-run legacy PIN hardware verification (#157)

After building the checkout with `npm run build`, run:

```sh
node scripts/verify-legacy-pin-audio.mjs
```

This is an interactive **physical-receiver test**, not recorded hardware evidence.
It accepts no endpoint or secret arguments and refuses redirected/non-terminal input.
Enter the receiver's actual IPv4 address and advertised RAOP port at the hidden
prompts. Discovery runs only after consent; it must find exactly that endpoint.
No first-device selection, authentication fallback, retries, credential-file access,
or writes to storage occur. mDNS is unauthenticated: verify the endpoint yourself on
a trusted LAN. The script rejects AirPlay 2, password/ACL receivers, missing legacy
PIN flags, and advertisements incompatible with unencrypted UDP PCM16 stereo at
44.1 kHz before pairing.

Record the physical model and software version when prompted, without names, serials,
addresses or other identifiers. Only those operator-supplied fields, allowlisted
codec/transport/authentication capabilities, lifecycle results, and sanitized failure
stage/status appear in the report. PIN input is hidden; the one pairing attempt uses
`LegacyPairSetup`, holds its seed only in memory for the two streams, and zeroes the
returned seed on exit. This is session-local credential handling, **not** transient
AirPlay 2 pairing: the receiver may retain a registration for the generated client.
Remove that registration manually using the receiver's own controls if needed.
JavaScript PIN strings cannot be guaranteed erased from runtime memory.

Before **each** separately authorized stream, manually choose the intended output
and set a safe low receiver/amplifier level. The script sends no volume commands.
The finite, generated sample is three seconds of 440 Hz, stereo PCM with a
-46 dBFS peak and faded edges; no files, URLs, decoders, or live sources are used.
Low sample amplitude does not guarantee a safe acoustic level on every amplifier.

The completion run waits for `stream()` to settle. The separate cancellation run
uses a fresh sender and aborts two seconds after source progress following the
first UDP send, rather than starting its timer during discovery/authentication.
This permits a brief audible check despite the sender's 1.5-second latency.
Both runs have a 30-second abort deadline and check source cleanup. Confirm
audibility and the resulting stop at the prompts; allow buffered audio to drain
after cancellation. Ctrl-C during streaming requests cancellation. There is no
automatic repeat if setup, authentication, or the audible check fails.

The JSON report separates library completion/cancellation from operator hearing
and stop observations. `operator-confirmed` requires all of them; negative hearing
or stop answers produce `physical-checks-not-confirmed` and a nonzero exit.
A protocol failure reports only its stage and, when recognized, numeric HTTP/RTSP
status, with no raw receiver messages, identifiers, PIN, seed, or traffic.
Library settlement includes bounded **best-effort** teardown, not proof of a
TEARDOWN acknowledgement or an independent packet/socket capture. A successful
loopback test is not evidence of audible hardware compatibility.

Offline tooling checks (no hardware or playback):

```sh
npx vitest run scripts/verify-legacy-pin-audio.test.mjs
```

Physical acceptance remains outstanding until an operator runs both authorized
streams on an eligible PIN receiver, checks audible output/normal completion/stop,
and records the model, software and sanitized results. If independent clean
network teardown is required, inspect it locally without publishing raw captures.

The reusable `scripts/raop-hardware-common.mjs` exports terminal input, exact endpoint
selection, the fixed quiet sample, confirmation, sanitized failure reporting, and
`runAudioChecks({ createSender, auth, io })`. `createSender` must return a fresh
`RaopStream`; `auth` permits only `legacySeed`, `credentials`, or `password`, never
volume/metadata overrides. The returned completion/cancellation booleans describe
library/source lifecycle; audible/stop booleans are operator observations. A later,
separate #81 password scenario can reuse this harness with hidden password input
and `{ password }`, its own explicit password eligibility/consent, and no PIN
fallback. This PIN entry point neither requests nor accepts a password.

**Teardown on Apple TV:** an Apple TV closes the AirPlay 2 event channel while handling TEARDOWN, so the TEARDOWN reply is not read; teardown is best effort and the stream still completes.
