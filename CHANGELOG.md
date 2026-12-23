# Changelog

## Unreleased

### Added

- `atv log` displays a filtered, redacted timeline from local JSON Lines captures (#187).
- Set a controller display name, model and supported OS details separately from the receiver and pairing keys (#188).
- Non-root CLI container with FFmpeg for Linux amd64 and arm64 (#190).
- Experimental `AirPlayPlaybackSession.requestSeek(seconds)` targets the queued item.
  Forward seeks during HLS playback and backward seeks while paused were verified on
  Apple TV 4K (AppleTV6,2) running tvOS 26.6.1. Check `getStatus()` to confirm the jump (#44).

### Hardware verification

- Companion-only sleep, wake, repeated power commands and Home after wake were verified
  on Apple TV 4K (AppleTV6,2) running tvOS 26.6.1 (#84).

### Fixed

- Companion suspend waits through wake-up before sending Sleep once. Apple TV 4K
  and HD can report On while still ignoring Sleep (#84).
- Refresh artwork when a player reuses the same item for new track metadata.
- Local `.mp4` playback now uses FFmpeg to serve HLS without re-encoding. Use
  `delivery: 'direct'` to keep serving the original bytes.
- Preserve paused AirPlay seeks when a remote resumes playback at the old position.
- End the local AirPlay queue on stop instead of leaving the player paused.
- Use MRP TogglePlayPause and explicit Companion commands for locally owned AirPlay video.
- Companion pair-setup works on tvOS 27. The Apple TV now answers M1 with an empty `0x01` frame
  before M2, which pair-setup tried to decode as OPACK and failed with
  `OPACK: unexpected end of buffer` before any PIN was shown. Empty frames are now skipped, as the
  established Companion connection already does.
- AirPlay, Companion and standalone MRP pair-setup now verify the accessory's M6 signature before
  returning credentials, and a missing, malformed or invalid signature fails pairing. This proves
  the sender holds the key it presents and that M6 belongs to this SRP session. It does not prove
  the peer is a genuine Apple TV: anyone who completes SRP with the PIN can sign with their own key.
- Pair-setup M6 errors now name the transport (`AirPlay PS M6`, `MRP PS M6`, `Companion PS M6`) and
  the field that failed. `PairSetup` takes an optional fourth `label` argument for TLV carriers.
- Pairing commands release stdin after answered prompts so a completed command can exit
  even when its input pipe remains open (#89).
- Legacy RAOP now answers a Digest challenge when a password is supplied even if discovery
  omitted the requirement, and rejects missing unquoted challenge values (#81).
- Restore the RAOP transient-pairing eligibility guard and public read-only receiver profile,
  fixing syntax and CLI compilation errors in the audio streaming PR (#121).
- Pair-verify now rejects an accessory whose identifier differs from the `serverId` stored at
  pairing, on AirPlay, Companion and standalone MRP (#132). Hand-built credentials must carry the
  `serverId` from pair-setup; a wrong or blank value used to be ignored and now fails.
- URL and local-file playback can opt into `startupTimeoutMs` to reject and close sessions that
  never reach receiver-confirmed playing/paused. Receiver error events now surface as playback
  failures; queue-accepted behavior remains the default (#45).
- Legacy AirPlay URL playback rejects reverse events naming a different session (#82).

## 0.5.0

Hardware-tested on an Apple TV 4K (1st gen, AppleTV6,2) and an Apple TV HD (AppleTV5,3), both on
tvOS 26.6 (23L773). Everything else is covered by protocol fixtures and loopback tests.

### Breaking changes

- **Node.js 20.19 or newer** is required (#56).
- **Credentials move to `~/.atv-storage.json`** (#93). Existing `atv pair` credentials, DMAP GUIDs
  and cached addresses are imported on first use; the old files are left untouched.
- **CLI device selectors no longer fall back to the last-paired TV.** A selector that matches no
  paired device is an error. Selectors match the record key, a known alias, or the stored device
  name in full (`"Family Room"`, any case).
- **DMAP `capabilities()` keys** `artwork`, `volume`, `seek`, `shuffle` and `repeat` are renamed to
  their method names, and `DmapCapability` gains `'unavailable'` (#52).

### Added

- Companion-only Apple TVs: navigation, media and volume over Companion alone, plus release-only
  wake (#92). Sleep is sent the same way but was acknowledged without the device turning off (#84).
- Operations routed across every configured protocol, with per-operation preferences (#100).
- Versioned credential storage with a library storage and settings API (#93).
- Targeted (unicast) mDNS discovery: `scan({ hosts })` and `atv scan --host` (#99).
- Structured JSON CLI output and event streams: `atv --json` (#96).
- AirPlay 2 audio streaming (`RaopStream`) with WAV input, legacy RAOP receivers and legacy
  AirPlay PIN pairing (#22, #59–#68).
- `atv raop-stream` decodes other formats and HTTP(S) sources with ffmpeg (#94).
- Audio metadata extraction (`extractRaopMetadata`) with artwork and progress (#97).
- Local media playback through a temporary HTTP server (`playFile`) (#98).
- Richer normalized now-playing metadata (#95).
- Keyboard text-focus state from Companion RTI (#49); text input now goes over Companion RTI (#35).
- DMAP (Apple TV 2/3): volume steps, seek, skip, shuffle, repeat, artwork and push updates (#52).
- CLI: action modes (double tap, hold), touch, output routing, DMAP and RAOP commands (#54).
- Optional Companion pairing name for Remote App and Devices (#102).
- Read-only MRP volume queries (#103); volume updates renew after an output change (#105).
- The AirPlay `psi` on scan results, needed for output routing (#51).

### Fixed

- URL playback uses the tvOS 18+ remote-control queue (#43, #38).
- tvOS 26: unknown MRP message types are kept, and volume capabilities are read (#53, #40, #39).
- Power reads from MRP, so a sleeping Apple TV reports `off` instead of an error (#107).
- tvOS 26.4+: Companion power and app-list requests work after a `TVRCSessionStart` (#106).
- Scans re-send their queries at 1 s and 3 s, so one lost reply no longer hides a TV (#106).
- Device names from targeted discovery keep their case (#106).
- Plex paused no longer reads as Playing (#106).
- Companion pairing explains an expired PIN (#106).
- Stale DMAP addresses fail fast (#58); queue requests settle on device error replies (#41).
- Faster connects: early scan, cached address, `TCP_NODELAY`, configurable waits (#7).

### Known limitations

- **MP4 URL and file playback on Apple TV HD and Apple TV 4K (1st gen), tvOS 26.6.** The TV fetches
  the file but never becomes ready to play; HLS plays normally. pyatv's tvOS 26 rework behaves the
  same on these TVs, and other people report MP4 working on Apple TV 4K (3rd gen). See
  [docs/audio-and-playback.md](docs/audio-and-playback.md#known-limitations).
- tvOS 26.6 accepts RAOP title, artwork and progress but does not display them (#22, #80).
- `atv raop-stream` streams only to receivers that need no PIN or HAP pairing, which excludes Apple
  TVs; use `RaopStream` with HAP credentials from the library.
- Seeking a playing URL item has no effect on tvOS 26 (#44); unreachable URLs never report an error (#45).
- Unverified on hardware: legacy Apple TV 2/3 (DMAP), legacy RAOP receivers, HomePods, standalone MRP
  (tvOS < 15).
- Companion-only hardware coverage is partial: release-only wake changed Off to On, but sleep
  was acknowledged while a later fetch still reported On. Full control/power matrices remain open (#83, #84).
