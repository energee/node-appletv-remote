# Node Apple TV Remote

[![CI](https://github.com/energee/node-appletv-remote/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/energee/node-appletv-remote/actions/workflows/ci.yml)
[![npm](https://badgen.net/npm/v/node-appletv-remote)](https://www.npmjs.com/package/node-appletv-remote)
[![downloads](https://badgen.net/npm/dm/node-appletv-remote)](https://www.npmjs.com/package/node-appletv-remote)
[![node](https://badgen.net/npm/node/node-appletv-remote)](./package.json)
[![license](https://badgen.net/npm/license/node-appletv-remote)](./LICENSE)

Control an Apple TV from Node.js, as a library or a CLI. It speaks AirPlay 2, MRP (Media Remote Protocol) and Companion Link over your local network, with no native dependencies.

I built this to learn how the Apple TV handshake works, and because the older Node libraries no longer work with current Apple TVs. Inspired by the original [node-appletv](https://github.com/evandcoleman/node-appletv).

## Install

```bash
npm install node-appletv-remote      # library
npm install -g node-appletv-remote   # `atv` CLI
```

Requires Node.js 20.19+ (ESM).

### Container CLI

Build locally with `docker build -t atv .` or use the matching release tag
`ghcr.io/energee/node-appletv-remote:vX.Y.Z` (Linux amd64 and arm64). The image
includes FFmpeg and runs as UID 1000. Mount a private named volume for `$HOME`;
it contains credentials. Do not share it or bake it into another image.

```bash
docker run --rm atv --help
docker run --rm --network host atv scan --host 192.168.1.20
docker run --rm -it --network host -v atv-home:/home/node atv pair
docker run --rm --network host -v atv-home:/home/node \
  -v "$PWD/music:/media:ro" atv raop-stream 192.168.1.20 /media/song.flac
```

Host networking on Linux lets multicast discovery and receiver callbacks
reach the container, but also shares the host network namespace. Bridge NAT
and Docker Desktop's VM can block multicast and inbound dynamic ports even
when outbound TCP works. Try targeted scanning for discovery; it does not
make an unreachable media server or RAOP timing/control ports reachable.
Use a LAN-routable host for those features. To run offline image checks,
use `sh scripts/smoke-container.sh atv`.

## Quick start

```typescript
import { scan, AppleTV } from 'node-appletv-remote';

const [device] = await scan({ until: d => d.name === 'Living Room' });
const atv = new AppleTV(device);

// First time only: a PIN appears on the TV. Store the credentials yourself.
const pairing = await atv.startPairing();
const credentials = await pairing.finish(pin);

await atv.connect(credentials);
await atv.playPause();                     // also up, down, select, menu, setVolume, ...
console.log((await atv.getNowPlaying()).toString());
atv.on('nowPlaying', info => console.log(info.toString()));
await atv.close();
```

Apps, accounts, text input, and Companion-only navigation/media/volume/power control need a second, Companion pairing: `startCompanionPairing()` then `connectCompanion()`. A successful Companion control reply acknowledges acceptance, not a resulting UI, playback, volume, or power-state change; observe the normal state events separately. See the [library guide](https://github.com/energee/node-appletv-remote/blob/main/docs/library.md).

**AirPods caution:** A Companion-only `volumeDown()` was acknowledged but the listener reported an increase. Use physical controls for safe listening levels ([#83](https://github.com/energee/node-appletv-remote/issues/83#issuecomment-6545941038)).

`DeviceSession` offers typed, per-operation routing over separately paired AirPlay, standalone
MRP, Companion and legacy DMAP clients. It selects before sending and never replays a failed
action through another protocol; see [routed sessions](docs/library.md#routed-sessions).
The public session API is hardware-verified on AppleTV6,2 / tvOS 26.6 with mixed
AirPlay/Companion and Companion-only connections. Legacy DMAP and direct MRP session
coverage uses synthetic peers; see the library guide for the exercised operations.

## CLI

```bash
atv scan                          # find Apple TVs
atv pair                          # AirPlay pairing (enter the PIN shown on the TV)
atv companion-pair                # Companion pairing, needed for Companion-only controls/apps/accounts/text
atv remote                        # interactive remote over configured paired protocols
atv command play                  # one-shot routed control
atv state                         # normalized now-playing snapshot
atv volume 40                     # absolute volume when the selected provider advertises it
atv app launch com.netflix.Netflix
atv text set "search words"
atv raop-stream 192.168.1.20 track.flac --device "Family Room" # paired AirPlay 2 audio
atv --help                        # every command
```

Credentials and endpoint hints use `~/.atv-storage.json`; control/state commands accept an optional `deviceId` and default to the most recent eligible paired record. Legacy files are imported non-destructively. `raop-stream` instead requires an explicit `--device <paired-selector>` for AirPlay 2, never matching credentials by IP or falling back to unauthenticated legacy playback. Local PCM/WAV, installed-FFmpeg files and finite HTTP(S) inputs are described in the [CLI reference](docs/cli.md).

## Tested on

| Model | Identifier | tvOS |
|---|---|---|
| Apple TV 4K | AppleTV6,2 | 26.6 |
| Apple TV HD | AppleTV5,3 | 26.6 |

Additional checks on AppleTV6,2 running tvOS 26.6.1 covered Companion-only power
and HLS seeking. Reports from other models and versions are welcome.

## Status

"Verified" means checked on the models above (#30). Everything else is covered by protocol fixtures and loopback tests only.

| Feature | Status |
|---|---|
| Discovery, AirPlay and Companion pairing | Verified |
| Navigation, media commands, button tap/double-tap/hold, touch swipes | Verified over MRP. With Companion alone on AppleTV6,2 / tvOS 26.6.1, Home and all four directions worked, as did Plex play, pause and ten-second skips in both directions ([#83](https://github.com/energee/node-appletv-remote/issues/83)). |
| Apps, accounts, power state, app launch by URL | Verified; power is read from MRP, so a sleeping TV reports `off` |
| Volume | Absolute set/read verified over MRP with AirPods output; TV speakers do not allow absolute volume. Companion-only volume direction remains unresolved (#83). |
| Audio output routing | Add/remove verified; `setOutputDevices` and routing errors unverified (#46) |
| IPv6 (global, ULA, link-local) | Verified for MRP and Companion |
| AirPlay 2 audio streaming (`RaopStream`) | Library PCM/WAV and FFmpeg-decoded MP3/cancel verified. Paired CLI local MP3/FLAC and HTTP MP3 were audible on AppleTV6,2 / tvOS 26.6; native SIGINT closed the decoder and sender. RAOP text/artwork/progress requests were accepted but not displayed on tvOS 26.6 (#22, #80). |
| Text entry and text-focus events | Verified (focus, set, clear) |
| Media URL and temporary local-file playback | HLS verified; progressive MP4 does not play on these two models on tvOS 26.6 ([known limitation](https://github.com/energee/node-appletv-remote/blob/main/docs/audio-and-playback.md#known-limitations)) |
| Legacy Apple TV 2/3 (DMAP), legacy RAOP receivers, HomePods | Unverified, no hardware available |
| Standalone MRP (tvOS < 15) | Unverified, no hardware available |
| Companion-only path | App, focus and power reads verified on AppleTV6,2 / tvOS 26.6. Sleep, wake, repeated commands and Home after wake verified without MRP on AppleTV6,2 / tvOS 26.6.1 ([#84](https://github.com/energee/node-appletv-remote/issues/84)). Media and volume issues remain open (#83). |

Legacy RAOP receivers can use an explicit library `password` for MD5/no-qop Digest
authentication. That path is loopback-verified, not hardware-verified; see the
[receiver/authentication limits](docs/audio-and-playback.md#raop-and-airplay-2-audio-experimental-partial-22).

Eligible AirPlay 2 receivers can use session-only transient pairing when no HAP credentials
are supplied. No pairing identity or secret is persisted. This path is encrypted-loopback
verified; HomePod/HomePod mini interoperability is not yet hardware-verified (#77).

## Documentation

- [Changelog](https://github.com/energee/node-appletv-remote/blob/main/CHANGELOG.md): what changed in each release, breaking changes and known limitations
- [CLI reference](https://github.com/energee/node-appletv-remote/blob/main/docs/cli.md): every command, device selection, timing knobs
- [Library guide](https://github.com/energee/node-appletv-remote/blob/main/docs/library.md): pairing, remote control, now-playing state, Companion, lifecycle, gestures, routing, events
- [Media URL playback and audio streaming](https://github.com/energee/node-appletv-remote/blob/main/docs/audio-and-playback.md): modern `AirPlayPlaybackSession`, explicit experimental `LegacyAirPlayPlaybackSession` (synthetic-peer verified only), `RaopStream`, `wavPcm`, `extractRaopMetadata`, `LegacyPairSetup`
- [Legacy Apple TV 2/3 (DMAP)](https://github.com/energee/node-appletv-remote/blob/main/docs/dmap.md)
- [Internals](https://github.com/energee/node-appletv-remote/blob/main/docs/internals.md): protocol stack, discovery association rules, raw Companion messages
- [Contributing](https://github.com/energee/node-appletv-remote/blob/main/CONTRIBUTING.md)

## License

MIT
