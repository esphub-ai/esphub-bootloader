/* SPDX-License-Identifier: MIT */
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include "bootloader.h"
#include "eh_agent_ext.h"
#include "esp_flash.h"
#include "esp_flash_partitions.h"
#include "esp_idf_version.h"
#include "esp_image_format.h"
#include "esp_ota_ops.h"
#include "littlefs_root.h"
#include "esp_rom_md5.h"
#if ESP_IDF_VERSION_MAJOR >= 6
#include "esp_private/esp_flash_internal.h"
#else
#include "esp_flash_internal.h"
#endif
#include "nvs.h"

#define SECTOR 4096U
#define APP_ALIGNMENT 65536U
#define SEED_RECORD LITTLEFS_ROOT_RECORD
#define MAX_TAIL_PARTS 16

typedef struct {
    char label[17];
    uint8_t type;
    uint8_t subtype;
    uint32_t offset;
    uint32_t size;
} part_spec_t;

typedef struct {
    uint32_t flash_size;
    uint32_t tail_offset;
    uint32_t tail_size;
    uint32_t app_size;
    uint32_t data_size;
    int app_idx;
    int tail_count;
    part_spec_t parts[MAX_TAIL_PARTS];
} tail_layout_t;

static const esp_partition_t *app_slot(void)
{
    return esp_partition_find_first(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_2, "app");
}

static const esp_partition_t *filesystem(void)
{
    return esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_LITTLEFS, "data");
}

static esp_err_t primary_table(const esp_partition_t **out)
{
    *out = esp_partition_find_first(ESP_PARTITION_TYPE_PARTITION_TABLE,
                                    ESP_PARTITION_SUBTYPE_PARTITION_TABLE_PRIMARY, NULL);
    if (*out) return (*out)->address == ESP_PARTITION_TABLE_OFFSET && (*out)->size == SECTOR
                     ? ESP_OK : ESP_ERR_INVALID_STATE;
    return esp_partition_register_external(NULL, ESP_PARTITION_TABLE_OFFSET, SECTOR, "primary",
            ESP_PARTITION_TYPE_PARTITION_TABLE, ESP_PARTITION_SUBTYPE_PARTITION_TABLE_PRIMARY, out);
}

static bool current_layout(uint32_t *app_size, uint32_t *data_size)
{
    const esp_partition_t *app = app_slot(), *data = filesystem();
    uint32_t flash_size;
    if (!app || !data || (uint64_t)app->address + app->size != data->address ||
        esp_flash_get_size(NULL, &flash_size) != ESP_OK ||
        (uint64_t)data->address + data->size != flash_size) return false;
    *app_size = app->size;
    *data_size = data->size;
    return true;
}

