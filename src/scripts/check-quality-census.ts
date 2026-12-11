/**
 * check-quality-census — can these assertions actually fail?
 *
 * Round 45 ask (owner's words): "make sure that if we ever use the smoke tests
 * that they actually are testing our harness and not just bs code".
 *
 * Round 44 already counted how *harness-level* the suite is by style (real
 * `runAgent` runs vs deterministic fixtures vs protocol lanes). That census took
 * every `check("…"` / `assert…(` call site at face value. This census asks the
 * next question about the same sites: if the harness broke, would THIS site go
 * red — or can it only ever report PASS?
 *
 * It parses every `src/scripts/*.ts` source with the TypeScript compiler API (no
 * regex guessing about argument shapes) and classifies every assertion site into
 * five buckets. The heuristics are printed with the report so the numbers are
 * auditable, and each offender carries `file:line`, the condition, and the
 * offending source line.
 *
 * Buckets
 *   1 VACUOUS      the site provably cannot fail (no condition, constant-true
 *                  condition, dead branch, or guarded by a catch that swallows).
 *   2 SILENT-SKIP  a branch that reports PASS for work that never happened
 *                  (the `if (!ffmpeg) check(name, true) else …real…` shape).
 *                  A repaired site is still bucket 2 but sub-kind `loud-skip`.
 *   3 SOURCE-PIN   the assertion greps the project's own source text instead of
 *                  observing behaviour. Legitimate for pinning an interface or a
 *                  guard that has no other handle — but it does NOT prove the
 *                  harness works. Counted, never deleted.
 *   4 BEHAVIOUR    a real code path driven with real inputs, observing the effect.
 *   5 HARNESS RUN / PROTOCOL LANE — the subset of 4 that goes through the real
 *                  agent loop (`runAgent`/`EngineSession`/`runTask`/`EngineHost`)
 *                  or a real transport (spawn/child_process/MCP client/server/
 *                  fetch/http). Reported as lanes inside bucket 4.
 *
 * Exit codes
 *   0  no un-repaired VACUOUS site and no un-repaired SILENT-SKIP site
 *   1  at least one such site exists (printed, with file:line)
 *   2  usage / IO / parse problem
 *
 * Usage
 *   node dist/scripts/check-quality-census.js [--json] [--list] [--selftest]
 *        [--root=<dir>] [--report=<file>]
 *
 *   --json        machine-readable report on stdout (nothing else)
 *   --list        every offender, not just the top ones per bucket
 *   --selftest    classify a fixture file with known-bad assertions and verify the
 *                 census flags exactly those; lets the census itself fail
 *   --root=DIR    scan DIR/src/scripts instead of this checkout
 *   --report=FILE also write the same JSON report to FILE (exactly what --json
 *                 would print). `scripts/verify-harness.js` uses this so the
 *                 census can be read without depending on stdout piping.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";

// ─────────────────────────────────────────────────────────────────────────────
// report shapes
// ─────────────────────────────────────────────────────────────────────────────

type Bucket = "VACUOUS" | "SILENT-SKIP" | "SOURCE-PIN" | "BEHAVIOUR";
type Lane = "harness" | "protocol" | "deterministic";

interface Site {
  file: string;
  line: number;
  column: number;
  /** Which reporter style the site uses: check / checkFn / record() / assert.equal / … */
  style: string;
  /** Literal check name when the site has one, else the raw name expression. */
  name: string;
  nameIsLiteral: boolean;
  /** Normalised source text of the condition ("" when the site passes none). */
  condition: string;
  hasCondition: boolean;
  bucket: Bucket;
  /** Bucket 5 is the harness/protocol subset of bucket 4; this is the lane. */
  lane: Lane;
  subkind: string;
  reasons: string[];
  /** "" | "auto:<rule>" | "allow:<reason>" — why this offender is not a violation. */
  exempt: string;
  /** Trimmed source line, for the offender list. */
  text: string;
}

interface Affordance {
  file: string;
  line: number;
  text: string;
  why: string;
}

interface Advisory {
  file: string;
  line: number;
  name: string;
  condition: string;
  why: string;
}

interface AllowEntry {
  file: string;
  /** Preferred anchor: the literal check name. */
  name?: string;
  /** Fallback anchor when the site has no literal name. */
  line?: number;
  bucket: Bucket;
  reason: string;
}

interface CensusReport {
  census: string;
  version: number;
  generatedAt: string;
  root: string;
  files: string[];
  siteCount: number;
  reporterCalls: number;
  forwardedCalls: number;
  buckets: Record<string, number>;
  subkinds: Record<string, Record<string, number>>;
  lanes: { harness: number; protocol: number; deterministic: number };
  sites: Site[];
  allowList: AllowEntry[];
  staleAllowEntries: AllowEntry[];
  affordances: Affordance[];
  advisories: Advisory[];
  violations: Site[];
  dormantFunctions: Array<{ file: string; name: string; line: number; sites: number }>;
  warnings: string[];
  heuristics: string[];
  exitRule: string;
  exit: number;
  selfTest?: SelfTestResult;
}

// ─────────────────────────────────────────────────────────────────────────────
// heuristics — printed with every report
// ─────────────────────────────────────────────────────────────────────────────

const HEURISTICS: string[] = [
  "SITES: a call to a check reporter — `check`/`checkFn`/`checkReporter`, a local alias of one (`const check = checkFn`), a local forwarder (`report(checkFn, name, () => ({ok}))`, `scoreboard.record(name, ok, …)`, `scoreboard.step(name, fn)`) — or to node `assert` (namespace, default, named import or require). A reporter call that is the forwarder's own body call is counted as `forwardedCalls`, not as a site.",
  "VACUOUS/no-condition: the reporter is called with no condition argument (e.g. `check(name)`); every runner in this project reads a missing `ok` as PASS (`ok === undefined ? true : ok === true`).",
  "VACUOUS/literal-true: the condition is the literal `true` (or `1`).",
  "VACUOUS/constant-truthy: the condition is a constant expression — every leaf a literal, or a `const` local declared before the site and initialised with a literal, combined with &&/||/?:/typeof/===/comparison. Evaluated by a tiny constant folder that follows short-circuit rules, so `true || live` and `cond ? live : true` are caught. Sub-kind `constant-via-const-local` marks cases that are constant only because a local holds a literal (`const mode = \"sequential\"; check(\"…\", mode === \"sequential\")`). A constant expression that is FALSY is reported as an advisory, never as vacuous: it can only ever fail, which is legitimate on an error-reporting path.",
  "VACUOUS/self-compare: `assert.equal(x, x)` (both argument texts identical) or the same through `.strictEqual`/`.deepEqual`/`.deepStrictEqual`; also both sides constant.",
  "VACUOUS/catch-swallowed: the site sits in the `try` block of a `try` whose `catch` neither rethrows nor reports anything (no `throw`, no reporter call, no `process.exit`, no rethrow-through helper). If the code above it throws, the assertion silently never runs.",
  "VACUOUS/dead-branch: the site sits in a branch the constant folder proves is not taken (`if (false)`, the `else` of an always-true condition, `while (false)`, the dead side of a constant ternary).",
  "VACUOUS/dormant-group [auto-exempt, listed]: the site's nearest NAMED enclosing function is declared in the file, is not exported, and no other code in the file references it — so no path reaches it and the assertion can never run at all (TypeScript's own `noUnusedLocals` flags the same declarations). Registering or deleting a whole check group is a coverage decision, not a mechanical repair, so these are reported as a named list and outside the exit rule.",
  "VACUOUS/wrapper-paired [auto-exempt]: `check(name, true)` where the enclosing `try` has a `catch` that reports the SAME name expression with literal `false` — the shape of a throw-wrapper (`try { await fn(); check(name, true) } catch (e) { check(name, false, e) }`). The site cannot fail directly, but the pair has a real failure channel, so it is listed, exempted, and the catch line is printed as proof.",
  "SILENT-SKIP/branch-pair: a literal-true (or condition-less) site in one branch of an `if`/ternary where a sibling branch asserts the SAME literal check name with a real (non-constant) condition — the `if (!ffmpeg) check(n, true) else check(n, real)` shape. Sibling = the other branch of the same branching statement, at any nesting depth.",
  "SILENT-SKIP/env-guard: a literal-true (or condition-less) site under a guard that probes capability or environment: `!ident` where ident is named *_ok/_available/_present/_supported/_enabled/_ready/_found/_missing/_absent, or ident is initialised from `process.env`/`existsSync`/`requireBin`/`which(`, or ident starts `false` inside a `try`-probe. The guard's source text is quoted as the reason.",
  "SILENT-SKIP/loud-skip [counted, never a violation]: the repair, and the convention this project already used in mcp-e2e-check.ts (`record(name, true, \"SKIPPED — reason\", 0, true)`). The site still reports `ok: true` so a missing ffmpeg cannot fail the suite, but its NAME carries `SKIP (reason): …` (or its detail starts `SKIPPED — `), so no reader — human, `run-single-group.cjs` JSON, or the gate — can mistake it for a pass.",
  "SOURCE-PIN: the condition (recursively) reads project source text or a project source path — `fs.readFileSync(path.join(__dirname, \"../../src/…\"))`, a `const src` bound to such a read (fixed point through `const`s derived from it), a regex/`.includes(`/`.test(` on that text, or `fs.existsSync(<src path>)`. Fixtures the test itself wrote under a temp dir are NOT pins. Sub-kinds: `source-text`, `source-exists`, `self-source` (reads this suite's own file).",
  "LANE: the same 40-line block rule as round 44's density census (mcp-e2e-check.ts:520-522). A site's block is the text before it, capped to its last 40 lines; a harness symbol in the block makes it a harness lane, else a protocol symbol makes it a protocol lane, else deterministic.",
  "OVERLAP: a site that is both literal-true and skip-shaped is counted once, in SILENT-SKIP (its repair is a loud skip, not a real assertion). The overlap is visible in the sub-kind counts.",
  "EXIT RULE: exit 1 iff any VACUOUS site is neither auto-exempt (`wrapper-paired`) nor allow-listed, or any SILENT-SKIP site is neither `loud-skip` nor allow-listed. Buckets 3-5 never fail the census: a source pin is allowed to exist, it just must not be mistaken for proof that the harness works.",
];

