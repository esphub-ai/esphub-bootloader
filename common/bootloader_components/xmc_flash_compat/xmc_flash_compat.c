#include <inttypes.h>
#include "esp_attr.h"
#include "esp_err.h"
#include "esp_log.h"
#include "esp_rom_spiflash.h"

/*
 * Some third-party ESP32-S3 N16R8 boards ship XMC XM25QH128AHIG flash
 * (JEDEC ID 0x20 / 0x7018, combined 0x00207018). ESP-IDF's
 * is_xmc_chip_strict() whitelist only recognizes MFID 0x40/0x41/0x50, so
 * bootloader_flash_xmc_startup() fails and reboots in a loop.
 *
 * Disabling CONFIG_BOOTLOADER_FLASH_XMC_SUPPORT would reject every vendor
 * 0x20 chip instead of skipping the check. Keep XMC support enabled and
 * bypass only 0x00207018.
 */
#define EH_XMC_COMPAT_DEVICE_ID 0x00207018u

static const char TAG[] __attribute__((unused)) = "xmc_compat";

extern esp_err_t __real_bootloader_flash_xmc_startup(void);

esp_err_t IRAM_ATTR __wrap_bootloader_flash_xmc_startup(void)
{
    if (g_rom_flashchip.device_id == EH_XMC_COMPAT_DEVICE_ID) {
        ESP_EARLY_LOGI(TAG, "Allowing XMC flash 0x%06" PRIX32, g_rom_flashchip.device_id);
        return ESP_OK;
    }
    return __real_bootloader_flash_xmc_startup();
}
