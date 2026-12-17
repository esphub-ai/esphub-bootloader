if(IDF_VERSION_MAJOR GREATER_EQUAL 6)
    set(json_component espressif__cjson)
else()
    set(json_component json)
endif()

set(launcher_srcs "main.c" "resize.c" "usb_console.c")
set(board_requires)
if(CONFIG_ESP32P4_TAB5_C6_BOARD)
    list(APPEND launcher_srcs "board_tab5.c")
endif()
if(IDF_TARGET STREQUAL "esp32p4")
    list(APPEND board_requires esp_driver_i2c)
endif()
if(NOT CMAKE_SCRIPT_MODE_FILE)
    idf_component_get_property(eh_agent_dir eh_agent COMPONENT_DIR)
    list(APPEND launcher_srcs "${eh_agent_dir}/src/eh_install.c")
endif()

idf_component_register(SRCS ${launcher_srcs}
    INCLUDE_DIRS "."
    REQUIRES spi_flash eh_agent app_update esp_http_client esp_partition mbedtls nvs_flash ${json_component}
             esp_driver_uart esp_driver_usb_serial_jtag vfs esp_timer esp_app_format bootloader_support
             ${board_requires})
