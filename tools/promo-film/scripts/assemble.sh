#!/usr/bin/env bash
# Join the rendered segments, synthesize the soundtrack from their cue lists, and mux the final film.
# Each argument is <segment>@<music energy>; segments play back to back in the order given.
set -eu
cd "$(dirname "$0")/.."
FF=$(.venv/Scripts/python.exe -c "import imageio_ffmpeg as f; print(f.get_ffmpeg_exe())")
SEGS=("$@")
list=out/concat.txt
: > "$list"
for s in "${SEGS[@]}"; do echo "file 'segments/${s%@*}.mp4'" >> "$list"; done
"$FF" -v error -y -f concat -safe 0 -i "$list" -c copy out/video.mp4
.venv/Scripts/python.exe scripts/soundtrack.py out/soundtrack.wav "${SEGS[@]}"
"$FF" -v error -y -i out/video.mp4 -i out/soundtrack.wav -map 0:v -map 1:a -c:v copy \
  -af "loudnorm=I=-16:TP=-1.5:LRA=11" -ar 48000 -c:a aac -b:a 256k -movflags +faststart -shortest \
  out/agent-connect-promo.mp4
rm -f out/video.mp4 "$list"
"$FF" -hide_banner -i out/agent-connect-promo.mp4 2>&1 | grep -E "Duration|Stream" || true
