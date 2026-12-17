/* SPDX-License-Identifier: MIT */
#pragma once
#include <stdbool.h>
#include "esp_err.h"
#include "esp_partition.h"
#include "cJSON.h"
#include "sdkconfig.h"

#include "eh_install.h"

esp_err_t resize_app(const cJSON *args, cJSON *result, char *err, size_t errlen);
esp_err_t set_layout(const cJSON *args, cJSON *result, char *err, size_t errlen);
cJSON *launcher_layout_json(void);
esp_err_t launcher_install(const cJSON *args, cJSON *result, char *err, size_t errlen);
void reconcile_resize(void);

/* Board bring-up before Wi-Fi starts (M5Stack Tab5 powers its ESP32-C6). */
#if CONFIG_ESP32P4_TAB5_C6_BOARD
void launcher_board_init(void);
#else
static inline void launcher_board_init(void) {}
#endif

/* Local USB console for Launcher commands and EH-WIFI Wi-Fi setup. */
void usb_console_start(void);
