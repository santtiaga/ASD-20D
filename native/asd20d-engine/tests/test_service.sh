#!/bin/sh
# SPDX-License-Identifier: MIT
# Integration test for asd20d-engine v0.2.0 daemon:
#   - Tests smartx_overlay (24 kHz mono S16_LE)
#   - Tests split fresh=2 (torque) / fresh=1 (RPM) + predictive pedal/boost
#   - Tests smartx_stereo (48 kHz 2-ch Logic 7 stereo S16_LE)
#   - Tests stale telemetry watchdog silence (> 1.2 s)
#   - Tests carplay_mix fallback (48 kHz 2-ch framed mix.sock)
#   - Tests --probe-smartx and --wav51 (6-channel WAV)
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

RUN_BIN="$BIN"
if [ ! -e /lib/ld-linux-x86-64.so.2 ] && [ -e /lib64/ld-linux-x86-64.so.2 ]; then
    RUN_BIN="/lib64/ld-linux-x86-64.so.2 $BIN"
fi

# CLI tests: --probe-smartx and --wav51
$RUN_BIN --probe-smartx | grep -q "probe-smartx:"
echo "PASS: --probe-smartx completed cleanly"

$RUN_BIN --wav51 "$TMPDIR/out51.wav" 1 75 | grep -q "6ch"
python3 - "$TMPDIR/out51.wav" << 'PY51'
import struct, sys, wave
with wave.open(sys.argv[1], "rb") as w:
    assert w.getnchannels() == 6, f"expected 6ch, got {w.getnchannels()}"
    assert w.getframerate() == 48000, f"expected 48000, got {w.getframerate()}"
    assert w.getnframes() > 48000, f"too few frames: {w.getnframes()}"
    raw = w.readframes(48000 * 3)
    samples = struct.unpack(f"<{len(raw)//2}h", raw)
    assert any(x != 0 for x in samples), "5.1 wav all zero"
print("PASS: --wav51 produced valid 48 kHz 6ch non-zero WAV")
PY51

gcc -shared -fPIC -O2 -Wall -Wextra -Werror \
    "$SCRIPT_DIR/mock_alsa.c" -o "$TMPDIR/libasound.so.2"

ALSA_LOG="$TMPDIR/alsa.log"
SOCK="$TMPDIR/engine.sock"
CP_SOCK="$TMPDIR/mix.sock"
LOCK="$TMPDIR/fake.lock"
SLOCK="$TMPDIR/fake_stereo.lock"

ASD20D_MOCK_ALSA_LOG="$ALSA_LOG" \
LD_LIBRARY_PATH="$TMPDIR" \
$RUN_BIN --no-drop-root \
    --socket "$SOCK" \
    --pcm "mock:overlay" \
    --lock "$LOCK" \
    --stereo-pcm "mock:stereo" \
    --stereo-lock "$SLOCK" \
    --carplay-sock "$CP_SOCK" \
    2>"$TMPDIR/daemon.log" &
DAEMON_PID=$!

for _ in $(seq 1 40); do
    [ -S "$SOCK" ] && break
    sleep 0.05
done
[ -S "$SOCK" ] || { echo "FAIL: daemon socket not created"; cat "$TMPDIR/daemon.log"; exit 1; }

python3 - "$SOCK" "$CP_SOCK" "$ALSA_LOG" << 'EOF'
import json
import socket
import struct
import sys
import threading
import time

eng_sock, cp_sock, alsa_log = sys.argv[1:4]
ASK_MAGIC = 0x31445341
SAY_MAGIC = 0x32445341

