/** Descriptive fields only. Never used as identifiers or authentication material. */
export interface ControllerInfo {
  readonly name?: string;
  readonly model?: string;
  readonly osName?: string;
  readonly osVersion?: string;
  readonly osBuildVersion?: string;
}

const fields = new Set(['name', 'model', 'osName', 'osVersion', 'osBuildVersion']);
const defaults = Object.freeze({});

/** Snapshot before asynchronous setup. Only these fields can enter a SETUP plist. */
export function controllerInfo(input?: ControllerInfo): ControllerInfo {
  if (input === undefined) return defaults;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid controller description');
  const result: Record<string, string> = {};
  for (const [field, value] of Object.entries(input)) {
    if (!fields.has(field)) throw new TypeError('Unknown controller field');
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 128 || /\p{Cc}/u.test(value)) {
      throw new TypeError(`Invalid controller ${field}`);
    }
    result[field] = value;
  }
  return Object.freeze(result);
}
