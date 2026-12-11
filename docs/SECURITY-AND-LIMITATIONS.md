# Security, Privacy and Limitations

## Secrets

CLASP distinguishes between:

- **provider API keys** — stored as machine-local secrets;
- **Hugging Face tokens** — used for gated model downloads, stored locally;
- **project secrets** — `.env*`, private keys and credential stores are treated as
  secret-bearing files and are not read into the model context by the file tools.

A portable model profile never contains an HF token or provider API key. Copying a
profile to another machine does not transfer credentials.

Provider keys and HF tokens are machine-bound and must be re-entered after a
reinstall or move to another machine.

## Workspace safety

Mutating tools pass through:

- project-relative path resolution;
- visibility checks (secret/hidden paths);
- mutability checks (read-only/baseline paths);
- permission/approval decisions;
- checkpoint capture before destructive edits.

The shell command guard blocks obvious system-level destruction and paths outside
the project unless explicitly allowed. It is a guard, not a complete sandbox.

## Global dependency and toolchain changes

Workspace installs are preferred and are kept local by default:

- Python package installs are rewritten to the project's `.venv`;
- npm/pnpm/yarn installs stay in the project `node_modules`.

Global or persistent changes never inherit package-install auto-approval, Full
Access, or an earlier "Always" grant. Each exact command asks for its own explicit
approval:

- global npm/pnpm/Yarn packages;
- pip `--user`/`--prefix`, pipx and uv tool installs;
- `cargo install`;
- rustup default/update/toolchain/component changes;
- system package managers (winget/choco/scoop/apt/dnf/brew/etc.);
- global .NET/Go tools;
- global Git configuration and persistent environment changes (`setx`).

The approval dialog names the exact command and states that the change affects the
whole machine/user profile. The command is not executed on deny.

Workspace-local `cargo build` may still use the shared Cargo registry cache for
downloaded crates; that is a build cache, not a global installation of the
project's dependencies.

## No-false-done boundary

The host can refuse a finish that lacks evidence. It cannot make a model correct,
make a failed build pass, or guarantee that every external system is reachable.

The correct failure mode is honest:

- incomplete,
- blocked,
- unverified,
- refused finish,
- explicit remaining criteria.

It is never "success" merely because the model said so.

## Local model limitations

- Context and VRAM fit depend on the model, quantization and hardware.
- Auto-tune is conservative; it cannot fit an impossible profile.
- Vision requires a matching mmproj.
- Token/argument budgets protect transport integrity but can still ask the model
  to split a very large change.
- Local model quality varies; CLASP provides gates and guardrails, not a guarantee
  of equal reasoning quality.

## Network limitations

- Model downloads require network access and disk space.
- Gated HF repositories require a token and accepted terms.
- Research/fetch tools obey configured access policy; some sources may be
  unavailable.
- Curl transport failures (DNS, connection, timeout) are classified as
  observations, not build successes.

## Installer limitations

- Windows-first in this snapshot.
- The installer is distributed as a GitHub Release asset because it exceeds
  GitHub's 100 MB per-file limit.
- The release repository does not contain development artifacts, caches, sessions
  or local integration state.

## Licensing

CLASP is proprietary source-available software. Personal, non-commercial
evaluation only. No commercial use, resale, redistribution, rebranding,
sublicensing, or passing the harness off as your own. See [../LICENSE](../LICENSE).
