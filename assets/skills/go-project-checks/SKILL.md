# SKILL: go-project-checks
description: go build → vet → test chain

## Order
1. `go build ./...` — compiles every package: the cheapest decisive step.
2. `go vet ./...` — the toolchain's own static checks.
3. `go test ./...` — compiles and runs the tests.
4. `gofmt -l .` last: formatting is style-only.

## A pass proves
1: every package compiles. 2: vet found nothing. 3: the tests that exist pass.

## A pass does NOT prove
A library module produces no binary, so step 1 proves compilation only. `go vet` does not run code and
never replaces tests. `go test` compiles MORE than `go build ./...` does (test files, test-only
dependencies), so a package whose tests do not compile can still pass step 1. Coverage is reported
only by `go test -cover`; without it a pass says nothing about what actually ran.

## Failures that happen
- Skipping step 3 hides test-only compile errors that step 1 cannot see.
- Cached results: `go test` prints `(cached)` and reruns nothing — `go clean -testcache` for a real run.
- CGO / cross-compile: the build succeeds for the host toolchain only; GOOS and GOARCH change the answer.
