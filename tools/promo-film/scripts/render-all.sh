#!/usr/bin/env bash
# Render every film segment in order (each run boots its own Vite + headless Chrome).
set -u
cd "$(dirname "$0")/.."
for seg in "$@"; do
  echo "=== $seg $(date +%T)"
  node render.mjs "$seg" --query "wander=0" > "out/render-$seg.log" 2>&1 || echo "FAILED $seg"
  tail -n 1 "out/render-$seg.log"
  grep -i "dropped toast\|click target missing\|error" "out/render-$seg.log" | head -5
done
echo "=== done $(date +%T)"
