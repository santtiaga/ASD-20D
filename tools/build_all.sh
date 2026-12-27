#!/bin/sh
# SPDX-License-Identifier: MIT
# Build native C daemon (MGU GLIBC <= 2.17) and SDK-free MGU Store OAP package.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "=== 1. Build native asd20d-engine ==="
sh native/asd20d-engine/build.sh

echo "=== 2. Package SDK-free apps/asd20d ==="
python3 kit/tools/build.py --no-sdk asd20d

VER="$(node -p "require('./apps/asd20d/app.json').version")"
SRC_TGZ="dist/asd20d@${VER}.tgz"
DST_DIR="apps/asd20d/prebuilt"
mkdir -p "$DST_DIR"
rm -f "$DST_DIR"/asd20d@*.tgz
cp "$SRC_TGZ" "$DST_DIR/asd20d@${VER}.tgz"

node - << EOF
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = process.cwd();
const app = JSON.parse(fs.readFileSync(path.join(root, 'apps/asd20d/app.json'), 'utf8'));
const tgz = path.join(root, 'apps/asd20d/prebuilt', app.id + '@' + app.version + '.tgz');
const digest = (b) => crypto.createHash('sha256').update(b).digest('hex');

const srcFiles = ['app.json', 'client.js', 'route.js', 'main.js', 'icon.png'];
const h = crypto.createHash('sha256');
for (const f of srcFiles) {
    h.update(f + '\0');
    h.update(fs.readFileSync(path.join(root, 'apps/asd20d', f)));
    h.update('\0');
}
const artifact = {
    schema: 1,
    id: app.id,
    version: app.version,
    mguHmi: app.mguHmi,
    sha256: digest(fs.readFileSync(tgz)),
    sourceSha256: h.digest('hex'),
};
fs.writeFileSync(path.join(root, 'apps/asd20d/prebuilt/artifact.json'), JSON.stringify(artifact, null, 2) + '\n');
console.log('Wrote artifact.json sha256=' + artifact.sha256);
EOF

echo "=== 3. Verify prebuilt artifact ==="
node tools/prebuilt.js apps/asd20d asd20d "$VER"