/** The harness/protocol rules are copied verbatim from mcp-e2e-check.ts:520-522. */
const HARNESS_RULE =
  /await\s+runAgent\s*\(|new\s+EngineSession\s*\(|EngineSession\s*[(.]|\.runTask\s*\(|\bEngineHost\b/;
const PROTOCOL_RULE =
  /child_process|spawnSync\s*\(|\bspawn\s*\(|execFileSync\s*\(|execSync\s*\(|new\s+Client\s*\(|StreamableHTTPClientTransport|createServer\s*\(|\.listen\s*\(|\bfetch\s*\(|net\.connect|http\.(?:get|request)\s*\(/;
const SUITE_WINDOW_LINES = 40;

/**
 * Sites that provably cannot fail but whose intent this round could not repair
 * or whose failure channel is proven elsewhere. Every entry needs a reason a
 * reader can check. Matching: file basename AND (name OR line).
 */
const ALLOW_LIST: AllowEntry[] = [];

// ─────────────────────────────────────────────────────────────────────────────
// small helpers
// ─────────────────────────────────────────────────────────────────────────────

const norm = (text: string): string => text.replace(/\s+/g, " ").trim();

function truncate(text: string, max: number): string {
  const clean = norm(text);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isSourceFile(node)
  );
}

function ancestors(node: ts.Node): ts.Node[] {
  const chain: ts.Node[] = [];
  for (let current = node.parent; current; current = current.parent) chain.push(current);
  return chain;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function nodeContains(container: ts.Node, node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (current === container) return true;
    if (ts.isSourceFile(current)) return false;
  }
  return false;
}

function rootIdentifier(expression: ts.Expression): string {
  let current: ts.Expression = expression;
  while (ts.isPropertyAccessExpression(current)) current = current.expression;
  return ts.isIdentifier(current) ? current.text : "";
}

// ─────────────────────────────────────────────────────────────────────────────
// constant evaluation
// ─────────────────────────────────────────────────────────────────────────────

interface ConstValue {
  value: unknown;
  /** True when the value is fixed by the source text (literals / const literals). */
  pure: boolean;
  /** Set when purity comes from a `const <id> = <literal>` local. */
  viaConstLocal?: string;
  /**
   * Only the truthiness is known, not the value: `const rows = []` followed by
   * `rows.push(observation)` is still always truthy, but its length is not
   * fixed, so `rows.length === 0` must stay unknown.
   */
  truthyOnly?: boolean;
}

type ConstEnv = Map<string, { value: unknown; viaConstLocal: boolean }>;

const UNKNOWN: unique symbol = Symbol("unknown");

function typeOfValue(value: unknown): string {
  if (value === null) return "object";
  if (Array.isArray(value)) return "object";
  return typeof value;
}

function evalConst(node: ts.Expression, env: ConstEnv, depth = 0): ConstValue | typeof UNKNOWN {
  if (depth > 24) return UNKNOWN;
  const child = (expression: ts.Expression): ConstValue | typeof UNKNOWN =>
    evalConst(expression, env, depth + 1);
  const tag = (from: ConstValue, value: unknown): ConstValue => {
    const result: ConstValue = { value, pure: true };
    if (from.viaConstLocal) result.viaConstLocal = from.viaConstLocal;
    if (from.truthyOnly) result.truthyOnly = true;
    return result;
  };

  if (ts.isStringLiteralLike(node)) return { value: node.text, pure: true };
  if (ts.isNumericLiteral(node)) return { value: Number(node.text), pure: true };
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { value: true, pure: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { value: false, pure: true };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { value: null, pure: true };
  if (ts.isIdentifier(node)) {
    const hit = env.get(node.text);
    if (!hit) return UNKNOWN;
    return { value: hit.value, pure: true, viaConstLocal: node.text };
  }
  if (ts.isParenthesizedExpression(node)) return child(node.expression);
  if (ts.isTemplateExpression(node)) {
    if (node.templateSpans.length) return UNKNOWN;
    return { value: node.head.text, pure: true };
  }
  // Array and object literals are always truthy, but their contents (and, for a
  // `const` array that a loop pushes into, their length) are not fixed.
  if (ts.isArrayLiteralExpression(node)) return { value: true, pure: true, truthyOnly: true };
  if (ts.isObjectLiteralExpression(node)) return { value: true, pure: true, truthyOnly: true };
  if (ts.isPrefixUnaryExpression(node)) {
    const operand = child(node.operand);
    if (operand === UNKNOWN) return UNKNOWN;
    switch (node.operator) {
      case ts.SyntaxKind.ExclamationToken:
        return tag(operand, !operand.value);
      case ts.SyntaxKind.MinusToken:
        if (operand.truthyOnly) return UNKNOWN;
        return tag(operand, -(operand.value as number));
      case ts.SyntaxKind.PlusToken:
        if (operand.truthyOnly) return UNKNOWN;
        return tag(operand, +(operand.value as number));
      case ts.SyntaxKind.TildeToken:
        if (operand.truthyOnly) return UNKNOWN;
        return tag(operand, ~(operand.value as number));
      default:
        return UNKNOWN;
    }
  }
  // `typeof x` is its own node kind in the TypeScript AST, not a prefix unary.
  if (ts.isTypeOfExpression(node)) {
    const operand = child(node.expression);
    if (operand === UNKNOWN) return UNKNOWN;
    return tag(operand, typeOfValue(operand.value));
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === "length") {
    const target = child(node.expression);
    if (target === UNKNOWN || target.truthyOnly) return UNKNOWN;
    const length = (target.value as { length?: number } | undefined)?.length;
    if (typeof length !== "number") return UNKNOWN;
    return tag(target, length);
  }
  if (ts.isBinaryExpression(node)) {
    const left = child(node.left);
    const operator = node.operatorToken.kind;
    // Short-circuit rules first: these fix the value even when the other operand
    // is a live expression (`true || live`, `false && live`).
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken && left !== UNKNOWN && !left.value) return tag(left, left.value);
    if (operator === ts.SyntaxKind.BarBarToken && left !== UNKNOWN && left.value) return tag(left, left.value);
    if (operator === ts.SyntaxKind.QuestionQuestionToken && left !== UNKNOWN && left.value !== null && left.value !== undefined) {
      return tag(left, left.value);
    }
    const right = child(node.right);
    if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN;
    const from = left.viaConstLocal ? left : right;
    switch (operator) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
      case ts.SyntaxKind.BarBarToken:
        return tag(from, right.value);
      default:
        break;
    }
    // Every remaining operator reads the value, not just the truthiness.
    if (left.truthyOnly || right.truthyOnly) return UNKNOWN;
    switch (operator) {
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
        return tag(from, left.value === right.value);
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        return tag(from, left.value !== right.value);
      case ts.SyntaxKind.EqualsEqualsToken:
        // eslint-disable-next-line eqeqeq
        return tag(from, left.value == right.value);
      case ts.SyntaxKind.ExclamationEqualsToken:
        // eslint-disable-next-line eqeqeq
        return tag(from, left.value != right.value);
      case ts.SyntaxKind.LessThanToken:
        return tag(from, (left.value as number) < (right.value as number));
      case ts.SyntaxKind.GreaterThanToken:
        return tag(from, (left.value as number) > (right.value as number));
      case ts.SyntaxKind.LessThanEqualsToken:
        return tag(from, (left.value as number) <= (right.value as number));
      case ts.SyntaxKind.GreaterThanEqualsToken:
        return tag(from, (left.value as number) >= (right.value as number));
      case ts.SyntaxKind.PlusToken:
        return tag(from, (left.value as number) + (right.value as number));
      case ts.SyntaxKind.MinusToken:
        return tag(from, (left.value as number) - (right.value as number));
      case ts.SyntaxKind.AsteriskToken:
        return tag(from, (left.value as number) * (right.value as number));
      case ts.SyntaxKind.SlashToken:
        return tag(from, (left.value as number) / (right.value as number));
      case ts.SyntaxKind.PercentToken:
        return tag(from, (left.value as number) % (right.value as number));
      default:
        return UNKNOWN;
    }
  }
  if (ts.isConditionalExpression(node)) {
    const test = child(node.condition);
    if (test === UNKNOWN) return UNKNOWN;
    return test.value ? child(node.whenTrue) : child(node.whenFalse);
  }
  return UNKNOWN;
}

function constantOf(expression: ts.Expression, env: ConstEnv): ConstValue | typeof UNKNOWN {
  return evalConst(expression, env, 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// reporter discovery
// ─────────────────────────────────────────────────────────────────────────────

interface Reporter {
  kind: "forwarder" | "throw-wrapper";
  /** Index of the check-name parameter in the forwarder's signature. */
  nameParamIndex: number;
  /** Index of the parameter the ok value comes from, or -1 for a throw-wrapper. */
  okParamIndex: number;
  paramNames: string[];
  /** e.g. "outcome.ok" — resolved per call site by substituting argument texts. */
  okExprText: string;
}

interface Reporters {
  names: Set<string>;
  assertNamespaces: Set<string>;
  assertMembers: Set<string>;
  functions: Map<string, Reporter>;
  forwardingCalls: Set<ts.Node>;
}

const BASE_REPORTER_NAMES = ["check", "checkFn", "checkReporter"];

function collectReporters(sf: ts.SourceFile): Reporters {
  const names = new Set<string>(BASE_REPORTER_NAMES);
  const assertNamespaces = new Set<string>(["assert"]);
  const assertMembers = new Set<string>();
  const functions = new Map<string, Reporter>();
  const forwardingCalls = new Set<ts.Node>();

  walk(sf, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /^(node:)?assert$/.test(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (!clause) return;
      if (clause.name) assertNamespaces.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) assertNamespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          assertMembers.add(element.name.text);
          assertNamespaces.add(element.name.text);
        }
      }
      return;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(init.expression) &&
        init.expression.text === "require" &&
        init.arguments.length === 1 &&
        ts.isStringLiteral(init.arguments[0]) &&
        /^(node:)?assert$/.test(init.arguments[0].text)
      ) {
        assertNamespaces.add(node.name.text);
      }
    }
  });

  /** Direct reporter calls inside a function body, without descending into nested functions. */
  const directReporterCalls = (fn: ts.Node): ts.CallExpression[] => {
    const found: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (isFunctionLike(node) && node !== fn) return;
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "this"
            ? node.expression.name.text
            : "";
        if (callee && names.has(callee)) found.push(node);
      }
      node.forEachChild(visit);
    };
    fn.forEachChild(visit);
    return found;
  };

  const considerFunction = (fn: ts.SignatureDeclaration & ts.Node, aliasName: string | undefined, addName: boolean): void => {
    const paramNames = fn.parameters.map((parameter) => (ts.isIdentifier(parameter.name) ? parameter.name.text : ""));
    if (!paramNames.length) return;
    const calls = directReporterCalls(fn);
    const forwarding = calls.filter((call) => {
      const first = call.arguments[0];
      return Boolean(first && ts.isIdentifier(first) && paramNames.includes(first.text));
    });
    if (!forwarding.length) return;
    const sample = forwarding[0];
    const nameParamIndex = paramNames.indexOf((sample.arguments[0] as ts.Identifier).text);
    const okArg = sample.arguments[1];
    const okRoot = okArg ? rootIdentifier(okArg) : "";
    const okParamIndex = okRoot ? paramNames.indexOf(okRoot) : -1;
    if (okParamIndex < 0) {
      // Throw-wrapper: the same name is reported true in a try and false in that
      // try's catch — `scoreboard.step(name, fn)`. Its ok value is "no throw".
      const failedSibling = calls.some((call) => {
        const first = call.arguments[0];
        const second = call.arguments[1];
        return (
          first &&
          ts.isIdentifier(first) &&
          first.text === (sample.arguments[0] as ts.Identifier).text &&
          second &&
          second.kind === ts.SyntaxKind.FalseKeyword
        );
      });
      if (!failedSibling) return;
      if (aliasName) {
        functions.set(aliasName, {
          kind: "throw-wrapper",
          nameParamIndex,
          okParamIndex: -1,
          paramNames,
          okExprText: "<the wrapped callback returned without throwing>",
        });
      }
      if (addName && aliasName) names.add(aliasName);
      for (const call of forwarding) forwardingCalls.add(call);
      return;
    }
    if (aliasName) {
      functions.set(aliasName, {
        kind: "forwarder",
        nameParamIndex,
        okParamIndex,
        paramNames,
        okExprText: norm(okArg.getText(sf)),
      });
    }
    if (addName && aliasName) names.add(aliasName);
    for (const call of forwarding) forwardingCalls.add(call);
  };

  const sweep = (): void => {
    walk(sf, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = node.initializer;
        if (ts.isIdentifier(init) && names.has(init.text)) {
          names.add(node.name.text);
          return;
        }
        if (ts.isConditionalExpression(init)) {
          const branches = [init.whenTrue, init.whenFalse];
          if (branches.some((branch) => ts.isIdentifier(branch) && names.has(branch.text))) names.add(node.name.text);
          for (const branch of branches) {
            if (ts.isArrowFunction(branch) || ts.isFunctionExpression(branch)) considerFunction(branch, node.name.text, true);
          }
          return;
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) considerFunction(init, node.name.text, true);
        return;
      }
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        considerFunction(node, node.name.text, true);
        return;
      }
      if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.body) {
        considerFunction(node, node.name.text, true);
        return;
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        considerFunction(node.initializer as ts.SignatureDeclaration & ts.Node, node.name.text, true);
      }
    });
  };
  // Fixed point: `record` must be known before `step`'s body can be read.
  for (let pass = 0; pass < 4; pass += 1) sweep();

  return { names, assertNamespaces, assertMembers, functions, forwardingCalls };
}

function callReporterName(call: ts.CallExpression, reporters: Reporters): string {
  if (ts.isIdentifier(call.expression)) {
    return reporters.names.has(call.expression.text) ? call.expression.text : "";
  }
  if (ts.isPropertyAccessExpression(call.expression)) {
    const property = call.expression.name.text;
    return reporters.names.has(property) ? property : "";
  }
  return "";
}

function isAssertCall(call: ts.CallExpression, reporters: Reporters): string {
  if (ts.isPropertyAccessExpression(call.expression) && ts.isIdentifier(call.expression.expression)) {
    const holder = call.expression.expression.text;
    if (reporters.assertNamespaces.has(holder)) return `assert.${call.expression.name.text}`;
  }
  if (ts.isIdentifier(call.expression) && reporters.assertMembers.has(call.expression.text)) {
    return `assert.${call.expression.text}`;
  }
  return "";
}

// ─────────────────────────────────────────────────────────────────────────────
// per-file context: const literals and source-read provenance
// ─────────────────────────────────────────────────────────────────────────────

interface ScopeDecl {
  name: string;
  value: unknown;
  position: number;
  scope: ts.Node;
}

function scopeOf(node: ts.Node): ts.Node {
  return ancestors(node).find(isFunctionLike) ?? node.getSourceFile();
}

function scopeChain(node: ts.Node): ts.Node[] {
  return ancestors(node).filter(isFunctionLike);
}

function collectConstLiterals(sf: ts.SourceFile): ScopeDecl[] {
  const declarations: ScopeDecl[] = [];
  walk(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    const list = node.parent;
    if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return;
    const evaluated = evalConst(node.initializer, new Map());
    if (evaluated === UNKNOWN || !evaluated.pure) return;
    declarations.push({
      name: node.name.text,
      value: evaluated.value,
      position: node.getStart(sf),
      scope: scopeOf(node),
    });
  });
  return declarations;
}

function envAt(site: ts.Node, declarations: ScopeDecl[]): ConstEnv {
  const env: ConstEnv = new Map();
  const chain = scopeChain(site).reverse(); // outermost first, inner overrides
  const position = site.getStart();
  for (const scope of chain) {
    for (const declaration of declarations) {
      if (declaration.scope !== scope) continue;
      if (declaration.position >= position) continue;
      env.set(declaration.name, { value: declaration.value, viaConstLocal: true });
    }
  }
  return env;
}

type ProvenanceKind = "src-read" | "src-path" | "derived";

interface ProvDecl {
  name: string;
  position: number;
  scope: ts.Node;
  initializer: ts.Expression;
  line: number;
  kind: ProvenanceKind | "";
  origin: "source-text" | "self-source";
}

/**
 * A path expression that points into the project's own source tree. Only the
 * *path-shaped* parts of an expression count: a nested string such as
 * `findings: ["src/auth.ts exports login"]` is data, not a path.
 */
function looksLikeSourcePath(text: string): boolean {
  return (
    /(^|[\\/])src[\\/](core|main|renderer|scripts)[\\/]/.test(text) ||
    /(\.\.\/)+src[\\/]/.test(text) ||
    /^src[\\/]/.test(text)
  );
}

function isSourcePathExpression(expression: ts.Expression): boolean {
  if (ts.isStringLiteralLike(expression)) return looksLikeSourcePath(expression.text);
  if (ts.isCallExpression(expression)) {
    const method = ts.isPropertyAccessExpression(expression.expression) ? expression.expression.name.text : "";
    if (method !== "join" && method !== "resolve") return false;
    return expression.arguments.some(
      (argument) => ts.isStringLiteralLike(argument) && looksLikeSourcePath(argument.text),
    );
  }
  return false;
}

function readMethodCall(expression: ts.Expression): { call: ts.CallExpression; method: string } | null {
  if (!ts.isCallExpression(expression)) return null;
  if (ts.isPropertyAccessExpression(expression.expression)) {
    const method = expression.expression.name.text;
    if (/^(readFileSync|readFile|existsSync|statSync)$/.test(method)) return { call: expression, method };
  }
  if (ts.isIdentifier(expression.expression) && expression.expression.text === "readFileSync") {
    return { call: expression, method: "readFileSync" };
  }
  return null;
}

/** True when the identifier is a value reference, not a property/parameter name. */
function isReferenceIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.name === node) return false;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
  if (ts.isFunctionExpression(parent) && parent.name === node) return false;
  if (ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent) || ts.isImportClause(parent)) return false;
  if (ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) return false;
  return true;
}

