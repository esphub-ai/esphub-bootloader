import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function resolveSdkDir(scratch) {
  if (process.env.EH_SDK_DIR) return resolve(process.env.EH_SDK_DIR);
  const sibling = resolve("../esphub-sdk");
  if (existsSync(join(sibling, "include/eh_agent.h"))) return sibling;
  const ref = readFileSync("sdk.version", "utf8").trim();
  const dir = join(scratch, "eh_agent");
  execFileSync("git", ["init", "--quiet", dir]);
  execFileSync("git", [
    "-C", dir, "fetch", "--depth", "1",
    "https://github.com/esphub-ai/esphub-sdk.git", ref,
  ]);
  execFileSync("git", ["-C", dir, "checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  return dir;
}

test("one-shot bootloader selection and USB app handoff", () => {
  const dir = mkdtempSync(join(tmpdir(), "esphub-bl-boot-"));
  try {
    const sdkDir = resolveSdkDir(dir);
    // The Launcher entrypoint runs natively against small ESP-IDF header stand-ins.
    for (const [file, contents] of Object.entries({
      "esp_err.h":
        "#include <stdint.h>\ntypedef int esp_err_t;\n#define ESP_OK 0\n#include <assert.h>\n#define ESP_ERROR_CHECK(e) assert((e) == ESP_OK)\nconst char *esp_err_to_name(esp_err_t);\n",
      "esp_partition.h": "typedef struct { char label[17]; } esp_partition_t;\n",
      "esp_system.h": "void esp_restart(void);",
      "esp_log.h": "#define ESP_LOGE(tag, fmt, ...) ((void)0)\n",
      "esp_ota_ops.h": '#include "esp_partition.h"\nconst esp_partition_t *esp_ota_get_running_partition(void);',
      "esp_http_client.h":
        "typedef struct esp_http_client *esp_http_client_handle_t;\n",
      "sdkconfig.h": "#define CONFIG_EH_SOFTAP_WIFI 1\n",
    }))
      writeFileSync(join(dir, file), "#pragma once\n" + contents);
    const cjson = execFileSync(
      "pkg-config",
      ["--cflags", "--libs", "libcjson"],
      { encoding: "utf8" },
    )
      .trim()
      .split(/\s+/);
    const exe = join(dir, "boot-test");
    execFileSync("cc", [
      "-std=c11",
      "-Werror",
      "-I" + dir,
      "-I" + join(sdkDir, "include"),
      "-Icommon/main",
      "common/main/main.c",
      "tests/fixtures/bootloader-hub/boot.c",
      ...cjson,
      "-o",
      exe,
    ]);
    execFileSync(exe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
