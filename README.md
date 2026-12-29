# ASD-20D v0.3.3

**Clean-room MIT Active Sound Design for BMW G31/G30 LCI 520d (`B47D20` MHEV + ZF 8HP + `SA688` Harman Kardon + `HU_MGU` iDrive 7).**

Designed for cars where `RAM [0x37]` has no factory ASD `SWFK` and `FSC 0x01B4 = not available`.

## Key Features (v0.2.2)

- **4-Stem Spatial DSP Engine (`native/asd20d-engine/`, pure C, zero `libm`, `GLIBC <= 2.17`):**
  - **Stem 1 (`body`, 45–220 Hz):** underseat woofers, strictly in-phase inline-6 body (`1.0x`, `1.5x`, `3.0x`; `2.0x` suppressed to avoid beating with 4-cyl `B47`).
  - **Stem 2 (`rear_door`, 140–420 Hz):** quieter exhaust mid-lows (`-5 dB`, `5 ms` Haas delay) matched to perceived distance of G31 rear roof speakers.
  - **Stem 3 (`roof_exhaust`, 350–2200 Hz stereo / `<= 1500 Hz` mono):** exhaust highs routed behind the listener via **Logic 7 difference steering** (`L - R` + quadrature all-pass + `8 ms` Haas delay). Slow nonlinear bloom (`270–310 ms`) + sharp cut (`45–52 ms`).
  - **Stem 4 (`turbo_intake`, 900–6000 Hz):** right-side engine-bay VTG turbo whistle, intake rush, tip-in burst, and lift-off decompression flutter biased to the **Front Right tweeter** (+ quieter center bleed).
- **Predictive Telemetry Priority (`apps/asd20d/signals_bus.js`):**
  1. `AcceleratorPedal.AngleAcceleratorPedal` (`raw * 0.025 %`) with `PedalGuard` jump filter — tip-in intake burst & lift-off pre-cut **before** torque drops.
  2. `FES.statusActualValueTorque2` (`raw * 0.5 - 1023.5 Nm`) — ZF 8HP torque-intervention cut before RPM falls (with sticky-zero fallback guard to `CDS2` acceleration).
  3. `FES.statusSwitchDriveDynamicSport2.displayBoostPressure` — live VTG turbo spool (`bar` / `PSI`).
  4. `VehicleInformation.statusGearboxDrive` / `DataPowerTrain2` — upshift cut & reverse mute.
  5. `FES.statusFESVehicleDynamicSwitchHMI` — automatic scaling & MGU22 theme sync (`ECO`, `COMFORT`, `SPORT`, `SPORT+`).
  6. `CDS.statusEngineStatus` (`MOTOR_AUS`) & `CDS.statusEngineSpeed2` (`raw * 0.25`) — instant MHEV `Segeln` silence.
- **Three Audio Backends:**
  - `0 = SmartX Overlay` (`24 kHz mono`, `Media_Overlay_Converter_Source_CF_24_MONO`, pre-matrix mono-safe, `21.3 ms` buffer).
  - `1 = CarPlay Mix` (`48 kHz stereo`, Logic 7 matrix via `/run/mgu-equalizer-dsp/mix.sock`).
  - `2 = SmartX Stereo` (`48 kHz stereo`, Logic 7 matrix via `CarLifeMedia_CF_48_STEREO`; connects **only** when `MediaSink_Front` is idle so it never hijacks music).
  - Offline `--wav51` renders discrete 6-channel `5.1` (`FL, FR, FC, LFE, RL, RR`).
- **AVB/JACK deep diagnostics export:** captures `DOMAIN_RAM.bin`, `DOMAIN_MGU.bin`, `DOMAIN_AVB.bin`, `AVBConfig.bin`, `logInfo.bin`, AVB StreamHandler/controller binaries, versioned JACK/CommonAPI/SmartX libraries, relevant service units, and read-only process maps/cmdlines/status. Archive manifest includes SHA-256 for every exported file.
- **MGU22 (iDrive 8) 60 fps UI (`apps/asd20d/ui_mgu22.js`):**
  - Built directly on the OEM visual system from [`santtiaga/25-IHKA`](https://github.com/santtiaga/25-IHKA) (`mgu22_theme.js`, `mgu22_assets.js`, `scale_geometry.js`, `mgu-renderd`, `mgu-inputgate`), with automatic software `Canvas` PNG fallback.
  - 5 tabs: **Sound** (25-segment parallelogram intensity scale + 4-stem meters), **Stage** (G31 Touring top-down SA688 acoustic map + stem controls), **Signals** (live rates & `PedalGuard` status), **Debug** (engine/RT/AudioManager diagnostics + `AUDIO PROBE` button), **Probe** (100% read-only paginated AVB/SmartX `/dev/shm`, AudioManager, ALSA/config & daemon bus scanner with section jump).

## Build & Verify

```sh
sh tools/build_all.sh
gcc -std=c11 -O2 -Wall -Wextra -Werror -Inative/asd20d-engine/src \
    native/asd20d-engine/src/asd20d_dsp.c native/asd20d-engine/tests/test_dsp.c -lm -o /tmp/test_dsp \
    && /tmp/test_dsp && rm -f /tmp/test_dsp
sh native/asd20d-engine/tests/test_service.sh
python3 sim/b47_drive_sim.py
node --test tests/app.test.js
```

## Documentation

- [Architecture & 4-Stem Spatial Pipeline](docs/ARCHITECTURE.md)
- [Acoustic & Predictive Signal Research](docs/RESEARCH.md)
- [Original BMW ASD Algorithm vs Clean-Room Design](docs/BMW_ASD_ALGORITHM.md)
- [Installation (MGU Store / Manual)](docs/INSTALL.md)