function referenceIdentifiers(node: ts.Node): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  walk(node, (inner) => {
    if (ts.isIdentifier(inner) && isReferenceIdentifier(inner)) found.push(inner);
  });
  return found;
}

/** Nearest declaration of `name` visible at `position` inside `chain` (innermost first). */
function resolveProvDecl(
  name: string,
  position: number,
  chain: ts.Node[],
  declarations: ProvDecl[],
): ProvDecl | null {
  for (const scope of chain) {
    let best: ProvDecl | null = null;
    for (const declaration of declarations) {
      if (declaration.scope !== scope || declaration.name !== name) continue;
      if (declaration.position >= position) continue;
      if (!best || declaration.position > best.position) best = declaration;
    }
    if (best) return best; // nearest scope wins, marked or not (shadowing respected)
  }
  return null;
}

function collectProvenance(sf: ts.SourceFile): ProvDecl[] {
  const declarations: ProvDecl[] = [];
  walk(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    declarations.push({
      name: node.name.text,
      position: node.getStart(sf),
      scope: scopeOf(node),
      initializer: node.initializer,
      line: lineOf(sf, node),
      kind: "",
      origin: "source-text",
    });
  });

  // Direct reads first.
  for (const declaration of declarations) {
    const read = readMethodCall(declaration.initializer);
    if (read) {
      if (read.call.arguments.length && isSourcePathExpression(read.call.arguments[0])) {
        const selfSource = /scripts[\\/](smoke4|[\w-]*check)\.ts/.test(norm(read.call.getText()));
        declaration.kind = /^(exists|stat)/.test(read.method) ? "src-path" : "src-read";
        declaration.origin = selfSource ? "self-source" : "source-text";
      }
      continue;
    }
    if (isSourcePathExpression(declaration.initializer)) {
      declaration.kind = "src-path";
      declaration.origin = "source-text";
    }
  }

  // Then derive: `const ok = /guard/.test(loopSrc)` is still a source pin.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const declaration of declarations) {
      if (declaration.kind) continue;
      const chain = [declaration.scope, ...ancestors(declaration.scope).filter(isFunctionLike)];
      const from = referenceIdentifiers(declaration.initializer)
        .map((identifier) => resolveProvDecl(identifier.text, declaration.position, chain, declarations))
        .find((resolved) => resolved && resolved.kind);
      if (from) {
        declaration.kind = "derived";
        declaration.origin = from.origin;
      }
    }
  }
  return declarations;
}

