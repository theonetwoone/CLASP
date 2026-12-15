/**
 * GIT-BASELINE CHECKS — the git-repository baseline source (src/core/context/baseline-source.ts),
 * driven from the owner's request that the benchmark corpus be usable from a git repo (their own
 * or someone else's public one) instead of only a local folder.
 *
 * These checks pin, against REAL temp git repositories and a temp CLASP_HOME:
 *
 *   (a) normalization: repo URLs (https/http/ssh/git/file, scp-like git@host:owner/repo,
 *       owner/repo shorthand) vs option-like, whitespace/control, helper-scheme (ext::), Windows
 *       path and unknown-scheme input; refs; subfolders (spaces/brackets allowed, "..", drive
 *       paths and escape attempts rejected); cache paths under CLASP_HOME/baseline-cache keyed
 *       by slug + sha1(url); invalid sync input is rejected without touching git or the network;
 *   (b) real clone/fetch behaviour: a fresh shallow single-commit clone (no tags, no submodule
 *       contents) matching `git rev-parse HEAD` with meta.json written; a second commit on the
 *       remote updates the cache; a branch ref, a tag ref and switching back to the default
 *       branch; a subfolder with spaces; a missing subfolder error that names the top-level
 *       entries; a commit-SHA ref on a fresh cache (default clone + fetch-by-SHA); stale fallback
 *       when the remote is unreachable (ok + cached:true + warning, only when the cache holds the
 *       requested ref), fetch:false serving the cache with no network, allowStale:false failing;
 *   (c) baselineStatus / resolveBaselineSource: local folder (present/missing/default source),
 *       git not cloned yet, invalid URL/ref/subfolder, cached clone, ref-mismatch honesty (a
 *       cache at another ref is NOT reported as ready), subfolder resolution, sync never /
 *       if-missing (no network) / always (sync + stale fallback + ref switch);
 *   (d) cleanup: CLASP_HOME and the isolated git config are restored and the temp tree removed.
 *
 * Self-contained: only temp dirs under os.tmpdir() and `file://` remotes — no real network, no
 * user paths, no dependency on the owner's global git config. If `git` is unavailable the git
 * arms report one green skip row (with the reason) instead of failing the suite; the
 * normalization and local/not-cloned status arms still run.
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  BASELINE_NOT_CLONED_MESSAGE,
  baselineStatus,
  gitBaselinePaths,
  normalizeGitRef,
  normalizeGitRepoUrl,
  normalizeGitSubdir,
  resolveBaselineSource,
  syncGitBaseline,
  type BaselineSourceConfig,
} from "../core/context/baseline-source";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

// ─────────────────────────────────────────────────────────────────────── fixture tables

/** URL inputs that must normalize to the expected value. */
const URL_POSITIVES: Array<[string, string]> = [
  ["https://github.com/owner/corpus", "https://github.com/owner/corpus"],
  ["https://github.com/owner/corpus.git", "https://github.com/owner/corpus.git"],
  ["https://github.com/owner/corpus/", "https://github.com/owner/corpus/"],
  ["https://git.example.com/corpus.git", "https://git.example.com/corpus.git"],
  ["http://git.example.com/team/corpus.git", "http://git.example.com/team/corpus.git"],
  ["ssh://git@github.com/owner/corpus.git", "ssh://git@github.com/owner/corpus.git"],
  ["ssh://git@github.com:22/owner/corpus.git", "ssh://git@github.com:22/owner/corpus.git"],
  ["git://example.com/owner/corpus.git", "git://example.com/owner/corpus.git"],
  ["file:///C:/corpora/corpus", "file:///C:/corpora/corpus"],
  ["file://server/share/corpus", "file://server/share/corpus"],
  ["git@github.com:owner/corpus.git", "git@github.com:owner/corpus.git"],
  ["git@github.com:owner/corpus", "git@github.com:owner/corpus"],
  ["owner/corpus", "https://github.com/owner/corpus"],
  ["owner/corpus.git", "https://github.com/owner/corpus.git"],
  ["  https://github.com/owner/corpus  ", "https://github.com/owner/corpus"],
  ["https://user:token@github.com/owner/corpus", "https://user:token@github.com/owner/corpus"],
];

/** URL inputs that must be rejected (null). */
const URL_NEGATIVES: unknown[] = [
  "",
  "   ",
  null,
  undefined,
  42,
  {},
  ["https://github.com/owner/corpus"],
  "-https://github.com/owner/corpus",
  "--upload-pack=evil",
  "https://github.com/owner/corpus --upload-pack=evil",
  "https://github.com/owner/corpus\n--upload-pack=evil",
  "https://github.com/own\ter/corpus",
  "ext::sh -c touch% /tmp/pwned",
  "ext::throw",
  "fd::17",
  "ftp://example.com/repo.git",
  "svn://example.com/repo",
  "javascript:alert(1)",
  "file://",
  "file:///",
  "https://",
  "https://github.com",
  "https://github.com/",
  "https://github.com/owner/",
  "https://github.com/owner",
  "https://git.example.com/",
  "owner",
  "owner/corpus/extra",
  "owner/corpus with space",
  "C:\\Users\\example-user\\corpus",
  "C:/Users/example-user/corpus",
  "C:corpus",
  "\\\\server\\share\\corpus",
  "//server/share/corpus",
  "/home/example-user/corpus",
  "~/corpus",
  "email@example.com",
  "git@github.com:",
  "https://github.com/owner/" + "a".repeat(600),
];

/** Ref inputs that must normalize to the expected value. */
const REF_POSITIVES: Array<[unknown, string]> = [
  [undefined, ""],
  [null, ""],
  ["", ""],
  ["   ", ""],
  ["main", "main"],
  ["master", "master"],
  ["release/1.0", "release/1.0"],
  ["v1.2.3", "v1.2.3"],
  ["feature/foo-bar_baz", "feature/foo-bar_baz"],
  ["  main  ", "main"],
  ["0123456789abcdef0123456789abcdef01234567", "0123456789abcdef0123456789abcdef01234567"],
  ["refs/heads/main", "refs/heads/main"],
  ["refs/tags/v1", "refs/tags/v1"],
];

/** Ref inputs that must be rejected (null). */
const REF_NEGATIVES: unknown[] = [
  "-main",
  "--upload-pack=evil",
  "/main",
  "main/",
  "a..b",
  "main@{1}",
  "main~1",
  "main^",
  "main:path",
  "main?",
  "main*",
  "main[0]",
  "main\\x",
  "main x",
  "main\nx",
  "a".repeat(201),
  ".hidden",
  "feature/.hidden",
  "main//x",
  "bad.lock",
  "tag.",
  "main.",
  42,
  {},
];

