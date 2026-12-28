# EspHub Bootloader

Shared bootloader sets for [EspHub](https://github.com/esphub-ai/esphub). Every board with the same bootloader ID (for example `esp32s3-16mb`) shares one set:

- the ESP-IDF second-stage bootloader (`bootloader.bin`),
- the partition table (`partition-table.bin`), and
- the EspHub Launcher (`launcher.bin`), which handles OTA installation, live app/LittleFS partition resizing, Wi-Fi setup over its setup hotspot, and the local USB console.

## Layout

- `common/` — shared CMake entrypoint, default sdkconfig, and Launcher sources (`main.c`, `resize.c`, `usb_console.c`, `littlefs_root.h`).
- `variants/<id>/` — one directory per bootloader profile (`esp32-*`, `esp32c3-*`, `esp32c5-*`, `esp32c6-*`, `esp32c61-*`, `esp32p4-*`, `esp32s3-*`, `esp32s31-*`).
- `partitions/` — 4 MiB, 8 MiB, 16 MiB, and 32 MiB A/B Launcher partition tables.
- `sdk.version` — pinned [esphub-sdk](https://github.com/esphub-ai/esphub-sdk) git ref (release tag or immutable commit SHA) fetched automatically via CMake `FetchContent`.
- `scripts/` — build, validation/packaging, CI planning, and Clerk M2M API publishing scripts.

## Wi-Fi setup

The Launcher joins the saved networks. With none saved, or after a minute without a Hub session, it also opens an open hotspot named `EspHub-XXXX` and closes it once the Hub session is up. A phone opens its captive-portal page; scripts and agents send the same JSON operations as the USB console's `EH-WIFI <json>` to `POST http://192.168.4.1/api`. The SDK README ("Bootloader setup hotspot") documents the API.

The Launcher caps Wi-Fi transmit power at 8.5 dBm before its first scan, unless NVS `eh/txq` holds another cap. Full power resets boards with a weak 3.3 V supply, such as the M5Stack Chain DualKey, during association and OTA downloads. The cap is shared with SDK-managed apps.

- **Over MQTT.** Change it with the Hub's `wifi_tx_power` tool.
- **Over USB.** Change it with `wifi tx_power [<dBm> | default]`.
- **Safety.** A change during a Hub session is a 60-second trial that reverts by itself if the device loses the Hub. The SDK README ("Transmit power") has the details.
- **No PHY-level limit.** The Launcher deliberately leaves `CONFIG_ESP_PHY_MAX_WIFI_TX_POWER` at its default, so the runtime cap can be raised as well as lowered.

Launcher networking is IPv4-only, including DNS, Hub MQTT and HTTPS downloads. TLS certificate verification and the common CA bundle remain enabled. Launcher diagnostics retain the operation context and print ESP-IDF errors as hexadecimal codes (for example, `0x103`); the error-name tables are disabled. Existing log levels and normal SDK application diagnostics are unchanged.

## ESP32-P4 (M5Stack Stamp-P4X + C6)

`esp32p4-16mb-stamp-p4x` targets the [Stamp-P4X S013-X](https://docs.m5stack.com/en/core/Stamp-P4X) (P4 revision 3.x) with the [A172 Stamp-AddOn C6 For P4](https://docs.m5stack.com/en/stamp/Stamp-AddOn_C6_For_P4) installed. The bare module has no Wi-Fi. The Launcher expects ESP-Hosted firmware on the C6 and uses 2.4 GHz Wi-Fi over 4-bit SDIO (CLK 43, CMD 44, D0–D3 45–48, EN 42). The Stamp has no Tab5 power expander. The earlier Stamp-P4 S013 requires a different silicon target.

## ESP32-P4 (M5Stack Tab5)

The ESP32-P4 has no radio. `esp32p4-16mb-tab5` runs the Launcher's Wi-Fi on Tab5's on-board ESP32-C6 through [ESP-Hosted](https://github.com/espressif/esp-hosted-mcu) over 4-bit SDIO (`esp_wifi_remote` 1.6.4, `esp_hosted` 2.12.12, ESP-IDF 5.5.4):

- **Silicon.** Tab5 ships ESP32-P4 revision v1.x, so the variant selects revisions below v3.0 (CPU at 360 MHz). Tab5X (revision v3.x) needs a separate variant.
- **C6 power and reset.** The Launcher drives `WLAN_PWR_EN` (P0 of the PI4IOE5V6408 at 0x44, I2C SDA GPIO31 / SCL GPIO32) high before Wi-Fi starts. GPIO15 drives the C6 enable directly (high = running), so the variant overrides ESP-Hosted's Tab5 preset, which assumes an active-low reset.
- **Wi-Fi failure.** If the co-processor does not come up, the Launcher keeps the USB console and restarts after 30 seconds instead of aborting.

## Factory layout and existing devices

New factory installs reserve **960 KiB (983,040 bytes)** per Launcher:

| Partition | Offset | Size |
|---|---:|---:|
| `launcher_a` | `0x20000` | `0xf0000` |
| `launcher_b` | `0x110000` | `0xf0000` |
| `app` | `0x200000` | Previous app size + `0x20000` |

This recovers **128 KiB** for the application in every flash capacity. NVS, OTA metadata, PHY data and the default LittleFS offset/size stay unchanged; 4 MB boards still use the full tail for the app without a default filesystem.

This is a **factory flash-layout change**, not an automatic migration. Updating only the Launcher via OTA preserves the device's actual partition table, including older 1 MiB or 2 MiB Launcher slots. App OTA selects the device's actual `app` partition, so a compatible standalone `app.bin` does not need rebuilding solely because the factory app offset changed. Applications with hard-coded flash addresses or custom partition dependencies still require their own checks.

**Do not flash just the new partition table onto an existing device.** Its old Launcher B and app bytes remain at their old addresses. Changing that prefix requires a consistent full factory/provisioning flash, with explicit consent for any erase and backup/restore of required configuration/data; the current OTA/layout operations do not implement a lossless prefix migration. Raw app-only USB commands must use the installed device's actual app offset, not assume either `0x200000` or `0x220000`. The Hub's factory flash plan obtains offsets from the selected bootloader set metadata.

New 960 KiB slots cannot accept older Launcher images larger than 983,040 bytes (including the previously published C5/C6 images). OTA checks the actual slot capacity and rejects those downgrades. Every future Launcher build is capped at 983,040 bytes, even when updating an older device with larger slots.

## Build locally

Each variant fetches `esphub-ai/esphub-sdk` at the git ref in `sdk.version` automatically during CMake configure (set `EH_SDK_DIR=/path/to/eh_agent` to use a local checkout):

```bash
VARIANT=esp32s3-16mb VERSION=0.0.0-dev bash scripts/build-bootloader.sh
```

The build validates sdkconfig options, ELF transport symbols, absence of IPv6 implementation and error-name tables, partition layout, embedded Launcher image profile, and the Launcher size budget (<= 983,040 bytes, the 960 KiB factory slot capacity), then writes `bootloader.bin`, `partition-table.bin`, `launcher.bin`, and `build.json` into `dist/<variant>/`.

## Tests

- `npm test` runs the host C tests (`bootloader-hub`, `littlefs-root`) and the Node.js tests for factory partition boundaries, planning and M2M publishing. Requires Node.js 24, a C compiler, `pkg-config`, and `libcjson-dev`.
- The QEMU matrix runs three Launcher resize cold boots followed by an App cold boot against the new factory layout, the previously published 1 MiB-slot layout and the legacy 2 MiB-slot layout (`esp32s3`, ESP-IDF 5.4.1). It also boots the exact factory-compiled app image using the old 1 MiB-slot table. Each run verifies that tail resizing preserves the installed Launcher prefix and application image, and that the App boots from the installed table's actual address.

## CI & Release Flow

The **Bootloader** workflow (`.github/workflows/bootloader.yml`) runs host tests, the QEMU resize probe, and builds every changed variant (or all variants on tags, initial push, or manual dispatch):

1. Request 3 presigned R2 staging URLs via `POST /internal/uploads` (authenticated with a Clerk M2M JWT minted from `CLERK_MACHINE_SECRET_KEY`).
2. `PUT` each binary directly to R2 staging.
3. Register the immutable bootloader version via `POST /internal/bootloaders` (defaults to the 12-character lowercase commit SHA, or semver on `v*` tags).
4. On `main` (or `v*` tags, or `workflow_dispatch` with `promote=true`), after all tests and variant builds pass, promote each built variant via `PUT /internal/bootloaders/:id/current`.

Configure the repository secret `CLERK_MACHINE_SECRET_KEY` (the Clerk Machine Secret Key for `esphub-bootloader`).
