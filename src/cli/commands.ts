/** Offline CLI syntax shared by help, discovery, and dispatch validation. */
import { Key, INPUT_ACTIONS } from '../appletv.js';
import { KEY_OPERATIONS, supportsSessionOperation, type ControlProtocol, type SessionOperation } from '../session.js';

export const COMPANION_BUTTONS = {
  channel_up: 'channelUp', channel_down: 'channelDown', screensaver: 'screensaver',
  guide: 'guide', page_up: 'pageUp', page_down: 'pageDown',
} as const;
export const DMAP_COMMANDS = {
  up: 'up', down: 'down', left: 'left', right: 'right', select: 'select', menu: 'menu', top_menu: 'topMenu',
  play: 'play', pause: 'pause', stop: 'stop', play_pause: 'playPause', next: 'next', previous: 'previous',
  volume_up: 'volumeUp', volume_down: 'volumeDown',
} as const;

interface Argument { name: string; required: boolean; choices?: readonly string[]; description?: string }
interface CommandDefinition {
  name: string;
  kind: 'command' | 'group';
  description: string;
  aliases: string[];
  arguments: Argument[];
  protocols: (ControlProtocol | 'raop')[];
  actions: readonly string[];
  subcommands: CommandDefinition[];
  chain: boolean;
}
const protocols: ControlProtocol[] = ['airplay', 'mrp', 'companion', 'dmap'];
function required(name: string, choices?: readonly string[], description?: string): Argument {
  return { name, required: true, ...(choices ? { choices } : {}), ...(description ? { description } : {}) };
}
const device: Argument = { name: 'device', required: false, description: 'Exact paired ID/name or unambiguous selector' };
function command(name: string, description: string, args: Argument[] = [], operation?: SessionOperation, chain = true): CommandDefinition {
  return { name, kind: 'command', description, aliases: [], arguments: args,
    protocols: operation ? protocols.filter(protocol => supportsSessionOperation(protocol, operation)) : [],
    actions: [], subcommands: [], chain };
}
function group(name: string, description: string, subcommands: CommandDefinition[]): CommandDefinition {
  return { ...command(name, description), kind: 'group', subcommands };
}
const key = command('command', 'Send a routed key or Companion button', [
  required('key', [...Object.values(Key), ...Object.keys(COMPANION_BUTTONS)], 'Protocol and action support depend on the selected key'),
  { name: 'action', required: false, choices: INPUT_ACTIONS, description: 'Case-insensitive; HID keys and Companion buttons only; default singleTap' }, device,
]);
key.aliases = ['cmd']; key.actions = INPUT_ACTIONS; key.protocols = protocols;
const click = command('click', 'Send a Companion touch click', [{ name: 'action', required: false, choices: INPUT_ACTIONS, description: 'Case-insensitive; default singleTap' }, device], 'click');
click.actions = INPUT_ACTIONS;
const help = command('help', 'Print CLI syntax', [], undefined, false); help.aliases = ['--help', '-h'];
function option(name: string): Argument { return { name, required: false }; }
const raop = command('raop-stream', 'Stream PCM or encoded audio to a RAOP receiver', [required('ipv4'), required('file-or-url'), option('--device selector')], undefined, false);
raop.protocols = ['raop'];
const mediaOptions = [device, option('--position seconds'), option('--startup-timeout seconds'), option('--timeout seconds')];
const playUrl = command('play-url', 'Play a receiver-accessible HTTP(S) URL', [required('url'), ...mediaOptions], undefined, false);
const playFile = command('play-file', 'Serve a local file during playback', [required('path'), ...mediaOptions, option('--address local-ip')], undefined, false);
playUrl.protocols = playFile.protocols = ['airplay'];
const features = command('features', 'List current session capabilities', [option('--include-unsupported'), device], undefined, false);
features.protocols = protocols;
const wizard = command('wizard', 'Interactive device and service setup', [], undefined, false);
wizard.protocols = [...protocols, 'raop'];
const pair = command('pair', 'Interactively pair with AirPlay/MRP', [], undefined, false); pair.protocols = ['airplay', 'mrp'];
const companionPair = command('companion-pair', 'Interactively pair with Companion', [], undefined, false); companionPair.protocols = ['companion'];
const dmapPair = command('dmap-pair', 'Pair a legacy TV using this computer’s local IPv4 address', [required('local-ipv4')], undefined, false); dmapPair.protocols = ['dmap'];
const dmap = command('dmap', 'Send a legacy DMAP command or read state', [required('command', [...Object.keys(DMAP_COMMANDS), 'state']), device], undefined, false); dmap.protocols = ['dmap'];
const scan = command('scan', 'Find devices, optionally querying known mDNS hosts', [{ name: '--host ip', required: false, description: 'Repeatable IPv4 or IPv6 host option' }], undefined, false);

