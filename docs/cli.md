# CLI reference

Every `atv` command, its arguments, and how it picks a device. `atv --help` prints the same syntax.

```bash
atv scan [--host <ip>]...           # also query each known host's mDNS endpoint directly
atv wizard                        # guided discovery, missing-service pairing and verification
atv info [device]                  # normalized discovery information; no credentials required
atv pair                          # AirPlay pairing (enter the PIN shown on the TV)
atv companion-pair                # Companion pairing, needed for Companion-only controls/apps/accounts

atv command <command> [action] [deviceId]  # send one command, e.g. `atv command play`
atv command up doubleTap [deviceId]  # action: singleTap (default), doubleTap, hold
atv remote [deviceId]             # interactive remote; type `help` for commands
atv state [deviceId]              # what's playing
atv queue [deviceId]              # playback queue
atv artwork [deviceId] [out.jpg] [--width <pixels>] [--height <pixels>]
atv artwork living-room cover.jpg --width 800  # MRP requests an 800x800 bound
atv artwork --height 480 living-room cover.jpg
atv --json artwork living-room cover.jpg --width 800 --height 600
atv messages [deviceId]           # stream raw MRP messages until Ctrl+C
atv keyboard [deviceId]           # stream keyboard/text events
atv --help                       # complete syntax and available keys
atv commands                     # offline command catalog
atv --json commands              # stable machine-readable catalog
atv chain '[["command","home"],["delay","250"],["app","launch","com.netflix.Netflix"]]' [deviceId]

# AirPlay media playback (requires atv pair; owns a separate session)
atv play-url https://media.example/master.m3u8 "Living Room" --position 12.5
atv --json play-url https://media.example/master.m3u8 --startup-timeout 20 --timeout 3600
atv play-file "/media/a movie.mp4" "Living Room" --address 192.168.1.10
atv --json play-file "/media/a movie.mp4" --startup-timeout 20

# AirPlay/MRP-only operations
atv stop [deviceId]
atv seek 120.5 [deviceId]         # absolute position in seconds (>= 0)
atv shuffle songs [deviceId]      # off, albums, songs
atv repeat all [deviceId]         # off, track, all
atv output list [deviceId]        # selected outputs, tab-separated ID and name
atv output add <psi-uuid>[,<psi-uuid>...] [deviceId]  # also remove, set

# Shared MRP/Companion controls
atv skip-forward 30 [deviceId]    # positive seconds; skip-backward also supported
atv volume 40 [deviceId]          # absolute volume, 0..100, when advertised

# Companion-only operations (requires atv companion-pair)
atv text set "search words" [deviceId]  # prints the new text; fails if no field is focused
atv text append " more" [deviceId]
atv text clear [deviceId]
atv text get [deviceId]           # read the focused field without changing it
atv text focus [deviceId]         # focused, unfocused, or unknown
atv app list [deviceId]           # tab-separated bundle ID and name
atv app launch com.netflix.Netflix [deviceId] # bundle ID or URL / URL scheme
atv account list [deviceId]       # tab-separated account ID and name
atv account switch <account-id> [deviceId]
atv power [deviceId]             # on, off, or unknown
atv control-center [deviceId]    # experimental Companion PageDown shortcut; see below
atv command guide [deviceId]      # extra Companion button
atv click [action] [deviceId]     # touch click; same actions as command
atv swipe 100 500 900 500 250 [deviceId]  # x1 y1 x2 y2 (0..1000) and duration ms (1..60000)

# Legacy Apple TV 2/3 (DMAP, experimental; see dmap.md)
atv dmap-pair 192.168.1.10        # this computer's LAN IPv4; enter the shown PIN on the TV
atv dmap play [deviceId]          # up down left right select menu top_menu play pause stop play_pause next previous volume_up volume_down
atv dmap state [deviceId]         # title, artist, album, play state

# RAOP audio (experimental; see audio-and-playback.md)
atv raop-stream 192.168.1.20 track.pcm       # raw PCM16LE stereo 44.1 kHz
atv raop-stream 192.168.1.20 track.wav       # matching PCM16 stereo 44.1 kHz WAV
atv raop-stream 192.168.1.20 track.flac      # ffmpeg decodes and resamples other files
atv raop-stream 192.168.1.20 https://example.test/track.mp3
atv raop-stream 192.168.1.20 pcm:https://example.test/track.pcm # explicit remote raw PCM
atv raop-stream 192.168.1.20 track.flac --device "Family Room" # existing AirPlay HAP pairing
```
### Ordered command chains

Use one JSON argument containing ordered argv arrays, followed by one optional
device selector. The shell only needs to quote the JSON; there is no embedded
shell command parser or evaluation:

```bash
atv chain '[["command","home"],["delay","250"],["app","launch","com.netflix.Netflix"]]' "Living Room"
atv --json chain '[["text","set","hello \"world\"\n秘密"],["text","get"]]' "Living Room"
```

Each array contains a command and its literal string arguments. A text value may
be empty, contain spaces, quotes, newlines or `--json`. Put the global `--json`
option outside the JSON and the device selector after it, never inside a step.
Existing one-shot parsing is unchanged. Chains contain 1..64 steps and at least
one device command; `["delay","250"]` waits integer milliseconds (0..60000 per
step, at most 300000 total). JSON input is limited to 1 MiB.

Every step is parsed and semantically validated before credential loading,
discovery, connection, or mutation. Pairing, interactive remotes, watches, raw
diagnostic streams, RAOP streaming, explicit legacy `dmap`, offline commands and
nested chains are rejected. Eligible commands appear with `chain: true` in
`atv --json commands`. One device and one `DeviceSession` serve the entire chain;
required providers are selected up front. No discovery/setup retry or command
replay occurs. A missing pairing for any required operation prevents all dispatch.

