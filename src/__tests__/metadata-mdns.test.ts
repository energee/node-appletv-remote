import type { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseTargets, TargetedMdns, type TargetedService } from '../targeted-mdns.js';
import { associateBonjourMetadata } from '../bonjour-metadata.js';

const wire = vi.hoisted(() => ({ sockets: [] as EventEmitter[], sent: [] as Buffer[], closed: 0 }));
vi.mock('node:dgram', async () => {
  // The hoisted vi.mock factory runs before static imports initialize.
  const { EventEmitter } = await import('node:events');
  class Socket extends EventEmitter {
    bind(_port: number, callback: () => void) { queueMicrotask(callback); }
    addMembership() {}
    send(packet: Buffer, _port: number, _host: string, callback: (error: null) => void) { wire.sent.push(packet); callback(null); }
    close() { wire.closed++; this.emit('close'); }
  }
  return { default: { createSocket() { const socket = new Socket(); wire.sockets.push(socket); return socket; } } };
});
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); wire.sockets = []; wire.sent = []; wire.closed = 0; });
afterEach(() => vi.useRealTimers());
const name = (value: string) => Buffer.concat([...value.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0])]);
function record(owner: string, type: number, data: Buffer, ttl = 120): Buffer {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type); header.writeUInt16BE(1, 2); header.writeUInt32BE(ttl, 4); header.writeUInt16BE(data.length, 8);
  return Buffer.concat([name(owner), header, data]);
}
function packet(...records: Buffer[]): Buffer {
  const header = Buffer.alloc(12); header.writeUInt16BE(0x8400, 2); header.writeUInt16BE(records.length, 6);
  return Buffer.concat([header, ...records]);
}
function txt(owner: string, value: string, ttl = 120): Buffer {
  return record(owner, 16, Buffer.concat([Buffer.from([Buffer.byteLength(value)]), Buffer.from(value)]), ttl);
}
const owner = 'Living Room._device-info._tcp.local';

it.each([false, true])('handles TXT-only, out-of-order, expiry and rediscovery (multicast: %s)', async multicast => {
  const services: TargetedService[] = [];
  const fail = vi.fn();
  const resolver = multicast ? TargetedMdns.browseMetadata(service => services.push(service), fail) :
    new TargetedMdns(parseTargets(['192.0.2.8']), service => services.push(service), fail);
  try {
    await resolver.start();
    expect(wire.sent.some(value => value.includes(Buffer.from('_device-info')))).toBe(true);
    expect(wire.sent.some(value => value.includes(Buffer.from('_airport')))).toBe(true);
    const socket = wire.sockets[0];
    const sender = { address: '192.0.2.8' };
    socket.emit('message', packet(txt(owner, 'model=AppleTV6,2', 1)), sender);
    expect(services).toMatchObject([{ type: 'device-info', host: '', port: 0, addresses: [], expiresAt: 1000 }]);
    socket.emit('message', packet(record(owner, 33, Buffer.concat([Buffer.alloc(6), name('receiver.local')]))), sender);
    expect(services.at(-1)).toMatchObject({ host: 'receiver.local', addresses: [], port: 0 });
    await vi.advanceTimersByTimeAsync(1001);
    const before = services.length;
    socket.emit('message', packet(record(owner, 33, Buffer.concat([Buffer.alloc(6), name('receiver.local')]))), sender);
    expect(services).toHaveLength(before);
    socket.emit('message', packet(txt(owner, 'model=AppleTV6,2', 5)), sender);
    expect(services.at(-1)?.expiresAt).toBe(6001);
    expect(services).toHaveLength(before + 1);
    socket.emit('message', packet(txt(owner, 'model=AppleTV6,2', 0)), sender);
    expect(services.at(-1)?.expiresAt).toBe(2001);
    expect(fail).not.toHaveBeenCalled();
  } finally { resolver.close(); }
  expect(wire.closed).toBe(wire.sockets.length);
  const sent = wire.sent.length;
  await vi.advanceTimersByTimeAsync(2000);
  expect(wire.sent).toHaveLength(sent);
});