export const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
  scan, pair, companionPair, wizard, key, features, playUrl, playFile,
  command('info', 'Show discovery information without connecting', [device], undefined, false),
  command('diagnostics', 'Redacted diagnostics; --connect enables read-only checks', [device, option('--connect'), option('--operation operation')], undefined, false),
  command('log', 'Review redacted event logs offline', [option('file|-'), option('--protocol name'), option('--event name'), option('--from ISO'), option('--to ISO'), option('--errors')], undefined, false),
  group('settings', 'Manage local protocol settings', [
    command('list', 'Show effective settings and their sources', [required('device')], undefined, false),
    command('set', 'Set a non-secret protocol option', [required('device'), required('key'), required('value')], undefined, false),
    command('reset', 'Remove a stored option', [required('device'), required('key')], undefined, false),
  ]),
  command('unpair', 'Remove local credentials, not receiver authorization', [required('device'), required('--protocol protocol|--all'), option('--yes')], undefined, false),
  command('stop', 'Stop playback', [device], 'stop'),
  ...(['seek', 'skip-forward', 'skip-backward', 'volume'] as const).map(name => command(name,
    name === 'volume' ? 'Set absolute volume (0..100)' : name === 'seek' ? 'Seek to absolute seconds (>=0)' : 'Skip positive seconds',
    [required('number'), device], { seek: 'setPosition', 'skip-forward': 'skipForward', 'skip-backward': 'skipBackward', volume: 'setVolume' }[name] as SessionOperation)),
  command('shuffle', 'Set shuffle mode', [required('mode', ['off', 'albums', 'songs']), device], 'setShuffle'),
  command('repeat', 'Set repeat mode', [required('mode', ['off', 'track', 'all']), device], 'setRepeat'),
  group('text', 'Read or edit the focused Companion field', [
    command('set', 'Replace focused text (empty string allowed)', [required('text'), device], 'setText'),
    command('append', 'Append text (empty string allowed)', [required('text'), device], 'insertText'),
    command('clear', 'Clear focused text', [device], 'clearText'),
    command('get', 'Read focused text without editing', [device], 'getText'),
    command('focus', 'Read focused, unfocused, or unknown', [device], 'fetchTextFocusState'),
  ]),
  group('app', 'Manage Companion apps', [command('list', 'List apps', [device], 'appList'), command('launch', 'Launch bundle ID or URL', [required('bundle-id-or-url'), device], 'launchApp')]),
  group('account', 'Manage Companion accounts', [command('list', 'List accounts', [device], 'accountList'), command('switch', 'Switch account', [required('account-id'), device], 'switchAccount')]),
  command('power', 'Read on, off, or unknown', [device], 'fetchPowerState'),
  command('control-center', 'Experimental Companion PageDown shortcut; visible success unverified', [device], 'pageDown'),
  click,
  command('swipe', 'Companion swipe: integer coordinates 0..1000, duration 1..60000 ms', ['x1', 'y1', 'x2', 'y2', 'ms'].map(name => required(name)).concat(device), 'swipe'),
  group('output', 'Manage selected AirPlay output psi UUIDs', [
    command('list', 'List selected outputs', [device], 'requestPlaybackQueue'),
    ...(['add', 'remove', 'set'] as const).map(name => command(name, `${name} unique comma-separated output IDs`, [required('id[,id...]'), device], { add: 'addOutputDevices', remove: 'removeOutputDevices', set: 'setOutputDevices' }[name] as SessionOperation)),
  ]),
  dmapPair, dmap, raop,
  command('state', 'Read normalized now-playing state', [device], 'getNowPlaying'),
  command('queue', 'Read playback queue', [device], 'requestPlaybackQueue'),
  command('artwork', 'Save current artwork', [device, option('output.jpg'), option('--width pixels'), option('--height pixels')], 'requestArtwork'),
  ...(['remote', 'messages', 'keyboard', 'companion-test', 'watch'] as const).map(name => command(name,
    { remote: 'Interactive remote', messages: 'Stream raw MRP messages', keyboard: 'Stream keyboard/text events', 'companion-test': 'Inspect Companion diagnostics', watch: 'Stream normalized state (JSON mode only)' }[name], [device], undefined, false)),
  command('commands', 'List CLI syntax offline (not device capabilities)', [], undefined, false),
  command('chain', 'Run 1..64 ordered argv arrays over one device session; delay uses integer 0..60000 ms (300000 ms total)', [required('json-argv-arrays'), device], undefined, false), help,
];