static bool read_tail_layout(tail_layout_t *out, esp_partition_info_t *rows_out, int *total_out)
{
    const esp_partition_t *app = app_slot();
    const esp_partition_t *table = NULL;
    uint32_t flash_size = 0;
    if (!app || esp_flash_get_size(NULL, &flash_size) != ESP_OK || primary_table(&table) != ESP_OK)
        return false;
    esp_partition_info_t *rows = rows_out ? rows_out : malloc(SECTOR);
    if (!rows) return false;
    int count = 0;
    bool ok = esp_partition_read(table, 0, rows, SECTOR) == ESP_OK &&
              esp_partition_table_verify(rows, false, &count) == ESP_OK &&
              count >= 1 && count < ESP_PARTITION_TABLE_MAX_ENTRIES - 1 &&
              rows[count].magic == ESP_PARTITION_MAGIC_MD5;
    int app_idx = -1;
    if (ok) {
        for (int i = 0; i < count; i++) {
            if (rows[i].type == app->type && rows[i].subtype == app->subtype &&
                rows[i].pos.offset == app->address && rows[i].pos.size == app->size &&
                !strncmp((const char *)rows[i].label, "app", sizeof(rows[i].label))) {
                app_idx = i;
                break;
            }
        }
        if (app_idx < 0 || count - app_idx > MAX_TAIL_PARTS) ok = false;
    }
    if (ok) {
        for (int i = 0; i < app_idx; i++) {
            if ((uint64_t)rows[i].pos.offset + rows[i].pos.size > app->address) ok = false;
        }
    }
    if (ok) {
        memset(out, 0, sizeof(*out));
        out->flash_size = flash_size;
        out->tail_offset = app->address;
        out->tail_size = flash_size > app->address ? flash_size - app->address : 0;
        out->app_size = app->size;
        out->app_idx = app_idx;
        out->tail_count = count - app_idx;
        for (int i = 0; i < out->tail_count; i++) {
            const esp_partition_info_t *r = &rows[app_idx + i];
            if (i > 0 && r->type != ESP_PARTITION_TYPE_DATA) { ok = false; break; }
            if ((uint64_t)r->pos.offset + r->pos.size > flash_size) { ok = false; break; }
            part_spec_t *p = &out->parts[i];
            memcpy(p->label, r->label, sizeof(r->label));
            p->label[sizeof(p->label) - 1] = '\0';
            p->type = r->type;
            p->subtype = r->subtype;
            p->offset = r->pos.offset;
            p->size = r->pos.size;
        }
        if (ok && out->tail_count == 2 &&
            out->parts[1].type == ESP_PARTITION_TYPE_DATA &&
            out->parts[1].subtype == ESP_PARTITION_SUBTYPE_DATA_LITTLEFS &&
            !strcmp(out->parts[1].label, "data") &&
            (uint64_t)out->parts[0].offset + out->parts[0].size == out->parts[1].offset &&
            (uint64_t)out->parts[1].offset + out->parts[1].size == flash_size) {
            out->data_size = out->parts[1].size;
        }
        if (total_out) *total_out = count;
    }
    if (!rows_out) free(rows);
    return ok;
}

static cJSON *partitions_to_json(const part_spec_t *parts, int count)
{
    cJSON *arr = cJSON_CreateArray();
    if (!arr) return NULL;
    for (int i = 0; i < count; i++) {
        cJSON *o = cJSON_CreateObject();
        if (!o || !cJSON_AddStringToObject(o, "label", parts[i].label) ||
            !cJSON_AddNumberToObject(o, "type", parts[i].type) ||
            !cJSON_AddNumberToObject(o, "subtype", parts[i].subtype) ||
            !cJSON_AddNumberToObject(o, "offset", parts[i].offset) ||
            !cJSON_AddNumberToObject(o, "size", parts[i].size)) {
            cJSON_Delete(o);
            cJSON_Delete(arr);
            return NULL;
        }
        cJSON_AddItemToArray(arr, o);
    }
    return arr;
}

static bool fill_layout_json(cJSON *obj, const tail_layout_t *tl, const part_spec_t *parts, int count)
{
    uint32_t data_size = 0;
    if (count == 2 && parts[1].type == ESP_PARTITION_TYPE_DATA &&
        parts[1].subtype == ESP_PARTITION_SUBTYPE_DATA_LITTLEFS &&
        !strcmp(parts[1].label, "data") &&
        (uint64_t)parts[0].offset + parts[0].size == parts[1].offset &&
        (uint64_t)parts[1].offset + parts[1].size == tl->flash_size) {
        data_size = parts[1].size;
    }
    cJSON *arr = partitions_to_json(parts, count);
    if (!arr || !cJSON_AddNumberToObject(obj, "app_size_bytes", parts[0].size) ||
        !cJSON_AddNumberToObject(obj, "data_size_bytes", data_size) ||
        !cJSON_AddNumberToObject(obj, "tail_offset", tl->tail_offset) ||
        !cJSON_AddNumberToObject(obj, "tail_size_bytes", tl->tail_size)) {
        cJSON_Delete(arr);
        return false;
    }
    cJSON_AddItemToObject(obj, "partitions", arr);
    return true;
}

