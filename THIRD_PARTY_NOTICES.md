# Third-party notices

## Vendored `kit/` build, runtime, and GPU renderer

The `kit/` directory (RHMI layout generator, packager, OAP runtime helpers, `mgu-renderd`, and `mgu-inputgate`) is vendored from:
- [`cauliflowermossgrape/idrive7-apps`](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT License; upstream commit documented in [`kit/UPSTREAM.md`](kit/UPSTREAM.md))
- [`santtiaga/25-IHKA`](https://github.com/santtiaga/25-IHKA) (MGU22 ID8 visual system, `mgu-render/1` focus extensions, and unit-SDK auto-extract packaging)

Upstream copyright and MIT license texts are retained in [`kit/LICENSE.idrive7-apps`](kit/LICENSE.idrive7-apps), [`kit/renderd/prebuilt/LICENSE`](kit/renderd/prebuilt/LICENSE), and [`kit/renderd/prebuilt/LICENSE.mgu-renderd`](kit/renderd/prebuilt/LICENSE.mgu-renderd).

Font atlases under `kit/runtime/fonts/` retain:
- Ubuntu Font Licence 1.0 (`kit/runtime/fonts/UFL-Ubuntu.txt`)
- SIL Open Font License (`kit/runtime/fonts/OFL-NotoSansSC.txt`)

## MGU22 (iDrive 8) visual system in `apps/asd20d/`

- `apps/asd20d/mgu22_theme.js`, `apps/asd20d/mgu22_assets.js`, and `apps/asd20d/scale_geometry.js` originate from [`santtiaga/25-IHKA`](https://github.com/santtiaga/25-IHKA).

## Original clean-room code

All code under:
- `native/asd20d-engine/` (4-stem spatial DSP synthesizer, Logic 7 matrix, discrete 5.1 render, pure-C math library, FIR decimator, SmartX overlay/stereo clients, CarPlay mix client, daemon)
- `apps/asd20d/` (`main.js`, `signals_bus.js`, `ui_mgu22.js`, `client.js`, `route.js`, `app.json`)
- `sim/`, `tools/`, `tests/`, `docs/`

is written cleanly from scratch under the MIT License ([`LICENSE`](LICENSE)).

## Proprietary software exclusion

No BMW proprietary `oap-sdk`, firmware (`SWFL`/`SWFK`/`BTLD`/`CAFD`), cryptographic keys, FSCs, or vehicle backups are included in this repository. MGU Store / `mgu-app-install.sh` supplies the owner's local `oap-sdk` at install time.
