# Сравнение открытых проектов для BMW MGU (iDrive 7)

Сравнительный обзор экосистемы GitHub-репозиториев для `HU_MGU` (по состоянию на 2026 год), проверенный при проектировании `ASD-20D`.

| Репозиторий | Лицензия | Подход к звуку | Сильные стороны | Ограничения для `G31 520d B47D20` |
|---|---|---|---|---|
| **`NamelsMissing/mgu-apps`** (`apps/active_sound` v0.6.5) | GPL-3.0 | Процедурный JS-синтез (`synth.js`) → Node → `mix.sock` → `libmgu_cp_live.so` (ALSA хук в CarPlay) | Обкатан на реальном авто (G21 318d `B47`); рабочий CarPlay Mix; 21 профиль и режим `Subtle` | Высокая задержка (~220–320 мс из-за `LEAD_MS=60` + `MGU_MIX_LAG_FRAMES=6144` / `128 ms`); звук есть только пока играет музыка CarPlay |
| **`Paget96/Paget96-Garage`** (`p96-sound` + `p96_activesound`) | GPL-3.0 | Нативный C-сервис (`24 kHz mono`, `512 frames / 21.3 ms`) → `plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO` + `OAPGenericOverlay (1048)` | Нативный C без Node-кольца, `SCHED_RR`, постоянный сброс `root -> nobody`, чистая архитектура `systemd` | Не проверялся на машине; один моно-тракт без асимметричной двухполосной логики под `B47 + ZF 8HP` и без CarPlay Mix fallback |
| **`cauliflowermossgrape/idrive7-apps`** | MIT | Каталог MGU Store + SDK-free `kit/` + `idrive7-renderd` | Фундамент всей экосистемы MGU Store; чистый MIT `kit/` для сборки `.tgz` без BMW SDK | Не содержит собственного аудиосинтезатора (вкладки Active Sound относятся к внешним тюнинг-решениям DME) |
| **`Noahbg/mgu-apps`** | MIT | `noahg_fscpatcher` + `fsc_generator.py` | Полезная адаптация `kit/tools/build.py --no-sdk` и `prebuilt.js` | **Не работает для `RAM [0x37]` ASD (`0x01B4`)**: патчит только конкретный `BAC4x` верификатор внутри `HU_MGU`, никак не влияя на проверку подписи внутри `RAM` |
| **`timokhin/id7-eq-config`** | MIT | Управление штатным EQ / сценой Harman Kardon через SOME/IP | Простой UI настроек аудиопрофиля без стороннего рендерера | Меняет только эквалайзер музыки, звук двигателя не синтезирует |

## Почему выбран гибридный clean-room дизайн `ASD-20D`

- От идеи `Paget96` взят **принцип** минимального нативного C-демона со сбросом привилегий до ALSA и прямым `smartx` оверлеем `24 kHz mono / 21.3 ms` (написано полностью с нуля под MIT).
- От опыта `NamelsMissing` учтена **необходимость** fallback-пути `carplay_mix` (`mix.sock`) на случай, если в прошивке G31 LCI `AudioManager` заглушит `OAPGenericOverlay` при активном CarPlay.
- Вместо сложного физ-моделирования выхлопной трубы (дорогого по CPU и чувствительного к задержке на резких транзиентах) реализована **психоакустическая двухполосная модель «Горб + Накал»** специально под дизельный `B47D20` + `ZF 8HP`.