export function commandDefinition(argv: readonly string[]): CommandDefinition {
  const name = argv[0] ?? 'help';
  const definition = COMMAND_DEFINITIONS.find(entry => entry.name === name || entry.aliases.includes(name));
  if (!definition) throw new Error('Unknown command. Run "atv --help".');
  if (definition.kind !== 'group') return definition;
  const child = definition.subcommands.find(entry => entry.name === argv[1]);
  if (!child) throw new Error(`Usage: atv ${name} <${definition.subcommands.map(entry => entry.name).join('|')}> ...`);
  return child;
}

/** Shared group/name/arity validation; command-specific semantic validation remains in dispatch. */
export function validateCommandSyntax(argv: readonly string[]): void {
  // Unregistered extensions still reach dispatch; registration adds help/catalog and chain support.
  const root = COMMAND_DEFINITIONS.find(entry => entry.name === argv[0] || entry.aliases.includes(argv[0]));
  if (!root || root.kind === 'group' && !root.subcommands.some(entry => entry.name === argv[1])) return;
  const definition = commandDefinition(argv);
  // Commands with flags validate option values and positionals in their own parsers.
  if (definition.arguments.some(arg => arg.name.startsWith('--')) || definition === help) return;
  const count = argv.length - (COMMAND_DEFINITIONS.some(entry => entry.name === argv[0] && entry.kind === 'group') ? 2 : 1);
  if (count < definition.arguments.filter(arg => arg.required).length || count > definition.arguments.length) {
    throw new Error(`Usage: atv ${argv[0]} ${definition.arguments.map(arg => arg.required ? `<${arg.name}>` : `[${arg.name}]`).join(' ')}`);
  }
}

export function commandCatalog(): Record<string, unknown> {
  const keys = [...Object.entries(KEY_OPERATIONS), ...Object.entries(COMPANION_BUTTONS)].map(([name, operation]) => ({
    name,
    protocols: protocols.filter(protocol => supportsSessionOperation(protocol, operation)),
  }));
  return { schemaVersion: 1, globalOptions: [
    { name: '--json', description: 'Versioned JSON Lines; may occur once anywhere in one-shot arguments' },
    { name: '--storage', description: 'Select a credential store path before the command' },
    { name: '--no-storage', description: 'Disable storage before the command' },
  ], commands: COMMAND_DEFINITIONS, keys };
}

export function commandHelp(): string {
  const rows: string[] = [];
  function append(definitions: readonly CommandDefinition[], prefix = ''): void {
    for (const entry of definitions) {
      const name = `${prefix}${entry.name}`;
      if (entry.kind === 'group') { append(entry.subcommands, `${name} `); continue; }
      const args = entry.arguments.map(arg => {
        const label = arg.choices?.join('|') ?? arg.name;
        return arg.required ? `<${label}>` : `[${label}]`;
      }).join(' ');
      rows.push(`  atv ${name}${args ? ` ${args}` : ''}  ${entry.description}${entry.aliases.length ? ` (aliases: ${entry.aliases.join(', ')})` : ''}`);
    }
  }
  append(COMMAND_DEFINITIONS);
  return `Usage:\n${rows.join('\n')}\n\nGlobal options: --json (once), --storage <path> or --no-storage before the command\nRemote keys: ${Object.values(Key).join(', ')}\nCompanion buttons: ${Object.keys(COMPANION_BUTTONS).join(', ')}\nActions: ${INPUT_ACTIONS.join(', ')} (case-insensitive)`;
}
