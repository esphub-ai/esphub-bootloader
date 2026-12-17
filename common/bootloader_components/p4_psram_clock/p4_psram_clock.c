#include "sdkconfig.h"

#if CONFIG_IDF_TARGET_ESP32P4
#include "hal/misc.h"
#include "soc/hp_sys_clkrst_struct.h"
#endif

/* Referenced with -u from CMakeLists.txt so the linker keeps this object. */
void bootloader_hooks_include(void)
{
}

#if CONFIG_IDF_TARGET_ESP32P4
/*
 * An app can clock the PSRAM controller from MPLL (Tab5's factory demo runs PSRAM at 250 MHz).
 * HP_SYS_CLKRST keeps that selection across software, panic and watchdog resets, while MPLL is
 * off again when the bootloader starts. mmu_hal_init() then writes the PSRAM MMU through a
 * controller without a clock and faults (Store/AMO access fault at PSRAM_MSPI0 + 0x37c), and the
 * board resets in a loop until it is power-cycled. Restore the PSRAM clock's power-on state
 * first: XTAL, enabled, divider 1. The app sets up PSRAM again when it starts.
 */
void bootloader_before_init(void)
{
    HP_SYS_CLKRST.peri_clk_ctrl00.reg_psram_clk_src_sel = 0;
    HAL_FORCE_MODIFY_U32_REG_FIELD(HP_SYS_CLKRST.peri_clk_ctrl00, reg_psram_core_clk_div_num, 0);
    HP_SYS_CLKRST.peri_clk_ctrl00.reg_psram_pll_clk_en = 1;
    HP_SYS_CLKRST.peri_clk_ctrl00.reg_psram_core_clk_en = 1;
}
#endif
