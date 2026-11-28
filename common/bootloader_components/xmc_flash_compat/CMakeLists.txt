idf_component_register(
    SRCS "xmc_flash_compat.c"
    REQUIRES bootloader_support
)

# Intercept bootloader_flash_xmc_startup() in the 2nd-stage bootloader so
# XMC flash JEDEC ID 0x20/0x7018 passes while CONFIG_BOOTLOADER_FLASH_XMC_SUPPORT
# stays enabled for every other XMC flash chip.
target_link_libraries(${COMPONENT_LIB} INTERFACE
    "-Wl,--wrap=bootloader_flash_xmc_startup"
    "-Wl,-u,__wrap_bootloader_flash_xmc_startup"
)
