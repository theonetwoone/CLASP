/**
 * Criteria discipline on a real creative brief.
 *
 * WHY THIS EXISTS
 *
 * MEASURED (final-push program §2, M7): the flagship NORDFIX.dk brief
 * (`test-artifacts/flagship-brief/original.txt`, sha256 198e00ed…) produced **13
 * required user criteria, 12 of them prohibitions** extracted by
 * `extractExplicitTaskConstraints`, and `criteriaFromContractFields` set
 * `required: true`, `origin: "user"` on every one of them. A prohibition is a boundary on
 * HOW the work is done, not a deliverable: it must still be recorded, still judged and
 * still reported, but it must never be the reason a finished delivery is refused —
 * final-push program §3 rule 1, because a prohibition authorises no acquisition that
 * could ever close it.
 *
 * WHAT IT ASSERTS
 *
 *   1. the deterministic contract's BLOCKING set is bounded by the effort item cap;
 *   2. no blocking criterion is shaped like a prohibition;
 *   3. every prohibition the extractor found is still present, as advisory;
 *   4. the contract receipt states the blocking/advisory split;
 *   5. the kernel's own `assessCompletion` accepts a delivery whose only unverified
 *      criteria are advisory — and refuses the same delivery the moment one advisory
 *      criterion is made blocking (so the property is the flag doing the work, not an
 *      accident of the fixture).
 *
 * Revert proof: restore `required: true` for constraints in
 * `criteriaFromContractFields` → assertions 2, 3 and 5 go red.
 */
export async function runCriteriaDisciplineCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const root = path.resolve(__dirname, "..", "..");
  const briefPath = path.join(root, "test-artifacts", "flagship-brief", "original.txt");
  if (!fs.existsSync(briefPath)) {
    checkFn(
      "the flagship brief is committed as a fixture",
      false,
      `${path.relative(root, briefPath)} is missing — the criteria discipline this check measures cannot be replayed without it`,
    );
    return;
  }
  const brief = fs.readFileSync(briefPath, "utf8");

  const {
    fallbackTaskRunContract,
    extractExplicitTaskConstraints,
    renderTaskRunContract,
    toCanonicalTaskContract,
    effortCaps,
  } = await import("../core/agent/task-controller");
  const { CoreKernel } = await import("../core/kernel/core-kernel");

  const contract = fallbackTaskRunContract(brief, "standard");
  const blocking = contract.criteria.filter((criterion) => criterion.required);
  const advisory = contract.criteria.filter((criterion) => !criterion.required);
  const prohibitions = extractExplicitTaskConstraints(brief, 64);
  // The same shape the extractor uses to decide something IS a prohibition.
  const PROHIBITION_SHAPE =
    /\b(?:do not|don't|must not|never|without|leave\b.{0,80}\bunchanged|only when)\b/i;

  // The effort item cap is a function of effort, not a constant invented here.
  checkFn(
    "the deterministic contract's blocking set is bounded by the effort item cap",
    blocking.length > 0 && blocking.length <= effortCaps("standard").items,
    `blocking=${blocking.length} cap=${effortCaps("standard").items} advisory=${advisory.length}`,
  );
  // A whole-ask deliverable contains both outcomes and boundaries. Negative
  // words inside that brief do not turn it into a standalone prohibition.
  // Still catch any extracted prohibition made blocking, regardless of kind.
  const blockingProhibitions = blocking.filter((criterion) =>
    prohibitions.includes(criterion.statement) ||
    (criterion.kind !== "deliverable" && PROHIBITION_SHAPE.test(criterion.statement)),
  );
  checkFn(
    "no prohibition is a blocking criterion",
    blockingProhibitions.length === 0,
    blockingProhibitions.length
      ? `blocking prohibitions: ${blockingProhibitions.map((c) => c.id).join(", ")}`
      : `${prohibitions.length} prohibition(s) in the brief, none blocking`,
  );
  const missingAdvisory = prohibitions.filter(
    (statement) => !advisory.some((criterion) => criterion.statement === statement),
  );
  checkFn(
    "every extracted prohibition survives as an advisory criterion",
    prohibitions.length > 0 && missingAdvisory.length === 0,
    missingAdvisory.length
      ? `${missingAdvisory.length} prohibition(s) lost: ${missingAdvisory.slice(0, 3).join(" | ")}`
      : `${prohibitions.length} prohibition(s) recorded as advisory`,
  );
  const receipt = renderTaskRunContract(contract, "standard");
  checkFn(
    "the contract receipt states the blocking/advisory split",
    /Criteria ledger:\s*\d+ blocking,\s*\d+ advisory/.test(receipt) &&
      receipt.includes(`${blocking.length} blocking`) &&
      receipt.includes(`${advisory.length} advisory`),
    (/Criteria ledger:[^\n]*/.exec(receipt) || ["(no ledger line)"])[0],
  );

  // ── the kernel's own acceptance gate, on a real evidence store ──────────────
  const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-criteria-"));
  try {
    const kernel = new CoreKernel(evidenceRoot, "run_criteria_fixture");
    const canonical = toCanonicalTaskContract(contract);
    const requiredIds = canonical.criteria
      .filter((criterion) => criterion.required && criterion.origin === "user")
      .map((criterion) => criterion.id);
    const advisoryIds = new Set(
      canonical.criteria.filter((criterion) => !criterion.required).map((criterion) => criterion.id),
    );
    // Satisfy the blocking criteria with real, resolvable evidence and leave every
    // advisory criterion honestly unverified — the delivery an honest model reports.
    const stored = kernel.evidence.put("delivery", "the delivered artifact, as tool output", {
      kind: "code",
    });
    for (const criterion of canonical.criteria) {
      if (!criterion.required) continue;
      criterion.status = "satisfied";
      criterion.evidenceRefs = [stored.ref];
    }
    const verdict = kernel.assessCompletion(canonical);
    checkFn(
      "a delivery whose only unverified criteria are advisory is accepted",
      verdict.accepted === true && verdict.remaining.length === 0,
      JSON.stringify({ accepted: verdict.accepted, remaining: verdict.remaining.map((r) => r.id) }),
    );
    checkFn(
      "the blocking set is exactly the user deliverable, not the prohibitions",
      requiredIds.length === 1 && advisoryIds.size === advisory.length,
      JSON.stringify({ required: requiredIds, advisory: advisoryIds.size }),
    );
    // Control: make one advisory criterion blocking and the same delivery is refused.
    const control = toCanonicalTaskContract(contract);
    for (const criterion of control.criteria) {
      if (!criterion.required) continue;
      criterion.status = "satisfied";
      criterion.evidenceRefs = [stored.ref];
    }
    const firstAdvisory = control.criteria.find((criterion) => !criterion.required);
    if (firstAdvisory) firstAdvisory.required = true;
    const controlVerdict = kernel.assessCompletion(control);
    checkFn(
      "the same delivery is refused once an advisory criterion is made blocking",
      controlVerdict.accepted === false && controlVerdict.remaining.length > 0,
      JSON.stringify({ accepted: controlVerdict.accepted, remaining: controlVerdict.remaining.map((r) => r.id) }),
    );
  } finally {
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
}
