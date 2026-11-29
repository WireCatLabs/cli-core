### Security

- **Searches no longer let ONNX Runtime report to Microsoft or keep a device id.** Microsoft's native ONNX Runtime
  1.30.0, which runs the meaning models once `models download` placed it, turns on usage telemetry by default. On
  Linux and macOS it wrote a device id and an event queue to `~/.cache/Microsoft/DeveloperTools/.onnxruntime/` (macOS:
  `~/Library/Application Support/Microsoft/DeveloperTools/.onnxruntime/`) on every search, read `/etc/machine-id`, and
  sent usage events to `mobile.events.data.microsoft.com`. On Windows it registers an ETW provider for Windows' own
  diagnostic data. cli-core now sets `ORT_DISABLE_TELEMETRY=1` and `ORT_RUNNING_UNIT_TESTS=1` (the only switch the
  Windows build reads, and in 1.30.0 it gates telemetry alone) before the native runtime loads, under Bun through
  libc, because Bun keeps `process.env` writes inside JavaScript. When they cannot be set, the models stay on
  WebAssembly, which has no telemetry. Child processes inherit both variables. A folder written before this release
  stays until the user deletes it. Measured before and after in
  [cli-testing](https://github.com/WireCatLabs/cli-testing/blob/main/performance/search/onnx-telemetry/README.md).
