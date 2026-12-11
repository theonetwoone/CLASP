// Curated reverse-engineering MCP surface for local models.
//
// The configured `unified` MCP exposes 232 tools / ~198k schema tokens (REA,
// Ghidra, IDA, skills, guides, modding CLIs). No 27B local window can hold that
// schema. A reversing ask still needs the real backends, so local runs mount a
// small, explicit subset: all Ghidra bridge tools, the REA analysis core, the
// IDA bridge tools, and the unified method/skill/meta entrypoints.
//
// Tool names here are REMOTE MCP names; registration prefixes them with
// `mcp_<server>_` (see client-store.mcpLocalToolName).

/** Remote tool names kept for local reversing runs. */
export const LOCAL_RE_REMOTE_TOOLS: readonly string[] = [
  // Ghidra MCP bridge (requires a running Ghidra instance).
  "ghidra__list_instances",
  "ghidra__connect_instance",
  "ghidra__list_tool_groups",
  "ghidra__load_tool_group",
  "ghidra__unload_tool_group",
  "ghidra__check_tools",
  "ghidra__search_tools",
  "ghidra__import_file",
  // IDA MCP bridge.
  "ida__open_database",
  "ida__execute_python",
  "ida__reference",
  "ida__list_databases",
  "ida__save_database",
  "ida__close_database",
  // REA analysis core (headless-capable; Ghidra/IDA available through it).
  "rea__binary_overview",
  "rea__open_binary",
  "rea__binary_session",
  "rea__list_procedures",
  "rea__procedure_info",
  "rea__procedure_assembly",
  "rea__procedure_pseudo_code",
  "rea__read_function_instructions",
  "rea__list_strings",
  "rea__search_strings",
  "rea__search_procedures",
  "rea__xrefs",
  "rea__get_call_graph",
  "rea__list_segments",
  "rea__read_bytes",
  "rea__search_bytes",
  "rea__inspect_binary_layout",
  "rea__analyze_function",
  "rea__inspect_with_objdump",
  "rea__inspect_managed_artifact",
  "rea__execute_rizin_command",
  "rea__procedure_callees",
  "rea__procedure_callers",
  // Android / APK (JADX + Android SDK ADB; Android Studio is installed).
  "rea__inspect_android_package",
  "rea__search_android_classes",
  "rea__inspect_android_class",
  "rea__inspect_android_method",
  "rea__trace_android_references",
  "rea__inspect_apktool_client",
  "rea__decode_android_resources",
  "rea__project_android_application_graph",
  "rea__list_adb_devices",
  "rea__inspect_adb_device",
  "rea__list_adb_packages",
  "rea__inspect_adb_package",
  "rea__pull_adb_package",
  "rea__read_adb_logcat",
  "rea__pull_adb_file",
  "rea__list_adb_processes",
  "rea__capture_adb_screen",
  "rea__inspect_adb_display",
  // Unified method / skills / CLI entrypoints.
  "unified_status",
  "unified_inventory",
  "skill_list",
  "skill_load",
  "guides_list",
  "guides_read",
  "method_overview",
  "ilspy_run",
  "cpp2il_run",
  "um_run",
] as const;

export function isLocalReverseEngineeringTool(registeredName: string): boolean {
  const name = String(registeredName || "");
  return LOCAL_RE_REMOTE_TOOLS.some((remote) => name.endsWith(`_${remote}`));
}

/** Filter the registered MCP tool names down to the local reversing surface. */
export function selectLocalReverseEngineeringTools(registeredNames: readonly string[]): string[] {
  return registeredNames.filter(isLocalReverseEngineeringTool);
}
