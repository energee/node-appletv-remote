#!/bin/sh
set -eu
image=${1:?supply a local image tag}
docker run --rm --network none "$image" --help | grep -q 'atv scan'
docker run --rm --network none -v /home/node --entrypoint sh "$image" -ec '
  test "$(id -u)" != 0
  umask 077
  echo saved > "$HOME/.atv-storage.json"
  ffmpeg -v error -f lavfi -i sine=duration=0.1 -ar 22050 /tmp/test.flac
  ffmpeg -v error -i /tmp/test.flac -ar 44100 -ac 2 -f s16le /tmp/test.pcm
  test "$(wc -c < /tmp/test.pcm)" -eq 17640
'
# No network: interrupt a pending scan through the real image entry point.
id=$(docker run -d --network none "$image" scan)
trap 'docker rm -f "$id" >/dev/null' EXIT
docker kill -s TERM "$id" >/dev/null
test "$(docker wait "$id")" = 143
