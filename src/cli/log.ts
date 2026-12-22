import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const usage = 'Usage: atv log [file|-] [--protocol name] [--event name] [--from ISO] [--to ISO] [--errors]';
const protocols = new Set(['mrp', 'companion', 'airplay', 'dmap', 'raop']);
const commands = new Set(`connection source playback volume output-devices power text-focus connection-error
  connection-close watch-close help scan state queue artwork command cmd stop seek skip-forward skip-backward
  shuffle repeat click swipe output app account text watch`.split(/\s+/));
const states = new Set(`connected unavailable unknown known playing paused stopped interrupted seeking
  off on focused unfocused protocol_error transport_error credentials_unavailable invalid_arguments
  cancelled text_unfocused operation_failed unsupported output_limit`.split(/\s+/));

function timestamp(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  // Date.parse normalizes impossible dates such as February 30 into March.
  return new Date(time).getUTCDate() === Number(value.slice(8, 10)) ? time : NaN;
}

function filters(args: string[]) {
  let file: string | undefined, protocol: string | undefined, event: string | undefined;
  let from = -Infinity, to = Infinity, errors = false;
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--from': from = timestamp(args[++i]); break;
      case '--to': to = timestamp(args[++i]); break;
      case '--errors': errors = true; break;
      case '--protocol':
        protocol = args[++i];
        if (!protocols.has(protocol)) throw new Error(usage);
        break;
      case '--event':
        event = args[++i];
        if (!event) throw new Error(usage);
        break;
      default:
        if (file !== undefined || args[i].startsWith('--')) throw new Error(usage);
        file = args[i];
    }
  }
  if (!(from <= to)) throw new Error(usage);
  return { file, protocol, event, from, to, errors };
}

// The JSON writer caps a record at 1 MiB. Discard oversized lines up to the
// next newline rather than letting a malformed capture exhaust memory.
async function* lines(input: AsyncIterable<Buffer>): AsyncGenerator<string | null> {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const stop = end < 0 ? chunk.length : end;
      if (size + stop - start <= buffer.length) chunk.copy(buffer, size, start, stop);
      size += stop - start;
      if (end < 0) break;
      yield size > buffer.length ? null : buffer.toString('utf8', 0, size);
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield size > buffer.length ? null : buffer.toString('utf8', 0, size);
}

async function* timeline(input: AsyncIterable<Buffer>, options: ReturnType<typeof filters>): AsyncGenerator<string> {
  const rows: { time: number; summary: string }[] = [];
  let invalid = 0;
  for await (const line of lines(input)) {
    if (line === null) { invalid++; continue; }
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { invalid++; continue; }
    const time = timestamp(record?.timestamp);
    const { type, data, command } = record ?? {};
    if (!Number.isFinite(time) || record.version !== 1 || !['event', 'result', 'error'].includes(type)
        || typeof command !== 'string' || !data || typeof data !== 'object' || Array.isArray(data)) {
      invalid++;
      continue;
    }
    const protocol = data.transport ?? data.source ?? data.protocol;
    const failed = type === 'error' || (type === 'event' &&
      (command === 'connection-error' || (command === 'connection-close' && data.intentional === false)));
    if (time < options.from || time > options.to || (options.protocol && options.protocol !== protocol)
        || (options.event && (type !== 'event' || options.event !== command))
        || (options.errors && !failed)) continue;
    // Only known vocabulary may reach the terminal. Never echo arbitrary JSON,
    // device names, errors, paths, user-entered text or unknown command strings.
    const state = data.code ?? data.playbackState ?? data.state;
    const summary = [type, commands.has(command) ? command : 'other',
      protocols.has(protocol) ? protocol : '-', states.has(state) ? state : '-'].join('\t');
    if (rows.length >= 250_000) throw new Error('Too many matching records; narrow the time range');
    rows.push({ time, summary });
  }
  rows.sort((a, b) => a.time - b.time);
  for (const row of rows) yield `${new Date(row.time).toISOString()}\t${row.summary}\n`;
  if (invalid) yield `Skipped ${invalid} invalid, oversized or unsupported records\n`;
}

export async function viewLog(args: string[]): Promise<void> {
  const options = filters(args);
  const input = options.file && options.file !== '-' ? createReadStream(options.file) : process.stdin;
  await pipeline(timeline(input, options), process.stdout, { end: false });
}