static bool layout_matches_json(const tail_layout_t *tl, const cJSON *parts)
{
    if (!cJSON_IsArray(parts) || cJSON_GetArraySize(parts) != tl->tail_count) return false;
    for (int i = 0; i < tl->tail_count; i++) {
        const cJSON *item = cJSON_GetArrayItem(parts, i);
        const char *label = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(item, "label"));
        const cJSON *type = cJSON_GetObjectItemCaseSensitive(item, "type");
        const cJSON *subtype = cJSON_GetObjectItemCaseSensitive(item, "subtype");
        const cJSON *offset = cJSON_GetObjectItemCaseSensitive(item, "offset");
        const cJSON *size = cJSON_GetObjectItemCaseSensitive(item, "size");
        if (!label || strcmp(label, tl->parts[i].label) ||
            !cJSON_IsNumber(type) || type->valuedouble != tl->parts[i].type ||
            !cJSON_IsNumber(subtype) || subtype->valuedouble != tl->parts[i].subtype ||
            !cJSON_IsNumber(offset) || offset->valuedouble != tl->parts[i].offset ||
            !cJSON_IsNumber(size) || size->valuedouble != tl->parts[i].size)
            return false;
    }
    return true;
}

static bool reboot_pending;

esp_err_t launcher_install(const cJSON *args, cJSON *result, char *error, size_t error_len)
{
    if (reboot_pending) return ESP_ERR_INVALID_STATE;
    const char *kind = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "kind"));
    const cJSON *image = cJSON_GetObjectItemCaseSensitive(args, "image_size");
    tail_layout_t tl;
    bool have_layout = read_tail_layout(&tl, NULL, NULL);
    if (kind && !strcmp(kind, "app") && cJSON_IsNumber(image) && have_layout &&
        image->valuedouble > tl.app_size) {
        snprintf(error, error_len, "Image %lu bytes, app slot %lu, maximum after resize %lu",
                 (unsigned long)image->valuedouble, (unsigned long)tl.app_size,
                 (unsigned long)(tl.tail_size & ~(APP_ALIGNMENT - 1)));
        return ESP_ERR_INVALID_SIZE;
    }
    if (kind && !strcmp(kind, "partition")) {
        const char *label = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "label"));
        const esp_partition_t *app = app_slot();
        const esp_partition_t *target = label
            ? esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, label)
            : NULL;
        if (!app || !target || target->readonly ||
            (uint64_t)target->address < (uint64_t)app->address + app->size) {
            snprintf(error, error_len, "Partition not found or protected");
            return ESP_ERR_NOT_FOUND;
        }
        if (cJSON_IsNumber(image) && image->valuedouble > target->size) {
            snprintf(error, error_len, "Image %lu bytes exceeds partition %s (%lu bytes)",
                     (unsigned long)image->valuedouble, label, (unsigned long)target->size);
            return ESP_ERR_INVALID_SIZE;
        }
    }
    esp_err_t rc = eh_install_op(args, result, error, error_len);
    if (rc == ESP_OK && result && have_layout) {
        cJSON *layout = cJSON_CreateObject();
        if (layout) {
            if (fill_layout_json(layout, &tl, tl.parts, tl.tail_count))
                cJSON_AddItemToObject(result, "layout", layout);
            else
                cJSON_Delete(layout);
        }
    }
    return rc;
}

// Convert only our in-progress marker. The existing OTA event delivery code
// persists a terminal event until the Hub acknowledges it, across reboots.
void reconcile_resize(void)
{
    char *saved = eh_nvs_get_str_alloc(EH_KEY_PENDING);
    if (!saved) return;
    cJSON *marker = cJSON_Parse(saved);
    free(saved);
    const char *kind = cJSON_GetStringValue(cJSON_GetObjectItem(marker, "kind"));
    bool is_resize = kind && !strcmp(kind, "resize_app");
    bool is_layout = kind && !strcmp(kind, "set_layout");
    if (!is_resize && !is_layout) { cJSON_Delete(marker); return; }
    bool active = false;
    if (is_resize) {
        uint32_t app, data;
        const cJSON *wanted = cJSON_GetObjectItem(marker, "app_size_bytes");
        const cJSON *fs = cJSON_GetObjectItem(marker, "data_size_bytes");
        active = current_layout(&app, &data) && cJSON_IsNumber(wanted) && wanted->valuedouble == app &&
                 cJSON_IsNumber(fs) && fs->valuedouble == data;
    } else {
        tail_layout_t tl;
        active = read_tail_layout(&tl, NULL, NULL) &&
                 layout_matches_json(&tl, cJSON_GetObjectItem(marker, "partitions"));
    }
    if (!active) cJSON_AddStringToObject(marker, "error", "Requested layout is not active");
    cJSON *frame = cJSON_CreateObject();
    if (frame && cJSON_AddItemToObject(frame, "data", marker)) {
        marker = NULL;
        if (cJSON_AddStringToObject(frame, "t", "event") &&
            cJSON_AddStringToObject(frame, "name", active ? "install.done" : "install.failed")) {
            char *encoded = cJSON_PrintUnformatted(frame);
            if (encoded) {
                eh_nvs_set_str(EH_KEY_PENDING, encoded);
                free(encoded);
            }
        }
    }
    cJSON_Delete(frame);
    cJSON_Delete(marker);
}

