#!/bin/sh
# SPDX-License-Identifier: MIT
# Build native C daemon (MGU GLIBC <= 2.17, libpthread/libdl versioned) and verify dist/asd20d@<ver>.tgz.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "=== 0. Build native libasd20d_smartx_plugin.so ==="
sh native/asd20d-smartx-plugin/build.sh

echo "=== 1. Build native asd20d-engine ==="
sh native/asd20d-engine/build.sh

echo "=== 2. Build apps/asd20d via kit/tools/build.py (no apps/asd20d/prebuilt/) ==="
rm -rf apps/asd20d/prebuilt
python3 kit/tools/build.py asd20d

VER="$(node -p "require('./apps/asd20d/app.json').version")"
SRC_TGZ="dist/asd20d@${VER}.tgz"
if [ ! -f "$SRC_TGZ" ]; then
    echo "ERROR: expected archive missing: $SRC_TGZ" >&2
    exit 1
fi

echo "=== 3. Verify built tarball contents ==="
if tar -tzf "$SRC_TGZ" | grep -q 'prebuilt\.pack'; then
    echo "ERROR: $SRC_TGZ unexpectedly contains prebuilt.pack!" >&2
    exit 1
fi
for f in app.js audio_probe.js ram_avb_test.js wifi_log.js client.js route.js signals_bus.js ui_mgu22.js mgu22_theme.js mgu22_assets.js scale_geometry.js; do
    if ! tar -tzf "$SRC_TGZ" | grep -qx "package/javascript/$f"; then
        echo "ERROR: $SRC_TGZ missing package/javascript/$f!" >&2
        exit 1
    fi
done
echo "Verified $SRC_TGZ ($(wc -c < "$SRC_TGZ") bytes)"
