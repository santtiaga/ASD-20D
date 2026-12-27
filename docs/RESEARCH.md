# Research Notes: G31 SA688 Audio Bus, Low-Latency Signals & MGU22 UI

## 1. Can `HU_MGU` address G31 speakers individually (roof vs rear door vs right tweeter)?

- **Discrete multichannel AVB to `RAM [0x37]`:** BMW's internal Ethernet/AVB bus between `HU_MGU` and `RAM` (`SA688` Harman Kardon) is owned by `AlsaRoutingAdapters` (`MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`). Third-party OAP apps and non-root daemons **cannot** safely open raw AVB/MediaSink ringbuffers or inject discrete 7.2/5.1 channels directly into `RAM`.
- **Safe app-accessible SmartX endpoints on `HU_MGU`:**
  - `plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO` (`OAPGenericOverlay`, ID `1048`) — 24 kHz mono, lowest latency (`21.3 ms`), **no stereo panning**.
  - `plug:smartx:CarLifeMedia_CF_48_STEREO` (`CarLifeMedia`, ID `287`) — 48 kHz **stereo**, only safe when `MediaSink_Front` is idle (no active CarPlay/Radio/BT media).
  - `/run/mgu-equalizer-dsp/mix.sock` — 48 kHz **stereo**, mixed into live CarPlay music.
- **Practical solution implemented in ASD-20D v0.2.0:**
  - **Logic 7 Stereo Matrix:** When outputting 48 kHz stereo to a G31 with `SA688` Harman Kardon **Logic 7 Surround enabled**, strong `L - R` anti-phase/quadrature difference energy is steered by RAM's DSP into the **rear roof / D-pillar surround speakers** and rear doors, while in-phase low frequencies (`L + R`) hit the **underseat woofers**, and right-biased highs (`R / L = 4.0`) hit the **Front Right tweeter** (+ quieter center bleed).
  - **Mono fallback (`smartx_overlay`):** Sums stems pre-matrix to prevent phase cancellation.
  - **Verification:** Run `asd20d-engine --probe-smartx` on the head unit to list all `/dev/shm/smartx_*_connection` endpoints and permissions read-only.

## 2. Verified Low-Latency & Predictive BMW MGU Signals

Sourced and cross-verified from community MGU projects (`cauliflowermossgrape/idrive7-apps`, `Paget96/Paget96-Garage`, `NamelsMissing/mgu-apps`):

| Signal | Interface / Field | Formula | Use in ASD-20D v0.2.0 |
|---|---|---|---|
| **Accelerator pedal** | `de.bmw.powertrain.AcceleratorPedal` → `AngleAcceleratorPedal.actualValueAngleAcceleratorPedal` | `raw * 0.025 %` | **Fastest predictor:** tip-in intake burst & lift-off pre-cut **before** torque falls. Guarded by `PedalGuard` (rejects erratic jumps seen on some cars). |
| **Crankshaft torque** | `de.bmw.infotainment.drivingexcitement.FES` → `statusActualValueTorque2.actualValueTorqueCrankshaft` | `raw * 0.5 - 1023.5 Nm` | Primary **ZF 8HP torque-intervention** cut (`dTq/dt < -350 Nm/s`) 30–60 ms before RPM drops. |
| **Turbo boost** | `de.bmw.infotainment.drivingexcitement.FES` → `statusSwitchDriveDynamicSport2.displayBoostPressure` | `raw * 0.01 bar` (or PSI conv) | Drives right-tweeter VTG turbo whistle & flutter trigger threshold. |
| **Drive mode** | `de.bmw.infotainment.drivingexcitement.FES` → `statusFESVehicleDynamicSwitchHMI.actualValueModeDrivingExperience` | enum string | Scales intensity (`ECO` / `COMFORT` / `SPORT` / `SPORT+`) and auto-switches MGU22 theme. |
| **Engaged gear** | `de.bmw.infrastructure.VehicleInformation` → `statusGearboxDrive.statusActualGearDrive` | `3..12 → 1..10`, `1 → R`, `2 → N/P` | Instant cut on upshift under load; mutes in `R` and low-speed parking. |
| **Engine status** | `de.bmw.infotainment.vehicle.CDS` → `statusEngineStatus.statusEngineRunDrive` | `MOTOR_AUS/STARTET/LAEUFT` | Instant MHEV `Segeln` / Start-Stop silence. |
| **Engine RPM** | `de.bmw.infotainment.vehicle.CDS` → `statusEngineSpeed2.actualValueRPMEngineCrankshaft` | `raw * 0.25` (`< 400 → 0`) | Crank phase accumulator + bounded 35 ms extrapolation. |
| **Vehicle speed** | `de.bmw.infotainment.vehicle.Vehicle2` → `statusCarSpeed2.speedVehicleCentreOfGravity` | `raw * 0.015625 km/h` | Clears parking mute above `15 km/h`. |
| **Long. accel** | `de.bmw.infotainment.vehicle.CDS2` → `statusLongitudinalAccelerationMassCenter` | `raw * 0.002 - 65 m/s²` | Load fallback if `FES` torque is absent or stuck at `0`. |
| **Fuel injection** | `de.bmw.infotainment.vehicle.CDS2` → `statusInjectionVolume.injectionVolumeFuelEngine` | raw counter | Diagnostic readout on **Signals** tab. |
| **Audio prompts** | `org.genivi.am.commandinterface.CommandControl` | active source names | Auto-mutes ASD on PDC gongs, chimes, nav voice, and calls. |

### Future Option: Direct HSFZ / DoIP (`169.254.x.x:6801`)

As demonstrated in `idrive7-apps/apps/live_data/direct.js`, HU_MGU can open a direct HSFZ TCP connection to the gateway (`169.254.x.x:6801`, UDP discovery `6811`) for lower-latency read-only UDS DID polling of DME/EGS (`0x12`/`0x18`) without going through TASU. This is intentionally kept as a documented future enhancement and not enabled automatically in v0.2.0.

## 3. UI Foundation (`santtiaga/25-IHKA` MGU22)

v0.2.0 vendors `kit/` (including `mgu-renderd` & `mgu-inputgate`) and reuses `mgu22_theme.js`, `mgu22_assets.js`, and `climate_scale_geometry.js` (`scale_geometry.js`) directly from `santtiaga/25-IHKA` for crisp 60 fps OpenGL ES 2 rendering on Intel HD 505 with automatic software PNG fallback.