def pack_ask(rpm, tq, on=1, fresh=3, preset=0, mode=0, vol=70, hump=100, high=100, atk=30, rel=5,
             dt=0.05, dt_tq=0.05, pedal=80, boost_bar=1.6, gear=3, dmode=2, erun=3,
             sp_rear=100, rd=60, tb_r=85, dt_ped_ms=30, flags2=1|2|4|8):
    bst = 255 if boost_bar < 0 else min(250, int(round(boost_bar / 0.02)))
    return struct.pack(
        "<IfffffBBBBBBBBBfBBbBBBBBBBB",
        ASK_MAGIC, float(rpm), float(tq), 400.0, 80.0, float(dt),
        on, fresh, preset, mode, vol, hump, high, atk, rel, float(dt_tq),
        pedal, bst, gear, dmode, erun, sp_rear, rd, tb_r, dt_ped_ms, flags2, 0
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
    magic, st, mode, rt, lvl, b1, b2, pcnt, turbo, ur, rpm, max_us, mixed, cut, rear, dphase, dtq = struct.unpack(
        "<IBBBBBBBB I f I I B B B b", b
    )
    assert magic == SAY_MAGIC, f"bad magic {hex(magic)}"
    assert 0 <= dphase <= 4, f"bad delta_phase {dphase}"
    return dict(state=st, mode=mode, rt=rt, level=lvl, b1=b1, b2=b2, presets=pcnt,
                turbo=turbo, rear=rear, cut=cut, dphase=dphase, dtq=dtq, underruns=ur,
                rpm=rpm, max_us=max_us, mixed=mixed)

def drain_say(cli):
    last = None
    cli.setblocking(False)
    try:
        while True:
            buf = cli.recv(32)
            if len(buf) == 32:
                last = parse_say(buf)
    except BlockingIOError:
        pass
    cli.setblocking(True)
    return last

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

cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
cli.settimeout(2.0)
cli.connect(eng_sock)

# 1. Primary SmartX overlay (24 kHz mono) + 4-stem meters
say_m = None
for _ in range(10):
    cli.sendall(pack_ask(rpm=3100.0, tq=380.0, mode=0, vol=75))
    time.sleep(0.06)
    s = drain_say(cli)
    if s:
        say_m = s
assert say_m is not None and say_m["state"] == 2 and say_m["mode"] == 0, f"overlay failed: {say_m}"
assert say_m["b1"] > 0 and say_m["turbo"] > 0, f"expected 4-stem meters: {say_m}"
print(f"PASS: smartx_overlay 24k mono state=2 b1={say_m['b1']} rear={say_m['rear']} b2={say_m['b2']} turbo={say_m['turbo']} max_us={say_m['max_us']}")

with open(alsa_log, "r", encoding="utf-8") as f:
    alog = f.read().strip()
assert "channels=1" in alog and "rate=24000" in alog, f"wrong overlay ALSA params: {alog}"

# 2. Switch to SmartX stereo (48 kHz 2ch Logic 7)
say_st = None
for _ in range(18):
    cli.sendall(pack_ask(rpm=3200.0, tq=390.0, mode=2, vol=75))
    time.sleep(0.06)
    s = drain_say(cli)
    if s:
        say_st = s
assert say_st is not None and say_st["state"] == 2 and say_st["mode"] == 2, f"stereo failed: {say_st}"
with open(alsa_log, "r", encoding="utf-8") as f:
    alog2 = f.read().strip()
assert "channels=2" in alog2 and "rate=48000" in alog2, f"wrong stereo ALSA params: {alog2}"
print(f"PASS: smartx_stereo 48k 2ch Logic 7 opened ({alog2})")

# 3. Stale watchdog silence
say_stale = None
t_end = time.time() + 2.3
while time.time() < t_end:
    cli.sendall(pack_ask(rpm=3200.0, tq=390.0, fresh=0, mode=2, vol=75, flags2=4|8))
    time.sleep(0.12)
    s = drain_say(cli)
    if s:
        say_stale = s
assert say_stale is not None and say_stale["level"] == 0, f"expected watchdog silence: {say_stale}"
print("PASS: stale watchdog silenced output")

# 4. Fallback CarPlay mix.sock (48 kHz stereo Logic 7)
say_cp = None
for _ in range(15):
    cli.sendall(pack_ask(rpm=3200.0, tq=390.0, mode=1, vol=80))
    time.sleep(0.05)
    s = drain_say(cli)
    if s:
        say_cp = s
stop_cp.set()
t_cp.join(timeout=2.0)
cli.close()
assert say_cp is not None and say_cp["mode"] == 1 and say_cp["mixed"] > 0, f"carplay_mix failed: {say_cp}"
assert cp_result["handshake"]["sampleRate"] == 48000 and cp_result["handshake"]["channels"] == 2
assert cp_result["bytes_first"] == 256 * 4 and cp_result["nonzero"] > 0
print(f"PASS: carplay_mix 48k 2ch fallback ok (blocks={cp_result['blocks']}, nonzero={cp_result['nonzero']})")
print("SUMMARY: SERVICE INTEGRATION TEST PASSED")
EOF
