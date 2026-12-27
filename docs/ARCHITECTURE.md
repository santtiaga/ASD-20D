# Архитектура `ASD-20D`

```text
BMW Bus (FlexRay / LE_CAN)
   │  (RPM, Torque, Speed, CallState)
   ▼
BDC_GW3 (0x10) ── SOME/IP over Ethernet ──▶ HU_MGU (0x63)
                                                │
                 ┌──────────────────────────────┴───────────────────────────────┐
                 │  apps/asd20d (OAP App, Node 8, non-RT)                       │
                 │   • CDS.statusEngineSpeed2                                   │
                 │   • FES.statusActualValueTorque2 (+ CDS2 accel fallback)     │
                 │   • Vehicle2.statusCarSpeed2, Phone.aggregatedCallState      │
                 │   • GENIVI CommandControl: OAPGenericOverlay(1048) -> 1024   │
                 └──────────────────────────┬───────────────────────────────────┘
                                            │  /run/asd20d/engine.sock
                                            │  ASD1 (48 B) / ASD2 (32 B)
                                            ▼
                 ┌──────────────────────────────────────────────────────────────┐
                 │  native/asd20d-engine (pure C, zero libm, GLIBC <= 2.17)     │
                 │   • drops root -> nobody (audio, mgu_alsa) BEFORE ALSA open  │
                 │   • 48 kHz internal DSP (256 frames / 5.33 ms, SCHED_RR)     │
                 │   • Band 1 ("Горб") + Band 2 ("Накал") + soft-knee limiter   │
                 │   • 47-tap Blackman-sinc FIR 2x decimator (48k -> 24k)       │
                 └───────────────┬──────────────────────────┬───────────────────┘
                                 │                          │
                  Primary (mode=0)                          Fallback (mode=1)
                                 ▼                          ▼
        plug:smartx:Media_Overlay_Converter_      /run/mgu-equalizer-dsp/mix.sock
               Source_CF_24_MONO                  (mgu-equalizer-dsp >= 0.4.2)
         (24 kHz mono, 512 fr / 21.3 ms)           (48 kHz stereo S16_LE framed)
                                 │                          │
                                 └──────────┬───────────────┘
                                            ▼
                         SmartX / AVB (IEEE 1722) ──▶ RAM (0x37) ──▶ Booster (SA688)
```

## Бюджет задержки (оценочно)

| Узел | `active_sound` (Node + 128 ms кольцо) | `ASD-20D` (`smartx_overlay`) | Штатный `RAM [0x37]` |
|---|---:|---:|---:|
| Телеметрия (SOME/IP) | 30–80 мс | 20–50 мс *(+35 мс предиктор)* | 5–15 мс |
| Синтез / IPC | `60 + 128` мс | **~0.2 мс** (в RT-потоке C) | ~1–2 мс |
| ALSA / SmartX / AVB буфер | 60–110 мс | **~21.3 мс** + SmartX/AVB (~20–35 мс) | ~5–10 мс |
| **Итого** | **~250–320 мс** | **~60–95 мс** | **~15–30 мс** |

## Безопасность привилегий

1. `asd20d-engine.service` стартует от `root` **только** для создания `/run/asd20d/engine.sock` с группой `tm_oap_app` (`0660`).
2. До вызова `dlopen("libasound.so.2")` процесс навсегда сбрасывает права через `setgroups(audio, mgu_alsa)` → `setresgid` → `setresuid(nobody)` с проверкой невозможности `setuid(0)`.
3. Таким образом файл блокировки `/run/smartx/smartx_Media_Overlay_Converter_Source_CF_24_MONO_p.lock` никогда не оказывается захвачен `root`.
4. При критической ошибке инициализации демон уходит в `pause()` (`enter_idle`), не провоцируя перезагрузку `HU_MGU` через `OnFailure`/watchdog.
