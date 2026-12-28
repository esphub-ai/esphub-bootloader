cmake_minimum_required(VERSION 3.16)
# Each variant uses this file as its project entry point.
get_filename_component(ESPHUB_BL "${CMAKE_CURRENT_SOURCE_DIR}" NAME)
if(NOT ESPHUB_BL MATCHES "^([a-z0-9]+)-([0-9]+)mb(-uart|-opi|-tab5|-stamp-p4x)?$")
    message(FATAL_ERROR "Invalid bootloader target, capacity, or hardware variant.")
endif()
set(IDF_TARGET "${CMAKE_MATCH_1}")
set(variant_flash "${CMAKE_MATCH_2}MB")
set(variant_bus "${CMAKE_MATCH_3}")

get_filename_component(ESPHUB_REPO_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
if(DEFINED ENV{EH_SDK_DIR} AND NOT "$ENV{EH_SDK_DIR}" STREQUAL "")
    get_filename_component(EH_AGENT_DIR "$ENV{EH_SDK_DIR}" ABSOLUTE)
elseif(NOT DEFINED EH_AGENT_DIR OR "${EH_AGENT_DIR}" STREQUAL "")
    file(STRINGS "${ESPHUB_REPO_ROOT}/sdk.version" _eh_sdk_tag LIMIT_COUNT 1)
    string(STRIP "${_eh_sdk_tag}" _eh_sdk_tag)
    if("${_eh_sdk_tag}" STREQUAL "")
        message(FATAL_ERROR "Missing SDK tag in sdk.version")
    endif()
    set(EH_AGENT_DIR "${CMAKE_BINARY_DIR}/eh_agent")
    include(FetchContent)
    FetchContent_Populate(eh_agent
        GIT_REPOSITORY https://github.com/esphub-ai/esphub-sdk.git
        GIT_TAG "${_eh_sdk_tag}"
        SOURCE_DIR "${EH_AGENT_DIR}")
endif()
get_filename_component(_eh_agent_dir_name "${EH_AGENT_DIR}" NAME)
if(NOT "${_eh_agent_dir_name}" STREQUAL "eh_agent")
    message(FATAL_ERROR "EH_AGENT_DIR must point to a directory named 'eh_agent' (got '${EH_AGENT_DIR}').")
endif()
set(EH_AGENT_DIR "${EH_AGENT_DIR}" CACHE PATH "Path to the eh_agent ESP-IDF component" FORCE)

set(EXTRA_COMPONENT_DIRS "${ESPHUB_REPO_ROOT}/common/main" "${EH_AGENT_DIR}")
set(SDKCONFIG_DEFAULTS "../../sdkconfig.common;../../common/sdkconfig.defaults;sdkconfig.defaults")
if(NOT DEFINED PROJECT_VER)
    set(PROJECT_VER "0.0.0-dev")
endif()
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(esp-bootloader)

if(NOT CONFIG_EH_LAUNCHER OR
   NOT "${CONFIG_EH_BL_PROFILE}" STREQUAL "${ESPHUB_BL}" OR
   NOT "${CONFIG_ESPTOOLPY_FLASHSIZE}" STREQUAL "${variant_flash}" OR
   CONFIG_SPIRAM OR
   (variant_bus STREQUAL "-uart" AND NOT CONFIG_ESP_CONSOLE_UART_DEFAULT) OR
   (IDF_TARGET STREQUAL "esp32s2" AND variant_bus STREQUAL "" AND NOT CONFIG_ESP_CONSOLE_USB_CDC) OR
   (variant_bus STREQUAL "-opi" AND NOT CONFIG_ESPTOOLPY_FLASHMODE_OPI) OR
   (variant_bus STREQUAL "-stamp-p4x" AND NOT (
       CONFIG_ESP32P4_REV_MIN_300 AND CONFIG_ESP_HOSTED_CP_TARGET_ESP32C6 AND
       CONFIG_ESP_HOSTED_SDIO_HOST_INTERFACE AND CONFIG_ESP_HOSTED_SDIO_RESET_ACTIVE_HIGH AND
       CONFIG_ESP_HOSTED_SDIO_GPIO_RESET_SLAVE EQUAL 42 AND
       CONFIG_ESP_HOSTED_SDIO_PIN_CLK EQUAL 43 AND CONFIG_ESP_HOSTED_SDIO_PIN_CMD EQUAL 44 AND
       CONFIG_ESP_HOSTED_SDIO_PIN_D0 EQUAL 45 AND CONFIG_ESP_HOSTED_SDIO_PIN_D1 EQUAL 46 AND
       CONFIG_ESP_HOSTED_SDIO_PIN_D2 EQUAL 47 AND CONFIG_ESP_HOSTED_SDIO_PIN_D3 EQUAL 48)) OR
   (variant_bus STREQUAL "-tab5" AND NOT CONFIG_ESP32P4_TAB5_C6_BOARD))
    message(FATAL_ERROR "Use a clean sdkconfig for bootloader variant '${ESPHUB_BL}'.")
endif()

# Keep EspHub's provisioning and recovery logs when trimming ESP-IDF diagnostics.
if(CONFIG_LOG_DEFAULT_LEVEL LESS 3)
    idf_component_get_property(agent_library eh_agent COMPONENT_LIB)
    idf_component_get_property(main_library main COMPONENT_LIB)
    target_compile_definitions(${agent_library} PRIVATE LOG_LOCAL_LEVEL=ESP_LOG_INFO)
    target_compile_definitions(${main_library} PRIVATE LOG_LOCAL_LEVEL=ESP_LOG_INFO)
endif()

# ESP-Hosted and Wi-Fi Remote log every co-processor RPC at INFO, and tag-level filtering is
# compiled out, so keep only their warnings and errors.
idf_build_get_property(build_components BUILD_COMPONENTS)
foreach(component espressif__esp_hosted espressif__esp_wifi_remote)
    if(component IN_LIST build_components)
        idf_component_get_property(component_library ${component} COMPONENT_LIB)
        target_compile_definitions(${component_library} PRIVATE LOG_LOCAL_LEVEL=ESP_LOG_WARN)
    endif()
endforeach()