Success returns a single JSON Lines `chain` result with ordered
`data.results: [{"index":0,"command":"text","data":{...}}, ...]`. Human mode prints
those result entries as readable JSON lines. Failures stop immediately; a JSON
error contains zero-based `failedIndex`, the completed ordered `results`, and the
usual safe error code/message. Validation failures have no completed results;
malformed top-level JSON has no identifiable failing step. Setup failures report
index 0. Exit status is 1 on failure, 130/143 on SIGINT/SIGTERM, and 0 on success.
Signals or lost connections close the owned session and never run later steps.
Results use the same bounded output limits as other JSON commands.

Chains are **not transactions**: earlier effects remain after a later failure or
interruption. A failed/unacknowledged operation may already have changed the TV;
nothing rolls back, retries, or replays it. Acknowledgements never prove a visible
effect. Text results are sensitive, including completed results in an error.

### Offline command discovery

`atv commands` prints readable syntax from the same definitions used by help and
dispatch validation. It does not read credentials, discover, or connect to a TV.
`atv --json commands` returns a normal JSON Lines result whose `data` contains
`schemaVersion: 1`, `globalOptions`, `commands`, and `keys`. Declaration order is
stable. Each command has `name`, `kind` (`command` or `group`), `description`,
`aliases`, ordered `arguments` (name/required and optional choices/description),
`actions`, `protocols`, `subcommands`, and `chain` eligibility. Groups contain
their nested syntax; aliases are not duplicate commands. `keys` lists protocol
alternatives for individual routed buttons. Protocol arrays describe configured
implementations, not runtime availability, pairing status, or a device capability
report. No internal handler is included.

## Runtime features

`atv features [--include-unsupported] [device]` connects the credential-bearing providers
for the selected device and lists `feature`, `availability`, and `provider` as tab-separated
columns, sorted by feature name. Unsupported entries are hidden unless explicitly included.
A `-` provider means no configured implementation. No action commands are sent as probes.

The four states are `supported` (positive runtime evidence), `unknown` (implemented but no
evidence yet), `unavailable` (configured but currently unusable), and `unsupported` (no
configured implementation or all ready candidates explicitly lack support). Unknown is not
failure, and supported does not guarantee the next command succeeds. Provider identifies the
selected route, or first configured candidate when no route is usable. This is a snapshot of
this authenticated session, not every possible capability of the device; unpaired services
and later application/capability changes are outside its scope.

`atv --json features --include-unsupported [device]` uses the standard result envelope with
`data.features`: a name-sorted array of `{ "name": "play", "availability": "unknown",
"provider": "airplay" }`. Missing providers are explicitly `null`. Metadata, text/focus,
touch, apps, accounts, power and routing appear alongside remote controls.
## Guided setup

Run `atv wizard` in an interactive terminal, select a numbered device, then approve
each missing service with `y` (default `N` skips it). `q` cancels. The wizard shows
advertised pairing/password policy and whether a service already has credentials.
Existing credentials are verified without asking for another PIN or replacing them.

For AirPlay, Companion and standalone MRP, enter the PIN displayed on the TV into
the terminal; PIN input is hidden. For legacy DMAP, provide this computer's LAN IPv4
address, then enter the wizard's displayed PIN on the TV. A receiver password is not
a pairing PIN. Unknown advertisements are not proof that a service is pairable;
unsupported or disabled services are skipped. Legacy RAOP PIN setup is supported
only for the existing legacy receiver profile and is labeled `paired-unverified`;
AirPlay 2 audio uses the separate AirPlay HAP credentials.

Credentials are saved separately by protocol in `~/.atv-storage.json` (plaintext,
owner-only permissions, not an OS keychain); the wizard prints the path before
pairing. It summarizes verified, skipped, failed and cancelled services without
printing stored secrets or raw transport errors. Successful services are saved as
they finish, so a later failure or Ctrl+C preserves earlier pairings. Run the wizard
again to verify completed services and finish missing ones. Failed existing
credentials are preserved for explicit operator remediation, not silently replaced.

Partial/failed setup exits 1, interruption exits 130, and successful completion exits
0. Piped/non-TTY input and JSON mode are rejected before discovery/storage access;
headless applications should use the library `setupDevice` API. The manual
alternatives remain `atv pair`, `atv companion-pair` and
`atv dmap-pair <local-ipv4>`.

### Control Center (experimental)

`atv control-center [deviceId]` sends the existing Companion `pageDown()` action
(the same action as `atv command page_down`). It requires Companion pairing and
never falls back to Home, Menu, or another unrelated button. The raw `page_down`
command remains available, including its action modes.

This semantic name follows pyatv's mapping, but **visible behavior has not been
verified on hardware for this shortcut**. No tvOS/model evidence is available
for opening Control Center from Home or within an app; context-dependent behavior
is unknown. A successful JSON result is `{"acknowledged":true}`: the receiver
acknowledged the request, not proof that Control Center opened. Do not rely on
visible success without checking those contexts on your own tvOS/model.

### Reading focused text

`atv text get "Living Room"` refreshes the Companion text session and prints only the
focused field's contents to stdout; it sends no text edit. `atv --json text get`
preserves Unicode and line breaks in `data.value`. An empty focused field succeeds
with `""`, while no focused field (including focus lost before the read) fails with
`text_unfocused`. Missing Companion pairing fails with `credentials_unavailable`;
transport/service failure is not an empty field. Text is returned only by the
requested result, never copied into error diagnostics. Treat stdout as sensitive.
## Offline log viewer