interface PinHit {
  identifier: string;
  kind: ProvenanceKind;
  origin: "source-text" | "self-source";
  line: number;
}

function provenanceHit(condition: ts.Expression, site: ts.Node, declarations: ProvDecl[]): PinHit | null {
  const chain = [scopeOf(site), ...ancestors(site).filter(isFunctionLike)];
  const position = site.getStart();
  for (const identifier of referenceIdentifiers(condition)) {
    const resolved = resolveProvDecl(identifier.text, position, chain, declarations);
    if (resolved && resolved.kind) {
      return { identifier: resolved.name, kind: resolved.kind, origin: resolved.origin, line: resolved.line };
    }
  }
  let inline: PinHit | null = null;
  walk(condition, (node) => {
    if (inline) return;
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const method = node.expression.name.text;
    const target = node.arguments[0];
    if (!target) return;
    if ((method === "existsSync" || method === "statSync" || method === "readFileSync") && isSourcePathExpression(target)) {
      inline = {
        identifier: truncate(target.getText(), 70),
        kind: method === "readFileSync" ? "src-read" : "src-path",
        origin: "source-text",
        line: 0,
      };
    }
  });
  return inline;
}

// ─────────────────────────────────────────────────────────────────────────────
// site collection
// ─────────────────────────────────────────────────────────────────────────────

interface RawSite {
  site: Site;
  call: ts.CallExpression;
  /** The condition expression as written, when there is one. */
  conditionExpression?: ts.Expression;
  /** Raw text of the check-name argument (needed for the catch-pairing proof). */
  nameExpression: string;
  /** Raw text of the detail argument, for the loud-skip convention. */
  detailExpression: string;
  /** Reporter calls whose `ok` argument is the literal false (error paths). */
  reportedFalse: boolean;
  assertSelfCompare: boolean;
  branch: ts.Node | null;
  constant: boolean;
  /** Name of the never-referenced enclosing function, when there is one. */
  dormantIn: string;
}

interface NamedFunction {
  name: string;
  node: ts.Node;
  exported: boolean;
  line: number;
  references: number;
}

/**
 * Declared-but-never-referenced functions in one file. A module-private function
 * that nothing calls can never run, so every assertion inside it is unreachable —
 * this is the "dormant group" family that `runCheckRegistrationCheck` can only
 * see for *exported* groups.
 */
function collectNamedFunctions(sf: ts.SourceFile): NamedFunction[] {
  const functions: NamedFunction[] = [];
  const hasExport = (node: ts.Node): boolean => {
    const modifiers = (node as { modifiers?: readonly ts.Node[] }).modifiers;
    return Boolean(modifiers && modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
  };
  walk(sf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      functions.push({
        name: node.name.text,
        node,
        exported: hasExport(node),
        line: lineOf(sf, node),
        references: 0,
      });
      return;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) return;
      const statement = node.parent?.parent;
      functions.push({
        name: node.name.text,
        node: init,
        exported: Boolean(statement && hasExport(statement)),
        line: lineOf(sf, node),
        references: 0,
      });
    }
  });
  for (const fn of functions) {
    walk(sf, (node) => {
      if (!ts.isIdentifier(node) || node.text !== fn.name || !isReferenceIdentifier(node)) return;
      // A recursive call does not make a function reachable from outside itself.
      if (nodeContains(fn.node, node)) return;
      fn.references += 1;
    });
  }
  return functions;
}

function dormantEnclosingFunction(call: ts.CallExpression, functions: NamedFunction[]): NamedFunction | null {
  for (const ancestor of ancestors(call)) {
    const match = functions.find((fn) => fn.node === ancestor);
    if (!match) continue;
    return !match.exported && match.references === 0 ? match : null;
  }
  return null;
}

/** The branch of a branching ancestor that contains `node`, plus its sibling. */
function branchingPosition(node: ts.Node): Array<{ branch: ts.Node; sibling: ts.Node }> {
  const positions: Array<{ branch: ts.Node; sibling: ts.Node }> = [];
  for (const ancestor of ancestors(node)) {
    if (ts.isIfStatement(ancestor)) {
      if (nodeContains(ancestor.thenStatement, node)) {
        if (ancestor.elseStatement) positions.push({ branch: ancestor.thenStatement, sibling: ancestor.elseStatement });
      } else if (ancestor.elseStatement && nodeContains(ancestor.elseStatement, node)) {
        positions.push({ branch: ancestor.elseStatement, sibling: ancestor.thenStatement });
      }
    }
    if (ts.isConditionalExpression(ancestor)) {
      if (nodeContains(ancestor.whenTrue, node)) positions.push({ branch: ancestor.whenTrue, sibling: ancestor.whenFalse });
      else if (nodeContains(ancestor.whenFalse, node)) positions.push({ branch: ancestor.whenFalse, sibling: ancestor.whenTrue });
    }
  }
  return positions;
}

/** Every branching ancestor that contains `node`, with the branch holding it. */
function branchOf(node: ts.Node): Array<{ branching: ts.IfStatement | ts.ConditionalExpression; branch: ts.Node; inThen: boolean }> {
  const found: Array<{ branching: ts.IfStatement | ts.ConditionalExpression; branch: ts.Node; inThen: boolean }> = [];
  for (const ancestor of ancestors(node)) {
    if (ts.isIfStatement(ancestor)) {
      if (nodeContains(ancestor.thenStatement, node)) found.push({ branching: ancestor, branch: ancestor.thenStatement, inThen: true });
      else if (ancestor.elseStatement && nodeContains(ancestor.elseStatement, node)) {
        found.push({ branching: ancestor, branch: ancestor.elseStatement, inThen: false });
      }
    }
    if (ts.isConditionalExpression(ancestor)) {
      if (nodeContains(ancestor.whenTrue, node)) found.push({ branching: ancestor, branch: ancestor.whenTrue, inThen: true });
      else if (nodeContains(ancestor.whenFalse, node)) found.push({ branching: ancestor, branch: ancestor.whenFalse, inThen: false });
    }
  }
  return found;
}

function swallowGuard(call: ts.CallExpression, reporters: Reporters): { line: number } | null {
  for (const ancestor of ancestors(call)) {
    if (!ts.isTryStatement(ancestor) || !ancestor.catchClause) continue;
    if (!nodeContains(ancestor.tryBlock, call)) continue;
    let signals = false;
    walk(ancestor.catchClause.block, (node) => {
      if (signals) return;
      if (ts.isThrowStatement(node)) signals = true;
      if (ts.isCallExpression(node)) {
        if (callReporterName(node, reporters) || isAssertCall(node, reporters)) signals = true;
        if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "exit") signals = true;
      }
    });
    if (!signals) return { line: lineOf(call.getSourceFile(), ancestor.catchClause) };
  }
  return null;
}

function deadBranch(call: ts.CallExpression, env: ConstEnv): { line: number; why: string } | null {
  for (const entry of branchOf(call)) {
    const condition = ts.isIfStatement(entry.branching) ? entry.branching.expression : entry.branching.condition;
    const evaluated = constantOf(condition, env);
    if (evaluated === UNKNOWN || !evaluated.pure) continue;
    const taken = entry.inThen ? Boolean(evaluated.value) : !evaluated.value;
    if (!taken) {
      return {
        line: lineOf(call.getSourceFile(), entry.branching),
        why: `constant condition (${truncate(condition.getText(), 80)}) makes this branch unreachable`,
      };
    }
  }
  return null;
}

