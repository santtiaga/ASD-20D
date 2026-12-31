# SmartX diagnostics build

The main-branch GitHub Actions workflow builds the SmartX plugin and engine from source, verifies the MGU app package, and commits regenerated files from `native/asd20d-smartx-plugin/prebuilt/` and `native/asd20d-engine/prebuilt/` back to `main`. This keeps the MGU Store repository source aligned with the native binaries it installs.

The diagnostic configuration intentionally leaves `target_instances` empty so every Mixer instance is eligible for processing. This is a diagnostic configuration; verify physical channel output on the vehicle before treating the routing as validated.