cJSON *launcher_layout_json(void)
{
    tail_layout_t tl;
    if (!read_tail_layout(&tl, NULL, NULL)) return NULL;
    cJSON *layout = cJSON_CreateObject();
    if (!layout) return NULL;
    if (!fill_layout_json(layout, &tl, tl.parts, tl.tail_count)) {
        cJSON_Delete(layout);
        return NULL;
    }
    return layout;
}

static const char *resolve_command_id(const cJSON *args)
{
    const char *id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "command_id"));
    if (id && strlen(id) == 36) return id;
    const char *cur = eh_current_command_id();
    if (cur && strlen(cur) == 36) return cur;
    id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(args, "transfer_id"));
    return (id && strlen(id) == 36) ? id : NULL;
}

static bool image_fits(const esp_partition_t *app, uint32_t size)
{
    uint32_t header;
    if (esp_partition_read(app, 0, &header, sizeof(header)) != ESP_OK) return false;
    if (header == UINT32_MAX) return true;
    esp_partition_pos_t area = {.offset = app->address, .size = app->size};
    esp_image_metadata_t metadata;
    return esp_image_verify(ESP_IMAGE_VERIFY_SILENT, &area, &metadata) == ESP_OK && metadata.image_len <= size;
}

static esp_err_t change_entries(esp_partition_info_t *rows, const esp_partition_t *app,
                                const esp_partition_t *data, uint32_t size)
{
    int count;
    if (esp_partition_table_verify(rows, false, &count) != ESP_OK || count < 2 ||
        count >= ESP_PARTITION_TABLE_MAX_ENTRIES - 1 || rows[count].magic != ESP_PARTITION_MAGIC_MD5)
        return ESP_ERR_INVALID_STATE;
    esp_partition_info_t *a = &rows[count - 2], *fs = &rows[count - 1];
    if (a->type != app->type || a->subtype != app->subtype || a->pos.offset != app->address ||
        a->pos.size != app->size || strncmp((char *)a->label, "app", sizeof(a->label)) ||
        fs->type != data->type || fs->subtype != data->subtype || fs->pos.offset != data->address ||
        fs->pos.size != data->size || strncmp((char *)fs->label, "data", sizeof(fs->label)))
        return ESP_ERR_INVALID_STATE;
    for (int i = 0; i < count - 2; ++i) {
        if ((uint64_t)rows[i].pos.offset + rows[i].pos.size > app->address) return ESP_ERR_INVALID_STATE;
    }
    a->pos.size = size;
    fs->pos.offset = app->address + size;
    fs->pos.size = data->address + data->size - fs->pos.offset;
    md5_context_t md5;
    esp_rom_md5_init(&md5);
    esp_rom_md5_update(&md5, (uint8_t *)rows, count * sizeof(*rows));
    esp_rom_md5_final((uint8_t *)&rows[count] + ESP_PARTITION_MD5_OFFSET, &md5);
    return esp_partition_table_verify(rows, false, &count);
}

