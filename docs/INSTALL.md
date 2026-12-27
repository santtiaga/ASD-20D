# Installation (ASD-20D v0.2.0)

## Requirements

- BMW G30/G31 LCI (or compatible G-series) with **`HU_MGU` (iDrive 7)**, root SSH access, and **MGU Store** (`mgu-deploy >= 0.6.1`).
- For **MGU22 60 fps UI:** `idrive7-renderd` (`2.1.19`) and `mgu-inputgate` (`1.1.0`) — automatically declared in `mgu-repo.json` (and fall back cleanly to software PNG rendering if absent).
- For **`CarPlay Mix` backend (mode 1):** `NamelsMissing/mgu-equalizer-dsp >= 0.4.2` with CarPlay EQ enabled.

## Option A — MGU Store (Recommended)

1. Add repository source in MGU Store: `https://github.com/santtiaga/ASD-20D` (branch `main`).
2. Install **ASD 20d** (`0.2.0`). MGU Store installs:
   - `asd20d-engine` (`0.2.0`, systemd service dropping `root -> nobody` before ALSA)
   - `idrive7-renderd` (`2.1.19`) & `mgu-inputgate` (`1.1.0`)
   - `asd20d` (`0.2.0`, unit-SDK package built without proprietary BMW `oap-sdk`; your head unit supplies `oap-sdk` at install time).

## Option B — Choosing the Right Audio Output Backend

| Mode | Endpoint | Channels | Latency | Best for |
|---|---|---|---|---|
| **0: SmartX Overlay** | `Media_Overlay_Converter_Source_CF_24_MONO` | 24 kHz mono | ~21.3 ms | Lowest latency; mono-safe pre-matrix sum (no anti-phase loss). |
| **1: CarPlay Mix** | `/run/mgu-equalizer-dsp/mix.sock` | 48 kHz stereo (Logic 7) | ~130–180 ms | Full **Logic 7 G31 spatialization** while playing CarPlay music. |
| **2: SmartX Stereo** | `CarLifeMedia_CF_48_STEREO` | 48 kHz stereo (Logic 7) | ~21.3 ms | Full **Logic 7 G31 spatialization** with low latency when `MediaSink_Front` is idle (no CarPlay/Radio/BT audio). |

Enable **Logic 7 Surround** in BMW iDrive Tone settings so `RAM [0x37]` actively steers the `L - R` difference matrix of **Stem 3** to the G31 rear roof / D-pillar speakers.

## Read-Only SmartX Endpoint Probe on Car

Before testing `SmartX Stereo` on your head unit, inspect available endpoints without playing audio:

```sh
/usr/local/bin/asd20d-engine --probe-smartx
```