function guardText(call: ts.CallExpression): string {
  const entries = branchOf(call);
  if (!entries.length) return "";
  const entry = entries[0];
  const condition = ts.isIfStatement(entry.branching) ? entry.branching.expression : entry.branching.condition;
  return `${entry.inThen ? "if" : "else of if"} (${truncate(condition.getText(), 110)})`;
}

function availabilityProbe(call: ts.CallExpression, probes: Map<string, string>): string {
  for (const entry of branchOf(call)) {
    const condition = ts.isIfStatement(entry.branching) ? entry.branching.expression : entry.branching.condition;
    let hit = "";
    walk(condition, (node) => {
      if (hit) return;
      if (ts.isIdentifier(node)) {
        const reason = probes.get(node.text);
        if (reason) hit = `${node.text} (${reason})`;
      }
    });
    if (hit) return hit;
  }
  return "";
}

function substituteParams(template: string, reporter: Reporter, call: ts.CallExpression, sf: ts.SourceFile): string {
  let result = template;
  reporter.paramNames.forEach((param, index) => {
    if (!param) return;
    const argument = call.arguments[index];
    if (!argument) return;
    result = result.replace(new RegExp(`\\b${param}\\b`, "g"), norm(argument.getText(sf)));
  });
  return result;
}

interface FileScan {
  file: string;
  sites: Site[];
  reporterCalls: number;
  forwardedCalls: number;
  affordances: Affordance[];
  advisories: Advisory[];
  dormantFunctions: Array<{ name: string; line: number; sites: number }>;
}

function scanSource(file: string, text: string): FileScan {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const reporters = collectReporters(sf);
  const constants = collectConstLiterals(sf);
  const provenance = collectProvenance(sf);
  const namedFunctions = collectNamedFunctions(sf);
  const lines = text.split(/\r?\n/);
  const affordances: Affordance[] = [];
  const advisories: Advisory[] = [];

  // Capability probes: `let x = false; try { …; x = true } catch { x = false }`,
  // `const x = process.env…`, `const x = existsSync(…)`, `const x = requireBin(…)`.
  const probes = new Map<string, string>();
  walk(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    const init = norm(node.initializer.getText(sf));
    if (/process\.env\./.test(init)) probes.set(node.name.text, "initialised from process.env");
    else if (/existsSync|requireBin|\bwhich\(|command -v/.test(init)) probes.set(node.name.text, "initialised from an environment probe");
    else if (/^(false|undefined)$/.test(init)) probes.set(node.name.text, "starts false — a capability the environment may not provide");
  });

  // Check names reported with literal `false` inside a catch block, per try.
  const catchNames = new Map<ts.Node, Array<{ nameExpression: string; line: number }>>();
  walk(sf, (node) => {
    if (!ts.isTryStatement(node) || !node.catchClause) return;
    const reported: Array<{ nameExpression: string; line: number }> = [];
    walk(node.catchClause.block, (inner) => {
      if (!ts.isCallExpression(inner)) return;
      if (!callReporterName(inner, reporters) && !isAssertCall(inner, reporters)) return;
      const first = inner.arguments[0];
      const second = inner.arguments[1];
      if (!first || !second) return;
      if (second.kind !== ts.SyntaxKind.FalseKeyword) return;
      reported.push({ nameExpression: norm(first.getText(sf)), line: lineOf(sf, inner) });
    });
    catchNames.set(node, reported);
  });

  // Pass 1 — every assertion site.
  const raw: RawSite[] = [];
  let reporterCalls = 0;
  let forwardedCalls = 0;

  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const reportName = callReporterName(node, reporters);
    const assertStyle = isAssertCall(node, reporters);
    if (!reportName && !assertStyle) return;
    reporterCalls += 1;
    if (reporters.forwardingCalls.has(node)) {
      forwardedCalls += 1;
      return;
    }

    const line = lineOf(sf, node);
    const column = sf.getLineAndCharacterOfPosition(node.getStart(sf)).character + 1;
    const site: Site = {
      file,
      line,
      column,
      style: reportName || assertStyle,
      name: "",
      nameIsLiteral: false,
      condition: "",
      hasCondition: false,
      bucket: "BEHAVIOUR",
      lane: "deterministic",
      subkind: "plain",
      reasons: [],
      exempt: "",
      text: truncate(lines[line - 1] ?? "", 200),
    };

    if (assertStyle) {
      const style = assertStyle;
      const args = node.arguments;
      const textOf = (index: number): string => (args[index] ? norm(args[index].getText(sf)) : "");
      const equality = /(equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|deepNotEqual)$/.test(style);
      const negated = /not/i.test(style);
      const identical = equality && args.length >= 2 && textOf(0) === textOf(1) && textOf(0) !== "";
      site.name = `<${style}>`;
      site.nameIsLiteral = true;
      if (equality) {
        site.condition = `${textOf(0)} ${negated ? "!==" : "==="} ${textOf(1)}`;
        site.hasCondition = args.length >= 2;
      } else if (style === "assert.ok" || style === "assert" || style === "assert.strict") {
        site.condition = textOf(0);
        site.hasCondition = args.length >= 1;
      } else {
        // assert.throws / doesNotThrow / match / rejects: the argument is a live
        // callback or subject, so the site observes behaviour by construction.
        site.condition = args.map((argument) => truncate(argument.getText(sf), 60)).join(", ");
        site.hasCondition = args.length > 0;
        site.subkind = "throws-or-match";
      }
      if (!site.hasCondition && (style === "assert.ok" || style === "assert")) {
        site.subkind = "no-condition";
        site.reasons.push("assert.ok() called with no argument");
      }
      const entry: RawSite = {
        site,
        call: node,
        nameExpression: site.name,
        detailExpression: "",
        reportedFalse: false,
        assertSelfCompare: identical && !negated,
        branch: branchingPosition(node)[0]?.branch ?? null,
        constant: false,
        dormantIn: dormantEnclosingFunction(node, namedFunctions)?.name ?? "",
      };
      if (site.hasCondition && args.length) {
        const evaluated = constantOf(args[0], envAt(node, constants));
        entry.constant = evaluated !== UNKNOWN && evaluated.pure;
        if (equality && args.length >= 2) {
          const left = constantOf(args[0], envAt(node, constants));
          const right = constantOf(args[1], envAt(node, constants));
          // A `truthyOnly` value (array/object literal) only fixes truthiness, so
          // it can never prove the two sides equal.
          if (left !== UNKNOWN && right !== UNKNOWN && left.pure && right.pure && !left.truthyOnly && !right.truthyOnly) {
            entry.constant = true;
            if (left.value === right.value && !negated) entry.assertSelfCompare = true;
          }
        }
      }
      raw.push(entry);
      return;
    }

    const reporter = reporters.functions.get(reportName);
    if (reporter) {
      site.style = `${reportName}()`;
      const nameArg = node.arguments[reporter.nameParamIndex];
      site.name = nameArg ? norm(nameArg.getText(sf)) : "<none>";
      site.nameIsLiteral = Boolean(nameArg && ts.isStringLiteralLike(nameArg));
      if (site.nameIsLiteral && nameArg && ts.isStringLiteralLike(nameArg)) site.name = nameArg.text;
      if (reporter.kind === "throw-wrapper") {
        site.condition = reporter.okExprText;
        site.hasCondition = true;
        site.reasons.push(`reported through the throw-wrapper ${reportName}()`);
      } else {
        const okArg = node.arguments[reporter.okParamIndex];
        site.condition = okArg ? norm(substituteParams(reporter.okExprText, reporter, node, sf)) : "";
        site.hasCondition = Boolean(okArg);
        site.reasons.push(`reported through the local forwarder ${reportName}()`);
      }
      const detailArg = node.arguments[2];
      raw.push({
        site,
        call: node,
        conditionExpression: reporter.kind === "forwarder" ? node.arguments[reporter.okParamIndex] : undefined,
        nameExpression: nameArg ? norm(nameArg.getText(sf)) : "",
        detailExpression: detailArg ? norm(detailArg.getText(sf)) : "",
        reportedFalse: Boolean(node.arguments[reporter.okParamIndex] && node.arguments[reporter.okParamIndex].kind === ts.SyntaxKind.FalseKeyword),
        assertSelfCompare: false,
        branch: branchingPosition(node)[0]?.branch ?? null,
        constant: false,
        dormantIn: dormantEnclosingFunction(node, namedFunctions)?.name ?? "",
      });
      return;
    }

    const nameArg = node.arguments[0];
    site.name = nameArg ? norm(nameArg.getText(sf)) : "<none>";
    site.nameIsLiteral = Boolean(nameArg && ts.isStringLiteralLike(nameArg));
    if (site.nameIsLiteral && nameArg && ts.isStringLiteralLike(nameArg)) site.name = nameArg.text;
    site.condition = node.arguments[1] ? norm(node.arguments[1].getText(sf)) : "";
    site.hasCondition = node.arguments.length >= 2;
    const detailArg = node.arguments[2];
    raw.push({
      site,
      call: node,
      conditionExpression: node.arguments[1],
      nameExpression: nameArg ? norm(nameArg.getText(sf)) : "",
      detailExpression: detailArg ? norm(detailArg.getText(sf)) : "",
      reportedFalse: Boolean(node.arguments[1] && node.arguments[1].kind === ts.SyntaxKind.FalseKeyword),
      assertSelfCompare: false,
      branch: branchingPosition(node)[0]?.branch ?? null,
      constant: false,
      dormantIn: dormantEnclosingFunction(node, namedFunctions)?.name ?? "",
    });
  });

  for (const entry of raw) {
    if (!entry.conditionExpression) continue;
    const evaluated = constantOf(entry.conditionExpression, envAt(entry.call, constants));
    entry.constant = evaluated !== UNKNOWN && evaluated.pure;
  }

  // Sites registered under the sibling branch, so a skip can find its real twin.
  const siblingSites = new Map<ts.Node, RawSite[]>();
  for (const entry of raw) {
    for (const position of branchingPosition(entry.call)) {
      const list = siblingSites.get(position.sibling) ?? [];
      list.push(entry);
      siblingSites.set(position.sibling, list);
    }
  }

  // `ok?: boolean` / `ok = true` sink signatures let a call site pass nothing and
  // still be read as PASS. Reported as affordances. Only function types that end
  // in `=> void` count (an `ok?: boolean` field on a result object is not a sink),
  // and comment lines are skipped.
  lines.forEach((lineText, index) => {
    const trimmed = lineText.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
    if (/ok\s*\?\s*:\s*boolean/.test(lineText) && /=>\s*void/.test(lineText)) {
      affordances.push({
        file,
        line: index + 1,
        text: truncate(lineText, 160),
        why: "reporter signature makes `ok` optional — a call site that omits it is read as PASS",
      });
    }
    if (/\(\s*name[^)]*\bok\s*=\s*true\b/.test(lineText)) {
      affordances.push({
        file,
        line: index + 1,
        text: truncate(lineText, 160),
        why: "reporter implementation defaults `ok` to true — same silent-pass affordance",
      });
    }
  });

  const sites = raw.map((entry) => classifySite(entry, { sf, text, constants, provenance, reporters, siblingSites, catchNames, probes }, advisories));
  const dormantFunctions = namedFunctions
    .filter((fn) => !fn.exported && fn.references === 0)
    .map((fn) => ({
      name: fn.name,
      line: fn.line,
      sites: sites.filter((site) => site.file === file && site.subkind === "dormant-group" && site.reasons.some((reason) => reason.includes(`enclosing function ${fn.name} `))).length,
    }))
    .filter((entry) => entry.sites > 0);
  return { file, sites, reporterCalls, forwardedCalls, affordances, advisories, dormantFunctions };
}

