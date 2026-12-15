# Additional target only. Upstream CMake files stay unchanged.
function(clasp_attach_qwengine)
  add_library(clasp-qwengine SHARED "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/entry.cpp")
  target_link_libraries(clasp-qwengine PRIVATE qwengine_serve)
  set_target_properties(clasp-qwengine PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/apps"
    ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/apps")
endfunction()
cmake_language(DEFER CALL clasp_attach_qwengine)
