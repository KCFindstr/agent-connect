#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/pkg/DEBIAN" "$tmp/pkg/usr/share/acr"
echo 'payload' > "$tmp/pkg/usr/share/acr/test"

# Stand in for the signer. Verify the exact bytes and version passed to it.
cat > "$tmp/signer" <<'EOF'
set -eu
[[ "$1 $2 $3" == 'signer sign --app-version' ]]
echo "$4" > "$5.sig"
sha256sum < "$5" >> "$5.sig"
EOF

previous=0.1.0-rc.1
for version in 0.1.1-rc.1 0.1.1-rc.2 0.1.1-rc.10 0.1.1; do
  cat > "$tmp/pkg/DEBIAN/control" <<EOF
Package: acr-test
Version: $version
Architecture: amd64
Maintainer: Test <test@example.org>
Description: Debian release version fixture
EOF
  deb="$tmp/Agent Connect ReCode_${version}_amd64.deb"
  dpkg-deb --root-owner-group --build "$tmp/pkg" "$deb"
  bash "$tmp/signer" signer sign --app-version "$version" "$deb"
  bash finalize-deb.sh "$tmp" "$version" bash "$tmp/signer"
  actual=$(dpkg-deb -f "$deb" Version)
  dpkg --compare-versions "$previous" lt "$actual"
  [[ $actual == "$(echo "$version" | sed 's/-/~/')" ]]
  [[ $(head -1 "$deb.sig") == "$version" ]]
  [[ $(tail -1 "$deb.sig") == "$(sha256sum < "$deb")" ]]
  [[ $(dpkg-deb --fsys-tarfile "$deb" | tar -xOf - ./usr/share/acr/test) == payload ]]
  previous=$actual
done
