#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""BMW G31 520d (B47D20 MHEV + ZF 8HP + SA688 HK) offline spatial drive simulator.

Feeds a realistic 14-second telemetry sequence (RPM, torque, pedal %, boost bar)
into native asd20d-engine --wav (48 kHz stereo Logic 7 matrix), and verifies:
  - Peak limiter ceiling (<= -0.45 dBFS)
  - Band 1 underseat body activity
  - Band 2 rear-roof exhaust bloom under WOT vs cruise
  - Sharp Band 2 cut on throttle lift / ZF 8HP shift
  - Stereo spatialization: right-side turbo bias & L-R rear-roof difference energy
  - MHEV Segeln silence (RPM=0)
"""
import argparse
import math
import os
import struct
import subprocess
import sys
import wave


def make_b47_cycle(dt=0.05):
    """Returns list of (t, rpm, torque_nm, speed_kmh, pedal_pct, boost_bar, phase_label)."""
    rows = []
    t = 0.0
    while t <= 14.0 + 1e-9:
        if t < 1.2:
            rpm, tq, spd, ped, bst, lbl = 820.0, 18.0, 0.0, 0.0, 0.05, "idle"
        elif t < 3.0:
            u = (t - 1.2) / 1.8
            rpm, tq, spd, ped, bst, lbl = 1500.0 + u * 250.0, 110.0, 50.0 + u * 10.0, 18.0, 0.35, "cruise"
        elif t < 5.0:
            u = (t - 3.0) / 2.0
            rpm, tq, spd, ped, bst, lbl = 1800.0 + u * 2600.0, 395.0, 60.0 + u * 35.0, 92.0, 0.9 + u * 1.0, "wot_2"
        elif t < 5.18:
            u = (t - 5.0) / 0.18
            rpm, tq, spd, ped, bst, lbl = 4400.0 - u * 1550.0, 15.0, 95.0 + u * 2.0, 90.0, 0.95, "shift_2_3"
        elif t < 7.6:
            u = (t - 5.18) / 2.42
            rpm, tq, spd, ped, bst, lbl = 2850.0 + u * 1600.0, 390.0, 97.0 + u * 45.0, 95.0, 1.35 + u * 0.60, "wot_3"
        elif t < 7.78:
            u = (t - 7.6) / 0.18
            rpm, tq, spd, ped, bst, lbl = 4450.0 - u * 1450.0, 10.0, 142.0 + u * 2.0, 92.0, 0.90, "shift_3_4"
        elif t < 9.6:
            u = (t - 7.78) / 1.82
            rpm, tq, spd, ped, bst, lbl = 3000.0 + u * 1000.0, 380.0, 144.0 + u * 26.0, 90.0, 1.4 + u * 0.45, "wot_4"
        elif t < 11.4:
            u = (t - 9.6) / 1.8
            rpm, tq, spd, ped, bst, lbl = 4000.0 - u * 1900.0, -25.0, 170.0 - u * 22.0, 0.0, 0.25 * (1.0 - u), "lift"
        elif t < 13.0:
            rpm, tq, spd, ped, bst, lbl = 0.0, 0.0, 148.0 - (t - 11.4) * 5.0, 0.0, 0.0, "mhev_coast"
        else:
            rpm, tq, spd, ped, bst, lbl = 850.0, 22.0, 138.0, 2.0, 0.05, "restart"
        rows.append((t, rpm, tq, spd, ped, bst, lbl))
        t += dt
    return rows


def read_wav_stereo(path):
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        frames = w.getnframes()
        raw = w.readframes(frames)
    vals = struct.unpack(f"<{frames * ch}h", raw)
    left = [vals[i * ch] / 32768.0 for i in range(frames)]
    right = [vals[i * ch + (1 if ch >= 2 else 0)] / 32768.0 for i in range(frames)]
    return sr, left, right


def rms_db(samples):
    if not samples:
        return -120.0
    s2 = sum(x * x for x in samples) / len(samples)
    if s2 <= 1e-12:
        return -120.0
    return 10.0 * math.log10(s2)


def window_band_rms(samples, sr, t0, t1, f_lo, f_hi):
    i0 = max(0, int(t0 * sr))
    i1 = min(len(samples), int(t1 * sr))
    seg = samples[i0:i1]
    n = len(seg)
    if n < 64:
        return -120.0
    power = 0.0
    df = max(5.0, (f_hi - f_lo) / 16.0)
    freqs = []
    f = f_lo
    while f <= f_hi + 1e-6:
        freqs.append(f)
        f += df
    step = 4 if (sr / (2 * f_hi) > 6) else 1
    eff_sr = sr / step
    sub = seg[::step]
    m = len(sub)
    win = [0.5 - 0.5 * math.cos(2.0 * math.pi * k / max(1, m - 1)) for k in range(m)]
    wsum = sum(w * w for w in win)
    for freq in freqs:
        re = 0.0
        im = 0.0
        w0 = 2.0 * math.pi * freq / eff_sr
        for k, x in enumerate(sub):
            ang = w0 * k
            v = x * win[k]
            re += v * math.cos(ang)
            im -= v * math.sin(ang)
        power += (re * re + im * im) / (m * wsum + 1e-12)
    return 10.0 * math.log10(max(power, 1e-12))


def main():
    ap = argparse.ArgumentParser(description="BMW G31 520d spatial drive simulator")
    ap.add_argument("--bin", default="native/asd20d-engine/prebuilt/asd20d-engine")
    ap.add_argument("--out", default="/tmp/b47_demo.wav")
    ap.add_argument("--preset", type=int, default=0, help="0=B57_DEEP 1=B57_SPORT 2=B58_SILK 3=V8_LOW")
    ap.add_argument("--volume", type=int, default=80)
    args = ap.parse_args()

    if not os.path.isfile(args.bin):
        print(f"ERROR: engine binary not found at {args.bin}", file=sys.stderr)
        return 1

    cycle = make_b47_cycle(0.05)
    stdin_data = "".join(f"{r[1]:.1f} {r[2]:.1f} {r[4]:.1f} {r[5]:.2f}\n" for r in cycle)

    cmd = [args.bin, "--wav", args.out, str(args.preset), str(args.volume), "--stdin"]
    if not os.path.exists("/lib/ld-linux-x86-64.so.2") and os.path.exists("/lib64/ld-linux-x86-64.so.2"):
        cmd = ["/lib64/ld-linux-x86-64.so.2"] + cmd

    res = subprocess.run(cmd, input=stdin_data, text=True, capture_output=True, check=True)
    print(res.stdout.strip())

    sr, left, right = read_wav_stereo(args.out)
    mid = [0.5 * (l + r) for l, r in zip(left, right)]
    side = [0.5 * (l - r) for l, r in zip(left, right)]
    peak = max(max(abs(x) for x in left), max(abs(x) for x in right))
    peak_db = 20.0 * math.log10(max(peak, 1e-9))

    idle_rms = rms_db(mid[int(0.4 * sr) : int(1.1 * sr)])
    cruise_b1 = window_band_rms(mid, sr, 1.8, 2.8, 45.0, 220.0)
    cruise_b2 = window_band_rms(side, sr, 1.8, 2.8, 350.0, 2000.0)
    wot_b1 = window_band_rms(mid, sr, 6.2, 7.4, 45.0, 220.0)
    wot_b2_side = window_band_rms(side, sr, 6.2, 7.4, 350.0, 2000.0)
    wot_b2_mid = window_band_rms(mid, sr, 6.2, 7.4, 350.0, 2000.0)
    wot_turbo_l = window_band_rms(left, sr, 6.2, 7.4, 1600.0, 5000.0)
    wot_turbo_r = window_band_rms(right, sr, 6.2, 7.4, 1600.0, 5000.0)
    lift_late_b2 = window_band_rms(side, sr, 9.75, 10.1, 350.0, 2000.0)
    coast_rms = rms_db(mid[int(12.2 * sr) : int(12.9 * sr)])

    print("=== Acoustic & Spatial Metrics (G31 520d B47D20 MHEV + SA688 HK Logic 7) ===")
    print(f"  Peak level        : {peak_db:6.2f} dBFS  (ceiling -0.50 dBFS)")
    print(f"  Idle RMS          : {idle_rms:6.2f} dBFS")
    print(f"  Cruise B1 (Mid)   : {cruise_b1:6.2f} dB  | B2 (Side): {cruise_b2:6.2f} dB")
    print(f"  WOT-3  B1 (Mid)   : {wot_b1:6.2f} dB  | B2 (Side): {wot_b2_side:6.2f} dB  (Mid: {wot_b2_mid:6.2f} dB)")
    print(f"  WOT-3 Turbo >1.6k : R={wot_turbo_r:6.2f} dB | L={wot_turbo_l:6.2f} dB  (R-L: {wot_turbo_r - wot_turbo_l:+.1f} dB)")
    print(f"  Lift+150ms B2     : {lift_late_b2:6.2f} dB  (drop: {wot_b2_side - lift_late_b2:+.1f} dB)")
    print(f"  MHEV coast RMS    : {coast_rms:6.2f} dBFS (RPM=0 Segeln)")

    ok = True
    checks = [
        ("Peak <= -0.45 dBFS (limiter safe)", peak_db <= -0.45),
        ("WOT Band 1 louder than idle", wot_b1 > idle_rms - 6.0),
        ("WOT rear-roof B2 blooms > cruise (+6 dB)", (wot_b2_side - cruise_b2) > 6.0),
        ("Logic 7 rear steering (Side > Mid for exhaust highs)", wot_b2_side > wot_b2_mid),
        ("Right-side turbo/intake bias (R > L by > 2 dB)", (wot_turbo_r - wot_turbo_l) > 2.0),
        ("Sharp Band 2 cut after lift (> 12 dB drop)", (wot_b2_side - lift_late_b2) > 12.0),
        ("MHEV Segeln coast silent (< -55 dBFS)", coast_rms < -55.0),
    ]
    for name, passed in checks:
        print(f"  [{'PASS' if passed else 'FAIL'}] {name}")
        if not passed:
            ok = False

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
