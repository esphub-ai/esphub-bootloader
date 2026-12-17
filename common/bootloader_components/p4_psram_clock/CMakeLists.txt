idf_component_register(
    SRCS "p4_psram_clock.c"
    REQUIRES hal soc
)

# Keep the object that defines the bootloader_before_init() hook: nothing else references it.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-u bootloader_hooks_include")
