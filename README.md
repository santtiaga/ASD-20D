# ASD-20D — Low-Latency Two-Band Active Sound for BMW G31/G30 LCI 520d (`HU_MGU` ID7)

Открытый, чистый (MIT, без GPL-кода и без проприетарного ПО BMW) проект для **BMW G31 / G30 LCI 520d (`B47D20` MHEV + ZF 8HP + `SA688` Harman Kardon + `HU_MGU` iDrive 7)**, совместимый со стандартом **MGU Store (`schema: 1`)**.

Проект решает проблему отсутствующего штатного `FSC 0x01B4` и `SWFK` в блоке `RAM [0x37]` на машинах с ПО `>= 20-03` без взлома ЭБУ и без патча FSC — за счёт нативного C-синтезатора прямо на `HU_MGU`.

## Ключевая идея: асимметричный двухполосный синтез

1. **Band 1 — «Горб» (`45–220 Гц`, подсидельники `SA688`):**
   - Гармоники рядной шестёрки (`1.0x`, `1.5x`, `3.0x`) с намеренно подавленной `2.0x`, чтобы избежать фазовых биений с собственной вспышкой 4-цилиндрового `B47D20`.
   - 2-го порядка HPF `38 Гц` (защита сабвуферов) + 4-го порядка динамический LPF (`160–240 Гц`).
   - Плавная огибающая (`attack 140 ms`, `release 200 ms`), склеивающаяся с реальным откликом турбодизеля.
2. **Band 2 — «Яркий верх / Накал» (`250–1250 Гц`, жёсткий потолок `<= 1500 Гц`):**
   - Гармоники `3.0x`, `4.5x`, `6.0x` + мягкая нагрузка-зависимая сатурация `tanh` + полосовой шум потока воздуха/выхлопа (`400–950 Гц`), модулируемый циклом вспышек.
   - **Медленное нелинейное «раскрытие» (`attack ~280–350 ms`)** выше порога нагрузки и оборотов — скрывает задержку аудиотракта на входе.
   - **Резкая отсечка (`release ~45–55 ms`) по падению крутящего момента (`dTorque/dt < -350 Nm/s`)** — реагирует на ZF 8HP `torque intervention` на переключениях и при сбросе газа.

## Двойной нативный C-бэкенд (ноль Node.js в аудиотракте)

| Бэкенд | Путь | Буфер / Задержка | Особенности |
|---|---|---|---|
| **1. `smartx_overlay`** *(основной)* | `plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO` | `512 frames @ 24 kHz` = **`21.3 ms`**, шаг `5.33 ms`, `SCHED_RR` | 47-tap linear-phase FIR 2× дециматор (`48 kHz -> 24 kHz`), постоянный сброс прав `root -> nobody` (`audio` + `mgu_alsa`) до открытия ALSA |
| **2. `carplay_mix`** *(резервный)* | `/run/mgu-equalizer-dsp/mix.sock` | `48 kHz stereo S16_LE` | Совместим с `NamelsMissing/mgu-equalizer-dsp >= 0.4.2`, если BMW AudioManager глушит оверлей при активном CarPlay |

## Структура репозитория

- `native/asd20d-engine/` — нативный C-демон (`asd20d-engine`, zero `libm`, `GLIBC <= 2.17`, `/lib/ld-linux-x86-64.so.2`), DSP-ядро, FIR-дециматор, клиент CarPlay Mix, `systemd`-юнит и mock-ALSA тесты.
- `apps/asd20d/` — iDrive 7 OAP-приложение (строгий ES2017 / Node 8), бинарный клиент `ASD1`/`ASD2`, безопасный GENIVI AudioManager роутер (`OAPGenericOverlay 1048 -> MediaSink_Front 1024`).
- `kit/` — SDK-free сборщик и рантайм MGU Store (MIT, см. [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)).
- `sim/b47_drive_sim.py` — симулятор езды `B47D20 MHEV + ZF 8HP` со спектральным и динамическим анализом WAV.
- `tools/` — `set_elf_interpreter.py`, `prebuilt.js`, `build_all.sh`.
- `docs/` — [`RESEARCH.md`](docs/RESEARCH.md), [`BMW_ASD_ALGORITHM.md`](docs/BMW_ASD_ALGORITHM.md), [`ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`INSTALL.md`](docs/INSTALL.md).

## Сборка и тесты

```sh
sh tools/build_all.sh
sh native/asd20d-engine/tests/test_service.sh
python3 sim/b47_drive_sim.py
node --test tests/app.test.js
```

## Безопасность

- Никакие кодировки, FA, VCM, FSC или прошивки `RAM [0x37]` не изменяются.
- Громкость автомобиля (`AudioManager`) приложением никогда не меняется.
- При старте машины звук всегда выключен (`OFF`).
- Входящие звонки автоматически глушат вывод.
- Обязательно сбрасывайте и тестируйте сначала на парковке (см. [`docs/INSTALL.md`](docs/INSTALL.md)).