/** Subfolder inputs that must normalize to the expected value. */
const SUBDIR_POSITIVES: Array<[unknown, string]> = [
  [undefined, ""],
  [null, ""],
  ["", ""],
  ["   ", ""],
  ["corpus", "corpus"],
  ["apps/websites", "apps/websites"],
  ["apps\\websites", "apps/websites"],
  ["./apps/websites", "apps/websites"],
  ["/apps/websites", "apps/websites"],
  ["apps/./websites", "apps/websites"],
  ["apps//websites", "apps/websites"],
  ["apps/websites/", "apps/websites"],
  ["apps and websites/fully made projects", "apps and websites/fully made projects"],
  ["website design examples [DONT BE STYLE BIAST]", "website design examples [DONT BE STYLE BIAST]"],
  [".", ""],
  ["./", ""],
  ["  corpus/design  ", "corpus/design"],
];

/** Subfolder inputs that must be rejected (null). */
const SUBDIR_NEGATIVES: unknown[] = [
  "..",
  "../etc",
  "apps/../etc",
  "apps/..",
  "apps\\..\\etc",
  "C:\\Users\\example-user",
  "C:/Users/example-user",
  "C:",
  "c:relative",
  "\\\\server\\share",
  "//server/share",
  "apps/bad:name",
  "apps/bad*name",
  "apps/bad?name",
  "apps/bad<name",
  "apps/bad>name",
  "apps/bad|name",
  'apps/bad"name',
  "apps/\u0000bad",
  "apps/bad\nname",
  "apps/bad.",
  "apps/bad /x",
  "apps /bad",
  "...",
  "a".repeat(513),
  42,
  {},
];

// ─────────────────────────────────────────────────────────────────────────────── helpers

