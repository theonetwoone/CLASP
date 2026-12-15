# SKILL: go-project-checks
description: Go workspace and build tags

## Test the package in its real build context
1. Match the repository's toolchain, module, workspace and CI flags. Check `go.mod`, `go.work`,
   vendor policy and build tags. `go env GOMOD GOWORK GOOS GOARCH CGO_ENABLED` helps explain
   surprising package selection. Respect pinned dependencies and available toolchains.
2. Run the failing case in its package. For example, `go test -count=1 -run "^TestParse$" -v ./parser`
   bypasses cached test results while retaining the build cache. Confirm the case ran and
   checked the expected result. Watch for skipped cases, missing test files and empty matches.
3. Expand to affected packages and dependents. From a module root, `go test ./...` also builds
   test-only code. Check other workspace or nested modules separately when relevant.
   Use `go vet ./...` for static diagnostics and `go build ./...` for production compilation.
   For a shipped command, build that command and exercise the binary with representative input.
4. Reserve `-race` for relevant paths on supported hosts. Use `-cover` for measured statement
   coverage and `gofmt -l` on changed Go files for formatting. Record which platform and tags
   were exercised. A cross-build still needs a compatible runtime to test target behaviour.
