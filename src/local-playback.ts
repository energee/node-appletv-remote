import type { AirPlayPlaybackSession } from './airplay-playback.js';

// A receiver's AirPlay and Companion pairings share its public key, not our client ID.
// Only the sender can tear down an AirPlay queue; MRP Stop merely pauses it on tvOS.
const owners = new Map<string, AirPlayPlaybackSession>();

export function localPlayback(receiver: Buffer): AirPlayPlaybackSession | undefined {
  return owners.get(receiver.toString('hex'));
}

export function ownPlayback(receiver: Buffer, playback: AirPlayPlaybackSession): () => void {
  const key = receiver.toString('hex');
  owners.set(key, playback);
  return () => {
    if (owners.get(key) === playback) owners.delete(key);
  };
}
