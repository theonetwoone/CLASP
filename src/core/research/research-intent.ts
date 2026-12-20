// Detect invitations to conduct research independently of site count or visual style. Respect
// explicit scope restrictions.

/** Soft research stance — structurally the same union served by `context/research`. */
export type ResearchStance = "auto" | "eager" | "deep" | "off";

/** Fresh task-contract judgment about whether external research is required. */
export type ResearchTaskNeed = "required" | "optional" | "not_needed" | "unknown";
/** Optional artistic exploration and factual verification are independent decisions. */
export type VisualResearchNeed = "explore" | "locked" | "unknown";

export interface ResearchBreadthInput {
  /** The user's ask, verbatim. */
  task: string;
  /**
   * True for an open UI / design / look ask — the deliverable kind breadth applies to. A breadth
   * floor without a design deliverable would demand a survey for a question one source can answer.
   */
  openUi?: boolean;
  /** Contract judgment; "required" adds a two-source floor without an explicit invitation. */
  taskResearchNeed?: ResearchTaskNeed;
}

/**
 * The ask explicitly CAPS research (thin-only / memory-first / no browsing). Checked before every
 * invitation pattern: a brief may contain both a capped framing and an incidental "research" word,
 * and the cap is the user's actual budget. Mirrors `isThinOnlyResearchAsk` shape, plus the plain
 * "no need to research"-style phrases an ordinary brief uses.
 */
