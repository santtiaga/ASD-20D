# ASD-20D v0.2.0 Architecture

## Data & Audio Flow

```mermaid
flowchart LR
    subgraph Car["BMW G31 LCI (SOME/IP)"]
        Ped["AcceleratorPedal\n(tip-in / lift pre-cut)"]
        Tq["FES Torque\n(shift intervention)"]
        Bst["FES Boost (VTG)"]
        Rpm["CDS RPM & EngineStatus"]
        Gear["ZF 8HP Gear & Mode"]
    end

    subgraph App["apps/asd20d (Node 8 / MGU22 UI)"]
        Bus["signals_bus.js\n(decoders + PedalGuard)"]
        Ctrl["main.js"]
        UI["ui_mgu22.js\n(25-IHKA MGU22 60fps)"]
        AM["route.js\n(AudioManager + prompt mute)"]
    end

    subgraph Native["asd20d-engine (pure C, GLIBC<=2.17)"]
        S1["Stem 1: Body\n45-220 Hz (in-phase)"]
        S2["Stem 2: Rear Doors\n140-420 Hz (-5 dB, 5 ms)"]
        S3["Stem 3: Roof Exhaust\n350-2200 Hz (L-R, 8 ms)"]
        S4["Stem 4: Turbo/Intake\n>1400 Hz (Right + Ctr)"]
        L7["Logic 7 Matrix / Mono Safe / 5.1"]
    end

    Ped --> Bus
    Tq --> Bus
    Bst --> Bus
    Rpm --> Bus
    Gear --> Bus
    Bus --> Ctrl
    Ctrl -->|"ASD1 (48 B)"| S1 & S2 & S3 & S4
    S1 & S2 & S3 & S4 --> L7
    L7 -->|"ASD2 (32 B meters)"| Ctrl
    Ctrl --> UI
    Ctrl --> AM
    L7 -->|"mode 0: 24k mono"| OV["SmartX Overlay"]
    L7 -->|"mode 1: 48k stereo"| CP["CarPlay mix.sock"]
    L7 -->|"mode 2: 48k stereo"| ST["CarLifeMedia SmartX"]
```

## Binary IPC (`protocol.h`)

- `AsdAsk` (**48 bytes**, `"ASD1"` LE): independent `fresh` bitmask (`1=RPM`, `2=torque`, `3=both`), separate `dt_s` / `dt_torque_s` / `dt_pedal_ms`, predictive fields (`pedal_pct`, `boost_002bar`, `gear`, `drive_mode`, `engine_run`), spatial stem gains (`spatial_rear_pct`, `rear_door_pct`, `turbo_right_pct`), and `flags2` (`PEDAL_FRESH`, `BOOST_FRESH`, `LOGIC7`, `AUTO_MODE`).
- `AsdSay` (**32 bytes**, `"ASD2"` LE): live state, `SCHED_RR` flag, peak level, 4-stem meters (`band1_pct`, `rear_pct`, `band2_pct`, `turbo_pct`), `cut_active`, underruns, effective RPM, `max_block_us`, and `mixed_blocks`.

## G31 Touring `SA688` Spatial Matrix

On `HU_MGU`, app-accessible SmartX endpoints are **mono (`24 kHz`)** or **stereo (`48 kHz`)**, not discrete 5.1/AVB.

- **Stereo modes (`carplay_mix`, `smartx_stereo`) with `Logic 7` enabled:**
  - `Stem 1` (`45–220 Hz`): strictly in-phase `L = R` → driven by underseat woofers.
  - `Stem 2` (`140–420 Hz`): delayed `5 ms`, attenuated (`rear_door_gain * 0.65`, ~`-4..-6 dB`) with gentle steering (`+0.42 L / -0.28 R`) so rear doors sit perceptually at the distance of the roof speakers.
  - `Stem 3` (`350–2200 Hz`): delayed `8 ms`, quadrature all-pass decorrelation with strong `L - R` difference energy (`+0.55 apL + 0.45 / -0.55 apR - 0.45`) → Harman Kardon Logic 7 steers exhaust highs to the G31 **rear roof / D-pillar surround speakers**.
  - `Stem 4` (`> 1400 Hz`): `R = 0.88`, `L = 0.22` (`+12 dB` right bias) → localizes VTG turbo whistle & intake rush in the **Front Right tweeter** with quiet center bleed.
- **Mono mode (`smartx_overlay`):** sums all 4 stems **pre-matrix** so there is zero anti-phase cancellation, keeping the `<= 1500 Hz` ceiling on exhaust highs to avoid front tweeter glare.
- **Offline discrete 5.1 (`--wav51`):** outputs `FL, FR, FC, LFE, RL, RR` directly for acoustic inspection and future multichannel RAM/AVB hardware.
