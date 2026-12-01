"""Validate one EspHub bootloader build and collect its published bootloader set.

Every board with this bootloader ID shares the set: the ESP-IDF second-stage bootloader,
the partition table and the EspHub Launcher. build.json describes where each file and the
board's app and NVS images go on flash."""
import csv
import json
import re
import shutil
import sys
from hashlib import sha256
from pathlib import Path

from elftools.elf.elffile import ELFFile

bootloader_id, version = sys.argv[1:]
flash = bootloader_id.split("-", 2)[1]
repo_root = Path(__file__).resolve().parents[1]
build = Path("build")
out = repo_root / "dist" / bootloader_id
out.mkdir(parents=True, exist_ok=True)
parts = json.loads((build / "flasher_args.json").read_text())
config = Path("sdkconfig").read_text()
image = (build / "esp-bootloader.bin").read_bytes()
settings = parts["flash_settings"]
assert settings["flash_size"].lower() == flash
embedded_version = image[48:80].split(b"\0", 1)[0].decode("ascii")
assert embedded_version == version[:31], f"Embedded version {embedded_version!r} != {version[:31]!r}"
assert image[288:].startswith(f"ESPHUB2/bootloader/{bootloader_id}\0bootloader-ota-v2\0".encode())
# Check the linked firmware.
# An MQTT client configured for TLS can still link ESP-IDF's default WS transport.
lines = set(config.splitlines())
for key in ("CONFIG_MQTT_TRANSPORT_SSL", "CONFIG_ESP_HTTP_CLIENT_ENABLE_HTTPS", "CONFIG_LWIP_IPV4"):
    assert f"{key}=y" in lines, f"Missing {key}"
for key in ("CONFIG_WS_TRANSPORT", "CONFIG_MQTT_TRANSPORT_WEBSOCKET", "CONFIG_MQTT_TRANSPORT_WEBSOCKET_SECURE",
            "CONFIG_LWIP_IPV6", "CONFIG_ESP_ERR_TO_NAME_LOOKUP", "CONFIG_MBEDTLS_ERROR_STRINGS"):
    assert f"{key}=y" not in lines, f"Unexpected {key}"
with (build / "esp-bootloader.elf").open("rb") as elf:
    symbols = {symbol.name for symbol in ELFFile(elf).get_section_by_name(".symtab").iter_symbols()
               if symbol["st_shndx"] != "SHN_UNDEF"}
unexpected = sorted(s for s in symbols if s.startswith(("esp_transport_ws_", "esp_websocket_client_")))
assert not unexpected, f"WebSocket implementation linked: {unexpected}"
unexpected = sorted(s for s in symbols if s.startswith(("ip6_", "icmp6_", "nd6_", "dhcp6_"))
                    or s == "esp_err_msg_table")
assert not unexpected, f"IPv6 implementation or error-name table linked: {unexpected}"
required = {"esp_transport_ssl_init", "esp_mqtt_client_start", "esp_http_client_perform", "eh_hub_host_valid"}
assert required <= symbols, f"Missing native transport or hostname validation: {required - symbols}"
with (build / "bootloader/bootloader.elf").open("rb") as bl_elf:
    bl_symbols = {symbol.name for symbol in ELFFile(bl_elf).get_section_by_name(".symtab").iter_symbols()
                  if symbol["st_shndx"] != "SHN_UNDEF"}
required_bl = {"__wrap_bootloader_flash_xmc_startup", "bootloader_flash_xmc_startup"}
assert required_bl <= bl_symbols, f"Missing bootloader XMC compat wrapper: {required_bl - bl_symbols}"
print(f"{bootloader_id} {version}: {len(image)} bytes, SHA-256 {sha256(image).hexdigest()}; ELF transport and bootloader checks passed")

# The table the build flashed is generated from the shared layout for this flash size.
table_csv = re.search(r'^CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="([^"]+)"$', config, re.M)[1]
table_csv = (Path.cwd() / table_csv).resolve()
assert table_csv == repo_root / "partitions" / f"{flash}.csv", table_csv
with table_csv.open() as f:
    rows = {row[0]: row for row in csv.reader(f, skipinitialspace=True)
            if len(row) >= 5 and not row[0].startswith("#")}
launcher, standby, app, nvs = (rows[key] for key in ("launcher_a", "launcher_b", "app", "nvs"))
assert launcher[1:3] == ["app", "ota_0"] and standby[1:3] == ["app", "ota_1"] and app[1:3] == ["app", "ota_2"]
assert nvs[1:3] == ["data", "nvs"]
# New factory installs reserve 15 aligned 64 KiB pages per Launcher. OTA never
# changes an existing device's prefix, so every future image must also fit these slots.
LAUNCHER_BUDGET = 960 * 1024
assert (int(launcher[3], 0), int(launcher[4], 0)) == (0x20000, LAUNCHER_BUDGET)
assert (int(standby[3], 0), int(standby[4], 0)) == (0x110000, LAUNCHER_BUDGET)
assert int(app[3], 0) == 0x200000
assert len(image) <= min(int(launcher[4], 0), int(standby[4], 0))
assert len(image) <= LAUNCHER_BUDGET, f"{bootloader_id}: launcher.bin is {len(image)} bytes, over the {LAUNCHER_BUDGET}-byte budget"

files = {name: int(offset, 0) for offset, name in parts["flash_files"].items()}
assert files["partition_table/partition-table.bin"] == 0x8000
published = {
    "bootloader": ("bootloader.bin", build / "bootloader/bootloader.bin", files["bootloader/bootloader.bin"]),
    "partition_table": ("partition-table.bin", build / "partition_table/partition-table.bin", 0x8000),
    "launcher": ("launcher.bin", build / "esp-bootloader.bin", int(launcher[3], 0)),
}
descriptor = {
    "id": bootloader_id,
    "version": version,
    "chip": parts.get("extra_esptool_args", {}).get("chip") or bootloader_id.split("-", 1)[0],
    "flash_mode": settings["flash_mode"],
    "flash_size": settings["flash_size"],
    "flash_freq": settings["flash_freq"],
    "app_offset": int(app[3], 0),
    "nvs_offset": int(nvs[3], 0),
    "nvs_size": int(nvs[4], 0),
    "files": {},
}
for key, (name, source, offset) in published.items():
    data = source.read_bytes()
    assert data, f"Empty {name}"
    shutil.copyfile(source, out / name)
    descriptor["files"][key] = {"name": name, "offset": offset, "size": len(data), "sha256": sha256(data).hexdigest()}
(out / "build.json").write_text(json.dumps(descriptor, indent=2) + "\n")
