# SKILL: python-project-checks
description: compileall → pytest chain and venv pitfalls

## Order
1. `python -m compileall -q .` — syntax only, seconds, imports nothing.
2. `python -m pytest -q` — run it AS A MODULE so the project's interpreter and sys.path are used.
3. Configured linter last (`ruff check .`, `flake8`): style-only.
4. In a venv, call the interpreter explicitly — `.venv/Scripts/python.exe -m pytest` (Windows) or
   `.venv/bin/python -m pytest` (POSIX) — and repeat 1–2. Never mix interpreters in one chain.

## A pass proves
1: every file parses. 2: the collected tests pass under that interpreter.

## A pass does NOT prove
compileall never imports or executes anything, so dependencies, import-time errors and side effects
are unproven. pytest covers collected tests only; a badly named file or a package missing
`__init__.py` is silently absent from the run.

## Failures that happen
- `ModuleNotFoundError` for a local package: a bare `pytest` binary does not put the project root on
  sys.path — use `python -m pytest` from the root, or set `pythonpath`.
- Wrong interpreter: `python` is the system one while the packages live in `.venv`, so the run proves
  nothing about the project.
- Zero tests collected exits 5: that is not a pass — report it as unverified.
