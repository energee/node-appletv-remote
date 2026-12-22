/** Keep artwork positionals compatible while accepting receiver size hints in either order. */
export interface ArtworkArguments {
  deviceId?: string;
  outputFile?: string;
  width: number;
  height: number;
}

export function artworkArguments(args: readonly string[]): ArtworkArguments {
  const usage = 'Usage: atv artwork [device] [output.jpg] [--width <pixels>] [--height <pixels>]';
  const positionals: string[] = [];
  const sizes: { width?: number; height?: number } = {};
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (options && arg === '--') { options = false; continue; }
    if (!options || !arg.startsWith('-')) { positionals.push(arg); continue; }
    const equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag !== '--width' && flag !== '--height') throw new Error(usage);
    const dimension = flag === '--width' ? 'width' : 'height';
    if (sizes[dimension] !== undefined) throw new Error(`Invalid artwork ${dimension}: option specified twice`);
    const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
    const parsed = value === undefined ? NaN : Number(value);
    if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid artwork ${dimension}: expected a positive integer`);
    }
    sizes[dimension] = parsed;
  }
  if (positionals.length > 2 || positionals.some(value => !value.trim())) throw new Error(usage);
  const sized = sizes.width !== undefined || sizes.height !== undefined;
  return {
    deviceId: positionals[0], outputFile: positionals[1],
    width: sizes.width ?? (sized ? 0 : 600),
    height: sizes.height ?? (sized ? 0 : 600),
  };
}
