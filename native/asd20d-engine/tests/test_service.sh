#!/bin/sh
# SPDX-License-Identifier: MIT
# Integration test for asd20d-engine daemon:
#   - Compiles temporary mock libasound.so.2
#   - Tests ASD1/ASD2 Unix socket protocol
#   - Tests primary smartx_overlay 24 kHz mono S16_LE non-zero PCM writes
#   - Tests stale telemetry watchdog silence (> 1.2 s)
#   - Tests fallback carplay_mix against mock Unix mix.sock server (48 kHz stereo framed PCM)
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
BIN="$ROOT/native/asd20d-engine/prebuilt/asd20d-engine"
TMPDIR="$(mktemp -d /tmp/asd20d_svc_test.XXXXXX)"
DAEMON_PID=""

cleanup() {
    if [ -n "$DAEMON_PID" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
        kill "$DAEMON_PID" 2>/dev/null || true
        wait "$DAEMON_PID" 2>/dev/null || true
    fi
    rm -rf "$TMPDIR"
}
trap cleanup EXIT INT TERM

if [ ! -x "$BIN" ]; then
    echo "ERROR: $BIN not found or not executable" >&2
    exit 1
fi

gcc -shared -fPIC -O2 -Wall -Wextra -Werror \
    "$SCRIPT_DIR/mock_alsa.c" -o "$TMPDIR/libasound.so.2"

ALSA_LOG="$TMPDIR/alsa.log"
SOCK="$TMPDIR/engine.sock"
CP_SOCK="$TMPDIR/mix.sock"
LOCK="$TMPDIR/fake.lock"

if [ -e /lib/ld-linux-x86-64.so.2 ]; then
    ASD20D_MOCK_ALSA_LOG="$ALSA_LOG" \
    LD_LIBRARY_PATH="$TMPDIR" \
    "$BIN" --no-drop-root \
        --socket "$SOCK" \
        --pcm "mock:overlay" \
        --lock "$LOCK" \
        --carplay-sock "$CP_SOCK" \
        2>"$TMPDIR/daemon.log" &
else
    ASD20D_MOCK_ALSA_LOG="$ALSA_LOG" \
    LD_LIBRARY_PATH="$TMPDIR" \
    /lib64/ld-linux-x86-64.so.2 "$BIN" --no-drop-root \
        --socket "$SOCK" \
        --pcm "mock:overlay" \
        --lock "$LOCK" \
        --carplay-sock "$CP_SOCK" \
        2>"$TMPDIR/daemon.log" &
fi
DAEMON_PID=$!

# Wait for socket
for _ in $(seq 1 40); do
    [ -S "$SOCK" ] && break
    sleep 0.05
done
[ -S "$SOCK" ] || { echo "FAIL: daemon socket not created"; cat "$TMPDIR/daemon.log"; exit 1; }

python3 - "$SOCK" "$CP_SOCK" "$ALSA_LOG" << 'EOF'
import json
import os
import socket
import struct
import sys
import threading
import time

eng_sock, cp_sock, alsa_log = sys.argv[1:4]

ASK_MAGIC = 0x31445341
SAY_MAGIC = 0x32445341

def pack_ask(rpm, tq, on=1, fresh=3, preset=0, mode=0, vol=70, hump=100, high=100, atk=30, rel=5, dt=0.05, dt_tq=0.05):
    return struct.pack(
        "<IfffffBBBBBBBBBf11s",
        ASK_MAGIC, float(rpm), float(tq), 400.0, 80.0, float(dt),
        on, fresh, preset, mode, vol, hump, high, atk, rel, float(dt_tq), b"\x00" * 11,
    )

def recv_exact(s, n):
    out = bytearray()
    while len(out) < n:
        ch = s.recv(n - len(out))
        if not ch:
            return None
        out.extend(ch)
    return bytes(out)

def parse_say(b):
    magic, st, mode, rt, lvl, b1, b2, pcnt, _pad, ur, rpm, max_us, mixed, _pad2 = struct.unpack(
        "<IBBBBBBBBI f III", b
    )
    assert magic == SAY_MAGIC, f"bad magic {hex(magic)}"
    return dict(state=st, mode=mode, rt=rt, level=lvl, b1=b1, b2=b2, presets=pcnt,
                underruns=ur, rpm=rpm, max_us=max_us, mixed=mixed)

# Mock CarPlay mix.sock server
cp_result = {"handshake": None, "blocks": 0, "nonzero": 0, "bytes_first": 0}
stop_cp = threading.Event()

srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(cp_sock)
srv.listen(1)
srv.settimeout(0.2)

def cp_server():
    conn = None
    try:
        while not stop_cp.is_set():
            try:
                conn, _ = srv.accept()
                break
            except socket.timeout:
                continue
        if conn is None:
            return
        conn.settimeout(1.0)
        line = bytearray()
        while b"\n" not in line:
            ch = conn.recv(1)
            if not ch:
                return
            line.extend(ch)
        cp_result["handshake"] = json.loads(line.decode("utf-8").strip())
        conn.sendall(b'{"ok":true}\n')
        while not stop_cp.is_set():
            hdr = recv_exact(conn, 4)
            if not hdr:
                break
            nbytes = struct.unpack("<I", hdr)[0]
            payload = recv_exact(conn, nbytes)
            if not payload:
                break
            if cp_result["blocks"] == 0:
                cp_result["bytes_first"] = nbytes
            samples = struct.unpack(f"<{nbytes // 2}h", payload)
            if any(x != 0 for x in samples):
                cp_result["nonzero"] += 1
            cp_result["blocks"] += 1
    except Exception:
        pass
    finally:
        if conn:
            conn.close()
        srv.close()

t_cp = threading.Thread(target=cp_server, daemon=True)
t_cp.start()

# Connect to engine daemon
cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
cli.settimeout(2.0)
cli.connect(eng_sock)

# 1. Test SmartX overlay primary backend (24 kHz mono)
say_running = None
for i in range(10):
    cli.sendall(pack_ask(rpm=2800.0, tq=360.0, on=1, fresh=3, mode=0, vol=75))
    time.sleep(0.06)
    cli.setblocking(False)
    try:
        while True:
            buf = cli.recv(32)
            if len(buf) == 32:
                say_running = parse_say(buf)
    except BlockingIOError:
        pass
    cli.setblocking(True)

assert say_running is not None, "no ASD2 reply received"
assert say_running["state"] == 2, f"expected RUNNING(2), got {say_running}"
assert say_running["presets"] == 4, f"expected 4 presets, got {say_running}"
assert say_running["mode"] == 0, f"expected mode 0, got {say_running}"
print(f"PASS: smartx_overlay ASD2 state={say_running['state']} level={say_running['level']} b1={say_running['b1']} b2={say_running['b2']} max_us={say_running['max_us']}")

# 1b. Verify independent fresh=2 (torque-only shift drop) + fresh=1 (RPM-only tick) accepted cleanly
cli.sendall(pack_ask(rpm=2800.0, tq=20.0, on=1, fresh=2, mode=0, vol=75, dt=0.05, dt_tq=0.035))
cli.sendall(pack_ask(rpm=2850.0, tq=20.0, on=1, fresh=1, mode=0, vol=75, dt=0.025, dt_tq=0.035))
time.sleep(0.12)
say_split = None
cli.setblocking(False)
try:
    while True:
        buf = cli.recv(32)
        if len(buf) == 32:
            say_split = parse_say(buf)
except BlockingIOError:
    pass
cli.setblocking(True)
assert say_split is not None and say_split["state"] == 2, f"split fresh=2/fresh=1 dropped socket: {say_split}"
print(f"PASS: split fresh=2/fresh=1 accepted (state={say_split['state']} rpm={say_split['rpm']:.0f})")

with open(alsa_log, "r", encoding="utf-8") as f:
    alog = f.read().strip()
print(f"INFO: mock ALSA log: {alog}")
assert "format=2" in alog and "channels=1" in alog and "rate=24000" in alog, f"wrong ALSA params: {alog}"
kv = dict(item.split("=", 1) for item in alog.split())
assert int(kv["frames"]) >= 128 and int(kv["nonzero"]) > 0, f"expected non-zero ALSA writes: {alog}"
print("PASS: mock ALSA received non-zero 24 kHz mono S16_LE frames")

# 2. Test stale telemetry watchdog (> 1.2 s without fresh sample)
say_stale = None
t_end = time.time() + 2.3
while time.time() < t_end:
    # Heartbeat with fresh=0 (does NOT refresh stale timer)
    cli.sendall(pack_ask(rpm=2800.0, tq=360.0, on=1, fresh=0, mode=0, vol=75))
    time.sleep(0.12)
    cli.setblocking(False)
    try:
        while True:
            buf = cli.recv(32)
            if len(buf) == 32:
                say_stale = parse_say(buf)
    except BlockingIOError:
        pass
    cli.setblocking(True)

assert say_stale is not None and say_stale["level"] == 0, f"expected watchdog silence (level=0), got {say_stale}"
print(f"PASS: stale watchdog silenced output (level={say_stale['level']}, b1={say_stale['b1']}, b2={say_stale['b2']})")

# 3. Test CarPlay mix.sock fallback (48 kHz stereo framed PCM)
say_cp = None
for _ in range(15):
    cli.sendall(pack_ask(rpm=3200.0, tq=390.0, on=1, fresh=3, mode=1, vol=80))
    time.sleep(0.05)
    cli.setblocking(False)
    try:
        while True:
            buf = cli.recv(32)
            if len(buf) == 32:
                say_cp = parse_say(buf)
    except BlockingIOError:
        pass
    cli.setblocking(True)

stop_cp.set()
t_cp.join(timeout=2.0)
cli.close()

assert say_cp is not None and say_cp["mode"] == 1 and say_cp["mixed"] > 0, f"expected carplay_mix active, got {say_cp}"
assert cp_result["handshake"] is not None, "no CarPlay mix.sock handshake"
assert cp_result["handshake"]["sampleRate"] == 48000 and cp_result["handshake"]["channels"] == 2, f"bad handshake: {cp_result['handshake']}"
assert cp_result["bytes_first"] == 256 * 4, f"expected 1024-byte blocks, got {cp_result['bytes_first']}"
assert cp_result["blocks"] > 0 and cp_result["nonzero"] > 0, f"expected non-zero CarPlay blocks: {cp_result}"
print(f"PASS: carplay_mix fallback handshake ok, blocks={cp_result['blocks']}, nonzero={cp_result['nonzero']}, mixed={say_cp['mixed']}")
print("SUMMARY: SERVICE INTEGRATION TEST PASSED")
EOF
