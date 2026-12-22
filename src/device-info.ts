/** Normalized device metadata. Discovery is unauthenticated; no field proves device identity. */
export type DeviceInfoSource = 'advertised' | 'authenticated';
export type DeviceOS = 'tvOS' | 'iOS' | 'audioOS' | 'macOS';
export interface DeviceInfoFields {
  friendlyModel?: string;
  rawModel?: string;
  osFamily?: DeviceOS;
  version?: string;
  build?: string;
  hardwareAddress?: string;
  outputIdentifier?: string;
}
export interface DeviceInfoSnapshot extends Readonly<DeviceInfoFields> {
  readonly sources: Readonly<Partial<Record<keyof DeviceInfoFields, DeviceInfoSource>>>;
}
const MODELS: Readonly<Record<string, string>> = {
  'AppleTV1,1': 'Apple TV (1st generation)',
  'AppleTV2,1': 'Apple TV (2nd generation)',
  'AppleTV3,1': 'Apple TV (3rd generation)', 'AppleTV3,2': 'Apple TV (3rd generation)',
  'AppleTV5,3': 'Apple TV HD', 'AppleTV6,2': 'Apple TV 4K (1st generation)',
  'AppleTV11,1': 'Apple TV 4K (2nd generation)', 'AppleTV14,1': 'Apple TV 4K (3rd generation)',
  'AudioAccessory1,1': 'HomePod', 'AudioAccessory1,2': 'HomePod',
  'AudioAccessory5,1': 'HomePod mini', 'AudioAccessory6,1': 'HomePod (2nd generation)',
};
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value !== 'Unknown' && value !== 'Legacy DMAP device' ? value.trim() : undefined;
}
function os(model: string | undefined): DeviceOS | undefined {
  if (!model) return undefined;
  if (/^AppleTV[23],/.test(model)) return 'iOS';
  if (/^AppleTV(?:5|6|11|14),/.test(model)) return 'tvOS';
  if (/^AudioAccessory\d+,/.test(model)) return 'audioOS';
  return undefined;
}
function mac(value: unknown): string | undefined {
  const input = text(value);
  return input && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(input) ? input.toUpperCase() : undefined;
}
/** Empty/invalid values remain unknown; an AirPlay source version is not an OS version. */
export function advertisedDeviceInfo(rawModel: string, airplay: Readonly<Record<string, string>> = {}, mrp: Readonly<Record<string, string>> = {}, raopHardwareAddress?: string): DeviceInfoSnapshot {
  const model = text(rawModel);
  return deviceInfoSnapshot({ rawModel: model, friendlyModel: model && Object.hasOwn(MODELS, model) ? MODELS[model] : undefined,
    osFamily: os(model), version: text(airplay.osvers), build: text(mrp.systembuildversion),
    hardwareAddress: mac(airplay.deviceid) ?? mac(mrp.macaddress) ?? mac(raopHardwareAddress), outputIdentifier: text(airplay.psi) });
}
/** Field-level precedence: authenticated nonempty evidence wins; absent fields retain advertisements. */
export function deviceInfoSnapshot(advertised: DeviceInfoFields, authenticated: DeviceInfoFields = {}): DeviceInfoSnapshot {
  const fields: DeviceInfoFields = {};
  const sources: Partial<Record<keyof DeviceInfoFields, DeviceInfoSource>> = {};
  for (const key of ['friendlyModel', 'rawModel', 'osFamily', 'version', 'build', 'hardwareAddress', 'outputIdentifier'] as const) {
    const source = authenticated[key] !== undefined ? 'authenticated' : 'advertised';
    const value = source === 'authenticated' ? authenticated[key] : advertised[key];
    if (value !== undefined) { Object.assign(fields, { [key]: value }); sources[key] = source; }
  }
  return Object.freeze({ ...fields, sources: Object.freeze(sources) });
}
/** MRP DeviceInfo fields actually supported by our schema; never reinterpret Bluetooth as Ethernet. */
export function authenticatedDeviceInfo(message: Record<string, unknown>): DeviceInfoFields {
  return { friendlyModel: text(message.localizedModelName), build: text(message.systemBuildVersion),
    outputIdentifier: text(message.clusterID) ?? text(message.deviceUID) };
}
