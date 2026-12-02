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

test("launcher_install attaches live tail layout to install.received payload", () => {
  const dir = mkdtempSync(join(tmpdir(), "esphub-bl-install-"));
  try {
    const sdkDir = resolveSdkDir(dir);
    for (const [file, contents] of Object.entries({
      "esp_err.h": `#include <stddef.h>
#include <stdint.h>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_INVALID_CRC 0x109
size_t strlcpy(char *dst, const char *src, size_t n);
`,
      "esp_idf_version.h": "#define ESP_IDF_VERSION_MAJOR 5\n",
      "esp_flash.h": `#include "esp_err.h"
typedef struct esp_flash_t esp_flash_t;
esp_err_t esp_flash_get_size(esp_flash_t *chip, uint32_t *out_size);
`,
      "esp_flash_internal.h": `#include <stdbool.h>
#include "esp_flash.h"
esp_err_t esp_flash_set_dangerous_write_protection(esp_flash_t *chip, bool protect);
`,
      "esp_partition.h": `#include <stdbool.h>
#include <stddef.h>
#include "esp_flash.h"
typedef enum {
  ESP_PARTITION_TYPE_APP = 0x00,
  ESP_PARTITION_TYPE_DATA = 0x01,
  ESP_PARTITION_TYPE_PARTITION_TABLE = 0xfe,
} esp_partition_type_t;
typedef enum {
  ESP_PARTITION_SUBTYPE_APP_OTA_0 = 0x10,
  ESP_PARTITION_SUBTYPE_APP_OTA_1 = 0x11,
  ESP_PARTITION_SUBTYPE_APP_OTA_2 = 0x12,
  ESP_PARTITION_SUBTYPE_DATA_LITTLEFS = 0x83,
  ESP_PARTITION_SUBTYPE_PARTITION_TABLE_PRIMARY = 0x00,
  ESP_PARTITION_SUBTYPE_ANY = 0xff,
} esp_partition_subtype_t;
typedef struct {
  esp_flash_t *flash_chip;
  esp_partition_type_t type;
  esp_partition_subtype_t subtype;
  uint32_t address;
  uint32_t size;
  char label[17];
  bool readonly;
} esp_partition_t;
typedef uint32_t esp_partition_mmap_handle_t;
typedef enum { ESP_PARTITION_MMAP_DATA = 0 } esp_partition_mmap_memory_t;
const esp_partition_t *esp_partition_find_first(esp_partition_type_t type, esp_partition_subtype_t subtype, const char *label);
esp_err_t esp_partition_register_external(esp_flash_t *chip, size_t offset, size_t size, const char *label, esp_partition_type_t type, esp_partition_subtype_t subtype, const esp_partition_t **out);
esp_err_t esp_partition_read(const esp_partition_t *p, size_t off, void *dst, size_t size);
esp_err_t esp_partition_write(const esp_partition_t *p, size_t off, const void *src, size_t size);
esp_err_t esp_partition_erase_range(const esp_partition_t *p, size_t off, size_t size);
esp_err_t esp_partition_mmap(const esp_partition_t *p, size_t off, size_t size, esp_partition_mmap_memory_t mem, const void **out, esp_partition_mmap_handle_t *handle);
void esp_partition_munmap(esp_partition_mmap_handle_t handle);
`,
      "esp_flash_partitions.h": `#include "esp_partition.h"
#define ESP_PARTITION_TABLE_OFFSET 0x8000
#define ESP_PARTITION_TABLE_MAX_ENTRIES 95
#define ESP_PARTITION_MAGIC 0x50aa
#define ESP_PARTITION_MAGIC_MD5 0xebeb
#define ESP_PARTITION_MD5_OFFSET 16
typedef struct { uint32_t offset; uint32_t size; } esp_partition_pos_t;
typedef struct {
  uint16_t magic;
  uint8_t type;
  uint8_t subtype;
  esp_partition_pos_t pos;
  uint8_t label[16];
  uint32_t flags;
} esp_partition_info_t;
esp_err_t esp_partition_table_verify(const esp_partition_info_t *partition_table, bool log_errors, int *num_partitions);
`,
      "esp_image_format.h": `#include "esp_flash_partitions.h"
typedef enum { ESP_IMAGE_VERIFY_SILENT = 0 } esp_image_load_mode_t;
typedef struct { uint32_t image_len; } esp_image_metadata_t;
esp_err_t esp_image_verify(esp_image_load_mode_t mode, const esp_partition_pos_t *part, esp_image_metadata_t *data);
`,
      "esp_ota_ops.h": '#include "esp_partition.h"\n',
      "esp_http_client.h": "typedef struct esp_http_client *esp_http_client_handle_t;\n",
      "esp_rom_crc.h": `#include <stdint.h>
static inline uint32_t esp_rom_crc32_le(uint32_t crc, const uint8_t *buf, uint32_t len) { return 0; }
`,
      "esp_rom_md5.h": `#include <stdint.h>
typedef struct { int dummy; } md5_context_t;
void esp_rom_md5_init(md5_context_t *ctx);
void esp_rom_md5_update(md5_context_t *ctx, const void *buf, uint32_t len);
void esp_rom_md5_final(uint8_t *digest, md5_context_t *ctx);
`,
      "nvs.h": "#define ESP_ERR_NVS_NOT_FOUND 0x1102\n",
      "sdkconfig.h": "\n",
    })) {
      writeFileSync(join(dir, file), "#pragma once\n" + contents);
    }

    const harness = join(dir, "harness.c");
    writeFileSync(
      harness,
      `#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "bootloader.h"
#include "eh_agent_ext.h"
#include "esp_flash_partitions.h"
#include "esp_image_format.h"
#include "esp_rom_md5.h"
#include "nvs.h"

static const uint32_t FLASH_SIZE = 0x800000;
static const esp_partition_t s_table = { .type = ESP_PARTITION_TYPE_PARTITION_TABLE, .subtype = ESP_PARTITION_SUBTYPE_PARTITION_TABLE_PRIMARY, .address = 0x8000, .size = 4096, .label = "primary" };
static const esp_partition_t s_app   = { .type = ESP_PARTITION_TYPE_APP, .subtype = ESP_PARTITION_SUBTYPE_APP_OTA_2, .address = 0x200000, .size = 0x420000, .label = "app" };
static const esp_partition_t s_data  = { .type = ESP_PARTITION_TYPE_DATA, .subtype = ESP_PARTITION_SUBTYPE_DATA_LITTLEFS, .address = 0x620000, .size = 0x1e0000, .label = "data" };
static int s_install_calls;

esp_err_t esp_flash_get_size(esp_flash_t *chip, uint32_t *out_size) { *out_size = FLASH_SIZE; return ESP_OK; }
esp_err_t esp_flash_set_dangerous_write_protection(esp_flash_t *chip, bool protect) { return ESP_OK; }
const esp_partition_t *esp_partition_find_first(esp_partition_type_t type, esp_partition_subtype_t subtype, const char *label) {
  if (type == ESP_PARTITION_TYPE_PARTITION_TABLE) return &s_table;
  if (type == ESP_PARTITION_TYPE_APP && label && !strcmp(label, "app")) return &s_app;
  if (type == ESP_PARTITION_TYPE_DATA && label && !strcmp(label, "data")) return &s_data;
  return NULL;
}
esp_err_t esp_partition_register_external(esp_flash_t *c, size_t o, size_t s, const char *l, esp_partition_type_t t, esp_partition_subtype_t st, const esp_partition_t **out) { *out = &s_table; return ESP_OK; }
esp_err_t esp_partition_read(const esp_partition_t *p, size_t off, void *dst, size_t size) {
  memset(dst, 0xff, size);
  esp_partition_info_t *rows = dst;
  memset(&rows[0], 0, sizeof(rows[0]));
  rows[0].magic = ESP_PARTITION_MAGIC; rows[0].type = ESP_PARTITION_TYPE_APP; rows[0].subtype = ESP_PARTITION_SUBTYPE_APP_OTA_0;
  rows[0].pos.offset = 0x20000; rows[0].pos.size = 0xf0000; strcpy((char *)rows[0].label, "launcher_a");
  memset(&rows[1], 0, sizeof(rows[1]));
  rows[1].magic = ESP_PARTITION_MAGIC; rows[1].type = ESP_PARTITION_TYPE_APP; rows[1].subtype = ESP_PARTITION_SUBTYPE_APP_OTA_2;
  rows[1].pos.offset = s_app.address; rows[1].pos.size = s_app.size; strcpy((char *)rows[1].label, "app");
  memset(&rows[2], 0, sizeof(rows[2]));
  rows[2].magic = ESP_PARTITION_MAGIC; rows[2].type = ESP_PARTITION_TYPE_DATA; rows[2].subtype = ESP_PARTITION_SUBTYPE_DATA_LITTLEFS;
  rows[2].pos.offset = s_data.address; rows[2].pos.size = s_data.size; strcpy((char *)rows[2].label, "data");
  rows[3].magic = ESP_PARTITION_MAGIC_MD5;
  return ESP_OK;
}
esp_err_t esp_partition_write(const esp_partition_t *p, size_t o, const void *s, size_t n) { return ESP_OK; }
esp_err_t esp_partition_erase_range(const esp_partition_t *p, size_t o, size_t n) { return ESP_OK; }
esp_err_t esp_partition_mmap(const esp_partition_t *p, size_t o, size_t n, esp_partition_mmap_memory_t m, const void **out, esp_partition_mmap_handle_t *h) { return ESP_FAIL; }
void esp_partition_munmap(esp_partition_mmap_handle_t h) {}
esp_err_t esp_partition_table_verify(const esp_partition_info_t *t, bool l, int *num) { *num = 3; return ESP_OK; }
esp_err_t esp_image_verify(esp_image_load_mode_t m, const esp_partition_pos_t *p, esp_image_metadata_t *d) { return ESP_OK; }
void esp_rom_md5_init(md5_context_t *c) {}
void esp_rom_md5_update(md5_context_t *c, const void *b, uint32_t l) {}
void esp_rom_md5_final(uint8_t *d, md5_context_t *c) {}
void eh_event_json(const char *n, cJSON *d) { cJSON_Delete(d); }
void eh_schedule_reboot(uint32_t ms) {}
const char *eh_current_command_id(void) { return ""; }
char *eh_nvs_get_str_alloc(const char *k) { return NULL; }
esp_err_t eh_nvs_get_str(const char *k, char *b, size_t l) { return ESP_ERR_NVS_NOT_FOUND; }
esp_err_t eh_nvs_set_str(const char *k, const char *v) { return ESP_OK; }
esp_err_t eh_nvs_set_u8(const char *k, uint8_t v) { return ESP_OK; }
esp_err_t eh_nvs_erase(const char *k) { return ESP_OK; }
esp_err_t eh_install_op(const cJSON *args, cJSON *data, char *err, size_t errlen) {
  s_install_calls++;
  cJSON_AddStringToObject(data, "kind", cJSON_GetStringValue(cJSON_GetObjectItem(args, "kind")));
  cJSON_AddStringToObject(data, "command_id", cJSON_GetStringValue(cJSON_GetObjectItem(args, "command_id")));
  return ESP_OK;
}
size_t strlcpy(char *dst, const char *src, size_t n) {
  size_t len = strlen(src);
  if (n) { size_t copy = len < n - 1 ? len : n - 1; memcpy(dst, src, copy); dst[copy] = 0; }
  return len;
}

int main(void) {
  char err[128] = "";
  cJSON *hello_layout = launcher_layout_json();
  assert(cJSON_IsObject(hello_layout));
  assert(cJSON_GetObjectItem(hello_layout, "app_size_bytes")->valueint == (int)s_app.size);
  assert(cJSON_GetObjectItem(hello_layout, "data_size_bytes")->valueint == (int)s_data.size);
  cJSON_Delete(hello_layout);

  cJSON *args = cJSON_CreateObject(), *res = cJSON_CreateObject();
  cJSON_AddStringToObject(args, "kind", "app");
  cJSON_AddStringToObject(args, "command_id", "11111111-2222-3333-4444-555555555555");
  cJSON_AddNumberToObject(args, "image_size", 0x100000);
  assert(launcher_install(args, res, err, sizeof(err)) == ESP_OK);
  assert(s_install_calls == 1);
  cJSON *layout = cJSON_GetObjectItem(res, "layout");
  assert(cJSON_IsObject(layout));
  assert(cJSON_GetObjectItem(layout, "app_size_bytes")->valueint == (int)s_app.size);
  assert(cJSON_GetObjectItem(layout, "data_size_bytes")->valueint == (int)s_data.size);
  assert(cJSON_GetObjectItem(layout, "tail_offset")->valueint == (int)s_app.address);
  assert(cJSON_GetObjectItem(layout, "tail_size_bytes")->valueint == (int)(FLASH_SIZE - s_app.address));
  cJSON *parts = cJSON_GetObjectItem(layout, "partitions");
  assert(cJSON_IsArray(parts) && cJSON_GetArraySize(parts) == 2);
  assert(!strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetArrayItem(parts, 0), "label")), "app"));
  assert(!strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetArrayItem(parts, 1), "label")), "data"));
  cJSON_Delete(args);
  cJSON_Delete(res);

  // Oversize app must reject before calling eh_install_op and not attach layout.
  args = cJSON_CreateObject(); res = cJSON_CreateObject();
  cJSON_AddStringToObject(args, "kind", "app");
  cJSON_AddNumberToObject(args, "image_size", s_app.size + 1);
  assert(launcher_install(args, res, err, sizeof(err)) == ESP_ERR_INVALID_SIZE);
  assert(s_install_calls == 1);
  assert(!cJSON_GetObjectItem(res, "layout"));
  cJSON_Delete(args);
  cJSON_Delete(res);
  return 0;
}
`,
    );

    const cjson = execFileSync(
      "pkg-config",
      ["--cflags", "--libs", "libcjson"],
      { encoding: "utf8" },
    )
      .trim()
      .split(/\s+/);
    const exe = join(dir, "install-ack-test");
    execFileSync("cc", [
      "-std=c11",
      "-Werror",
      "-I" + dir,
      "-I" + join(sdkDir, "include"),
      "-Icommon/main",
      "common/main/resize.c",
      harness,
      ...cjson,
      "-o",
      exe,
    ]);
    execFileSync(exe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
