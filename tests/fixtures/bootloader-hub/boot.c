#include <assert.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "esp_ota_ops.h"
#include "eh_agent.h"
#include "eh_agent_ext.h"
#include "bootloader.h"

void app_main(void);
cJSON *launcher_layout_json(void) { return NULL; }
void reconcile_resize(void) {}
esp_err_t launcher_install(const cJSON *a, cJSON *r, char *e, size_t n) { return ESP_OK; }
esp_err_t resize_app(const cJSON *a, cJSON *r, char *e, size_t n) { return ESP_OK; }
esp_err_t set_layout(const cJSON *a, cJSON *r, char *e, size_t n) { return ESP_OK; }
static bool hold, bootable;
static esp_err_t selection_error = -1;
static char output[96];
static unsigned selections, consoles, scheduled, wifi;
static uint32_t reboot_delay_ms;
static esp_err_t wifi_error = ESP_OK;
static jmp_buf reboot;
static eh_cmd_handler_t usb_app;
static eh_layout_provider_t layout_provider;

void eh_set_layout_provider(eh_layout_provider_t fn) { layout_provider = fn; }

esp_err_t eh_nvs_init(void) { return ESP_OK; }
esp_err_t eh_nvs_set_str(const char *key, const char *value) {
    assert(!strcmp(key, EH_KEY_LSLOT) && !strcmp(value, "launcher_b"));
    return ESP_OK;
}
uint8_t eh_nvs_get_u8(const char *key, uint8_t fallback) { assert(!strcmp(key, EH_KEY_HOLD)); return hold; }
esp_err_t eh_nvs_erase(const char *key) { assert(!strcmp(key, EH_KEY_HOLD)); hold = false; return ESP_OK; }
const esp_partition_t *esp_ota_get_running_partition(void) {
    static const esp_partition_t slot = {.label = "launcher_b"};
    return &slot;
}
void esp_restart(void) { longjmp(reboot, 1); }
esp_err_t eh_select_app(void) { ++selections; return bootable ? ESP_OK : selection_error; }
void eh_schedule_reboot(uint32_t ms) { ++scheduled; reboot_delay_ms = ms; }
void eh_install_reconcile_boot(void) {}
/* Deliberately no esp_err_to_name stub: Launcher diagnostics must not depend on it. */
int eh_outf(eh_out_t *out, const char *fmt, ...) {
    va_list args;
    va_start(args, fmt);
    int written = vsnprintf(output, sizeof(output), fmt, args);
    va_end(args);
    return written;
}
esp_err_t eh_cmd_register(const char *name, const char *help, eh_cmd_handler_t fn) {
    assert(!strcmp(name, "app"));
    usb_app = fn;
    return ESP_OK;
}
esp_err_t eh_op_register(const char *name, eh_op_handler_t fn) { return ESP_OK; }
esp_err_t eh_install_op(const cJSON *args, cJSON *data, char *err, size_t len) { return ESP_OK; }
esp_err_t eh_agent_start(void) { return ESP_OK; }
esp_err_t eh_manage_wifi(void) { ++wifi; return wifi_error; }
void usb_console_start(void) { ++consoles; }

int main(void) {
    hold = bootable = true;
    app_main();
    assert(!hold && selections == 0 && consoles == 1 && wifi == 1 && layout_provider == launcher_layout_json);
    if (!setjmp(reboot)) {
        app_main();
        assert(0 && "next boot should start the app");
    }
    assert(selections == 1 && consoles == 1);
    bootable = false;
    app_main();
    assert(selections == 2 && consoles == 2 && wifi == 2);
    assert(usb_app(0, NULL, NULL) != 0 && scheduled == 0);
    assert(!strcmp(output, "No bootable app: 0xffffffff"));
    selection_error = 0x103;
    assert(usb_app(0, NULL, NULL) != 0 && scheduled == 0);
    assert(!strcmp(output, "No bootable app: 0x103"));
    selection_error = 0x12345;
    assert(usb_app(0, NULL, NULL) != 0 && scheduled == 0);
    assert(!strcmp(output, "No bootable app: 0x12345"));
    bootable = true;
    assert(usb_app(0, NULL, NULL) == 0 && scheduled == 1);
    /* A Wi-Fi co-processor that does not come up keeps the USB console and retries by restarting. */
    hold = true;
    wifi_error = 0x101;
    app_main();
    assert(wifi == 3 && consoles == 3 && scheduled == 2 && reboot_delay_ms == 30000);
}
