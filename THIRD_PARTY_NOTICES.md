# Third-party notices

## Vendored `kit/` build & runtime

The SDK-free `kit/` directory (RHMI layout generator, packager, and OAP runtime helpers) originates from:
- [`cauliflowermossgrape/idrive7-apps`](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT License)
- [`Noahbg/mgu-apps`](https://github.com/Noahbg/mgu-apps) (`--no-sdk` Store-distribution adaptation, MIT License)

Upstream copyright and MIT license texts are retained in [`kit/LICENSE.upstream`](kit/LICENSE.upstream) and [`kit/runtime/LICENSE.upstream`](kit/runtime/LICENSE.upstream).

Font atlases under `kit/runtime/fonts/` retain:
- Ubuntu Font Licence 1.0 (`kit/runtime/fonts/UFL-Ubuntu.txt`)
- SIL Open Font License (`kit/runtime/fonts/OFL-NotoSansSC.txt`)

## Original clean-room code

All code under:
- `native/asd20d-engine/` (two-band DSP synthesizer, math library, FIR decimator, ALSA SmartX client, CarPlay mix client, daemon)
- `apps/asd20d/` (iDrive 7 OAP app, binary IPC client, AudioManager overlay router)
- `sim/`, `tools/`, `tests/`, `docs/`

is written cleanly from scratch under the MIT License ([`LICENSE`](LICENSE)).

## Proprietary software exclusion

No BMW proprietary `oap-sdk`, firmware (`SWFL`/`SWFK`/`BTLD`/`CAFD`), cryptographic keys, FSCs, or vehicle backups are included in this repository. MGU Store supplies the owner's local `oap-sdk` at install time.