static esp_err_t rebuild_tail_entries(esp_partition_info_t *rows, int app_idx,
                                      const part_spec_t *parts, int tail_count)
{
    int new_count = app_idx + tail_count;
    if (app_idx < 0 || tail_count < 1 || new_count >= ESP_PARTITION_TABLE_MAX_ENTRIES - 1)
        return ESP_ERR_INVALID_ARG;
    size_t tail_bytes = SECTOR - (size_t)app_idx * sizeof(*rows);
    memset(&rows[app_idx], 0xff, tail_bytes);
    for (int i = 0; i < tail_count; i++) {
        esp_partition_info_t *row = &rows[app_idx + i];
        memset(row, 0, sizeof(*row));
        row->magic = ESP_PARTITION_MAGIC;
        row->type = parts[i].type;
        row->subtype = parts[i].subtype;
        row->pos.offset = parts[i].offset;
        row->pos.size = parts[i].size;
        strlcpy((char *)row->label, parts[i].label, sizeof(row->label));
        row->flags = 0;
    }
    esp_partition_info_t *md5_row = &rows[new_count];
    memset(md5_row, 0xff, sizeof(*md5_row));
    md5_row->magic = ESP_PARTITION_MAGIC_MD5;
    md5_context_t md5;
    esp_rom_md5_init(&md5);
    esp_rom_md5_update(&md5, (uint8_t *)rows, (size_t)new_count * sizeof(*rows));
    esp_rom_md5_final((uint8_t *)md5_row + ESP_PARTITION_MD5_OFFSET, &md5);
    int verified = 0;
    esp_err_t rc = esp_partition_table_verify(rows, false, &verified);
    return (rc == ESP_OK && verified == new_count) ? ESP_OK : ESP_ERR_INVALID_STATE;
}

static esp_err_t write_table(const esp_partition_t *table, const void *sector)
{
    // IDF 5.4's esp_ota_begin accepts only app slots. Restrict the write to
    // the verified primary table sector and restore the driver's guard on every exit.
    esp_err_t rc = esp_flash_set_dangerous_write_protection(table->flash_chip, false);
    if (rc != ESP_OK) return rc;
    rc = esp_partition_erase_range(table, 0, SECTOR);
    if (rc == ESP_OK) rc = esp_partition_write(table, 0, sector, SECTOR);
    esp_err_t protect = esp_flash_set_dangerous_write_protection(table->flash_chip, true);
    if (rc != ESP_OK || protect != ESP_OK) return rc != ESP_OK ? rc : protect;
    const void *written;
    esp_partition_mmap_handle_t handle;
    rc = esp_partition_mmap(table, 0, SECTOR, ESP_PARTITION_MMAP_DATA, &written, &handle);
    if (rc == ESP_OK) {
        if (memcmp(written, sector, SECTOR)) rc = ESP_ERR_INVALID_CRC;
        esp_partition_munmap(handle);
    }
    return rc;
}

static esp_err_t apply_resize(const esp_partition_t *app, const esp_partition_t *data,
                              uint32_t size, const uint8_t *seed, const char *pending, bool *reboot)
{
    const esp_partition_t *table;
    esp_err_t rc = primary_table(&table);
    if (rc != ESP_OK) return rc;
    esp_partition_info_t *rows = malloc(SECTOR);
    if (!rows) return ESP_ERR_NO_MEM;
    rc = esp_partition_read(table, 0, rows, SECTOR);
    if (rc == ESP_OK) rc = change_entries(rows, app, data, size);
    if (rc == ESP_OK) rc = eh_nvs_set_str(EH_KEY_PENDING, pending);
    if (rc != ESP_OK) { free(rows); return rc; }
    rc = eh_nvs_set_u8(EH_KEY_HOLD, 1);
    if (rc == ESP_OK) rc = esp_partition_erase_range(data, 0, data->size);
    if (rc == ESP_OK && size < app->size)
        rc = esp_partition_erase_range(app, size, app->size - size);
    esp_partition_t volume = *data;
    volume.address = app->address + size;
    volume.size = data->address + data->size - volume.address;
    if (rc == ESP_OK) rc = esp_partition_write(&volume, 0, seed, SEED_RECORD);
    if (rc == ESP_OK) rc = esp_partition_write(&volume, SECTOR, seed + SEED_RECORD, SEED_RECORD);
    if (rc == ESP_OK) {
        // After touching the primary table, only a fresh boot can establish
        // which layout is active. Keep the marker even if read-back failed.
        *reboot = true;
        rc = write_table(table, rows);
    } else {
        eh_nvs_erase(EH_KEY_PENDING);
        eh_nvs_erase(EH_KEY_HOLD);
    }
    free(rows);
    return rc;
}

