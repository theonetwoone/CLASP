# SKILL: native-application-work
description: Windows applications and MCP

## Choose a route that can observe the edit
1. Establish which document, version and object the user means. Check for unsaved work and
   linked assets. A live document can differ from its saved project and a cached preview.
2. Check exposed integrations. When available, `mcp_list` shows server status and `mcp_find_tools`
   finds selected tools for the next turn. Read the actual schema with `tool_help`. Prefer an
   app's supported project API or CLI for precise object edits and repeatable exports.
3. For enabled Windows control, locate the window with `desktop_apps`. Use `desktop_open` only
   if needed. Within the app grant, `desktop_inspect` can query controls or page through them.
   Use the current target and element ID with `desktop_act`. A canvas gesture needs the current
   screenshot and its reference. Identify consequential changes accurately.
4. Isolate a reversible edit in the intended layer, scene or timeline. Preserve original
   links and unrelated changes. Check a representative object before expanding a batch.
   Use `desktop_wait` for an exact control state, then inspect the result. If the action is
   uncertain, reacquire the target and reconcile the current state before doing anything else.

## What readback proves
A changed property identifies an edit. Reopening a saved copy tests persistence. Inspecting
the export in its target application tests whether that property survives delivery.

## What readback does NOT prove
A successful input receipt or visible preview leaves the saved file and export unverified.

## Failures that happen
Wrong active tab, hidden selection, modal focus and queued exports can all produce plausible
receipts. Check document identity, job completion and the actual destination before retrying.
