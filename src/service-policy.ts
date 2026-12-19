/** Advertised access policy, never an assertion that stored credentials are valid. */
export type ServiceProtocol = 'airplay' | 'raop' | 'companion' | 'mrp' | 'dmap';
export type PairingRequirement = 'unsupported' | 'disabled' | 'not-needed' | 'optional' | 'mandatory' | 'unknown';
export type PasswordRequirement = 'required' | 'not-required' | 'unknown';
export interface ServicePolicy {
  protocol: ServiceProtocol;
  pairing: PairingRequirement;
  password: PasswordRequirement;
  enabled: boolean | 'unknown';
}

function flags(value: string | undefined): bigint | undefined {
  return value !== undefined && /^(?:0x)?[\da-f]+$/i.test(value) ? BigInt(`0x${value.replace(/^0x/i, '')}`) : undefined;
}

/** Interpret known TXT evidence only. Missing or ambiguous advertisements remain unknown. */
export function servicePolicy(protocol: ServiceProtocol, txt: Readonly<Record<string, string>>, enabled: boolean | 'unknown' = 'unknown'): ServicePolicy {
  const policy: ServicePolicy = { protocol, pairing: 'unknown', password: 'unknown', enabled };
  if (protocol === 'companion') {
    const value = flags(txt.rpfl);
    if (value !== undefined) policy.pairing = value & 4n ? 'disabled' : value & 0x4000n ? 'mandatory' : 'unsupported';
  } else if (protocol === 'mrp') {
    if (enabled === false) policy.pairing = 'disabled';
    else if (txt.allowpairing?.toLowerCase() === 'yes') policy.pairing = 'optional';
    else if (txt.allowpairing?.toLowerCase() === 'no') policy.pairing = 'disabled';
  } else if (protocol === 'dmap') {
    // A Home Sharing credential is an alternative to Remote pairing, not a PIN.
    if (txt.hg) policy.pairing = 'optional';
  } else {
    const advertised = [txt.sf, txt.flags].filter((value): value is string => value !== undefined);
    const parsed = advertised.map(flags);
    const valid = parsed.length > 0 && parsed.every(value => value !== undefined);
    const combined = parsed.reduce<bigint>((result, value) => result | (value ?? 0n), 0n);
    const pw = txt.pw?.toLowerCase();
    if (pw === 'true' || parsed.some(value => value !== undefined && !!(value & 0x80n))) policy.password = 'required';
    else if ((pw === undefined || pw === 'false') && valid) policy.password = 'not-required';
    else if (pw === 'false' && !advertised.length) policy.password = 'not-required';
    if (txt.acl === '1') policy.pairing = 'disabled';
    else if (txt.act === '2' || /^Mac\d+,\d+$/.test(txt.model ?? txt.am ?? '')) policy.pairing = 'unsupported';
    else if ((txt.acl !== undefined && txt.acl !== '0') || (txt.act !== undefined && txt.act !== '0')) policy.pairing = 'unknown';
    else if (valid) policy.pairing = combined & 0x208n ? 'mandatory' : 'not-needed';
  }
  return policy;
}