static esp_err_t erase_region(const esp_partition_t *base, uint32_t offset, uint32_t size)
{
    esp_partition_t region = *base;
    region.address = offset;
    region.size = size;
    return esp_partition_erase_range(&region, 0, size);
}

static esp_err_t apply_layout(const esp_partition_t *app, const tail_layout_t *tl,
                              esp_partition_info_t *rows, const part_spec_t *parts, int count,
                              const char *pending, bool *reboot)
{
    const esp_partition_t *table;
    esp_err_t rc = primary_table(&table);
    if (rc != ESP_OK) return rc;
    rc = rebuild_tail_entries(rows, tl->app_idx, parts, count);
    if (rc == ESP_OK) rc = eh_nvs_set_str(EH_KEY_PENDING, pending);
    if (rc != ESP_OK) return rc;
    rc = eh_nvs_set_u8(EH_KEY_HOLD, 1);
    if (rc == ESP_OK && parts[0].size < app->size && !image_fits(app, parts[0].size)) {
        rc = esp_partition_erase_range(app, 0, SECTOR);
    }
    for (int i = 1; rc == ESP_OK && i < count; i++) {
        uint32_t wipe = parts[i].size >= 2 * SECTOR ? 2 * SECTOR : SECTOR;
        rc = erase_region(app, parts[i].offset, wipe);
        if (rc == ESP_OK && count == 2 &&
            parts[1].subtype == ESP_PARTITION_SUBTYPE_DATA_LITTLEFS &&
            !strcmp(parts[1].label, "data") &&
            parts[1].size >= 2 * SECTOR &&
            (uint64_t)parts[1].offset + parts[1].size == tl->flash_size) {
            uint8_t seed[2 * SEED_RECORD];
            littlefs_empty_root(seed, 1, parts[1].size / SECTOR);
            littlefs_empty_root(seed + SEED_RECORD, 2, parts[1].size / SECTOR);
            esp_partition_t volume = *app;
            volume.type = ESP_PARTITION_TYPE_DATA;
            volume.subtype = ESP_PARTITION_SUBTYPE_DATA_LITTLEFS;
            volume.address = parts[1].offset;
            volume.size = parts[1].size;
            rc = esp_partition_write(&volume, 0, seed, SEED_RECORD);
            if (rc == ESP_OK) rc = esp_partition_write(&volume, SECTOR, seed + SEED_RECORD, SEED_RECORD);
        }
    }
    if (rc == ESP_OK) {
        *reboot = true;
        rc = write_table(table, rows);
    } else {
        eh_nvs_erase(EH_KEY_PENDING);
        eh_nvs_erase(EH_KEY_HOLD);
    }
    return rc;
}