function writeFile(root: string, relative: string, content: string): void {
  const file = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function fileUrl(target: string): string {
  return `file:///${path.resolve(target).replace(/\\/g, "/")}`;
}

/** Run the test's own git commands (not the module's) through the same isolated env. */
function git(args: string[], cwd?: string): string {
  return execFileSync("git", cwd ? ["-C", cwd, ...args] : args, {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitVersion(): { ok: boolean; version: string; reason: string } {
  try {
    const out = execFileSync("git", ["--version"], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, version: String(out || "").trim(), reason: "" };
  } catch (error) {
    return { ok: false, version: "", reason: error instanceof Error ? error.message : String(error) };
  }
}

// ──────────────────────────────────────────────────────────────────────────────── check

export async function runGitBaselineCheck(checkFn: CheckFn): Promise<void> {
  const failures: string[] = [];
  const check: CheckFn =
    typeof checkFn === "function"
      ? checkFn
      : (name, ok, detail) => {
          if (!ok) failures.push(name);
          console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
        };

  // ══════════════════════════════════════════════════════════ (a) normalization + cache paths

  const badUrlPositives = URL_POSITIVES.filter(([input, expected]) => normalizeGitRepoUrl(input) !== expected);
  check(
    "(a1) repo URLs: https/http/ssh/git/file, scp-like git@host:owner/repo and owner/repo shorthand normalize",
    badUrlPositives.length === 0,
    badUrlPositives.length
      ? JSON.stringify(badUrlPositives.map(([input, expected]) => ({ input, got: normalizeGitRepoUrl(input), expected })))
      : `${URL_POSITIVES.length} positives normalized`,
  );

  const leakedUrlNegatives = URL_NEGATIVES.filter((input) => normalizeGitRepoUrl(input) !== null);
  check(
    "(a2) repo URLs reject option-like, whitespace/control, ext:: helpers, unknown schemes, Windows paths and bare hosts",
    leakedUrlNegatives.length === 0,
    leakedUrlNegatives.length
      ? JSON.stringify(leakedUrlNegatives.map((input) => ({ input: String(input).slice(0, 80), got: normalizeGitRepoUrl(input) })))
      : `${URL_NEGATIVES.length} negatives rejected`,
  );

  const badRefPositives = REF_POSITIVES.filter(([input, expected]) => normalizeGitRef(input) !== expected);
  const leakedRefNegatives = REF_NEGATIVES.filter((input) => normalizeGitRef(input) !== null);
  check(
    "(a3) refs: branches, tags, SHAs and full refs normalize; blank means default branch; option/range/whitespace/length junk is rejected",
    badRefPositives.length === 0 && leakedRefNegatives.length === 0,
    JSON.stringify({
      badPositives: badRefPositives.map(([input, expected]) => ({ input: String(input), got: normalizeGitRef(input), expected })),
      leakedNegatives: leakedRefNegatives.map((input) => ({ input: String(input).slice(0, 60), got: normalizeGitRef(input) })),
    }),
  );

  const badSubdirPositives = SUBDIR_POSITIVES.filter(([input, expected]) => normalizeGitSubdir(input) !== expected);
  const leakedSubdirNegatives = SUBDIR_NEGATIVES.filter((input) => normalizeGitSubdir(input) !== null);
  check(
    "(a4) subfolders: slashes/backslashes/./ leading-slash collapse, spaces+brackets keep, \"..\"/drive/UNC/escape rejected",
    badSubdirPositives.length === 0 && leakedSubdirNegatives.length === 0,
    JSON.stringify({
      badPositives: badSubdirPositives.map(([input, expected]) => ({ input: String(input), got: normalizeGitSubdir(input), expected })),
      leakedNegatives: leakedSubdirNegatives.map((input) => ({ input: String(input).slice(0, 60), got: normalizeGitSubdir(input) })),
    }),
  );

  // Invalid sync input must fail before any git process or cache write happens.
  const invalidSyncUrl = await syncGitBaseline({ url: "ext::sh -c touch% /tmp/pwned" });
  const invalidSyncRef = await syncGitBaseline({ url: "https://github.com/example/corpus", ref: "-oops" });
  const invalidSyncSubdir = await syncGitBaseline({ url: "https://github.com/example/corpus", subdir: "../escape" });
  const invalidSyncEmpty = await syncGitBaseline({ url: "" });
  check(
    "(a5) syncGitBaseline rejects missing/invalid URL, ref and subfolder before any git call (and does not echo the raw URL)",
    invalidSyncUrl.ok === false &&
      /invalid git repository URL/.test(String(invalidSyncUrl.error)) &&
      !String(invalidSyncUrl.error).includes("ext::") &&
      invalidSyncRef.ok === false &&
      /invalid git ref/.test(String(invalidSyncRef.error)) &&
      invalidSyncSubdir.ok === false &&
      /invalid git subfolder/.test(String(invalidSyncSubdir.error)) &&
      invalidSyncEmpty.ok === false &&
      /no git repository URL/.test(String(invalidSyncEmpty.error)),
    JSON.stringify({
      url: invalidSyncUrl.error,
      ref: invalidSyncRef.error,
      subdir: invalidSyncSubdir.error,
      empty: invalidSyncEmpty.error,
    }),
  );

  // ── environment for everything that touches the filesystem / git ───────────────────────────
  const savedHome = process.env.CLASP_HOME;
  const savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  const savedGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  let tempRoot = "";
  let envRestored = false;
  let homeRestored = false;

  const restoreEnv = () => {
    if (savedHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = savedHome;
    if (savedGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal;
    if (savedGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = savedGitConfigNoSystem;
    envRestored = true;
    homeRestored = process.env.CLASP_HOME === savedHome;
  };

  let amendsFailure: string | null = null;
  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-git-baseline-"));
    const home1 = path.join(tempRoot, "home1");
    const home2 = path.join(tempRoot, "home2");
    const home3 = path.join(tempRoot, "home3");
    const home4 = path.join(tempRoot, "home4");
    fs.mkdirSync(home1, { recursive: true });
    fs.mkdirSync(home2, { recursive: true });
    fs.mkdirSync(home3, { recursive: true });
    fs.mkdirSync(home4, { recursive: true });

    // Hermetic git: ignore the owner's global/system config (hooks, signing, default branch,
    // credential helpers). syncGitBaseline() inherits process.env, so this covers its children too.
    const emptyGitConfig = path.join(tempRoot, "gitconfig-empty");
    fs.writeFileSync(emptyGitConfig, "", "utf8");
    process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.CLASP_HOME = home1;

    // ── (a6) cache paths under CLASP_HOME ───────────────────────────────────────────────────
    const urlA = "https://github.com/Owner/My-Corpus.git";
    const pathsA = gitBaselinePaths(urlA);
    const cacheBase = path.join(home1, "baseline-cache");
    check(
      "(a6) cache paths live under CLASP_HOME/baseline-cache as <slug>-<sha1(url) slice 8>/{repo,meta.json}",
      pathsA.cacheDir.startsWith(cacheBase + path.sep) &&
        path.dirname(pathsA.cacheDir) === cacheBase &&
        /^my-corpus-[0-9a-f]{8}$/.test(path.basename(pathsA.cacheDir)) &&
        pathsA.cloneDir === path.join(pathsA.cacheDir, "repo") &&
        pathsA.metaFile === path.join(pathsA.cacheDir, "meta.json"),
      JSON.stringify(pathsA),
    );
    const shorthandPaths = gitBaselinePaths("Owner/My-Corpus");
    const fullPaths = gitBaselinePaths("  https://github.com/Owner/My-Corpus  ");
    const otherPaths = gitBaselinePaths("https://github.com/Owner/Other-Corpus");
    const longNamePaths = gitBaselinePaths(`https://github.com/owner/${"a".repeat(50)}`);
    const emptyPaths = gitBaselinePaths("");
    check(
      "(a7) shorthand/whitespace variants share one cache; other repos differ; long names cap at 32 chars; empty falls back to \"repo\"",
      shorthandPaths.cacheDir === fullPaths.cacheDir &&
        shorthandPaths.cacheDir !== otherPaths.cacheDir &&
        /^a{32}-[0-9a-f]{8}$/.test(path.basename(longNamePaths.cacheDir)) &&
        /^repo-[0-9a-f]{8}$/.test(path.basename(emptyPaths.cacheDir)),
      JSON.stringify({
        shorthand: path.basename(shorthandPaths.cacheDir),
        full: path.basename(fullPaths.cacheDir),
        other: path.basename(otherPaths.cacheDir),
        long: path.basename(longNamePaths.cacheDir),
        empty: path.basename(emptyPaths.cacheDir),
      }),
    );

    // ── (c) arms that need no git executable: local source + not-cloned/invalid git config ───
    const localDir = path.join(tempRoot, "local-corpus");
    fs.mkdirSync(path.join(localDir, "design"), { recursive: true });
    fs.writeFileSync(path.join(localDir, "design", "example.html"), "<!doctype html><title>local</title>\n", "utf8");

    const localCfg: BaselineSourceConfig = { baselineSource: "local", baselineDir: localDir };
    const localStatus = baselineStatus(localCfg);
    const localResolved = await resolveBaselineSource(localCfg);
    check(
      "(c1) local source: status reports the folder, exists and resolved localDir; resolve returns the folder",
      localStatus.ok === true &&
        localStatus.source === "local" &&
        localStatus.exists === true &&
        localStatus.baselineDir === localDir &&
        localStatus.localDir === path.resolve(localDir) &&
        localStatus.git === null &&
        localResolved.ok === true &&
        localResolved.source === "local" &&
        localResolved.path === path.resolve(localDir),
      JSON.stringify({ status: localStatus, resolved: localResolved }),
    );

    const missingLocal = path.join(tempRoot, "no-such-corpus");
    const missingCfg: BaselineSourceConfig = { baselineSource: "local", baselineDir: missingLocal };
    const missingStatus = baselineStatus(missingCfg);
    const missingResolved = await resolveBaselineSource(missingCfg);
    const undeclaredStatus = baselineStatus({ baselineDir: localDir });
    check(
      "(c2) local source missing folder: status exists=false, resolve fails cleanly; an unset source defaults to local",
      missingStatus.ok === true &&
        missingStatus.exists === false &&
        missingStatus.localDir === null &&
        missingStatus.baselineDir === missingLocal &&
        missingResolved.ok === false &&
        missingResolved.path === "" &&
        /not found/i.test(String(missingResolved.error)) &&
        undeclaredStatus.source === "local" &&
        undeclaredStatus.exists === true,
      JSON.stringify({ missingStatus, missingResolved, undeclared: undeclaredStatus.source }),
    );

    // Not-cloned / invalid git config arms use home3 so they never see the cache built below.
    process.env.CLASP_HOME = home3;
    const notClonedUrl = "https://github.com/example/not-cloned-corpus";
    const notClonedCfg: BaselineSourceConfig = {
      baselineSource: "git",
      baselineGitUrl: notClonedUrl,
      baselineGitRef: "main",
      baselineGitSubdir: "apps",
    };
    const notClonedStatus = baselineStatus(notClonedCfg);
    const notClonedResolved = await resolveBaselineSource(notClonedCfg, { sync: "never" });
    const notClonedPaths = gitBaselinePaths(notClonedUrl);
    check(
      "(c3) git not cloned: status is ok with exists=false + the SYNC REPO error + normalized url/ref/subdir; never-sync resolve fails without network",
      notClonedStatus.ok === true &&
        notClonedStatus.source === "git" &&
        notClonedStatus.exists === false &&
        notClonedStatus.baselineDir === null &&
        notClonedStatus.localDir === null &&
        notClonedStatus.error === BASELINE_NOT_CLONED_MESSAGE &&
        /^repository not cloned yet — press SYNC REPO$/.test(String(notClonedStatus.error)) &&
        notClonedStatus.git !== null &&
        notClonedStatus.git.url === notClonedUrl &&
        notClonedStatus.git.ref === "main" &&
        notClonedStatus.git.subdir === "apps" &&
        notClonedStatus.git.cloneDir === notClonedPaths.cloneDir &&
        notClonedStatus.git.cloneDir.startsWith(path.join(home3, "baseline-cache") + path.sep) &&
        notClonedStatus.git.path === null &&
        notClonedStatus.git.commit === "" &&
        notClonedStatus.git.cached === false &&
        notClonedResolved.ok === false &&
        notClonedResolved.path === "" &&
        /not cloned yet/i.test(String(notClonedResolved.error)),
      JSON.stringify({ status: notClonedStatus, resolved: notClonedResolved }),
    );

    const invalidUrlStatus = baselineStatus({ baselineSource: "git", baselineGitUrl: "ext::sh -c evil" });
    const noUrlStatus = baselineStatus({ baselineSource: "git" });
    const invalidUrlResolved = await resolveBaselineSource({ baselineSource: "git", baselineGitUrl: "ext::sh -c evil" });
    const invalidRefStatus = baselineStatus({
      baselineSource: "git",
      baselineGitUrl: notClonedUrl,
      baselineGitRef: "-main",
    });
    const invalidSubdirStatus = baselineStatus({
      baselineSource: "git",
      baselineGitUrl: notClonedUrl,
      baselineGitSubdir: "../escape",
    });
    check(
      "(c4) invalid git config: bad/missing URL, option-like ref and escaping subfolder are ok=false with errors (raw URL not echoed)",
      invalidUrlStatus.ok === false &&
        invalidUrlStatus.source === "git" &&
        /invalid git repository URL/.test(String(invalidUrlStatus.error)) &&
        !String(invalidUrlStatus.error).includes("ext::") &&
        noUrlStatus.ok === false &&
        /no git repository URL/.test(String(noUrlStatus.error)) &&
        invalidUrlResolved.ok === false &&
        invalidUrlResolved.path === "" &&
        invalidRefStatus.ok === false &&
        /invalid git ref/.test(String(invalidRefStatus.error)) &&
        /-main/.test(String(invalidRefStatus.error)) &&
        invalidSubdirStatus.ok === false &&
        /invalid git subfolder/.test(String(invalidSubdirStatus.error)),
      JSON.stringify({
        badUrl: invalidUrlStatus.error,
        noUrl: noUrlStatus.error,
        badRef: invalidRefStatus.error,
        badSubdir: invalidSubdirStatus.error,
      }),
    );

    const gitInfo = gitVersion();
    const tempHasSpace = /\s/.test(tempRoot);
    if (gitInfo.ok && !tempHasSpace) {
      const missingRemoteUrl = fileUrl(path.join(tempRoot, "does-not-exist"));
      const unclonableCfg: BaselineSourceConfig = { baselineSource: "git", baselineGitUrl: missingRemoteUrl };
      const unclonableResolved = await resolveBaselineSource(unclonableCfg, { sync: "if-missing" });
      check(
        "(c5) if-missing on an unreachable local remote fails cleanly (no partial clone left behind)",
        unclonableResolved.ok === false &&
          unclonableResolved.path === "" &&
          /clone failed|failed|unable|does not exist|could not/i.test(String(unclonableResolved.error)) &&
          !fs.existsSync(gitBaselinePaths(missingRemoteUrl).cloneDir) &&
          unclonableResolved.git != null &&
          unclonableResolved.git.path === null,
        JSON.stringify({ error: unclonableResolved.error, git: unclonableResolved.git }),
      );
    }

    // ── (b) real git integration ────────────────────────────────────────────────────────────
    if (!gitInfo.ok || tempHasSpace) {
      const reason = !gitInfo.ok
        ? `git is not installed or not on PATH (${gitInfo.reason.slice(0, 160)})`
        : `temp directory contains whitespace, which repository URLs reject (${tempRoot})`;
      check(
        "(b0) git integration arms skipped — no git executable or unsuitable temp path",
        true,
        `skipped: ${reason}`,
      );
    } else {
      process.env.CLASP_HOME = home1;
      const origin = path.join(tempRoot, "origin");

      // A tiny submodule source repo, referenced as a gitlink in the corpus repo. The baseline
      // clone must NOT fetch it (no --recurse-submodules, no submodule update).
      const subOrigin = path.join(tempRoot, "sub-origin");
      git(["init", "-q", "-b", "main", subOrigin]);
      git(["config", "user.name", "CLASP Check"], subOrigin);
      git(["config", "user.email", "check@example.invalid"], subOrigin);
      git(["config", "commit.gpgsign", "false"], subOrigin);
      writeFile(subOrigin, "sub.txt", "submodule content — must never be fetched\n");
      git(["add", "-A"], subOrigin);
      git(["commit", "-q", "-m", "submodule source"], subOrigin);
      const subSha = git(["rev-parse", "HEAD"], subOrigin);

      git(["init", "-q", "-b", "main", origin]);
      git(["config", "user.name", "CLASP Check"], origin);
      git(["config", "user.email", "check@example.invalid"], origin);
      git(["config", "commit.gpgsign", "false"], origin);
      git(["config", "core.autocrlf", "false"], origin);

      writeFile(origin, "README.md", "# Corpus A — main v1\n\nSynthetic fixture for the git baseline checks.\n");
      writeFile(origin, "corpus/design/a.html", "<!doctype html><title>A v1</title>\n");
      writeFile(origin, "corpus/design/b.html", "<!doctype html><title>B v1</title>\n");
      writeFile(origin, "apps and websites/fully made projects/README.md", "# Fully made projects\n");
      writeFile(origin, "other/notes.txt", "not part of the corpus subfolder\n");
      writeFile(
        origin,
        ".gitmodules",
        `[submodule "vendor-sub"]\n\tpath = vendor-sub\n\turl = ${fileUrl(subOrigin)}\n`,
      );
      git(["update-index", "--add", "--cacheinfo", `160000,${subSha},vendor-sub`], origin);
      git(["add", "-A"], origin);
      git(["commit", "-q", "-m", "corpus v1"], origin);
      const c1 = git(["rev-parse", "HEAD"], origin);
      git(["tag", "v1"], origin);

      // A side branch at the v1 tree with different content.
      git(["checkout", "-q", "-b", "corpus-v2"], origin);
      writeFile(origin, "README.md", "# Corpus A — branch v2\n");
      writeFile(origin, "corpus/design/a.html", "<!doctype html><title>A v2</title>\n");
      git(["commit", "-q", "-am", "corpus v2"], origin);
      const c2 = git(["rev-parse", "HEAD"], origin);

      // Back on main: v3.
      git(["checkout", "-q", "main"], origin);
      writeFile(origin, "README.md", "# Corpus A — main v3\n");
      writeFile(origin, "corpus/design/a.html", "<!doctype html><title>A v3</title>\n");
      git(["commit", "-q", "-am", "corpus v3"], origin);
      const c3 = git(["rev-parse", "HEAD"], origin);

      const originUrl = fileUrl(origin);
      const paths = gitBaselinePaths(originUrl);
      const cloneDir = paths.cloneDir;
      const subdir = "apps and websites/fully made projects";
      const subdirPath = path.join(cloneDir, "apps and websites", "fully made projects");
      const readClone = (relative: string): string => {
        try {
          return fs.readFileSync(path.join(cloneDir, ...relative.split("/")), "utf8");
        } catch {
          return "";
        }
      };

      // (b1) fresh clone
      const sync1 = await syncGitBaseline({ url: originUrl });
      const meta1 = readJson(paths.metaFile);
      check(
        "(b1) fresh sync shallow-clones the default branch into the cache, returns the commit/path and writes meta.json",
        sync1.ok === true &&
          sync1.cached === false &&
          sync1.commit === c3 &&
          sync1.cloneDir === cloneDir &&
          sync1.path === cloneDir &&
          fs.existsSync(path.join(cloneDir, ".git")) &&
          fs.existsSync(paths.metaFile) &&
          meta1 !== null &&
          meta1.url === originUrl &&
          meta1.ref === "" &&
          meta1.subdir === "" &&
          meta1.commit === c3 &&
          meta1.path === cloneDir &&
          typeof meta1.fetchedAt === "string" &&
          !Number.isNaN(Date.parse(String(meta1.fetchedAt))) &&
          new Date(String(meta1.fetchedAt)).toISOString() === meta1.fetchedAt,
        JSON.stringify({ sync: sync1, meta: meta1 }),
      );

      const cloneHead = git(["rev-parse", "HEAD"], cloneDir);
      const cloneIsShallow = git(["rev-parse", "--is-shallow-repository"], cloneDir);
      const cloneCommitCount = git(["rev-list", "--count", "HEAD"], cloneDir);
      check(
        "(b2) the clone matches `git rev-parse HEAD` and is a single-commit shallow clone",
        cloneHead === c3 &&
          cloneHead === sync1.commit &&
          cloneIsShallow === "true" &&
          cloneCommitCount === "1" &&
          readClone("README.md").includes("main v3") &&
          readClone("corpus/design/a.html").includes("A v3"),
        JSON.stringify({ cloneHead, c3, cloneIsShallow, cloneCommitCount }),
      );

      const subDirInClone = path.join(cloneDir, "vendor-sub");
      check(
        "(b3) submodules are never fetched: .gitmodules is present but the submodule has no .git and no contents",
        fs.existsSync(path.join(cloneDir, ".gitmodules")) &&
          !fs.existsSync(path.join(subDirInClone, ".git")) &&
          !fs.existsSync(path.join(subDirInClone, "sub.txt")),
        JSON.stringify({
          gitmodules: fs.existsSync(path.join(cloneDir, ".gitmodules")),
          subGit: fs.existsSync(path.join(subDirInClone, ".git")),
          subTxt: fs.existsSync(path.join(subDirInClone, "sub.txt")),
        }),
      );

      // (b4) second commit on the remote → sync updates the cache
      writeFile(origin, "README.md", "# Corpus A — main v4\n");
      writeFile(origin, "corpus/design/a.html", "<!doctype html><title>A v4</title>\n");
      writeFile(origin, "corpus/design/c.html", "<!doctype html><title>C v4</title>\n");
      git(["add", "-A"], origin);
      git(["commit", "-q", "-m", "corpus v4"], origin);
      const c4 = git(["rev-parse", "HEAD"], origin);
      const sync2 = await syncGitBaseline({ url: originUrl });
      const meta2 = readJson(paths.metaFile);
      check(
        "(b4) a new remote commit is fetched: sync returns the new commit, checks it out and updates meta.json",
        sync2.ok === true &&
          sync2.cached === false &&
          sync2.commit === c4 &&
          sync2.commit !== c3 &&
          sync2.path === cloneDir &&
          meta2?.commit === c4 &&
          git(["rev-parse", "HEAD"], cloneDir) === c4 &&
          git(["rev-list", "--count", "HEAD"], cloneDir) === "1" &&
          readClone("README.md").includes("main v4") &&
          readClone("corpus/design/c.html").includes("C v4"),
        JSON.stringify({ sync: sync2, head: git(["rev-parse", "HEAD"], cloneDir), meta: meta2 }),
      );

      // (b5) branch ref
      const syncBranch = await syncGitBaseline({ url: originUrl, ref: "corpus-v2" });
      const metaBranch = readJson(paths.metaFile);
      check(
        "(b5) a branch ref checks out that branch's commit and records the ref in meta.json",
        syncBranch.ok === true &&
          syncBranch.cached === false &&
          syncBranch.commit === c2 &&
          syncBranch.path === cloneDir &&
          metaBranch?.ref === "corpus-v2" &&
          metaBranch?.commit === c2 &&
          git(["rev-parse", "HEAD"], cloneDir) === c2 &&
          readClone("README.md").includes("branch v2"),
        JSON.stringify({ sync: syncBranch, meta: metaBranch }),
      );

      // (b6) switching back to the default branch
      const syncBack = await syncGitBaseline({ url: originUrl, ref: "" });
      const metaBack = readJson(paths.metaFile);
      check(
        "(b6) switching ref (branch → default) fetches the remote HEAD and updates the cache + meta",
        syncBack.ok === true &&
          syncBack.cached === false &&
          syncBack.commit === c4 &&
          metaBack?.ref === "" &&
          metaBack?.commit === c4 &&
          git(["rev-parse", "HEAD"], cloneDir) === c4 &&
          readClone("README.md").includes("main v4"),
        JSON.stringify({ sync: syncBack, meta: metaBack }),
      );

      // (b7) tag ref
      const syncTag = await syncGitBaseline({ url: originUrl, ref: "v1" });
      const metaTag = readJson(paths.metaFile);
      check(
        "(b7) a tag ref checks out the tagged commit",
        syncTag.ok === true &&
          syncTag.cached === false &&
          syncTag.commit === c1 &&
          metaTag?.ref === "v1" &&
          metaTag?.commit === c1 &&
          git(["rev-parse", "HEAD"], cloneDir) === c1 &&
          readClone("README.md").includes("main v1"),
        JSON.stringify({ sync: syncTag, meta: metaTag }),
      );

      // (b8) subfolder with spaces → effective path is cloneDir/subdir
      const syncSub = await syncGitBaseline({ url: originUrl, ref: "", subdir });
      const metaSub = readJson(paths.metaFile);
      check(
        "(b8) a subfolder with spaces resolves inside the clone; path and meta point at the subfolder",
        syncSub.ok === true &&
          syncSub.path === subdirPath &&
          syncSub.commit === c4 &&
          metaSub?.subdir === subdir &&
          metaSub?.path === subdirPath &&
          metaSub?.commit === c4 &&
          fs.existsSync(path.join(subdirPath, "README.md")) &&
          fs.readFileSync(path.join(subdirPath, "README.md"), "utf8").includes("Fully made projects") &&
          !fs.existsSync(path.join(subdirPath, "other")),
        JSON.stringify({ sync: syncSub, meta: metaSub, subdirPath }),
      );

      // (b9) missing subfolder → error names the top-level entries, clone stays cached
      const syncMissingSub = await syncGitBaseline({ url: originUrl, ref: "", subdir: "no/such/folder" });
      check(
        "(b9) a missing subfolder fails with an error naming the clone's top-level entries (clone kept)",
        syncMissingSub.ok === false &&
          /no\/such\/folder/.test(String(syncMissingSub.error)) &&
          /top level/i.test(String(syncMissingSub.error)) &&
          String(syncMissingSub.error).includes("README.md") &&
          String(syncMissingSub.error).includes("corpus/") &&
          String(syncMissingSub.error).includes("apps and websites/") &&
          fs.existsSync(path.join(cloneDir, ".git")) &&
          readJson(paths.metaFile)?.subdir === subdir,
        JSON.stringify({ error: syncMissingSub.error, meta: readJson(paths.metaFile) }),
      );

      // (b9b) failed ref+subfolder change must not destroy the previously working cache
      const syncBadRefSubdir = await syncGitBaseline({ url: originUrl, ref: "v1", subdir: "no/such/folder" });
      const metaAfterBadRef = readJson(paths.metaFile);
      const statusAfterBadRef = baselineStatus({
        baselineSource: "git",
        baselineGitUrl: originUrl,
        baselineGitSubdir: subdir,
      });
      check(
        "(b9b) a failed ref+subfolder change rolls the cache back to the last good commit and leaves meta + the old baseline usable",
        syncBadRefSubdir.ok === false &&
          /no\/such\/folder/.test(String(syncBadRefSubdir.error)) &&
          /top level/i.test(String(syncBadRefSubdir.error)) &&
          /kept the previously cached commit/.test(String(syncBadRefSubdir.error)) &&
          git(["rev-parse", "HEAD"], cloneDir) === c4 &&
          metaAfterBadRef?.ref === "" &&
          metaAfterBadRef?.subdir === subdir &&
          metaAfterBadRef?.commit === c4 &&
          statusAfterBadRef.ok === true &&
          statusAfterBadRef.exists === true &&
          statusAfterBadRef.baselineDir === subdirPath &&
          statusAfterBadRef.git?.commit === c4,
        JSON.stringify({
          error: syncBadRefSubdir.error,
          head: git(["rev-parse", "HEAD"], cloneDir),
          meta: metaAfterBadRef,
          status: statusAfterBadRef,
        }),
      );

      // ── origin goes away: stale fallback / fetch:false / allowStale:false ────────────────
      const movedOrigin = path.join(tempRoot, "origin-moved");
      fs.renameSync(origin, movedOrigin);

      // (b10) stale fallback: remote unreachable, cache holds the requested ref → ok + warning
      const syncStale = await syncGitBaseline({ url: originUrl, ref: "", subdir });
      check(
        "(b10) unreachable remote + cache at the requested ref → ok:true, cached:true, warning, last good commit",
        syncStale.ok === true &&
          syncStale.cached === true &&
          syncStale.warning !== undefined &&
          /cached clone/i.test(String(syncStale.warning)) &&
          /fetch failed/i.test(String(syncStale.warning)) &&
          syncStale.commit === c4 &&
          syncStale.path === subdirPath &&
          syncStale.fetchedAt === metaSub?.fetchedAt &&
          git(["rev-parse", "HEAD"], cloneDir) === c4,
        JSON.stringify({ sync: syncStale, meta: metaSub }),
      );

      // (b11) allowStale:false → the fetch error is returned instead of the cache
      const syncNoStale = await syncGitBaseline({ url: originUrl, ref: "", allowStale: false });
      check(
        "(b11) allowStale:false fails with the git error when the remote is unreachable",
        syncNoStale.ok === false &&
          /git fetch failed/.test(String(syncNoStale.error)) &&
          syncNoStale.cached !== true &&
          fs.existsSync(path.join(cloneDir, ".git")) &&
          readClone("README.md").includes("main v4"),
        JSON.stringify({ sync: syncNoStale }),
      );

      // (b12) stale fallback must NOT serve a cache that is at a different ref
      const syncStaleMismatch = await syncGitBaseline({ url: originUrl, ref: "corpus-v2" });
      check(
        "(b12) a cache checked out for another ref is never silently served as stale: error names what the cache holds",
        syncStaleMismatch.ok === false &&
          /git fetch failed for ref "corpus-v2"/.test(String(syncStaleMismatch.error)) &&
          /cached clone is at the default branch/.test(String(syncStaleMismatch.error)) &&
          /not ref "corpus-v2"/.test(String(syncStaleMismatch.error)) &&
          git(["rev-parse", "HEAD"], cloneDir) === c4,
        JSON.stringify({ sync: syncStaleMismatch }),
      );

      // (b13) fetch:false → cache served as-is, no network (remote is still unreachable here)
      const syncNoFetch = await syncGitBaseline({ url: originUrl, fetch: false, ref: "", subdir });
      const syncNoFetchMismatch = await syncGitBaseline({ url: originUrl, fetch: false, ref: "corpus-v2" });
      check(
        "(b13) fetch:false serves the cache without network; a different-ref cache is served as-is with a warning",
        syncNoFetch.ok === true &&
          syncNoFetch.cached === true &&
          syncNoFetch.commit === c4 &&
          syncNoFetch.path === subdirPath &&
          syncNoFetch.warning === undefined &&
          syncNoFetchMismatch.ok === true &&
          syncNoFetchMismatch.cached === true &&
          syncNoFetchMismatch.commit === c4 &&
          /fetch disabled/i.test(String(syncNoFetchMismatch.warning)),
        JSON.stringify({ noFetch: syncNoFetch, mismatch: syncNoFetchMismatch }),
      );

      // (b14) fetch:false with no cache at all → not cloned
      process.env.CLASP_HOME = home2;
      const noFetchFresh = await syncGitBaseline({ url: originUrl, fetch: false });
      process.env.CLASP_HOME = home1;
      check(
        "(b14) fetch:false on an empty cache fails with the not-cloned message and creates nothing",
        noFetchFresh.ok === false &&
          /not cloned yet/i.test(String(noFetchFresh.error)) &&
          !fs.existsSync(path.join(home2, "baseline-cache")),
        JSON.stringify({ sync: noFetchFresh }),
      );

      // (c6) cached status/resolve while the origin is still unreachable (no network needed)
      const cachedCfg: BaselineSourceConfig = {
        baselineSource: "git",
        baselineGitUrl: originUrl,
        baselineGitRef: "",
        baselineGitSubdir: subdir,
      };
      const cachedStatus = baselineStatus(cachedCfg);
      const cachedRootStatus = baselineStatus({ baselineSource: "git", baselineGitUrl: originUrl });
      const refMismatchStatus = baselineStatus({
        baselineSource: "git",
        baselineGitUrl: originUrl,
        baselineGitRef: "corpus-v2",
      });
      const missingSubStatus = baselineStatus({
        baselineSource: "git",
        baselineGitUrl: originUrl,
        baselineGitSubdir: "no/such/folder",
      });
      check(
        "(c6) cached status reports the clone/subfolder as ready with commit + fetchedAt; ref or subfolder mismatches are reported, not hidden",
        cachedStatus.ok === true &&
          cachedStatus.source === "git" &&
          cachedStatus.exists === true &&
          cachedStatus.baselineDir === subdirPath &&
          cachedStatus.localDir === null &&
          cachedStatus.git !== null &&
          cachedStatus.git.cached === true &&
          cachedStatus.git.commit === c4 &&
          cachedStatus.git.path === subdirPath &&
          cachedStatus.git.url === originUrl &&
          cachedStatus.git.ref === "" &&
          cachedStatus.git.subdir === subdir &&
          cachedStatus.git.fetchedAt === metaSub?.fetchedAt &&
          cachedRootStatus.exists === true &&
          cachedRootStatus.baselineDir === cloneDir &&
          cachedRootStatus.git?.path === cloneDir &&
          refMismatchStatus.ok === true &&
          refMismatchStatus.exists === false &&
          refMismatchStatus.baselineDir === null &&
          refMismatchStatus.git?.path === null &&
          refMismatchStatus.git?.cached === false &&
          refMismatchStatus.git?.ref === "corpus-v2" &&
          /cached clone is at the default branch/.test(String(refMismatchStatus.error)) &&
          /switch to ref "corpus-v2"/.test(String(refMismatchStatus.error)) &&
          missingSubStatus.ok === true &&
          missingSubStatus.exists === false &&
          /no subfolder "no\/such\/folder"/.test(String(missingSubStatus.error)) &&
          /top level/i.test(String(missingSubStatus.error)) &&
          String(missingSubStatus.error).includes("README.md"),
        JSON.stringify({ cachedStatus, refMismatchStatus, missingSubStatus }),
      );

      // (c7) resolve: never / if-missing (cache, no network) / always (stale fallback)
      const neverResolved = await resolveBaselineSource(cachedCfg, { sync: "never" });
      const neverMismatchResolved = await resolveBaselineSource(
        { baselineSource: "git", baselineGitUrl: originUrl, baselineGitRef: "corpus-v2" },
        { sync: "never" },
      );
      const ifMissingResolved = await resolveBaselineSource(cachedCfg, { sync: "if-missing" });
      const alwaysStaleResolved = await resolveBaselineSource(cachedCfg, { sync: "always" });
      check(
        "(c7) resolve: never serves the cache or fails; if-missing uses the cache with no network; always syncs and falls back stale with a warning",
        neverResolved.ok === true &&
          neverResolved.source === "git" &&
          neverResolved.path === subdirPath &&
          neverResolved.commit === c4 &&
          neverResolved.git?.cached === true &&
          neverMismatchResolved.ok === false &&
          neverMismatchResolved.path === "" &&
          /cached clone is at the default branch/.test(String(neverMismatchResolved.error)) &&
          ifMissingResolved.ok === true &&
          ifMissingResolved.path === subdirPath &&
          ifMissingResolved.commit === c4 &&
          ifMissingResolved.git?.cached === true &&
          ifMissingResolved.warning === undefined &&
          alwaysStaleResolved.ok === true &&
          alwaysStaleResolved.path === subdirPath &&
          alwaysStaleResolved.commit === c4 &&
          /cached clone/i.test(String(alwaysStaleResolved.warning)) &&
          alwaysStaleResolved.git?.cached === true &&
          alwaysStaleResolved.git?.warning !== undefined,
        JSON.stringify({ neverResolved, neverMismatchResolved, ifMissingResolved, alwaysStaleResolved }),
      );

      // Origin is back.
      fs.renameSync(movedOrigin, origin);

      // ── (b15) commit-SHA ref on a fresh cache → clone default + fetch the SHA ────────────
      process.env.CLASP_HOME = home2;
      const shaUrl = originUrl;
      const shaPaths = gitBaselinePaths(shaUrl);
      const syncSha = await syncGitBaseline({ url: shaUrl, ref: c2 });
      const metaSha = readJson(shaPaths.metaFile);
      const shaClone = shaPaths.cloneDir;
      check(
        "(b15) a commit-SHA ref on a fresh cache clones the default branch then fetches+checks out that exact commit",
        syncSha.ok === true &&
          syncSha.cached === false &&
          syncSha.commit === c2 &&
          syncSha.path === shaClone &&
          metaSha?.ref === c2 &&
          metaSha?.commit === c2 &&
          git(["rev-parse", "HEAD"], shaClone) === c2 &&
          fs.readFileSync(path.join(shaClone, "README.md"), "utf8").includes("branch v2"),
        JSON.stringify({ sync: syncSha, meta: metaSha }),
      );
      // ── (b15b) fresh clone with a missing subfolder → error + honest recorded state ───────
      process.env.CLASP_HOME = home3;
      const freshBadPaths = gitBaselinePaths(originUrl);
      const freshBad = await syncGitBaseline({ url: originUrl, subdir: "missing/on/fresh" });
      const freshBadMeta = readJson(freshBadPaths.metaFile);
      const freshBadStatus = baselineStatus({
        baselineSource: "git",
        baselineGitUrl: originUrl,
        baselineGitSubdir: "missing/on/fresh",
      });
      check(
        "(b15b) a fresh clone with a missing subfolder errors with the top-level entries and status explains the missing subfolder (not a missing clone)",
        freshBad.ok === false &&
          /missing\/on\/fresh/.test(String(freshBad.error)) &&
          /top level/i.test(String(freshBad.error)) &&
          String(freshBad.error).includes("README.md") &&
          fs.existsSync(path.join(freshBadPaths.cloneDir, ".git")) &&
          freshBadMeta?.url === originUrl &&
          freshBadMeta?.ref === "" &&
          freshBadMeta?.subdir === "missing/on/fresh" &&
          freshBadMeta?.commit === c4 &&
          freshBadMeta?.path === "" &&
          freshBadStatus.ok === true &&
          freshBadStatus.exists === false &&
          /no subfolder "missing\/on\/fresh"/.test(String(freshBadStatus.error)) &&
          /top level/i.test(String(freshBadStatus.error)),
        JSON.stringify({ error: freshBad.error, meta: freshBadMeta, status: freshBadStatus }),
      );
      // ── (b16) two concurrent first-use syncs for the same URL are serialized per cache ────
      process.env.CLASP_HOME = home4;
      const racePaths = gitBaselinePaths(originUrl);
      const [raceA, raceB] = await Promise.all([
        syncGitBaseline({ url: originUrl, subdir: "corpus/design" }),
        syncGitBaseline({ url: originUrl, ref: "corpus-v2" }),
      ]);
      const raceMeta = readJson(racePaths.metaFile);
      check(
        "(b16) two concurrent syncs for one cache are serialized: both succeed, the second ref wins and the clone/meta stay consistent",
        raceA.ok === true &&
          raceB.ok === true &&
          raceA.commit === c4 &&
          raceB.commit === c2 &&
          raceA.path === path.join(racePaths.cloneDir, "corpus", "design") &&
          raceB.path === racePaths.cloneDir &&
          raceMeta?.ref === "corpus-v2" &&
          raceMeta?.commit === c2 &&
          git(["rev-parse", "HEAD"], racePaths.cloneDir) === c2 &&
          fs.existsSync(path.join(racePaths.cloneDir, "corpus", "design", "a.html")),
        JSON.stringify({ raceA, raceB, meta: raceMeta }),
      );
      process.env.CLASP_HOME = home1;

      // Always-sync a different ref, then prove status follows the cache's ref.
      const tagResolved = await resolveBaselineSource(
        { baselineSource: "git", baselineGitUrl: originUrl, baselineGitRef: "v1" },
        { sync: "always" },
      );
      const tagStatus = baselineStatus({ baselineSource: "git", baselineGitUrl: originUrl, baselineGitRef: "v1" });
      const switchedStatus = baselineStatus({ baselineSource: "git", baselineGitUrl: originUrl });
      check(
        "(c8) always-sync then follows a changed ref (v1); status tracks the cache's ref and reports a mismatch for the old one",
        tagResolved.ok === true &&
          tagResolved.path === cloneDir &&
          tagResolved.commit === c1 &&
          tagResolved.warning === undefined &&
          tagResolved.git?.cached === false &&
          tagStatus.ok === true &&
          tagStatus.exists === true &&
          tagStatus.baselineDir === cloneDir &&
          tagStatus.git?.commit === c1 &&
          tagStatus.git?.ref === "v1" &&
          readJson(paths.metaFile)?.ref === "v1" &&
          readJson(paths.metaFile)?.commit === c1 &&
          switchedStatus.ok === true &&
          switchedStatus.exists === false &&
          /cached clone is at ref "v1"/.test(String(switchedStatus.error)) &&
          /switch to the default branch/.test(String(switchedStatus.error)),
        JSON.stringify({ tagResolved, tagStatus, switchedStatus, meta: readJson(paths.metaFile) }),
      );
    }
  } catch (error) {
    amendsFailure = error instanceof Error ? error.stack || error.message : String(error);
  } finally {
    try {
      restoreEnv();
    } catch {
      // fall through to the cleanup assertion below
    }
    if (tempRoot) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // reported by the cleanup check
      }
    }
  }

  check(
    "(d1) CLASP_HOME / git-config env are restored and the temp workspace is removed after the checks",
    amendsFailure === null && envRestored && homeRestored && !!tempRoot && !fs.existsSync(tempRoot),
    JSON.stringify({ amendsFailure: amendsFailure ? amendsFailure.split("\n").slice(0, 2).join(" | ") : null, envRestored, homeRestored, tempRootExists: tempRoot ? fs.existsSync(tempRoot) : null }),
  );
  if (amendsFailure) {
    throw new Error(`git-baseline checks threw: ${amendsFailure.split("\n")[0]}`);
  }

  if (typeof checkFn !== "function" && failures.length) {
    throw new Error(`${failures.length} git-baseline check(s) failed: ${failures.join("; ")}`);
  }
}

/** Direct run (`node dist/scripts/checks-git-baseline.js`) — the same checks, exit 1 on failure. */
if (require.main === module) {
  runGitBaselineCheck((name, ok, detail) => {
    console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
    if (!ok) process.exitCode = 1;
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