```bash
atv --json watch > private.jsonl   # stop with Ctrl+C; keep this file private
atv log private.jsonl --event playback --from 2026-01-01T00:00:00Z
atv log --protocol companion < private.jsonl
atv log private.jsonl --errors
```

`atv log [file|-]` reads a file or standard input until EOF, **without contacting a
device**. It sorts by timestamp, preserving input order on ties. Output columns
are UTC time, record type, command, protocol and state/error code. Only known
labels are shown; `other` and `-` indicate unknown or omitted data. For example:

```text
2026-01-02T10:00:00.000Z	event	connection	companion	connected
```

Filters combine. `--from` and `--to` accept inclusive UTC timestamps ending
in `Z`; `--protocol` only matches explicit transport, source or protocol fields.
`--event` selects a watch event name. `--errors` includes `connection-error`
and unexpected `connection-close` events. Captures made before watch errors
included the transport cannot match those errors with `--protocol`.
Malformed records, unknown versions and lines over 1 MiB are skipped and counted.
Narrow the time window if more than 250,000 records match. Review timestamps
and activity before sharing the summary; never share the raw capture.
## Device information

`atv info [device]` shows friendly/raw model, OS/version/build, hardware/output
identifiers when known, and each advertised service's endpoint, enabled state,
pairing policy and password requirement. `atv --json info [device]` uses the usual
result envelope, with `information`, per-field `sources` and a `services` array.
Missing metadata is `null` in JSON and `unknown` in human output; a known disabled
service remains `false`. Unknown pairing/password policy does not mean pairing is
unnecessary or a password is absent.

Select by exact identifier, alias or name, or an unambiguous substring. With no
selector, exactly one discovered device is required. This command always scans;
it does not load credentials, connect, implicitly pair or dump TXT records. Reported
services are discovery evidence, not a reachability or capability guarantee.
Authenticated model/build updates require an explicit library `AppleTV.connect()`;
discovery cannot supply fields the receiver did not advertise. Some builds do not
include service-policy discovery; these accurately report policy as `unknown`.

Info output intentionally includes local endpoints and device identifiers. Remove
these before sharing it publicly; use redacted diagnostics for issue reports.

## Read-only diagnostics

```bash
atv diagnostics                              # discovery + local checks only
atv diagnostics "Living Room" --operation play # explain provider configuration, never play
atv diagnostics "Living Room" --connect       # explicit consent for connection handshakes
atv --json diagnostics "Living Room" --connect --operation setVolume > atv-diagnostics.jsonl
```

Diagnostics reports Node/library versions, scan outcomes, observed services, configured
endpoint overrides, per-protocol configured/missing credentials, and optional ffmpeg
availability. `ffmpeg -version` is a bounded local check, not a decode or network request.
It reads the versioned credential store without saving, migrating legacy files or pairing.
A successfully loaded empty store still reports missing credentials. Service discovery,
stored configuration and live connection results remain distinct.

Without `--connect`, no receiver connections occur. With it, diagnostics uses existing
protocol-specific credentials for ordinary authenticated connection setup/subscriptions
and closes all owned sessions afterward. It does **not** pair, change power or volume,
dispatch the requested operation, send playback controls, stream media, capture traffic
or upload anything. Setup checks have a ten-second limit after discovery. RAOP streaming
setup is not a read-only check and is explicitly marked `not-supported`. No discovered,
unambiguous endpoint means no connection check; cached hints alone are not treated as
current discovery evidence. `--operation` accepts library session operation names such
as `getNowPlaying`, `setVolume` and `launchApp`, not CLI aliases.

Reports separate **observations** from **hypotheses and next steps**. An authentication
failure does not prove credentials expired: they could be revoked, configured for
another receiver, or fail receiver identity verification. A timeout does not prove sleep.
Provider candidates are eligible configured implementations, not confirmed device support.
Live availability uses session evidence; selected-provider evidence is reported only
when the installed feature-snapshot implementation exposes it. Otherwise it is
`unobserved`/`null`, never an invented selection. Optional service-policy evidence is
used when available; missing policy remains `unknown`.

Both human output and shareable JSON are redacted by construction: no names, network
addresses, MACs, output IDs, credential identifiers/tokens, URLs, media or keyboard
content are included, even on error paths. Private exception text and stacks are
replaced with fixed failure categories; AirPlay endpoint-bearing progress is disabled.
There is no unredacted mode. Runtime versions, protocol names, booleans and operation
names remain so the report is actionable. Unlike `info`, diagnostics omits the selected
device ID from the JSON envelope.

For an issue report, attach `atv-diagnostics.jsonl` from the example above and describe
the operation and expected behavior separately. Review even redacted output before
sharing. Do not attach the credential file, raw TXT, `messages`, `keyboard` or
`companion-test` output. Reports are generated locally and never submitted automatically.
## Artwork size hints

With no size options, `atv artwork [deviceId] [out.jpg]` still requests 600x600
and writes `artwork.jpg` by default. `--width` and `--height` accept positive,
safe decimal integers (also `--width=800`). Options may precede or follow the
existing device/output positionals. With one dimension, MRP uses that value
for both bounds because tvOS 26.6.1 returned no image for a one-sided zero.
DMAP sends `0` for the omitted side. These are hints: receivers/apps can ignore them, and
the file is neither resized nor converted to match its extension.
Duplicate options, unknown flags and invalid dimensions fail before discovery
or connection. Use `--` before a positional filename that begins with `-`.

