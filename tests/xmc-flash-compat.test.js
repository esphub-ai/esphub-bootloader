import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("XMC flash compat wrapper bypasses only 0x00207018 and delegates all other IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "esphub-xmc-compat-"));
  try {
    for (const [file, contents] of Object.entries({
      "esp_attr.h": "#define IRAM_ATTR\n",
      "esp_err.h": "typedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_FAIL -1\n",
      "esp_log.h": "#define ESP_EARLY_LOGI(tag, fmt, ...) ((void)(tag))\n",
      "esp_rom_spiflash.h":
        "#include <stdint.h>\ntypedef struct { uint32_t device_id; } esp_rom_spiflash_chip_t;\nextern esp_rom_spiflash_chip_t g_rom_flashchip;\n",
    })) {
      writeFileSync(join(dir, file), "#pragma once\n" + contents);
    }

    // Separate TU for the wrapped ESP-IDF symbol, matching bootloader_flash.c vs bootloader_<soc>.c.
    const fakeIdf = join(dir, "fake_idf.c");
    writeFileSync(
      fakeIdf,
      `#include "esp_err.h"
#include "esp_rom_spiflash.h"

esp_rom_spiflash_chip_t g_rom_flashchip;
int real_calls = 0;
esp_err_t real_ret = ESP_OK;

esp_err_t bootloader_flash_xmc_startup(void) {
    real_calls++;
    return real_ret;
}
`,
    );

    const caller = join(dir, "caller.c");
    writeFileSync(
      caller,
      `#include <assert.h>
#include <stddef.h>
#include "esp_err.h"
#include "esp_rom_spiflash.h"

extern int real_calls;
extern esp_err_t real_ret;
extern esp_err_t bootloader_flash_xmc_startup(void);

int main(void) {
    // 0x00207018 bypasses real XMC startup flow.
    g_rom_flashchip.device_id = 0x00207018u;
    real_calls = 0;
    real_ret = ESP_FAIL;
    assert(bootloader_flash_xmc_startup() == ESP_OK);
    assert(real_calls == 0);

    // Other XMC IDs (including neighbors of 0x207018) still run real XMC startup flow.
    const uint32_t delegated[] = { 0x00204018u, 0x00207017u, 0x00207019u, 0x00217018u, 0x00EF4018u };
    for (size_t i = 0; i < sizeof(delegated) / sizeof(delegated[0]); i++) {
        g_rom_flashchip.device_id = delegated[i];
        real_calls = 0;
        real_ret = ESP_OK;
        assert(bootloader_flash_xmc_startup() == ESP_OK);
        assert(real_calls == 1);

        real_calls = 0;
        real_ret = ESP_FAIL;
        assert(bootloader_flash_xmc_startup() == ESP_FAIL);
        assert(real_calls == 1);
    }
    return 0;
}
`,
    );

    const exe = join(dir, "xmc-compat-test");
    execFileSync("cc", [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-I" + dir,
      "common/bootloader_components/xmc_flash_compat/xmc_flash_compat.c",
      fakeIdf,
      caller,
      "-Wl,--wrap=bootloader_flash_xmc_startup",
      "-Wl,-u,__wrap_bootloader_flash_xmc_startup",
      "-o",
      exe,
    ]);
    execFileSync(exe);

    // Verify both wrapper and wrapped symbols are present in the ELF symbol table.
    const nmOut = execFileSync("nm", [exe], { encoding: "utf8" });
    assert.match(nmOut, /\bT __wrap_bootloader_flash_xmc_startup\b/);
    assert.match(nmOut, /\bT bootloader_flash_xmc_startup\b/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every variant symlinks common/bootloader_components", () => {
  const variants = readdirSync("variants", { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(variants.length > 0);
  for (const variant of variants) {
    assert.equal(
      readlinkSync(join("variants", variant, "bootloader_components")),
      "../../common/bootloader_components",
    );
  }
});
