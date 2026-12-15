#!/usr/bin/env bash
# Tauri writes SemVer to DEBIAN/control. Debian considers "-rc.1" a
# revision *after* the final release, whereas "~rc.1" sorts before it.
set -euo pipefail
dir=$1
version=$2
shift 2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 1
expected=${version/-/\~}
shopt -s nullglob
files=("$dir"/*_"$version"_*.deb)
if (( ${#files[@]} != 1 )); then
  echo "Expected one Debian bundle for $version under $dir" >&2
  exit 1
fi
deb=${files[0]}
actual=$(dpkg-deb -f "$deb" Version)
if [[ $actual != "$expected" ]]; then
  [[ $actual == "$version" ]] || { echo "Unexpected Debian version $actual" >&2; exit 1; }
  tmp=$(mktemp -d "$dir/.repack.XXXXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  candidate="$tmp/$(basename "$deb")"
  dpkg-deb --raw-extract "$deb" "$tmp/pkg"
  sed -i "s/^Version: .*/Version: $expected/" "$tmp/pkg/DEBIAN/control"
  dpkg-deb --root-owner-group -Zgzip --build "$tmp/pkg" "$candidate"
  [[ $(dpkg-deb -f "$candidate" Version) == "$expected" ]]
  if [[ -f "$deb.sig" ]]; then
    # Sign the final bytes, retaining the original SemVer in the trusted comment.
    (( $# > 0 )) || { echo "Missing Tauri signer command" >&2; exit 1; }
    "$@" signer sign --app-version "$version" "$candidate"
    test -s "$candidate.sig"
    mv "$candidate.sig" "$deb.sig"
  fi
  mv "$candidate" "$deb"
fi
if [[ $version == *-* ]]; then
  dpkg --compare-versions "$expected" lt "${version%%-*}"
fi
echo "Debian package version $expected (application $version)"