// ─────────────────────────────────────────────────────────────────────────────
// classification
// ─────────────────────────────────────────────────────────────────────────────

interface SiteContext {
  sf: ts.SourceFile;
  text: string;
  constants: ScopeDecl[];
  provenance: ProvDecl[];
  reporters: Reporters;
  siblingSites: Map<ts.Node, RawSite[]>;
  catchNames: Map<ts.Node, Array<{ nameExpression: string; line: number }>>;
  probes: Map<string, string>;
}

function classifySite(entry: RawSite, context: SiteContext, advisories: Advisory[]): Site {
  const { site, call, conditionExpression } = entry;
  const env = envAt(call, context.constants);
  const reasons = site.reasons;

  // ── 1. vacuous shapes ──────────────────────────────────────────────────────
  let vacuousSubkind = "";
  if (entry.assertSelfCompare) {
    vacuousSubkind = "self-compare";
    reasons.push("both sides of the assert comparison are the same expression");
  } else if (!site.hasCondition && site.subkind === "no-condition") {
    vacuousSubkind = "no-condition";
  } else if (!site.hasCondition && !site.style.startsWith("assert")) {
    vacuousSubkind = "no-condition";
    reasons.push("no condition argument — the runners read a missing `ok` as PASS");
  } else if (conditionExpression) {
    const evaluated = constantOf(conditionExpression, env);
    if (evaluated !== UNKNOWN && evaluated.pure) {
      if (evaluated.value) {
        const literalTrue =
          conditionExpression.kind === ts.SyntaxKind.TrueKeyword ||
          (ts.isNumericLiteral(conditionExpression) && Number(conditionExpression.text) === 1);
        vacuousSubkind = literalTrue
          ? "literal-true"
          : evaluated.viaConstLocal
            ? "constant-via-const-local"
            : "constant-truthy";
        reasons.push(
          literalTrue
            ? "condition is the literal true"
            : evaluated.viaConstLocal
              ? `constant because const ${evaluated.viaConstLocal} holds a literal: ${truncate(site.condition, 90)}`
              : `constant expression evaluates truthy: ${truncate(site.condition, 90)}`,
        );
      } else {
        advisories.push({
          file: site.file,
          line: site.line,
          name: site.name,
          condition: site.condition,
          why: "constant falsy condition — this site can only ever fail (legitimate only on an error-report path)",
        });
      }
    }
  }

  // A site the constant folder proves is in a branch that cannot be entered.
  if (!vacuousSubkind) {
    const dead = deadBranch(call, env);
    if (dead) {
      vacuousSubkind = "dead-branch";
      reasons.push(`dead branch: ${dead.why} (branch opens at line ${dead.line})`);
    }
  }

  // A real assertion that a swallowing catch can prevent from ever running: if
  // the statements above it throw, the site is simply never reached and the
  // suite reports one fewer check — never a red one.
  if (!vacuousSubkind && site.hasCondition) {
    const swallow = swallowGuard(call, context.reporters);
    if (swallow) {
      vacuousSubkind = "catch-swallowed";
      reasons.push(
        `the catch at line ${swallow.line} neither rethrows nor reports anything, so a throw above this site skips it silently`,
      );
    }
  }

  // ── 2. skip shapes ─────────────────────────────────────────────────────────
  const loudSkip =
    /^SKIP\b/i.test(site.name) ||
    /^SKIPPED\b/i.test(site.name) ||
    /^SKIPPED\s*—/.test(entry.detailExpression) ||
    /"skipped"\s*:\s*true/.test(entry.detailExpression);
  let skipSubkind = "";
  let skipReason = "";
  if (vacuousSubkind || loudSkip) {
    // A loud skip is the repair, so its naming decides first — the branch shape
    // is still recorded as context, but the site is not a silent hole.
    if (loudSkip) {
      skipSubkind = "loud-skip";
      skipReason = `names SKIP and states the reason (repaired); guard: ${guardText(call) || "none"}`;
    }
    const position = branchingPosition(call)[0];
    if (!skipSubkind && position && site.nameIsLiteral) {
      const candidates = context.siblingSites.get(position.branch) ?? [];
      const real = candidates.find(
        (candidate) =>
          candidate.site.nameIsLiteral &&
          candidate.site.name === site.name &&
          !candidate.constant &&
          candidate.site.line !== site.line,
      );
      if (real) {
        skipSubkind = "branch-pair";
        skipReason =
          `the sibling branch asserts the same name with a real condition at line ${real.site.line}` +
          ` (guard: ${guardText(call) || "unknown"})`;
      }
    }
    if (!skipSubkind && (vacuousSubkind === "literal-true" || vacuousSubkind === "no-condition")) {
      const probe = availabilityProbe(call, context.probes);
      if (probe) {
        skipSubkind = "env-guard";
        skipReason = `guard probes ${probe}; guard text is ${guardText(call)}`;
      }
    }
  }

  // ── 3. wrapper-paired proof ────────────────────────────────────────────────
  let wrapperProof = "";
  if (vacuousSubkind === "literal-true" || vacuousSubkind === "no-condition") {
    for (const ancestor of ancestors(call)) {
      if (!ts.isTryStatement(ancestor) || !ancestor.catchClause) continue;
      if (!nodeContains(ancestor.tryBlock, call)) continue;
      const reported = context.catchNames.get(ancestor) ?? [];
      const sameName = reported.find(
        (candidate) =>
          candidate.nameExpression === entry.nameExpression ||
          (site.nameIsLiteral && candidate.nameExpression === JSON.stringify(site.name)),
      );
      if (sameName) {
        wrapperProof = `catch at line ${sameName.line} reports the same name expression with literal false`;
        break;
      }
    }
  }

  // ── 4. source pin ──────────────────────────────────────────────────────────
  const pin = conditionExpression ? provenanceHit(conditionExpression, call, context.provenance) : null;

  // ── 5. bucket assignment ───────────────────────────────────────────────────
  if (skipSubkind) {
    site.bucket = "SILENT-SKIP";
    site.subkind = skipSubkind;
    reasons.push(`silent-skip/${skipSubkind}: ${skipReason}`);
    if (skipSubkind === "loud-skip") site.exempt = "auto:loud-skip";
  } else if (entry.dormantIn) {
    // No path reaches the enclosing function, so no path reaches this site.
    site.bucket = "VACUOUS";
    site.subkind = "dormant-group";
    site.exempt = "auto:dormant-group";
    reasons.push(
      `dormant group: the enclosing function ${entry.dormantIn} is not exported and nothing in the file references it, so this assertion can never run`,
    );
  } else if (vacuousSubkind) {
    site.bucket = "VACUOUS";
    site.subkind = vacuousSubkind;
    if (wrapperProof) {
      site.exempt = "auto:wrapper-paired";
      reasons.push(`wrapper-paired: ${wrapperProof}`);
    }
  } else if (entry.reportedFalse) {
    site.bucket = "BEHAVIOUR";
    site.subkind = "error-report";
  } else if (pin) {
    site.bucket = "SOURCE-PIN";
    site.subkind = pin.kind === "src-path" ? "source-exists" : pin.origin;
    reasons.push(
      `condition reads project source (${pin.kind} via ${pin.identifier}${pin.line ? `, declared line ${pin.line}` : ""})`,
    );
  } else {
    site.bucket = "BEHAVIOUR";
  }

  // ── 6. lane (the same 40-line rule as round 44) ────────────────────────────
  const block = context.text.slice(0, call.getStart(context.sf)).split(/\r?\n/).slice(-SUITE_WINDOW_LINES).join("\n");
  if (HARNESS_RULE.test(block)) site.lane = "harness";
  else if (PROTOCOL_RULE.test(block)) site.lane = "protocol";

  return site;
}

