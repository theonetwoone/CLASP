# SKILL: python-project-checks
description: Interpreter, imports and tests

## Exercise the same installation the user runs
1. Read the project's test command, Python version, environment files and CI setup. Use its
   existing environment and runner. For a virtual environment, invoke `.venv/Scripts/python.exe`
   on Windows or `.venv/bin/python` on POSIX. Check `sys.executable` and the imported module's
   path when a different checkout or installed copy could shadow the change.
2. Reproduce the failure on representative input. For pytest, run the chosen interpreter with
   `-m pytest -q tests/test_parser.py::test_empty` using the real node ID. For unittest use the
   corresponding dotted test name. Check assertions, counts and skips. Use `--collect-only -q`
   to diagnose pytest discovery. Exit 5 means no tests were collected.
3. Rerun the same case after the fix, then relevant callers and configured checks.
   `python -m compileall -q src` checks syntax and can write bytecode. Scope it to changed
   sources. Imports, fixtures and runtime behaviour need separate evidence. Use the project's
   linter or type checker for the issues each can detect.
4. For packaging or CLI changes, exercise the actual entry point outside the source directory
   in an existing test environment. A root-directory import can hide missing package data.
   Preserve dependency pins and report environment gaps separately from failing assertions.