Missing or empty artwork prints `No artwork available.` and leaves an existing
output file untouched. A request failure also does not open the file; write
failures propagate and close the connection. A successful result replaces the
requested file with the received bytes. The CLI does not opt into remote URL
fallback; see [library artwork privacy](library.md#artwork-identity-caching-and-privacy).

JSON mode returns `available: true`, `path`, `bytes`, and `requested: { width,
height }` after saving. Missing artwork returns `available: false` plus the same
requested hints, without a path/byte count or file write. `0` in `requested`
means automatic, not the image's actual dimension. Image bytes are never emitted
to JSON stdout. Receiver sizing behavior has not been hardware-verified.
## AirPlay URL playback

`atv play-url <http(s)-url> [device] [--position <seconds>] [--startup-timeout <seconds>] [--timeout <seconds>]`
queues media using `AirPlayPlaybackSession`, not `launchApp`, remote-control play, or RAOP audio decoding.
The optional selector uses paired keys, aliases, or whole stored names. Only typed **AirPlay HAP**
credentials from `atv pair` are eligible; Companion, standalone MRP, legacy RAOP, and unclassified
credentials are never substituted. Stored AirPlay endpoint overrides take precedence over discovery
hints. URL, selector syntax, position and deadlines are validated before connecting. Position is
nonnegative seconds representable in milliseconds; deadlines are positive seconds, at most
2147483.647. The startup deadline defaults to 15 seconds after acceptance; the total lifetime limit
defaults to 86400 seconds, including discovery/setup, paused playback and buffering.

The command owns an independent session until a receiver-confirmed `stopped`, error, timeout or
SIGINT/SIGTERM. Keep the process alive: exiting closes playback. Ctrl+C exits 130, SIGTERM exits 143;
errors/timeouts exit nonzero. Loading/idle is not considered completion. Acceptance alone prints
“playback not yet confirmed”; a later receiver playing/paused status prints “Receiver playback
observed.” This is receiver telemetry, not proof of visible video. There is no retry, fallback
authentication, or local URL probe.

In JSON mode, `event` records have `data.phase: "accepted"` then `"playing"` with independent
`accepted` and `observedPlayback` booleans. A normal terminal `result` contains
`{"accepted":true,"observedPlayback":true,"reason":"completed"}`. Playback errors contain a safe
`code` (`playback_failed` or `playback_timeout`), `message` and those booleans; signal cancellation
uses the common `cancelled` error. Neither text nor JSON diagnostics include the media URL,
its query string, userinfo, receiver error payloads, or credentials. Avoid putting secret URLs
in shell history or shared process listings.

The **receiver**, not this computer, must reach the URL. Web pages and app deep links are not
media streams. Media support depends on the receiver; this does not transcode or support DRM.
HLS has been observed working on AppleTV5,3/AppleTV6,2 with tvOS 26.6; progressive MP4 remained
loading/black on those devices, including public HTTP(S) MP4 URLs. A timeout is not proof of an
invalid URL. See [hardware observations and format limitations](audio-and-playback.md#known-limitations).
The CLI lifecycle is covered by synthetic tests; no additional physical-device validation is claimed.

## Local AirPlay files

`atv play-file <path> [device] [--address <local-ip>] [--position <seconds>] [--startup-timeout <seconds>] [--timeout <seconds>]`
uses the same independent playback owner, AirPlay credentials, deadlines and JSON Lines schema as
`play-url`. It calls the library's `playFile()` path; it does **not** decode audio for RAOP.
Quote paths containing spaces. The file must be a readable regular file; directories, missing files,
and unreadable paths fail before discovery or playback listener creation. The selected paired device
must be valid before the scoped listener is opened.

Local .mp4 video requires FFmpeg. The sender remuxes to HLS without re-encoding
and needs temporary space for a private source copy plus the whole HLS presentation. Only the
playlist and generated media are served at a random access path. Other files are
served directly with GET/HEAD and single byte-range support. Temporary access URLs and local file paths are not printed in
results or errors. Missing/invalid local files produce JSON error code `invalid_media_file`, with
`accepted:false` and `observedPlayback:false`.

By default the listener binds the local IP selected by the OS route to the receiver. `--address`
overrides this with one concrete local IPv4/IPv6 address, not `0.0.0.0`, `::`, or scoped IPv6.
That address and its ephemeral HTTP port must be LAN-reachable **from the receiver**; check firewalls,
guest Wi-Fi/client isolation and VPN routes. The access URL is an unencrypted bearer capability,
not TLS or authentication; do not expose this listener to untrusted networks.

The listener remains alive during playback, pauses and buffering. Rejection, setup/playback errors,
disconnect, startup/lifetime timeout, normal receiver-confirmed stop, Ctrl+C and SIGTERM all close
the owned session and its listener. Temporary files are removed after shutdown. DRM and transcoding are not supported.

## JSON Lines mode

Prefix a supported command with `--json` to receive only UTF-8 JSON Lines on stdout. Diagnostics remain on stderr. Every line is one object with `version: 1`, `type` (`result`, `event`, or `error`), `command`, ISO-8601 `timestamp`, optional selected `deviceId`, and a typed `data` object:

```bash
atv --json scan
# {"version":1,"type":"result","command":"scan","timestamp":"...","data":{"devices":[]}}
atv --json state living-room
# {"version":1,"type":"result","command":"state","timestamp":"...","deviceId":"living-room","data":{"hasPlayback":false,"playbackState":"unknown","title":null,...}}
```

One-shot operations emit exactly one `result` or `error`; successful actions contain `data.acknowledged`. `true` means a correlated protocol reply was received, not proof of a visible device effect. `false` means only the protocol write completed. Lists are arrays (`devices` or `items`), queue items contain only scalar identifiers/title/artist/album, and artwork is written to the requested path with `path`, `bytes`, and `available` in its result. Empty strings and unavailable numeric metadata are represented as `null`; numeric zero is preserved. Enum values are stable lowercase strings, with `unknown` whenever the device has not supplied a value. `deviceId` is the resolved paired identity, not a partial input selector.

Optional normalized metadata enums use `null` when unknown: `mediaType` is `audio`/`video`;
`mediaSubType` is `music`/`podcast`/`audiobook`/`itunes-u`; `shuffleState` is
`off`/`albums`/`songs`; `repeatState` is `off`/`track`/`all`. Season and episode zero are
preserved. `contentIdentifier`, `uniqueIdentifier`, and each separate `iTunesStore*Identifier`
are strings or `null`, never lossy 64-bit JSON numbers. These fields are included in both
`state` results and normalized `playback` events, not the initial `{ "state": "unknown" }`
watch notice. JSON is opt-in and can contain content/store identifiers; concise human
`state` output still omits them. Queue-derived fields remain MRP-only and app-dependent.

`atv --json watch [device]` emits normalized `connection`, `playback`, `volume`, `output-devices`, `text-focus`, and `power` events (from MRP, or from Companion when the TV has only a Companion pairing). Initial values explicitly use `unknown`, `unavailable`, or `null` until a provider reports them; no empty playback or output snapshot is invented. Companion-only watches are supported. Provider absence emits a `source` event. A connection loss emits one last `connection-close` event with `intentional: false` and exits nonzero. SIGINT/SIGTERM emits one last `watch-close` with `reason: "signal"`, closes owned transports, and exits 130/143 respectively, including during discovery or setup. Each watch selects one cached or discovered endpoint; its lifetime is never retried through the address cache, and there is no automatic reconnect.

JSON commands use the same typed `FileStorage` credentials, endpoint overrides, and
`DeviceSession` provider policy as human commands. Watches attach listeners before
authentication, select one endpoint without cache retry, and close the whole session
on provider loss. Legacy DMAP providers may supply normalized playback when configured.

State events may coalesce if stdout is slow. The backlog is bounded to 128 records and 1 MiB of queued UTF-8 data, plus the in-flight record; a single record is capped at 1 MiB. Terminal records are never coalesced. Output is drained before completion. A broken pipe, closed stdout, or write stalled for two seconds cancels the command and tears down owned transports instead of leaving subscriptions running. An oversized structured record produces a bounded `output_limit` error when stdout remains writable.

Interactive pairing/prompts, raw diagnostic streams (`messages`, `keyboard`, and `companion-test`), explicit `dmap` commands, and RAOP streaming are rejected in JSON mode before network I/O. JSON error data contains a stable `code` and safe `message`; protocol numeric codes are retained when present, but stacks, credentials, raw payloads, and private keys are never emitted.

**Before sharing diagnostics:** `messages`, `keyboard`, and `companion-test`
inspect this client's own connections, not another controller's session.
Their output can include typed text, media metadata and device identifiers.
Do not attach raw output to public issues. For state changes, prefer
`atv --json watch`; remove names, identifiers and titles before sharing even
that output. See [what client diagnostics can observe](internals.md#scope-of-client-diagnostics).

The following examples show the `data` object inside the common result envelope.
Action rows include every supported alias/subcommand; request rejection produces an
`error` instead of the success object. Empty lists retain the same array shape.

| Command | Example `data` |
|---|---|
| `help`, `--help`, `-h` | `{"schemaVersion":1}` |
| `commands` | `{"schemaVersion":1,"globalOptions":[...],"commands":[...],"keys":[...]}` |
| `chain` | `{"results":[{"index":0,"command":"stop","data":{"acknowledged":true}}]}` |
| `scan` | `{"devices":[{"id":"tv","name":"TV","address":"192.0.2.1","port":7000,"model":"AppleTV14,1","psi":null}]}` |
| `state` | `{"hasPlayback":true,"playerIdentifier":null,"title":"Song","artist":null,"album":null,"genre":null,"duration":null,"elapsedTime":0,"playbackRate":0,"playbackState":"paused","appDisplayName":null,"appBundleIdentifier":null}` |
| Additional `state` / normalized `playback` metadata | `{"mediaType":"video","mediaSubType":null,"seriesName":"Series","seasonNumber":0,"episodeNumber":0,"contentIdentifier":null,"uniqueIdentifier":"123","iTunesStoreIdentifier":"9223372036854775807","iTunesStoreSubscriptionIdentifier":null,"iTunesStoreArtistIdentifier":null,"iTunesStoreAlbumIdentifier":null,"shuffleState":"off","repeatState":"all"}` |
| `queue` | `{"items":[{"id":"track","title":"Song","artist":"Artist","album":"Album"}]}` |
| `artwork --width 800` | `{"path":"cover.jpg","bytes":1234,"available":true,"requested":{"width":800,"height":0}}` |
| `artwork` (absent) | `{"available":false,"requested":{"width":600,"height":600}}` |
| `command up`, `cmd up` | `{"command":"up","action":"singleTap","acknowledged":false}` |
| `command play`, `command guide` (representative correlated media/Companion buttons) | `{"command":"play","action":"singleTap","acknowledged":true}` (the command field echoes the actual key) |
| `stop`, `seek`, `skip-forward`, `skip-backward`, `shuffle`, `repeat` | `{"acknowledged":true}` |
| `volume`, `click`, `swipe` | `{"acknowledged":false}` |
| `control-center` (experimental) | `{"acknowledged":true}` (not verified visible success) |
| `output list`, `output add`, `output remove`, `output set` | `{"items":[{"id":"psi-uuid","name":"Speaker"}],"acknowledged":true}` |
| `app list`, `account list` | `{"items":[{"id":"identifier","name":"Display name"}],"acknowledged":true}` |
| `app launch`, `account switch` | `{"acknowledged":true}` |
| `power` | `{"value":"on","acknowledged":true}` (`on`, `off`, `unknown`) |
| `text focus` | `{"value":"unfocused","acknowledged":true}` (`focused`, `unfocused`, `unknown`) |
| `text get` | `{"value":"search words","acknowledged":true}` (empty focused field is `""`) |
| `text set`, `text append`, `text clear` | `{"value":"resulting text","acknowledged":false}` (`clear` returns an empty string) |

Watch records have `type: "event"` and the event name in `command`. State sources
can be absent independently; a Companion-only watch does not fabricate MRP state.

| Event | Example `data` |
|---|---|
| `connection` | `{"transport":"companion","state":"connected"}` (transport is `mrp`, `companion`, or `dmap`; AirPlay-carried MRP uses `mrp`) |
| `source` | `{"source":"mrp","state":"unavailable"}` |
| `playback` | `{"state":"unknown"}` before observation; afterward the same data shape as `state` above |
| `volume` | `{"value":32.5,"state":"known"}`; otherwise `value: null` with `state: "unknown"` or `"unavailable"` |
| `output-devices` | `{"devices":[{"id":"psi-uuid","name":"Speaker"}],"state":"known"}`; unobserved devices are `null`, not an invented empty array |
| `power` | `{"state":"off"}`; with neither MRP nor Companion it reports `{"state":"unknown","available":false}` |
| `text-focus` | `{"state":"focused"}`; initially `"unknown"` until observed; an unavailable provider has `available: false` |
| `connection-error` | `{"transport":"mrp","code":"protocol_error","message":"Device rejected the operation","protocolCode":7}` |
| `connection-close` | `{"intentional":false,"transport":"companion"}` |
| `watch-close` | `{"reason":"signal","signal":"SIGINT","intentional":true}` |

Power does not require Companion pairing: an MRP-only watch uses authenticated DeviceInfo
observations and the ready session's cached power snapshot. An observed `on`/`off` is never
replaced by an unavailable snapshot merely because Companion is absent. A ready but unobserved
power source reports `unknown`; `available: false` is reserved for neither MRP nor Companion.

Playback states are `unknown`, `playing`, `paused`, `stopped`, `interrupted`, and
`seeking`. Power and focus use the strings shown above. One-shot `error` records
use the same safe data shape as `connection-error`; stable codes are
`invalid_arguments`, `unsupported`, `credentials_unavailable`, `text_unfocused`,
`protocol_error`, `transport_error`, `operation_failed`, `output_limit`, and
`cancelled`. Signal cancellation additionally includes `signal`. Successful
one-shots exit 0; failures, transport loss and output failure exit 1; SIGINT and
SIGTERM exit 130 and 143. A dead output pipe cannot deliver a terminal JSON record,
but still tears down the command and exits nonzero.



Credentials, protocol settings, DMAP GUIDs and nonsecret endpoint hints use
`~/.atv-storage.json`, the public versioned `FileStorage` format (plaintext, mode `0600`,
not a keychain). The first run without that file validates and imports old
`~/.atv-credentials.json`, `~/.atv-dmap.json` and `~/.atv-devices.json` without deleting them.
Old `atv pair` records import as AirPlay credentials (every released `atv pair` used AirPlay
pair-setup), or as standalone MRP when the cached hints show only an MRP port; no re-pairing is
needed. Duplicate outer/Companion keys import as Companion-only. Corrupt imports reject.
Omit `deviceId` for the latest eligible record; selectors match keys/known aliases
case-insensitively, or a stored device name whole (`"living room"`, not `living`), and blank,
missing or ambiguous selectors reject.
Stored endpoint overrides take precedence over discovery hints. Connections try validated
cached hints first and rescan only after setup failure, before any action is sent.
Discovery matches known aliases exactly, never by a friendly-name substring.
Pairing saves only after proof verification; a rejected PIN leaves the previous file
unchanged. Valid version-1 documents retain unrecognized metadata when rewritten;
unsupported versions and malformed known fields reject without replacing the store.
Writes use a same-directory temporary file and atomic replacement. Failed writes,
permission changes or replacement leave the old readable document intact.

### Forgetting a local pairing

```sh
atv unpair "Living Room" --protocol companion  # asks for confirmation
atv unpair "Living Room" --all --yes           # intentional noninteractive removal
atv --json --storage /private/path/devices.json unpair AA:BB --protocol airplay --yes
```

Always select one explicit device and either one protocol (`airplay`, `mrp`,
`companion`, `dmap`, `raop`, or legacy `unclassified`) or `--all`. Ambiguous selectors
reject. Without `--yes`, the command asks for `y`/`yes`; any other response cancels.
JSON mode requires `--yes` and never prompts. Repeated removal reports that no local
credentials remain. Settings, hints, aliases, other protocols and devices are preserved.
Only the selected store is changed; unpair never reads/imports legacy CLI files or
prints the removed values. Legacy files and copies in other stores remain separate:
remove those copies explicitly if they are no longer wanted.

This **only forgets local credentials**. It does not contact the receiver or revoke
its pairing record. To revoke access receiver-side, remove this controller using the
receiver's paired remotes/devices management UI (availability and wording vary by
receiver), separately from local removal.

### Inspecting and changing settings

Use an explicit device key, alias, or whole stored name; no discovery or device connection
is needed. `list` shows only supported non-secret values and their source (`default`,
`hint`, `persisted`, or `override`), never credentials or raw storage:

```sh
atv settings list "Living Room"
atv settings set "Living Room" airplay.settleMs 750
atv settings set "Living Room" companion.endpoint.port 49153
atv settings reset "Living Room" airplay.settleMs
atv --json settings list "Living Room"
atv --storage /private/path/devices.json settings list "Living Room"
```

Supported keys are `airplay.settleMs` and `mrp.settleMs` (finite nonnegative
milliseconds), and `<protocol>.endpoint.address` / `<protocol>.endpoint.port` for
`airplay`, `mrp`, `companion`, and `dmap` (a host name/IP without a URL, and an integer
port from 1 through 65535). `raop.streaming.protocolVersion` accepts `auto`, `1`, or `2`;
`raop.streaming.timingPort` and `raop.streaming.controlPort` accept local UDP port integers
from 0 through 65535 (0 means ephemeral). Two equal nonzero local ports reject.
These streaming settings apply to `raop-stream ... --device <selector>` and are passed
to the sender without changing authentication or receiver capability checks.
These are connection overrides, not receiver preferences. The separate legacy
`dmap.controllerName` is a nonblank display label used only when advertising this
controller during DMAP pairing (default `atv CLI`); it never changes pairing keys.
General controller model/OS metadata remains a per-client library option, not
persisted receiver configuration.
`reset` removes only that override, retaining credentials, other settings and devices.
Changes persist only after a successful atomic save; errors never print adapter contents.

For connections, defaults are overridden by cached/discovered endpoint hints, then
persisted protocol settings, then explicit per-call options. CLI `ATV_SETTLE_MS`
overrides both persisted settle delays; otherwise the CLI default is 500 ms.
An endpoint without a known hint remains discovery-dependent. `--storage <path>`
selects a different store for all commands and never imports credentials from the
default home directory into it. `--no-storage` disables storage; settings operations
then fail with an actionable error. Credential removal is separate from settings reset.
After an answered pairing prompt, stdin no longer keeps the completed command running;
callers using an open input pipe do not need to close it to let pairing exit.

`atv scan --host <ip>` is repeatable and retains ordinary multicast browsing. Each value must be
a nonempty IP literal; an IPv6 link-local address needs its interface scope (for example,
`fe80::1234%en0`) and is preserved. Targeted scan sends DNS-SD mDNS packets to UDP port 5353,
not recursive DNS, so routing, firewalls, NAT, and client isolation can still prevent discovery.
It is unauthenticated and does not establish reachability, wake/trust state, or device identity:
pair normally and rely on cryptographic connection verification before trusting a result.
The same host flags work with `atv --json scan --host <ip>`; cancellation releases
both the ordinary browser and targeted UDP discovery.
Targeted record TTLs and cache-flush/goodbye grace govern only that scan's service
assembly; they are not sleep, absence or trust signals. Same-link Apple/Roku/Vizio
and scoped IPv6 observations are recorded in the
[library guide](library.md#targeted-discovery-interoperability); routed discovery
still depends on responder/network behavior and is not verified by those observations.

A device listed by `atv scan` may be advertised by a sleep proxy. Neither a
listing nor a missed reply tells you whether the device is asleep. For a paired
device, `atv power [deviceId]` requests its reported state instead; a connection
failure is not an `off` result.

Control commands use the public `DeviceSession` operation policy, not a separate CLI router.
Navigation/media/volume prefer eligible AirPlay MRP, enabled standalone MRP, then Companion
and supported DMAP controls; wake/suspend prefer Companion. A one-shot opens only the selected
operation's provider. `remote` opens configured credential-bearing providers and reports a clear
unavailable-operation error instead of fabricating a Companion stop/seek/queue implementation.
Text/app/account/click/swipe and extra buttons use only Companion; power comes from MRP when
available, otherwise Companion. Keys remain paired
to their actual carrier; the CLI never sends standalone MRP credentials to an AirPlay endpoint.
Once an action is dispatched its error is propagated, never retried through another protocol.
`command` (alias `cmd`) accepts `skip_forward` / `skip_backward` for the provider's default;
use hyphenated commands to specify seconds. Extra buttons are `channel_up`, `channel_down`,
`screensaver`, `guide`, `page_up`, and `page_down`. Optional `singleTap`, `doubleTap`, and `hold`
actions follow supported HID/buttons; media commands, wake/suspend and `home_hold` reject
modifiers before connection. DMAP does not support hold/double-tap. Companion acceptance is
not confirmation of UI, media, volume, or power state.
Explicit skip seconds must be finite and positive before either provider dispatches;
Companion defaults to ten seconds when omitted. In [Companion-only Plex tests](library.md#companion-only-navigation-and-playback)
on AppleTV6,2 / tvOS 26.6.1, default and explicit ten-second skips moved the
playhead in both directions even though media availability stayed `unknown`.
A malformed or missing state in a recognized Companion power notification reports
`unknown`, not a retained On/Off value.

**Headphone caution:** In [Companion-only testing](https://github.com/energee/node-appletv-remote/issues/83),
a volume-down command was acknowledged but the listener heard an increase through
AirPods. Use the physical volume control rather than repeating the command.

Companion setup registers the remote service before TVRC and RTI initialization,
then subscribes to media events. Power sends release-only Wake 13 / Sleep 12 requests.
On AppleTV6,2 running tvOS 26.6.1, Companion-only sleep and wake worked in two
supervised cycles. Repeating either command left the device in the requested state.
Right after wake, tvOS can acknowledge Sleep without acting on it. Companion
suspend now checks readiness for up to six seconds before sending Sleep once.
Use `power` or `watch` to check the result rather than relying on command completion.

Output IDs must be the receiver's AirPlay **`psi`** UUID, which `atv scan` prints as `psi=...`; its `deviceid` (MAC) and `pi` are ignored by the TV and time out after five seconds. Comma-separated IDs are trimmed and must be unique and nonblank (checked before connecting). `output add/remove/set` print the confirmed selected outputs afterward; `atv output set ""` is rejected, so the CLI cannot clear all outputs.

`atv dmap-pair` advertises this computer as a Remote on the selected local IPv4 interface,
prints a random PIN and stores the successful GUID under that device's DMAP carrier in
`~/.atv-storage.json`. Five wrong PINs, expiry or Ctrl+C close the pairing server and
unpublish the advertisement. `atv dmap` logs in with that GUID, applies DMAP endpoint
settings over cached hints and uses the same selector rules. `state` is a one-shot
snapshot; the CLI does not start DMAP push polling.

`atv raop-stream <ipv4> <file-or-url> [--device <paired-selector>]` browses
`_raop._tcp` for up to five seconds at the given IPv4 address. For an AirPlay 2
advertisement, `--device` selects existing AirPlay HAP credentials through the public
`FileStorage` path; it does not pair, infer identity from the IP, or try another record.
The selector rejects legacy advertisements instead of silently dropping authentication.
Omit it only for a PIN-less, password-free legacy receiver; CLI legacy seeds/passwords
are not supplied by this command.

Local `.pcm` is raw PCM16LE stereo 44.1 kHz; compatible `.wav` is read directly.
Other files, incompatible/malformed WAV and ordinary HTTP(S) URLs use installed
`ffmpeg` (`-f s16le -ar 44100 -ac 2`). Missing FFmpeg fails before discovery and names
PCM/compatible-WAV alternatives. A well-formed local file can provide tags, bounded
JPEG artwork and estimated duration; malformed WAV reaches the converter without
a tag-parser error hiding its decoder failure.

Raw remote PCM requires `pcm:http://...` or `pcm:https://...`; MIME type never selects
that route. These are finite downloads, not live-radio or playlist semantics. No track
is prebuffered, and conversion remains outside the PCM packet sender. Ctrl+C releases
the source/decoder and RAOP session. Source/decoder failures retain bounded diagnostics;
no retry or alternate input route starts after PCM has been handed to the sender.

Hardware verification on AppleTV6,2 / recorded tvOS 26.6 used the actual paired CLI
with local MP3, local FLAC and HTTP MP3; the operator confirmed each was audible.
A separate OS SIGINT during playback stopped the stream and closed its FFmpeg
decoder. Receiver volume was not changed. This does not establish HomePod/legacy
support or visible metadata; a later replay also observed a pre-playback discovery
timeout.

Numeric values must be finite decimal numbers in the documented range. Required IDs must be nonblank. Quote text to preserve spaces; `atv text set ""` explicitly sets empty text. Invalid arguments fail before reading credentials, discovery, or connection. For one-shot commands, operation and connection failures print an error to stderr and exit nonzero; one-shot operations close their connection even on failure. Absolute volume can fail if the TV does not report its output device, and has no effect when the TV offers only relative or no volume control (see #39 in [library.md](library.md#media-results-state-and-runtime-availability)). These commands depend on device/app support and do not bypass pairing. Extra positional arguments are rejected instead of ignored. Progress (including `Requesting ...` lines from state, queue and artwork) goes to stderr so results remain clean on stdout. Empty scans and pairing cancellation/no-device selections retain their existing successful exit behavior.

Two CLI timing knobs guard HID keys, which the Apple TV never acknowledges. Set either to `0` for faster one-shot commands:

- `ATV_SETTLE_MS` (default 500): pause after the MRP handshake before sending anything, for every MRP command (a request sent before the device is ready may be dropped; for a query that would mean waiting out its 10 s timeout). Companion-only commands do not use it. The library defaults to `0`; opt in with `atv.connect(credentials, { settleMs: 500 })`.
- `ATV_POST_SEND_MS` (default 1000): pause after a one-shot key/playback/text/volume/Companion-button/click/swipe/app-launch/account-switch operation, before disconnecting. Read-only queries (`power`, `text get`, `text focus`, `app list`, `account list`, `state`, `queue`, `artwork`) and `output` commands (which wait for the TV to report the new group) disconnect as soon as their reply arrives. `dmap` commands are HTTP request/response and never wait.

```
$ atv state
Big Buck Bunny by Blender Foundation [Playing] 12.50% (YouTube)
```
`atv state` deliberately keeps this concise human-readable summary. It does not
print queue content IDs, unique IDs, or store/account identifiers by default;
use the library's `NowPlayingInfo` when structured metadata is needed.


**Commands:** `command` (alias `cmd`) accepts the keys below and Companion buttons `guide`, `channel_up`, `channel_down`, `page_up`, `page_down`, and `screensaver`; see `atv --help` for complete syntax.

`up` `down` `left` `right` `select` `menu` `home` `home_hold` `top_menu` · `play` `pause` `play_pause` `next` `previous` `skip_forward` `skip_backward` · `volume_up` `volume_down` · `wake` `suspend`
