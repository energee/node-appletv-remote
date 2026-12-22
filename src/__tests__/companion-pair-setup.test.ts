/**
 * Companion pair-setup against a fake Apple TV on localhost: the TV answers M1 with M2, then ends the
 * session the way tvOS does when the PIN is not entered in time (~35 s on hardware).
 */
import { createServer, type Server } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { CompanionPairSetup } from '../companion/pair-setup.js';
import { FrameType, encodeFrame } from '../companion/framing.js';
import { opackEncode } from '../companion/opack.js';
import { TlvTag, tlvEncode } from '../util/tlv.js';

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

const m2Frame = (): Buffer => {
  const m2 = tlvEncode({ [TlvTag.SeqNo]: Buffer.from([2]), [TlvTag.Salt]: Buffer.alloc(16, 1), [TlvTag.PublicKey]: Buffer.alloc(384, 2) });
  return encodeFrame(FrameType.PS_Next, opackEncode(new Map([['_pd', m2]])));
};

it('fails at once with a clear error when the TV ended the session before the PIN arrives', async () => {
  server = createServer(socket => socket.once('data', () => {
    socket.end(m2Frame());
  }));
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const pairing = new CompanionPairSetup('127.0.0.1', (server.address() as { port: number }).port);
  await pairing.start();
  await new Promise(resolve => setTimeout(resolve, 50)); // let the TV's FIN arrive
  await expect(pairing.finish('1234')).rejects.toThrow(/PIN expired/);
}, 2000);

it('cancels an in-flight pairing exchange without leaving a response timer or socket', async () => {
  let received!: () => void;
  const request = new Promise<void>(resolve => { received = resolve; });
  let closed!: () => void;
  const disconnect = new Promise<void>(resolve => { closed = resolve; });
  server = createServer(socket => {
    socket.once('data', received);
    socket.once('close', closed);
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const pairing = new CompanionPairSetup('127.0.0.1', address.port);
  const start = pairing.start();
  const rejected = expect(start).rejects.toThrow('closed');
  await request;
  pairing.destroy();
  await rejected;
  await disconnect;
}, 2000);

it.each([
  ['in its own segment', false],
  ['in the same segment as M2', true],
])('skips the empty 0x01 frame tvOS 27 sends before M2, %s', async (_label, coalesced) => {
  // tvOS 27.2.1 (AppleTV14,1) first answers PS_Start with a 0x01 header and no payload: 01 00 00 00.
  const empty = Buffer.from([0x01, 0x00, 0x00, 0x00]);
  server = createServer(socket => socket.once('data', () => {
    if (coalesced) {
      socket.write(Buffer.concat([empty, m2Frame()]));
    } else {
      socket.write(empty);
      setTimeout(() => socket.write(m2Frame()), 10);
    }
  }));
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const pairing = new CompanionPairSetup('127.0.0.1', (server.address() as { port: number }).port);
  try {
    await expect(pairing.start()).resolves.toBeUndefined();
  } finally {
    pairing.destroy();
  }
}, 2000);
