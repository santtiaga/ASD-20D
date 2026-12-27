'use strict';
// SPDX-License-Identifier: MIT
// Verifies prebuilt MGU Store app artifact identity and SHA-256 integrity.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function check(cond, msg) {
    if (!cond) throw new Error(msg);
}

function verifyPrebuilt(root, dir, id, version) {
    check(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id), 'Invalid app id: ' + id);
    check(/^\d+\.\d+\.\d+$/.test(version), 'Invalid version: ' + version);
    const appPath = path.join(root, dir, 'app.json');
    const tgzPath = path.join(root, dir, 'prebuilt', id + '@' + version + '.tgz');
    const metaPath = path.join(root, dir, 'prebuilt', 'artifact.json');

    [appPath, tgzPath, metaPath].forEach((p) => {
        check(fs.lstatSync(p).isFile() && !fs.lstatSync(p).isSymbolicLink(), 'Missing regular file: ' + p);
    });

    const app = JSON.parse(fs.readFileSync(appPath, 'utf8'));
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    check(meta.schema === 1 && meta.id === id && meta.version === version, 'artifact.json mismatch');
    check(app.id === id && app.version === version, 'app.json mismatch');
    check(JSON.stringify(meta.mguHmi) === JSON.stringify(app.mguHmi), 'mguHmi mismatch');
    check(sha256(fs.readFileSync(tgzPath)) === meta.sha256, 'SHA-256 mismatch for ' + tgzPath);
    return tgzPath;
}

if (require.main === module) {
    try {
        check(process.argv.length === 5, 'Usage: node tools/prebuilt.js <dir> <id> <version>');
        console.log(verifyPrebuilt(path.resolve(__dirname, '..'), process.argv[2], process.argv[3], process.argv[4]));
    } catch (e) {
        console.error('prebuilt check failed: ' + e.message);
        process.exit(1);
    }
}

module.exports = { verifyPrebuilt, sha256 };
