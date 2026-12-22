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

/** Alias fields must agree on the requirement, not necessarily on unrelated status bits. */
function flagEvidence(values: readonly (bigint | undefined)[], mask: bigint): boolean | undefined {
  if (!values.length || values[0] === undefined) return undefined;
  const set = !!(values[0] & mask);
  return values.every(value => value !== undefined && !!(value & mask) === set) ? set : undefined;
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
    const pairingRequired = flagEvidence(parsed, 0x208n);
    const passwordRequired = flagEvidence(parsed, 0x80n);
    const pw = txt.pw?.toLowerCase();
    if (pw === 'true' || passwordRequired === true) policy.password = 'required';
    else if ((pw === undefined || pw === 'false') && passwordRequired === false) policy.password = 'not-required';
    else if (pw === 'false' && !advertised.length) policy.password = 'not-required';
    if (txt.acl === '1') policy.pairing = 'disabled';
    else if (txt.act === '2' || /^Mac\d+,\d+$/.test(txt.model ?? txt.am ?? '')) policy.pairing = 'unsupported';
    else if ((txt.acl !== undefined && txt.acl !== '0') || (txt.act !== undefined && txt.act !== '0')) policy.pairing = 'unknown';
    else if (pairingRequired !== undefined) policy.pairing = pairingRequired ? 'mandatory' : 'not-needed';
  }
  return policy;
}