esp_err_t set_layout(const cJSON *args, cJSON *result, char *error, size_t error_len)
{
    if (reboot_pending) return ESP_ERR_INVALID_STATE;
    const esp_partition_t *app = app_slot();
    if (!app || app->readonly) return ESP_ERR_INVALID_STATE;
    esp_partition_info_t *rows = malloc(SECTOR);
    if (!rows) return ESP_ERR_NO_MEM;
    tail_layout_t tl;
    int total = 0;
    if (!read_tail_layout(&tl, rows, &total)) {
        free(rows);
        return ESP_ERR_INVALID_STATE;
    }
    const cJSON *list = cJSON_GetObjectItemCaseSensitive(args, "partitions");
    if (!cJSON_IsArray(list)) {
        free(rows);
        strlcpy(error, "Missing partitions array", error_len);
        return ESP_ERR_INVALID_ARG;
    }
    int count = cJSON_GetArraySize(list);
    if (count < 1 || count > MAX_TAIL_PARTS || tl.app_idx + count >= ESP_PARTITION_TABLE_MAX_ENTRIES - 1) {
        free(rows);
        strlcpy(error, "Invalid partition count", error_len);
        return ESP_ERR_INVALID_ARG;
    }
    part_spec_t wanted[MAX_TAIL_PARTS];
    memset(wanted, 0, sizeof(wanted));
    uint64_t cursor = tl.tail_offset;
    for (int i = 0; i < count; i++) {
        const cJSON *item = cJSON_GetArrayItem(list, i);
        const char *label = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(item, "label"));
        const cJSON *type_j = cJSON_GetObjectItemCaseSensitive(item, "type");
        const cJSON *sub_j = cJSON_GetObjectItemCaseSensitive(item, "subtype");
        const cJSON *size_j = cJSON_GetObjectItemCaseSensitive(item, "size");
        if (!label || !label[0] || strlen(label) > 15 || !cJSON_IsNumber(type_j) ||
            !cJSON_IsNumber(sub_j) || !cJSON_IsNumber(size_j)) {
            free(rows);
            strlcpy(error, "Invalid partition entry", error_len);
            return ESP_ERR_INVALID_ARG;
        }
        int type = (int)type_j->valuedouble;
        int subtype = (int)sub_j->valuedouble;
        uint32_t size = (uint32_t)size_j->valuedouble;
        if (type != type_j->valuedouble || subtype != sub_j->valuedouble ||
            (double)size != size_j->valuedouble || size < SECTOR || size % SECTOR) {
            free(rows);
            strlcpy(error, "Invalid partition type, subtype, or alignment", error_len);
            return ESP_ERR_INVALID_ARG;
        }
        if (i == 0) {
            if (strcmp(label, "app") || type != ESP_PARTITION_TYPE_APP ||
                subtype != ESP_PARTITION_SUBTYPE_APP_OTA_2 ||
                size < APP_ALIGNMENT || size % APP_ALIGNMENT) {
                free(rows);
                strlcpy(error, "First tail partition must be 64 KiB aligned app (ota_2)", error_len);
                return ESP_ERR_INVALID_ARG;
            }
        } else {
            if (type != ESP_PARTITION_TYPE_DATA || subtype < 0 || subtype > 0xfe) {
                free(rows);
                strlcpy(error, "Extra tail partitions must be type=data", error_len);
                return ESP_ERR_INVALID_ARG;
            }
            for (int p = 0; p < tl.app_idx; p++) {
                if (!strncmp((const char *)rows[p].label, label, sizeof(rows[p].label))) {
                    free(rows);
                    strlcpy(error, "Partition label collides with system prefix", error_len);
                    return ESP_ERR_INVALID_ARG;
                }
            }
            for (int j = 0; j < i; j++) {
                if (!strcmp(wanted[j].label, label)) {
                    free(rows);
                    strlcpy(error, "Duplicate partition label", error_len);
                    return ESP_ERR_INVALID_ARG;
                }
            }
        }
        if (cursor + size > tl.flash_size) {
            free(rows);
            strlcpy(error, "Requested layout exceeds flash capacity", error_len);
            return ESP_ERR_INVALID_SIZE;
        }
        strlcpy(wanted[i].label, label, sizeof(wanted[i].label));
        wanted[i].type = (uint8_t)type;
        wanted[i].subtype = (uint8_t)subtype;
        wanted[i].offset = (uint32_t)cursor;
        wanted[i].size = size;
        cursor += size;
    }

    if (!fill_layout_json(result, &tl, wanted, count)) {
        free(rows);
        return ESP_ERR_NO_MEM;
    }

    bool same = (count == tl.tail_count);
    for (int i = 0; same && i < count; i++) {
        if (strcmp(wanted[i].label, tl.parts[i].label) ||
            wanted[i].type != tl.parts[i].type ||
            wanted[i].subtype != tl.parts[i].subtype ||
            wanted[i].offset != tl.parts[i].offset ||
            wanted[i].size != tl.parts[i].size)
            same = false;
    }
    if (same) {
        free(rows);
        cJSON_AddBoolToObject(result, "unchanged", true);
        return ESP_OK;
    }

    if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(args, "erase_data"))) {
        free(rows);
        strlcpy(error, "Changing layout erases tail data partitions; pass erase_data=true", error_len);
        return ESP_ERR_INVALID_ARG;
    }
    const char *id = resolve_command_id(args);
    if (!id) {
        free(rows);
        return ESP_ERR_INVALID_ARG;
    }
    char existing;
    if (eh_nvs_get_str(EH_KEY_PENDING, &existing, sizeof(existing)) != ESP_ERR_NVS_NOT_FOUND) {
        free(rows);
        strlcpy(error, "OTA transfer already pending", error_len);
        return ESP_ERR_INVALID_STATE;
    }
    cJSON *marker = cJSON_Duplicate(result, true);
    if (!marker) { free(rows); return ESP_ERR_NO_MEM; }
    char *pending = NULL;
    if (cJSON_AddStringToObject(marker, "kind", "set_layout") &&
        cJSON_AddStringToObject(marker, "command_id", id))
        pending = cJSON_PrintUnformatted(marker);
    cJSON_Delete(marker);
    if (!pending) { free(rows); return ESP_ERR_NO_MEM; }

    esp_err_t rc = apply_layout(app, &tl, rows, wanted, count, pending, &reboot_pending);
    free(pending);
    free(rows);
    if (!reboot_pending) return rc;
    cJSON_AddBoolToObject(result, "rebooting", true);
    eh_schedule_reboot(1000);
    return ESP_OK;
}

