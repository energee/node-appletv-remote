/** Opt-in, credential-free artwork downloads. DNS addresses are checked and pinned per request. */
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

export interface RemoteArtworkPolicy {
  /** Exact HTTPS origins, e.g. https://images.example.com. No redirects are followed. */
  allowedOrigins: readonly string[];
  /** 1..4 MiB, default 4 MiB. */
  maxBytes?: number;
  /** Whole-operation deadline, 1..30000 ms, default 5000. */
  timeoutMs?: number;
}

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');

function publicIPv4(address: string): boolean {
  return isIP(address) === 4 && !blocked.check(address, 'ipv4');
}

export function validateRemoteArtworkPolicy(policy: RemoteArtworkPolicy): void {
  const { maxBytes = 4 * 1024 * 1024, timeoutMs = 5000 } = policy;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024) throw new RangeError('Artwork maxBytes must be in 1..4194304');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new RangeError('Artwork timeoutMs must be in 1..30000');
  if (!Array.isArray(policy.allowedOrigins) || !policy.allowedOrigins.length) throw new Error('Artwork requires an explicit origin allowlist');
  for (const origin of policy.allowedOrigins) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin || url.port || url.username || url.password) throw new Error('Artwork origins must be canonical HTTPS origins on port 443');
  }
}

export async function downloadArtwork(rawURL: string, policy: RemoteArtworkPolicy, signal: AbortSignal): Promise<Buffer> {
  validateRemoteArtworkPolicy(policy);
  signal.throwIfAborted();
  const url = new URL(rawURL);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !policy.allowedOrigins.includes(url.origin)) {
    throw new Error('Artwork URL is not allowed');
  }
  // Literal addresses bypass Node's lookup callback, so validate them here too.
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) && !publicIPv4(url.hostname)) throw new Error('Artwork destination is not public IPv4');
  const maxBytes = policy.maxBytes ?? 4 * 1024 * 1024;
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  // Node 20 does not provide Promise.withResolvers.
  let resolve!: (bytes: Buffer) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Buffer>((res, rej) => { resolve = res; reject = rej; });
  const req = request(url, {
      agent: false,
      family: 4,
      signal: combined,
      headers: { Accept: 'image/png, image/jpeg, image/gif, image/webp' },
      lookup(hostname, _options, callback) {
        lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
          if (error) return callback(error, '', 4);
          if (!addresses.length || addresses.some(entry => !publicIPv4(entry.address))) {
            return callback(new Error('Artwork destination is not public IPv4'), '', 4);
          }
          // Pin the checked address; never let a second DNS lookup change the destination.
          callback(null, addresses[0].address, 4);
        });
      },
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('Artwork download requires HTTP 200; redirects are disabled'));
        return;
      }
      const encoding = response.headers['content-encoding'];
      const declared = response.headers['content-length'];
      if ((encoding && encoding !== 'identity') || (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes))) {
        response.destroy();
        reject(new Error('Artwork response exceeds policy or uses compression'));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          response.destroy(new Error('Artwork download exceeds maxBytes'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve(Buffer.concat(chunks, bytes)));
    });
  req.on('error', reject);
  // Keep the deadline alive even when DNS or the remote body stops making progress.
  const timer = setTimeout(() => deadline.abort(), policy.timeoutMs ?? 5000);
  try {
    req.end();
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}
