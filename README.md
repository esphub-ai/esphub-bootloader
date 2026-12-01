# EspHub Bootloader

Shared bootloader sets for [EspHub](https://github.com/esphub-ai/esphub). Every board with the same bootloader ID (for example `esp32s3-16mb`) shares one set:

- the ESP-IDF second-stage bootloader (`bootloader.bin`),
- the partition table (`partition-table.bin`), and
- the EspHub Launcher (`launcher.bin`), which handles OTA installation, live app/LittleFS partition resizing, Wi-Fi setup over its setup hotspot, and the local USB console.

## Layout

- `common/` — shared CMake entrypoint, default sdkconfig, and Launcher sources (`main.c`, `resize.c`, `usb_console.c`, `littlefs_root.h`).
- `variants/<id>/` — one directory per bootloader profile (`esp32-*`, `esp32c3-*`, `esp32c5-*`, `esp32c6-*`, `esp32c61-*`, `esp32s3-*`, `esp32s31-*`).
- `partitions/` — 4 MiB, 8 MiB, 16 MiB, and 32 MiB A/B Launcher partition tables.
- `sdk.version` — pinned [esphub-sdk](https://github.com/esphub-ai/esphub-sdk) git ref (release tag or immutable commit SHA) fetched automatically via CMake `FetchContent`.
- `scripts/` — build, validation/packaging, CI planning, and Clerk M2M API publishing scripts.

## Wi-Fi setup

The Launcher joins the saved networks. With none saved, or after a minute without a Hub session, it also opens an open hotspot named `EspHub-XXXX` and closes it once the Hub session is up. A phone opens its captive-portal page; scripts and agents send the same JSON operations as the USB console's `EH-WIFI <json>` to `POST http://192.168.4.1/api`. The SDK README ("Bootloader setup hotspot") documents the API.

Launcher networking is IPv4-only, including DNS, Hub MQTT and HTTPS downloads. TLS certificate verification and the common CA bundle remain enabled. Launcher diagnostics retain the operation context and print ESP-IDF errors as hexadecimal codes (for example, `0x103`); the error-name tables are disabled. Existing log levels and normal SDK application diagnostics are unchanged.

## Build locally

Each variant fetches `esphub-ai/esphub-sdk` at the git ref in `sdk.version` automatically during CMake configure (set `EH_SDK_DIR=/path/to/eh_agent` to use a local checkout):

```bash
VARIANT=esp32s3-16mb VERSION=0.0.0-dev bash scripts/build-bootloader.sh
```

The build validates sdkconfig options, ELF transport symbols, absence of IPv6 implementation and error-name tables, partition layout, embedded Launcher image profile, and the Launcher size budget (<= 1,000,000 bytes; each slot is 1 MiB, and the remaining 48 KiB is a reserve that shipped devices keep), then writes `bootloader.bin`, `partition-table.bin`, `launcher.bin`, and `build.json` into `dist/<variant>/`.

## Tests

- `npm test` runs the host C tests (`bootloader-hub`, `littlefs-root`) and the Node.js tests for planning and M2M publishing. Requires Node.js 24, a C compiler, `pkg-config`, and `libcjson-dev`.
- `tests/fixtures/launcher-resize-qemu/verify.py` builds the live partition resize probe with ESP-IDF 5.4.1 and runs three cold boots in QEMU (`esp32s3`).

## CI & Release Flow

The **Bootloader** workflow (`.github/workflows/bootloader.yml`) runs host tests, the QEMU resize probe, and builds every changed variant (or all variants on tags, initial push, or manual dispatch):

1. Request 3 presigned R2 staging URLs via `POST /internal/uploads` (authenticated with a Clerk M2M JWT minted from `CLERK_MACHINE_SECRET_KEY`).
2. `PUT` each binary directly to R2 staging.
3. Register the immutable bootloader version via `POST /internal/bootloaders` (defaults to the 12-character lowercase commit SHA, or semver on `v*` tags).
4. On `main` (or `v*` tags, or `workflow_dispatch` with `promote=true`), after all tests and variant builds pass, promote each built variant via `PUT /internal/bootloaders/:id/current`.

Configure the repository secret `CLERK_MACHINE_SECRET_KEY` (the Clerk Machine Secret Key for `esphub-bootloader`).