esp_err_t resize_app(const cJSON *args, cJSON *result, char *error, size_t error_len)
{
    uint32_t old_size, old_data;
    if (reboot_pending || !current_layout(&old_size, &old_data)) return ESP_ERR_INVALID_STATE;
    const cJSON *requested = cJSON_GetObjectItemCaseSensitive(args, "app_size_bytes");
    uint32_t total = old_size + old_data;
    if (total < APP_ALIGNMENT + 2 * SECTOR || !cJSON_IsNumber(requested) ||
        !(requested->valuedouble >= APP_ALIGNMENT && requested->valuedouble <= total - 2 * SECTOR))
        return ESP_ERR_INVALID_SIZE;
    uint32_t size = (uint32_t)requested->valuedouble;
    if (size != requested->valuedouble || size % APP_ALIGNMENT) return ESP_ERR_INVALID_SIZE;
    uint32_t data_size = total - size;
    if (!cJSON_AddNumberToObject(result, "app_size_bytes", size) ||
        !cJSON_AddNumberToObject(result, "data_size_bytes", data_size)) return ESP_ERR_NO_MEM;
    if (size == old_size) {
        cJSON_AddBoolToObject(result, "unchanged", true);
        return ESP_OK;
    }

    const esp_partition_t *app = app_slot(), *data = filesystem();
    const cJSON *expected = cJSON_GetObjectItemCaseSensitive(args, "data_size_bytes");
    if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(args, "erase_littlefs")) ||
        !cJSON_IsNumber(expected) || expected->valuedouble != data_size ||
        data->readonly || app->readonly) return ESP_ERR_INVALID_ARG;
    if (size < old_size && !image_fits(app, size)) {
        strlcpy(error, "Installed app exceeds target or is invalid", error_len);
        return ESP_ERR_INVALID_SIZE;
    }
    const char *id = resolve_command_id(args);
    if (!id) return ESP_ERR_INVALID_ARG;
    // Format the new volume as lfs_format would.
    uint8_t seed[2 * SEED_RECORD];
    littlefs_empty_root(seed, 1, data_size / SECTOR);
    littlefs_empty_root(seed + SEED_RECORD, 2, data_size / SECTOR);

    cJSON *marker = cJSON_Duplicate(result, true);
    if (!marker) return ESP_ERR_NO_MEM;
    char *pending = NULL;
    if (cJSON_AddStringToObject(marker, "kind", "resize_app") && cJSON_AddStringToObject(marker, "command_id", id))
        pending = cJSON_PrintUnformatted(marker);
    cJSON_Delete(marker);
    if (!pending) return ESP_ERR_NO_MEM;
    // An accepted install owns this NVS key until its terminal receipt is delivered.
    char existing;
    if (eh_nvs_get_str(EH_KEY_PENDING, &existing, sizeof(existing)) != ESP_ERR_NVS_NOT_FOUND) {
        free(pending);
        strlcpy(error, "OTA transfer already pending", error_len);
        return ESP_ERR_INVALID_STATE;
    }
    esp_err_t rc = apply_resize(app, data, size, seed, pending, &reboot_pending);
    free(pending);
    if (!reboot_pending) return rc;
    cJSON_AddBoolToObject(result, "rebooting", true);
    eh_schedule_reboot(1000);
    return ESP_OK;
}
