#!/usr/bin/env bash
# Builds the Mod-Store zip for DosenHuhn for S4Z.
# Usage: ./release.sh [output.zip]
# Default output: ../dosenhuhn_s4z_mods-<version>.zip
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="$(basename "$ROOT")"
PARENT="$(dirname "$ROOT")"

VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/manifest.json" | head -n1)"
if [ -z "$VERSION" ]; then
    echo "error: could not read version from manifest.json" >&2
    exit 1
fi

OUT="${1:-$PARENT/$NAME-$VERSION.zip}"
case "$OUT" in
    /*) ;;
    *) OUT="$PWD/$OUT" ;;
esac

for required in manifest.json pages; do
    if [ ! -e "$ROOT/$required" ]; then
        echo "error: missing $required" >&2
        exit 1
    fi
done

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/$NAME"
cp "$ROOT/manifest.json" "$STAGE/$NAME/"
for f in README.md LICENSE; do
    [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$STAGE/$NAME/"
done
cp -R "$ROOT/pages" "$STAGE/$NAME/pages"
[ -d "$ROOT/assets" ] && cp -R "$ROOT/assets" "$STAGE/$NAME/assets"

# Verify all manifest windows exist before packing.
missing=0
for file in $(sed -n 's/.*"file"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/manifest.json"); do
    if [ ! -f "$STAGE/$NAME/$file" ]; then
        echo "error: manifest window file missing: $file" >&2
        missing=1
    fi
done
[ "$missing" -eq 0 ] || exit 1

rm -f "$OUT"
( cd "$STAGE" && zip -qr "$OUT" "$NAME" )
echo "Built: $OUT"
echo "Version: $VERSION"
echo "Files: $(unzip -Z1 "$OUT" | grep -vc '/$')"
if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$OUT"
fi
