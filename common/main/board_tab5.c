/* SPDX-License-Identifier: MIT */
/*
 * M5Stack Tab5: power the ESP32-C6 that provides Wi-Fi.
 *
 * The C6 is powered from WLAN_PWR_EN, P0 of the PI4IOE5V6408 I/O expander at 0x44 on the
 * internal I2C bus (SDA GPIO31, SCL GPIO32). After power-on reset the expander leaves every
 * pin as a pulled-down input, so the C6 stays off until P0 drives high. ESP-Hosted resets
 * the C6 and enumerates it over SDIO on the first esp_wifi_init(), which runs after this.
 * Only P0 is changed; the expander keeps its state across ESP32-P4 resets.
 */
#include <stdbool.h>
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_log.h"
#include "bootloader.h"

#define TAB5_I2C_SDA 31
#define TAB5_I2C_SCL 32
#define TAB5_IOE_ADDR 0x44
#define IOE_REG_IO_DIR 0x03   /* 1 = output */
#define IOE_REG_OUT_SET 0x05  /* output level */
#define IOE_REG_OUT_HI_Z 0x07 /* 1 = output high-impedance */
#define IOE_WLAN_PWR_EN 0x01  /* P0 */
#define IOE_TIMEOUT_MS 100

static const char *TAG = "tab5";

static esp_err_t update_bit(i2c_master_dev_handle_t dev, uint8_t reg, uint8_t bit, bool on)
{
    uint8_t value;
    ESP_RETURN_ON_ERROR(i2c_master_transmit_receive(dev, &reg, 1, &value, 1, IOE_TIMEOUT_MS), TAG, "read 0x%02x", reg);
    uint8_t buf[2] = {reg, on ? (uint8_t)(value | bit) : (uint8_t)(value & ~bit)};
    return i2c_master_transmit(dev, buf, sizeof(buf), IOE_TIMEOUT_MS);
}

static esp_err_t enable_c6_power(i2c_master_dev_handle_t dev)
{
    /* Latch the level first, then drive it, so P0 never outputs low. */
    ESP_RETURN_ON_ERROR(update_bit(dev, IOE_REG_OUT_SET, IOE_WLAN_PWR_EN, true), TAG, "level");
    ESP_RETURN_ON_ERROR(update_bit(dev, IOE_REG_OUT_HI_Z, IOE_WLAN_PWR_EN, false), TAG, "hi-z");
    return update_bit(dev, IOE_REG_IO_DIR, IOE_WLAN_PWR_EN, true);
}

void launcher_board_init(void)
{
    i2c_master_bus_config_t bus_cfg = {
        .i2c_port = -1,
        .sda_io_num = TAB5_I2C_SDA,
        .scl_io_num = TAB5_I2C_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    i2c_device_config_t dev_cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = TAB5_IOE_ADDR,
        .scl_speed_hz = 400000,
    };
    i2c_master_bus_handle_t bus = NULL;
    i2c_master_dev_handle_t dev = NULL;
    esp_err_t err = i2c_new_master_bus(&bus_cfg, &bus);
    if (err == ESP_OK) err = i2c_master_bus_add_device(bus, &dev_cfg, &dev);
    if (err == ESP_OK) err = enable_c6_power(dev);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "ESP32-C6 power on");
    } else {
        ESP_LOGE(TAG, "ESP32-C6 power on failed: 0x%x", (unsigned)err);
    }
    if (dev) i2c_master_bus_rm_device(dev);
    if (bus) i2c_del_master_bus(bus);
}