const RESEARCH_CAP_RES: RegExp[] = [
  /\bno\s+need\s+to\s+(?:research|browse|search|look\s+(?:up|around))\b/i,
  /\bno\s+(?:need|time)\s+for\s+(?:a\s+lot\s+of\s+|much\s+|any\s+|extensive\s+)?(?:research|browsing|search)\b/i,
  /\b(?:don['’]?t|do\s+not|does\s+not|doesn['’]?t)\s+need\s+(?:much|extensive|a\s+lot\s+of)\s+(?:research|browsing)\b/i,
  /\b(?:don['’]?t|do\s+not|never|avoid)\b(?!\s+(?:(?:ever|just|really|also)\s+)?(?:stop|quit|limit|restrict|hold|worry|hesitate)\b)(?!\s+(?:be|feel)\s+(?:afraid|shy|hesitant|worried|restricted|limited)\b)[\s\S]{0,28}\b(?:research|browse|search|look\s+up|fetch\s+the\s+web)\b/i,
  /\b(?:no|without|skip)\s+(?:any\s+)?(?:external|web|online|internet)\s+(?:research|browsing|access)\b/i,
  /\b(?:no|zero)\s+(?:internet|web|browsing)\b/i,
  /\bwithout\b[\s\S]{0,24}\b(?:research|browsing|deep[\s-]?dive)\b/i,
  /\bno\s+deep[\s-]?dive\b/i,
  /\b(?:don['’]?t|do\s+not|avoid|skip|no|without|not)\b(?!\s+(?:be|hesitate|hesitating|shy|wait|stop))[\s\S]{0,20}\bdeep[\s-]?dive\b/i,
  /\bresearch\s+(?:is\s+)?(?:not\s+(?:needed|required|necessary)|unnecessary)\b/i,
  /\b(?:use|using)\s+only\s+(?:local|provided|served|memory|the\s+files)\b/i,
  /\b(?:from\s+memory\s+only|memory\s+only|offline\s+only)\b/i,
  /\b(?:thin|minimal|light)\s+(?:research|browsing)\b/i,
  /\bkeep\s+(?:the\s+)?research\s+(?:light|short|minimal)\b/i,
  /\b(?:quick|brief|short|surface)\s+(?:research|search|look)\b/i,
  /\b(?:just|only)\s+do\s+(?:a\s+)?(?:quick|brief|short)\s+(?:search|look)\b/i,
  /\bresearch\b[\s\S]{0,24}\b(?:only\s+)?(?:if|when)\s+(?:needed|necessary|required|the\s+context\s+is\s+thin)\b/i,
  /\bdon['’]?t\s+overdo\s+(?:the\s+)?research\b/i,
  /\bonly\s+(?:perform\s+|do\s+)?(?:external\s+)?research\s+if\b/i,
];

/**
 * Phrases that actively INVITE research: permission/encouragement to browse, an instruction to
 * research thoroughly, or a request for a full/deep/proper survey. Deliberately not every mention
 * of the word "research" — a bare "research how X works" is already covered by the delivered
 * RESEARCH JUDGMENT (AUTO escalates to EAGER for explicit research words); what these patterns add
 * is the breadth signal: the user said the depth/breadth itself is welcome.
 */
const UNLIMITED_INVITATION_RES: RegExp[] = [
  // "you are welcome to research …", "you're free to browse …", "feel free to dig into …"
  /\b(?:you\s+are|you['’]re|feel\s+free|please\s+feel\s+free|you\s+may|you\s+can|you\s+should)\s+(?:more\s+than\s+)?(?:welcome\s+|free\s+|encouraged\s+|invited\s+)?to\s+(?:research|researching|browse|browsing|look\s+around|explore|exploring|dig|digging|investigate|investigating|study|studying|search|searching|compare|comparing)\b/i,
  // "you can research …", "please research …", "go ahead and browse …", "do research …"
  /\b(?:you\s+may|you\s+can|you\s+should|please|go\s+ahead\s+and|do)\s+(?:freely\s+)?(?:research|browse|explore|dig|look\s+around)\b/i,
  // "research as much as you want", "browse however much you like", "look around as long as you need"
  /\b(?:research|researching|browse|browsing|look\s+around|explore|exploring|dig|investigate|study|search)\b[\s\S]{0,40}\b(?:as\s+much\s+as|all\s+you|however\s+much|as\s+long\s+as|as\s+deep\s+as)\b/i,
  // "as much research as you want", "however much browsing you need"
  /\b(?:as\s+much|however\s+much|all\s+the)\s+(?:research|researching|browsing|looking|exploring|sources?|references?)\b[\s\S]{0,30}\b(?:want|need|like|wish|require)\b/i,
  // "do full research", "do some actual research", "perform deep research", "conduct a thorough study"
  /\b(?:do|does|perform|conduct|run|carry\s+out|start)\s+(?:a\s+|some\s+|the\s+)?(?:full|real|deep|thorough|proper|actual|serious|extensive|wide|in-?depth|genuine|real[\s-]world)\s+(?:research|investigation|study)\b/i,
  // "please do some actual research" — explicit research, without requiring the intensity adjective
  /\b(?:do|does|perform|conduct)\s+(?:some\s+|a\s+)?(?:research|researching|investigation|investigating|browsing)\b/i,
  // "full research", "thorough research", "extensive research" as a stated deliverable
  /\b(?:full|real|deep|thorough|proper|actual|serious|extensive|wide|in-?depth|genuine)\s+(?:research|investigation|study)\b/i,
  // "research thoroughly/deeply/properly"
  /\b(?:research|researching|investigate|investigating|look\s+into|study|browse|dig)\b[\s\S]{0,40}\b(?:thoroughly|deeply|properly|extensively|in\s+depth|in-?depth|as\s+deep\s+as)\b/i,
  // "deep dive into …"
  /\bdeep[\s-]?dive\b/i,
  // "don't stop researching until …", "keep researching until …" — an instruction to continue the survey
  /\b(?:(?:don['’]?t|do\s+not|never)\s+(?:stop|quit|give\s+up)\s+|(?:keep|continue)\s+)(?:researching|browsing|looking|searching|exploring|digging)\b/i,
  // "take your time", "unlimited research", "no limit on research"
  /\b(?:take\s+(?:your\s+)?time|no\s+(?:time|budget|token)\s+(?:limit|cap)|unlimited\s+(?:research|time|browsing|budget))\b/i,
];

/** The user's limits apply equally to suggested exploration and explicit surveys. */
export function hasResearchCap(task: string): boolean {
  const t = String(task ?? "").replace(/\s+/g, " ").trim();
  return RESEARCH_CAP_RES.some((re) => re.test(t));
}

/** Restrictions on the use of outside material. An embedded URL alone does
 * not authorize fetching a reference when the user restricted this task. */
export function hasLocalSourceLimit(task: string): boolean {
  const t = String(task ?? "").replace(/\s+/g, " ").trim();
  return /\b(?:offline|local[- ]only|stay local|keep (?:it|this) local|without (?:a )?network|no network|no external (?:requests?|sources?|references?|inspiration)|no inspiration|no search|no lookups?|no browsing|no web|no internet|uden (?:ekstern |online )?(?:research|netadgang)|ingen (?:ekstern |online )?(?:research|netadgang)|søg ikke|brug kun (?:mine|lokale))\b/i.test(t) ||
    /\b(?:no|without|skip) (?:any )?(?:web |online |external )?(?:research|browsing|search)\b/i.test(t) ||
    /\b(?:don['’]?t|do not|never) (?:go online|browse|search|research|visit|fetch|access the web)\b/i.test(t);
}

/** Negative scope constraints only. These can suppress an optional lookup,
 * never activate one or change a factual research requirement. */
export function hasVisualScopeLimit(task: string): boolean {
  const t = String(task ?? "").replace(/\s+/g, " ").trim();
  return hasResearchCap(t) || hasLocalSourceLimit(t) ||
    /\b(?:quick(?:ly)?|in a hurry|as fast as (?:possible|you can)|hurry|hurtigt?|tidspres)\b/i.test(t) ||
    /\b(?:clone|recreate|replicate|reproduce|copy)\s+(?:the |our |my |this |that |these |provided |attached |existing |exact )*(?:site|page|design|layout|mockup|reference|screenshot|website|ui)\b/i.test(t) ||
    /\b(?:preserve|keep|retain|follow|match|stick to|use only)\s+(?:the |our |my |this |that |these |provided |supplied |attached |existing |exact |current |approved )*(?:brand|identity|design|layout|style|mockup|reference|screenshot|template|wireframe|source|asset|visual identity)s?\b/i.test(t) ||
    /\b(?:design|direction|layout|style|branding)\s+(?:is |already |has been )*(?:fixed|locked|approved|final|decided)\b/i.test(t);
}

/** Caps ("no need to research", "use only local files", "quick search") win over invitation words. */
export function isUnlimitedResearchInvitation(task: string): boolean {
  const t = String(task ?? "").replace(/\s+/g, " ").trim();
  if (!t || hasResearchCap(t)) return false;
  return UNLIMITED_INVITATION_RES.some((re) => re.test(t));
}

// Compute a survey floor when the task and research policy call for independent candidates.
export function researchBreadthFloor(input: ResearchBreadthInput): number {
  if (!input.openUi) return 0;
  const need: ResearchTaskNeed = input.taskResearchNeed ?? "unknown";
  if (need === "not_needed") return 0;
  if (isUnlimitedResearchInvitation(input.task)) return 3;
  if (need === "required") return 2;
  return 0;
}

// Use the same effective stance for the served prompt and completion review. Disabled research
// remains disabled.
export function effectiveResearchStance(
  stance: ResearchStance,
  input: { task: string; taskResearchNeed?: ResearchTaskNeed },
): ResearchStance {
  if (stance === "off" || stance === "deep") return stance;
  if (input.taskResearchNeed === "required") return "eager";
  if (isUnlimitedResearchInvitation(input.task)) return "eager";
  return stance;
}
