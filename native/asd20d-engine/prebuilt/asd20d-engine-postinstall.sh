#!/bin/sh
# SPDX-License-Identifier: MIT
# Safe one-shot recovery postInstall hook for asd20d-engine.
# On updates from v0.2.2 (where the old shell wrapper exited 0 after 5 crashes),
# mgu-deploy leaves an inactive unit stopped because startLimitHit() is false.
# This hook starts asd20d-engine.service ONLY when:
#   - safe mode is not active (or lifted by mgu-deploy for this install),
#   - the unit is not already active, AND
#   - recmgr already loaded "asd20d-engine" at boot (mirrors mgu-deploy recmgrLoaded()).
# Always exits 0; never touches / or stock files.

UNIT="asd20d-engine.service"
RECMGR_NAME="asd20d-engine"

if [ -e /var/opt/mgu-deploy/safe-mode ] && [ ! -e /run/mgu-deploy/safe-mode-lifted ]; then
    echo "asd20d-engine postInstall: safe mode active, skipping start"
    exit 0
fi

if systemctl is-active --quiet "$UNIT" 2>/dev/null; then
    echo "asd20d-engine postInstall: $UNIT already active"
    exit 0
fi

LOADED="$(/usr/bin/node -e '
var fs = require("fs");
var name = process.argv[1];
var recPath = "/etc/recmgr-restartlist.conf";
function hasEntry(text) {
    var lines = String(text || "").split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
        var s = lines[i].replace(/[#;].*$/, "").trim();
        if (s === name) return true;
    }
    return false;
}
try {
    if (!fs.existsSync(recPath)) { console.log("yes"); process.exit(0); }
    var recText = fs.readFileSync(recPath, "utf8");
    if (!hasEntry(recText)) { console.log("no"); process.exit(0); }
    var bootId = "";
    try { bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch (e) {}
    var atPath = "/var/opt/mgu-deploy/recmgr-at-boot.json";
    if (bootId && fs.existsSync(atPath)) {
        try {
            var at = JSON.parse(fs.readFileSync(atPath, "utf8"));
            if (at && at.boot === bootId && typeof at.text === "string") {
                console.log(hasEntry(at.text) ? "yes" : "no");
                process.exit(0);
            }
        } catch (e2) {}
    }
    var stat = fs.readFileSync("/proc/stat", "utf8");
    var m = /^btime\s+(\d+)/m.exec(stat);
    if (!m) { console.log("no"); process.exit(0); }
    var btime = Number(m[1]);
    var st = fs.statSync(recPath);
    console.log(Math.floor(st.mtime.getTime() / 1000) < btime ? "yes" : "no");
} catch (e) {
    console.log("no");
}
' "$RECMGR_NAME" 2>/dev/null)"

if [ "$LOADED" != "yes" ]; then
    echo "asd20d-engine postInstall: recmgr has not loaded $RECMGR_NAME at this boot, waiting for next start"
    exit 0
fi

echo "asd20d-engine postInstall: recmgr loaded $RECMGR_NAME and $UNIT is inactive; starting"
systemctl reset-failed "$UNIT" 2>/dev/null || true
systemctl start "$UNIT" 2>&1 || true
sleep 1
STATE="$(systemctl is-active "$UNIT" 2>/dev/null || echo unknown)"
echo "asd20d-engine postInstall: $UNIT state=$STATE"
exit 0
