import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

/** A socket host, not a URL, authority with a port, or arbitrary adapter text. */
export function isEndpointAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false;
  if (isIP(value)) return true;
  // Check the original text too: URL normalization must not strip credentials or paths.
  if (/[\s\x00-\x1f\x7f/:@?#%\\]/.test(value)) return false;
  const ascii = domainToASCII(value);
  const host = ascii.endsWith('.') ? ascii.slice(0, -1) : ascii;
  return host.length > 0 && host.length <= 253 && host.split('.').every(label =>
    /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label));
}