it.each([false, true])('associates metadata through resolved addresses with different hostnames (multicast: %s)', async multicast => {
  const services: TargetedService[] = [];
  const resolver = multicast ? TargetedMdns.browseMetadata(service => services.push(service), error => { throw error; }) :
    new TargetedMdns(parseTargets(['192.0.2.8']), service => services.push(service), error => { throw error; });
  try {
    await resolver.start();
    const socket = wire.sockets[0];
    socket.emit('message', packet(
      txt(owner, 'model=AppleTV6,2'),
      record(owner, 33, Buffer.concat([Buffer.alloc(6), name('metadata.local')])),
      record('metadata.local', 1, Buffer.from([192, 0, 2, 8])),
    ), { address: '192.0.2.8' });
    const service = services.at(-1)!;
    expect(associateBonjourMetadata([{ ...service, details: { model: service.txt.model } }],
      [[{ host: 'airplay.local', addresses: ['192.0.2.8'] }]], 0)).toEqual([{ model: 'AppleTV6,2' }]);
    socket.emit('message', packet(record('metadata.local', 1, Buffer.from([192, 0, 2, 99]))), { address: '192.0.2.9' });
    expect(services.at(-1)?.addresses).toEqual(['192.0.2.8']);
    socket.emit('message', packet(record('metadata.local', 1, Buffer.from([192, 0, 2, 10]))), { address: '192.0.2.8' });
    expect(services.at(-1)?.addresses).toEqual(['192.0.2.8', '192.0.2.10']);
  } finally { resolver.close(); }
});

it('does not assemble colliding multicast owners across different senders', async () => {
  const services: TargetedService[] = [];
  const resolver = TargetedMdns.browseMetadata(service => services.push(service), error => { throw error; });
  try {
    await resolver.start();
    const socket = wire.sockets[0];
    socket.emit('message', packet(txt(owner, 'model=One')), { address: '192.0.2.8' });
    socket.emit('message', packet(record(owner, 33, Buffer.concat([Buffer.alloc(6), name('other.local')]))), { address: '192.0.2.9' });
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({ host: '', source: '192.0.2.8', txt: { model: 'One' } });
    socket.emit('message', packet(txt(owner, 'model=Two')), { address: '192.0.2.9' });
    expect(services.at(-1)).toMatchObject({ host: 'other.local', source: '192.0.2.9', txt: { model: 'Two' } });
  } finally { resolver.close(); }
});

it.each([1001, 1501])('accepts new metadata senders after %i ms of sender-cache expiry', async elapsed => {
  const services: TargetedService[] = [];
  const resolver = TargetedMdns.browseMetadata(service => services.push(service), error => { throw error; });
  try {
    await resolver.start();
    const socket = wire.sockets[0];
    for (let index = 1; index <= 128; index++) {
      socket.emit('message', packet(txt(owner, 'model=Old', 1)), { address: `192.0.2.${index}` });
    }
    await vi.advanceTimersByTimeAsync(elapsed);
    socket.emit('message', packet(txt(owner, 'model=New')), { address: '192.0.2.200' });
    expect(services.at(-1)).toMatchObject({ source: '192.0.2.200', txt: { model: 'New' } });
  } finally { resolver.close(); }
});

it('stops cleanly while opening its multicast socket', async () => {
  const services: TargetedService[] = [];
  const resolver = TargetedMdns.browseMetadata(service => services.push(service), error => { throw error; });
  const started = resolver.start();
  resolver.close();
  await started;
  expect(wire.sent).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  expect(services).toEqual([]);
});

it('ignores malformed TXT while retaining valid metadata elsewhere in the datagram', async () => {
  const services: TargetedService[] = [];
  const resolver = TargetedMdns.browseMetadata(service => services.push(service), error => { throw error; });
  try {
    await resolver.start();
    wire.sockets[0].emit('message', packet(
      record(owner, 16, Buffer.from([20, 65])),
      txt('Speaker._airport._tcp.local', 'waMA=aa-bb-cc-dd-ee-ff,syVs=7.8.1'),
    ), { address: '192.0.2.8' });
    expect(services).toMatchObject([{ type: 'airport', host: '', addresses: [], txt: { wama: 'aa-bb-cc-dd-ee-ff,syVs=7.8.1' } }]);
  } finally { resolver.close(); }
});