// ─────────────────────────────────────────────────────────────────────────────
// allow-list
// ─────────────────────────────────────────────────────────────────────────────

function allowEntryFor(site: Site): AllowEntry | null {
  for (const entry of ALLOW_LIST) {
    if (entry.bucket !== site.bucket) continue;
    if (path.basename(entry.file) !== path.basename(site.file)) continue;
    if (entry.name && entry.name === site.name) return entry;
    if (entry.line && entry.line === site.line) return entry;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// scanning a tree
// ─────────────────────────────────────────────────────────────────────────────

function scanTree(root: string): CensusReport {
  const scriptsDir = path.join(root, "src", "scripts");
  const fileNames = fs
    .readdirSync(scriptsDir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
    .sort();
  const sites: Site[] = [];
  const subkinds: Record<string, Record<string, number>> = {};
  const affordances: Affordance[] = [];
  const advisories: Advisory[] = [];
  const warnings: string[] = [];
  const files: string[] = [];
  const dormantFunctions: Array<{ file: string; name: string; line: number; sites: number }> = [];
  const lanes = { harness: 0, protocol: 0, deterministic: 0 };
  let reporterCalls = 0;
  let forwardedCalls = 0;

  for (const name of fileNames) {
    const text = fs.readFileSync(path.join(scriptsDir, name), "utf8");
    const scan = scanSource(`src/scripts/${name}`, text);
    if (scan.sites.length) files.push(name);
    reporterCalls += scan.reporterCalls;
    forwardedCalls += scan.forwardedCalls;
    affordances.push(...scan.affordances);
    advisories.push(...scan.advisories);
    sites.push(...scan.sites);
    for (const dormant of scan.dormantFunctions) dormantFunctions.push({ file: `src/scripts/${name}`, ...dormant });
  }

  const offline: Record<Bucket, Site[]> = { VACUOUS: [], "SILENT-SKIP": [], "SOURCE-PIN": [], BEHAVIOUR: [] };
  for (const site of sites) {
    offline[site.bucket].push(site);
    subkinds[site.bucket] = subkinds[site.bucket] ?? {};
    subkinds[site.bucket][site.subkind] = (subkinds[site.bucket][site.subkind] ?? 0) + 1;
    if (site.bucket === "BEHAVIOUR") lanes[site.lane] += 1;
  }

  const violations: Site[] = [];
  for (const bucket of ["VACUOUS", "SILENT-SKIP"] as Bucket[]) {
    for (const site of offline[bucket]) {
      if (site.exempt) continue;
      const allowed = allowEntryFor(site);
      if (allowed) {
        site.exempt = `allow:${allowed.reason}`;
        continue;
      }
      violations.push(site);
    }
  }

  const staleAllowEntries = ALLOW_LIST.filter(
    (entry) =>
      !sites.some(
        (site) =>
          path.basename(site.file) === path.basename(entry.file) &&
          site.bucket === entry.bucket &&
          ((entry.name && entry.name === site.name) || (entry.line && entry.line === site.line)),
      ),
  );
  if (staleAllowEntries.length) {
    warnings.push(
      `${staleAllowEntries.length} allow-list entry/entries no longer match any site: ` +
        staleAllowEntries
          .map((entry) => `${entry.file}${entry.name ? ` "${entry.name}"` : ""}${entry.line ? `:${entry.line}` : ""}`)
          .join("; "),
    );
  }
  const silentSkips = offline["SILENT-SKIP"].filter((site) => site.subkind !== "loud-skip").length;
  const loudSkips = offline["SILENT-SKIP"].length - silentSkips;
  if (loudSkips) {
    warnings.push(`${loudSkips} environment/precondition skip(s) report a loud SKIP instead of a PASS`);
  }
  const autoExemptVacuous = offline.VACUOUS.filter((site) => site.subkind === "wrapper-paired").length;
  if (autoExemptVacuous) {
    warnings.push(
      `${autoExemptVacuous} literal-true site(s) are auto-exempt as wrapper-paired: reaching them means the wrapped call did not throw, and the paired catch reports the same name red`,
    );
  }
  const dormantSites = offline.VACUOUS.filter((site) => site.subkind === "dormant-group");
  if (dormantSites.length) {
    warnings.push(
      `${dormantSites.length} assertion site(s) live in check groups no code path calls — they can never fail, and registering or deleting a group is a coverage decision, so they are listed and exempt rather than repaired: ` +
        dormantFunctions.map((entry) => `${entry.file}:${entry.line} ${entry.name} (${entry.sites} site(s))`).join("; "),
    );
  }

  const buckets: Record<string, number> = {
    VACUOUS: offline.VACUOUS.length,
    "SILENT-SKIP": offline["SILENT-SKIP"].length,
    "SOURCE-PIN": offline["SOURCE-PIN"].length,
    BEHAVIOUR: offline.BEHAVIOUR.length,
  };
  const exit = violations.length ? 1 : 0;
  return {
    census: "check-quality-census",
    version: 1,
    generatedAt: new Date().toISOString(),
    root,
    files,
    siteCount: sites.length,
    reporterCalls,
    forwardedCalls,
    buckets,
    subkinds,
    lanes,
    sites,
    allowList: ALLOW_LIST,
    staleAllowEntries,
    affordances,
    advisories,
    violations,
    dormantFunctions,
    warnings,
    heuristics: HEURISTICS,
    exitRule:
      "exit 1 iff any VACUOUS site is neither auto-exempt (wrapper-paired) nor allow-listed, or any SILENT-SKIP site is neither loud-skip nor allow-listed; SOURCE-PIN/BEHAVIOUR/HARNESS/PROTOCOL never fail the census",
    exit,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// self-test — the census must be able to fail
// ─────────────────────────────────────────────────────────────────────────────

const SELFTEST_FIXTURE = `import * as assert from "assert";
declare function frames(): number[];
declare function probe(): boolean;
export function fixture(check: (name: string, ok?: boolean, detail?: string) => void): void {
  check("no condition at all");
  check("literal true", true);
  const mode = "sequential";
  check("same literal as the const", mode === "sequential");
  check("constant expression", "a" === "a" && 2 > 1);
  if (false) {
    check("dead branch site", frames().length >= 1);
  }
  const value = 3;
  check("typeof a const literal", typeof mode === "string" && value > 0 ? true : false);
  assert.equal(value, value);
  try {
    check("inside a swallowing catch", frames().length >= 1);
  } catch {
    // swallowed
  }
  let ffmpegOk = false;
  try {
    ffmpegOk = probe();
  } catch {
    ffmpegOk = false;
  }
  if (ffmpegOk) {
    check("real frames", frames().length >= 1);
  } else {
    check("real frames", true);
  }
  check("SKIP (no ffmpeg): real audio", true);
  try {
    frames();
    check("contract suite ran", true);
  } catch (error) {
    check("contract suite ran", false, String(error));
  }
  const src = require("fs").readFileSync(require("path").join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  check("loop source pins the guard", /guard/.test(src));
  check("real behaviour", frames().length >= 1);
}
`;

interface SelfTestCase {
  line: number;
  bucket: Bucket;
  subkind: string;
  label: string;
}

/** Line numbers are 1-based in SELFTEST_FIXTURE above. */
const SELFTEST_EXPECTATIONS: SelfTestCase[] = [
  { line: 5, bucket: "VACUOUS", subkind: "no-condition", label: "check(name) with no condition" },
  { line: 6, bucket: "VACUOUS", subkind: "literal-true", label: "check(name, true)" },
  { line: 8, bucket: "VACUOUS", subkind: "constant-via-const-local", label: "const literal compared to itself" },
  { line: 9, bucket: "VACUOUS", subkind: "constant-truthy", label: "literal-only && chain" },
  { line: 11, bucket: "VACUOUS", subkind: "dead-branch", label: "assertion inside if (false)" },
  { line: 14, bucket: "VACUOUS", subkind: "constant-truthy", label: "typeof const literal in a ternary" },
  { line: 15, bucket: "VACUOUS", subkind: "self-compare", label: "assert.equal(x, x)" },
  { line: 17, bucket: "VACUOUS", subkind: "catch-swallowed", label: "assertion above a swallowing catch" },
  { line: 30, bucket: "SILENT-SKIP", subkind: "branch-pair", label: "if (ffmpegOk) … else check(name, true)" },
  { line: 32, bucket: "SILENT-SKIP", subkind: "loud-skip", label: "repaired SKIP name" },
  { line: 35, bucket: "VACUOUS", subkind: "literal-true", label: "wrapper: check(name, true) after a throwing call" },
  { line: 40, bucket: "SOURCE-PIN", subkind: "source-text", label: "regex over readFileSync of src/core" },
  { line: 41, bucket: "BEHAVIOUR", subkind: "plain", label: "a real behavioural assertion" },
];

interface SelfTestResult {
  ran: boolean;
  passed: boolean;
  failures: number;
  cases: Array<{ line: number; label: string; expected: string; got: string; ok: boolean }>;
}

function runSelfTest(log: (line: string) => void): SelfTestResult {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-check-census-"));
  fs.writeFileSync(path.join(dir, "fixture.ts"), SELFTEST_FIXTURE, "utf8");
  const scan = scanSource("src/scripts/fixture.ts", SELFTEST_FIXTURE);
  fs.rmSync(dir, { recursive: true, force: true });

  const result: SelfTestResult = { ran: true, passed: true, failures: 0, cases: [] };
  log("check-quality-census self-test — the census must flag exactly these shapes");
  log("");
  const record = (line: number, label: string, expected: string, got: string): void => {
    const ok = expected === got;
    result.cases.push({ line, label, expected, got, ok });
    if (!ok) {
      result.failures += 1;
      result.passed = false;
    }
    log(`${ok ? "ok  " : "FAIL"} line ${String(line).padStart(2)}  expected ${expected}  got ${got}   (${label})`);
  };
  for (const expectation of SELFTEST_EXPECTATIONS) {
    const hit = scan.sites.find((site) => site.line === expectation.line);
    record(
      expectation.line,
      expectation.label,
      `${expectation.bucket}/${expectation.subkind}`,
      hit ? `${hit.bucket}/${hit.subkind}` : "nothing",
    );
  }
  const wrapper = scan.sites.find((site) => site.line === 35);
  record(35, "wrapper-paired auto-exemption", "auto:wrapper-paired", wrapper ? wrapper.exempt || "(none)" : "nothing");
  log("");
  log(`sites classified: ${scan.sites.length}  (reporter calls ${scan.reporterCalls}, forwarders ${scan.forwardedCalls})`);
  log(
    result.failures
      ? `self-test FAILED (${result.failures}) — do not trust the census`
      : "self-test PASS — every fixture shape was classified as claimed",
  );
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// report
// ─────────────────────────────────────────────────────────────────────────────

const BUCKET_ORDER: Bucket[] = ["VACUOUS", "SILENT-SKIP", "SOURCE-PIN", "BEHAVIOUR"];

function printReport(report: CensusReport, listAll: boolean): void {
  const show = (sites: Site[], limit: number): void => {
    const shown = listAll ? sites : sites.slice(0, limit);
    for (const site of shown) {
      const exempt = site.exempt ? `  [${site.exempt}]` : "";
      console.log(`  ${site.file}:${site.line}  ${site.subkind}${exempt}`);
      if (site.name && site.name !== "<none>") console.log(`      name: ${truncate(site.name, 130)}`);
      if (site.condition) console.log(`      condition: ${truncate(site.condition, 130)}`);
      for (const reason of site.reasons) console.log(`      why: ${truncate(reason, 190)}`);
      console.log(`      line: ${site.text}`);
    }
    if (!listAll && sites.length > shown.length) console.log(`  … ${sites.length - shown.length} more (pass --list for all)`);
  };

  console.log("check-quality-census — can these assertions actually fail?");
  console.log("=".repeat(78));
  console.log(`root: ${report.root}`);
  console.log(
    `assertion sites: ${report.siteCount} in ${report.files.length} files  ` +
      `(reporter calls ${report.reporterCalls}, of which ${report.forwardedCalls} are forwarders' own body calls)`,
  );
  console.log("");
  console.log("heuristics used (the numbers are only auditable against these)");
  for (const heuristic of report.heuristics) console.log(`  · ${heuristic}`);
  console.log("");
  console.log("buckets");
  const exemptCount = (rule: string): number =>
    report.sites.filter((site) => site.bucket === "VACUOUS" && site.exempt === `auto:${rule}`).length;
  const silentCount = report.sites.filter((site) => site.bucket === "SILENT-SKIP" && site.subkind !== "loud-skip").length;
  const loudCount = report.buckets["SILENT-SKIP"] - silentCount;
  console.log(
    `  1 VACUOUS      ${report.buckets.VACUOUS}   (auto-exempt: wrapper-paired=${exemptCount("wrapper-paired")}, dormant-group=${exemptCount("dormant-group")})`,
  );
  console.log(`  2 SILENT-SKIP  ${report.buckets["SILENT-SKIP"]}   (silent: ${silentCount}, loud/repaired: ${loudCount})`);
  console.log(`  3 SOURCE-PIN   ${report.buckets["SOURCE-PIN"]}`);
  console.log(
    `  4 BEHAVIOUR    ${report.buckets.BEHAVIOUR}   (5 harness runs: ${report.lanes.harness}, protocol lanes: ${report.lanes.protocol}, deterministic: ${report.lanes.deterministic})`,
  );
  console.log(`  total sites    ${report.siteCount}`);
  console.log("");
  console.log("sub-kinds");
  for (const bucket of BUCKET_ORDER) {
    const kinds = report.subkinds[bucket] ?? {};
    const parts = Object.entries(kinds)
      .sort((a, b) => b[1] - a[1])
      .map(([kind, count]) => `${kind}=${count}`);
    console.log(`  ${bucket}: ${parts.length ? parts.join("  ") : "—"}`);
  }
  console.log("");
  console.log("offenders");
  for (const bucket of BUCKET_ORDER) {
    const heading =
      bucket === "SOURCE-PIN"
        ? "3 SOURCE-TEXT PIN — greps the project's own source"
        : bucket === "BEHAVIOUR"
          ? "4+5 BEHAVIOUR / HARNESS RUN / PROTOCOL LANE — top files by site count"
          : bucket === "VACUOUS"
            ? "1 VACUOUS — provably cannot fail"
            : "2 SILENT-SKIP — reports PASS for work that never happened";
    console.log(`\n--- ${heading}`);
    if (bucket === "BEHAVIOUR") {
      const perFile = new Map<string, { total: number; harness: number; protocol: number }>();
      for (const site of report.sites.filter((entry) => entry.bucket === "BEHAVIOUR")) {
        const entry = perFile.get(site.file) ?? { total: 0, harness: 0, protocol: 0 };
        entry.total += 1;
        if (site.lane === "harness") entry.harness += 1;
        if (site.lane === "protocol") entry.protocol += 1;
        perFile.set(site.file, entry);
      }
      const rows = [...perFile.entries()].sort((a, b) => b[1].total - a[1].total);
      for (const [file, entry] of listAll ? rows : rows.slice(0, 15)) {
        console.log(`  ${file}  sites=${entry.total}  harness=${entry.harness}  protocol=${entry.protocol}`);
      }
      continue;
    }
    const sites = report.sites
      .filter((site) => site.bucket === bucket)
      // Hard offenders first, then by position, so the default (top-N) view is
      // the part a reader must act on rather than file order.
      .sort(
        (a, b) =>
          (a.exempt ? 1 : 0) - (b.exempt ? 1 : 0) ||
          a.file.localeCompare(b.file) ||
          a.line - b.line,
      );
    if (!sites.length) {
      console.log("  none");
      continue;
    }
    show(sites, bucket === "SOURCE-PIN" ? 20 : 15);
  }
  if (report.affordances.length) {
    console.log(`\n--- pass-by-default affordances (${report.affordances.length}) — signatures that let a call site be read as PASS`);
    for (const affordance of listAll ? report.affordances : report.affordances.slice(0, 12)) {
      console.log(`  ${affordance.file}:${affordance.line}  ${affordance.why}`);
      console.log(`      ${affordance.text}`);
    }
    if (!listAll && report.affordances.length > 12) console.log(`  … ${report.affordances.length - 12} more (pass --list)`);
  }
  if (report.advisories.length) {
    console.log(`\n--- advisories (${report.advisories.length}) — need a human eye, not counted as violations`);
    for (const advisory of listAll ? report.advisories : report.advisories.slice(0, 12)) {
      console.log(`  ${advisory.file}:${advisory.line}  ${advisory.why}`);
      if (advisory.condition) console.log(`      condition: ${truncate(advisory.condition, 140)}`);
    }
    if (!listAll && report.advisories.length > 12) console.log(`  … ${report.advisories.length - 12} more (pass --list)`);
  }
  console.log("\nviolations");
  if (!report.violations.length) {
    console.log("  none — no un-repaired VACUOUS site and no un-repaired SILENT-SKIP site");
  } else {
    for (const site of report.violations) {
      console.log(`  ${site.bucket}/${site.subkind}  ${site.file}:${site.line}`);
      if (site.name && site.name !== "<none>") console.log(`      name: ${truncate(site.name, 130)}`);
      console.log(`      line: ${site.text}`);
    }
  }
  for (const warning of report.warnings) console.log(`\nwarning: ${warning}`);
  console.log(`\nexit rule: ${report.exitRule}`);
  console.log(`exit: ${report.exit}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────────

function main(argv: string[]): number {
  const json = argv.includes("--json");
  const listAll = argv.includes("--list");
  let selfTest: SelfTestResult = { ran: false, passed: true, failures: 0, cases: [] };
  if (argv.includes("--selftest")) {
    // With --json, stdout must stay parseable: the self-test narrates on stderr.
    const log = json ? (line: string) => process.stderr.write(`${line}\n`) : (line: string) => console.log(line);
    selfTest = runSelfTest(log);
    if (!json) console.log("");
  }
  const rootArg = argv.find((argument) => argument.startsWith("--root="));
  const root = rootArg ? path.resolve(rootArg.slice("--root=".length)) : path.resolve(__dirname, "..", "..");
  if (!fs.existsSync(path.join(root, "src", "scripts"))) {
    process.stderr.write(`check-quality-census: ${path.join(root, "src", "scripts")} does not exist\n`);
    return 2;
  }
  let report: CensusReport;
  try {
    report = scanTree(root);
  } catch (error) {
    process.stderr.write(`check-quality-census: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    return 2;
  }
  report.selfTest = selfTest;
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else printReport(report, listAll);
  const reportArg = argv.find((argument) => argument.startsWith("--report="));
  if (reportArg) {
    // Same bytes `--json` would have printed, on disk: a verifier that cannot
    // read this process's stdout still gets the whole report, not a summary.
    const target = path.resolve(reportArg.slice("--report=".length));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return selfTest.failures ? 1 : report.exit;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
