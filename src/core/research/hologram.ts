// Holographic research store — SQLite under .clasp/research.sqlite.
// Sources (gated approve) + research capsules (4+2 peel) any LLM can query
// via research_query / research_capsule_* tools and the framework map.

import * as fs from "fs";
import * as path from "path";
import { Database } from "sql.js";
import { loadConfig } from "../config";
import { normalizeTokenBudgets } from "../context/token-budgets";
import { bootSqlJs, getSqlJsSync, isSqlJsReady } from "../sqljs";

export type ResearchSourceStatus = "pending" | "approved" | "rejected";
export type ResearchCapsuleStatus = "pending" | "approved" | "rejected";

export interface ResearchSource {
  id: string;
  url: string;
  host: string;
  title: string;
  status: ResearchSourceStatus;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface ResearchCapsuleRow {
  id: string;
  title: string;
  cue: string;
  grasp: string;
  enact: string;
  /** Structured cold Exact plane; never flattened into enact on new writes. */
  exactAtoms: string[];
  scar: string;
  anchor: string;
  sourceId: string;
  question: string;
  status: ResearchCapsuleStatus;
  confidence: number;
  uses: number;
  wins: number;
  negativeOutcomes: number;
  lastOutcomeRunId: string;
  lastOutcomeNote: string;
  createdAt: number;
  updatedAt: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sources_host ON sources(host);
CREATE INDEX IF NOT EXISTS idx_sources_status ON sources(status);

CREATE TABLE IF NOT EXISTS research_capsules (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cue TEXT NOT NULL,
  grasp TEXT NOT NULL,
  enact TEXT NOT NULL DEFAULT '',
  exact_atoms TEXT NOT NULL DEFAULT '[]',
  scar TEXT NOT NULL DEFAULT '',
  anchor TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.6,
  uses INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  negative_outcomes INTEGER NOT NULL DEFAULT 0,
  last_outcome_run_id TEXT NOT NULL DEFAULT '',
  last_outcome_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rc_status ON research_capsules(status);
`;

function parseExactAtoms(raw: unknown): string[] {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(value)) return [];
    return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, 64);
  } catch {
    return [];
  }
}

/** Lift legacy trailing/mid-card `Exact pins:` lists out of B2. */
export function splitLegacyResearchExactPins(enact: string): {
  enact: string;
  exactAtoms: string[];
} {
  let body = String(enact || "");
  const pins: string[] = [];
  // Multiline dash blocks: `Exact:` and `Exact pins:` were both emitted by
  // older research writers.
  body = body.replace(
    /(?:^|\n)\s*Exact(?:\s+pins)?:\s*\n((?:\s*-\s*[^\n]+(?:\n|$))+)/gi,
    (_match, list: string) => {
      for (const line of String(list).split(/\r?\n/)) {
        const pin = line.replace(/^\s*-\s*/, "").trim();
        if (pin) pins.push(pin);
      }
      return "\n";
    },
  );
  // Inline legacy tail: `... handling. Exact: Endpoint URL ...`. Preserve
  // the preceding punctuation/newline while moving the exact payload cold.
  body = body.replace(
    /(^|\n|[.!?]\s+)Exact(?:\s+pins)?:\s*([^\n]+)/gim,
    (_match, prefix: string, value: string) => {
      const pin = String(value).trim();
      if (pin) pins.push(pin);
      return prefix.endsWith(" ") ? prefix.trimEnd() : prefix;
    },
  );
  return {
    enact: body.replace(/\n{3,}/g, "\n\n").trim(),
    exactAtoms: [...new Set(pins)].slice(0, 64),
  };
}

function dbPath(root: string): string {
  return path.join(root, ".clasp", "research.sqlite");
}

function ensureDir(root: string): void {
  const dir = path.join(root, ".clasp");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export class ResearchHologram {
  private db: Database;
  private root: string;

  private constructor(root: string, db: Database) {
    this.root = root;
    this.db = db;
    this.db.exec(SCHEMA);
    this.migrateCapsuleSchema();
  }

  private migrateCapsuleSchema(): void {
    const columns = new Set<string>();
    const info = this.db.prepare(`PRAGMA table_info(research_capsules)`);
    while (info.step()) {
      columns.add(String((info.getAsObject() as Record<string, unknown>).name || ""));
    }
    info.free();
    const add = (name: string, sql: string): void => {
      if (!columns.has(name)) this.db.run(`ALTER TABLE research_capsules ADD COLUMN ${sql}`);
    };
    add("exact_atoms", `exact_atoms TEXT NOT NULL DEFAULT '[]'`);
    add("uses", `uses INTEGER NOT NULL DEFAULT 0`);
    add("wins", `wins INTEGER NOT NULL DEFAULT 0`);
    add("negative_outcomes", `negative_outcomes INTEGER NOT NULL DEFAULT 0`);
    add("last_outcome_run_id", `last_outcome_run_id TEXT NOT NULL DEFAULT ''`);
    add("last_outcome_note", `last_outcome_note TEXT NOT NULL DEFAULT ''`);

    // One-time content migration: legacy Exact pins were embedded in B2.
    const rows = this.db.prepare(`SELECT id, enact, exact_atoms FROM research_capsules`);
    const updates: Array<{ id: string; enact: string; exactAtoms: string[] }> = [];
    while (rows.step()) {
      const row = rows.getAsObject() as Record<string, unknown>;
      const current = parseExactAtoms(row.exact_atoms);
      const lifted = splitLegacyResearchExactPins(String(row.enact || ""));
      const exactAtoms = [...new Set([...current, ...lifted.exactAtoms])].slice(0, 64);
      if (
        lifted.enact !== String(row.enact || "") ||
        exactAtoms.length !== current.length
      ) {
        updates.push({ id: String(row.id || ""), enact: lifted.enact, exactAtoms });
      }
    }
    rows.free();
    for (const update of updates) {
      this.db.run(
        `UPDATE research_capsules SET enact = ?, exact_atoms = ? WHERE id = ?`,
        [update.enact, JSON.stringify(update.exactAtoms), update.id],
      );
    }
  }

  static async open(root: string): Promise<ResearchHologram> {
    ensureDir(root);
    const SQL = await bootSqlJs();
    return ResearchHologram.fromSql(root, SQL);
  }

  /**
   * Sync open after bootSqlJs() — used by compileContext (sync) for task-ranked peels.
   * Returns null when sql.js is not booted or the DB file is missing (no research yet).
   */
  static openSync(root: string): ResearchHologram | null {
    if (!isSqlJsReady()) return null;
    const file = dbPath(root);
    if (!fs.existsSync(file)) return null;
    try {
      return ResearchHologram.fromSql(root, getSqlJsSync(), { persistOnOpen: false });
    } catch {
      return null;
    }
  }

  private static fromSql(
    root: string,
    // sql.js static module after boot
    SQL: { Database: new (data?: ArrayLike<number> | null) => Database },
    opts?: { persistOnOpen?: boolean },
  ): ResearchHologram {
    ensureDir(root);
    const file = dbPath(root);
    let db: Database;
    if (fs.existsSync(file)) {
      const buf = fs.readFileSync(file);
      db = new SQL.Database(new Uint8Array(buf));
    } else {
      db = new SQL.Database();
    }
    const h = new ResearchHologram(root, db);
    if (opts?.persistOnOpen !== false) {
      h.persist();
    }
    const schemaPath = path.join(root, ".clasp", "research.schema.sql");
    if (!fs.existsSync(schemaPath)) {
      fs.writeFileSync(schemaPath, SCHEMA.trim() + "\n", "utf8");
    }
    return h;
  }

  /** Resolve serve peel budget from SETUP tokenBudgets (or override). */
  resolveServeTokens(override?: number): number {
    if (typeof override === "number" && Number.isFinite(override) && override > 0) {
      return Math.max(200, Math.min(4000, Math.floor(override)));
    }
    try {
      return normalizeTokenBudgets(loadConfig(this.root).tokenBudgets).researchServeTokens;
    } catch {
      return 700;
    }
  }

  persist(serveTokens?: number): void {
    ensureDir(this.root);
    const data = this.db.export();
    fs.writeFileSync(dbPath(this.root), Buffer.from(data));
    // Unranked cache for humans/tools — compileContext must NOT treat this file
    // as always-serve; it task-ranks via openSync + renderServeForTask.
    try {
      const peel = this.renderServeBlock(this.resolveServeTokens(serveTokens));
      const servePath = path.join(this.root, ".clasp", "research-serve.md");
      if (peel.trim()) fs.writeFileSync(servePath, peel + "\n", "utf8");
      else if (fs.existsSync(servePath)) fs.unlinkSync(servePath);
    } catch {
      // non-fatal
    }
  }

  close(): void {
    try {
      this.persist();
      this.db.close();
    } catch {
      // ignore
    }
  }

  proposeSource(opts: {
    url: string;
    title?: string;
    notes?: string;
  }): ResearchSource {
    const url = String(opts.url || "").trim();
    const host = hostOf(url);
    if (!/^https?:\/\//i.test(url) || !host) {
      throw new Error(`invalid research source URL: ${url}`);
    }
    // Dedupe by url — return existing.
    const existing = this.getSourceByUrl(url);
    if (existing) return existing;
    const now = Date.now();
    const row: ResearchSource = {
      id: newId("rsrc"),
      url,
      host,
      title: String(opts.title || "").trim() || host,
      status: "pending",
      notes: String(opts.notes || "").trim(),
      createdAt: now,
      updatedAt: now,
    };
    this.db.run(
      `INSERT INTO sources (id, url, host, title, status, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.url, row.host, row.title, row.status, row.notes, row.createdAt, row.updatedAt],
    );
    this.persist();
    return row;
  }

  setSourceStatus(id: string, status: ResearchSourceStatus): ResearchSource | null {
    const cur = this.getSource(id);
    if (!cur) return null;
    const now = Date.now();
    this.db.run(`UPDATE sources SET status = ?, updated_at = ? WHERE id = ?`, [
      status,
      now,
      id,
    ]);
    this.persist();
    return this.getSource(id);
  }

  getSource(id: string): ResearchSource | null {
    const stmt = this.db.prepare(`SELECT * FROM sources WHERE id = ?`);
    stmt.bind([id]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const row = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();
    return mapSource(row);
  }

  getSourceByUrl(url: string): ResearchSource | null {
    const stmt = this.db.prepare(`SELECT * FROM sources WHERE url = ?`);
    stmt.bind([url]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const row = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();
    return mapSource(row);
  }

  listSources(status?: ResearchSourceStatus): ResearchSource[] {
    const sql = status
      ? `SELECT * FROM sources WHERE status = ? ORDER BY updated_at DESC`
      : `SELECT * FROM sources ORDER BY updated_at DESC`;
    const stmt = status ? this.db.prepare(sql) : this.db.prepare(sql);
    if (status) stmt.bind([status]);
    const out: ResearchSource[] = [];
    while (stmt.step()) out.push(mapSource(stmt.getAsObject() as Record<string, unknown>));
    stmt.free();
    return out;
  }

  /** Hosts approved for gated deep fetch. */
  approvedHosts(): string[] {
    return [...new Set(this.listSources("approved").map((s) => s.host))];
  }

  isHostApproved(hostOrUrl: string): boolean {
    const host = hostOrUrl.includes("://") ? hostOf(hostOrUrl) : hostOrUrl.toLowerCase();
    if (!host) return false;
    return this.approvedHosts().includes(host);
  }

  writeCapsule(opts: {
    title: string;
    cue: string;
    grasp: string;
    enact?: string;
    exactAtoms?: string[];
    scar?: string;
    anchor?: string;
    sourceId?: string;
    question?: string;
    confidence?: number;
    status?: ResearchCapsuleStatus;
  }): ResearchCapsuleRow {
    const title = String(opts.title || "").trim();
    const cue = String(opts.cue || "").trim();
    const grasp = String(opts.grasp || "").trim();
    if (!title || !cue || !grasp) {
      throw new Error("research capsule needs title, cue, and grasp");
    }
    const now = Date.now();
    const lifted = splitLegacyResearchExactPins(String(opts.enact || ""));
    const exactAtoms = [
      ...lifted.exactAtoms,
      ...parseExactAtoms(opts.exactAtoms || []),
    ];
    const row: ResearchCapsuleRow = {
      id: newId("rcap"),
      title,
      cue,
      grasp,
      enact: lifted.enact,
      exactAtoms: [...new Set(exactAtoms)].slice(0, 64),
      scar: String(opts.scar || "").trim(),
      anchor: String(opts.anchor || "").trim(),
      sourceId: String(opts.sourceId || "").trim(),
      question: String(opts.question || "").trim(),
      status: opts.status || "pending",
      confidence: Number.isFinite(opts.confidence) ? Number(opts.confidence) : 0.6,
      uses: 0,
      wins: 0,
      negativeOutcomes: 0,
      lastOutcomeRunId: "",
      lastOutcomeNote: "",
      createdAt: now,
      updatedAt: now,
    };
    this.db.run(
      `INSERT INTO research_capsules
        (id, title, cue, grasp, enact, exact_atoms, scar, anchor, source_id, question,
         status, confidence, uses, wins, negative_outcomes, last_outcome_run_id,
         last_outcome_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.title,
        row.cue,
        row.grasp,
        row.enact,
        JSON.stringify(row.exactAtoms),
        row.scar,
        row.anchor,
        row.sourceId,
        row.question,
        row.status,
        row.confidence,
        row.uses,
        row.wins,
        row.negativeOutcomes,
        row.lastOutcomeRunId,
        row.lastOutcomeNote,
        row.createdAt,
        row.updatedAt,
      ],
    );
    this.persist();
    return row;
  }

  setCapsuleStatus(id: string, status: ResearchCapsuleStatus): ResearchCapsuleRow | null {
    if (!this.getCapsule(id)) return null;
    this.db.run(`UPDATE research_capsules SET status = ?, updated_at = ? WHERE id = ?`, [
      status,
      Date.now(),
      id,
    ]);
    this.persist();
    return this.getCapsule(id);
  }

  /** Record that approved research was actually present in a completed run. */
  recordUse(ids: string[], runId = ""): void {
    const unique = [...new Set(ids.map(String).filter(Boolean))];
    for (const id of unique) {
      this.db.run(
        `UPDATE research_capsules SET uses = uses + 1,
         last_outcome_run_id = ?, updated_at = ? WHERE id = ?`,
        [runId, Date.now(), id],
      );
    }
    if (unique.length) this.persist();
  }

  /** Wins require the same accepted verification boundary as ordinary memory. */
  recordWin(ids: string[], runId = ""): void {
    const unique = [...new Set(ids.map(String).filter(Boolean))];
    for (const id of unique) {
      this.db.run(
        `UPDATE research_capsules SET wins = wins + 1,
         last_outcome_run_id = ?, updated_at = ? WHERE id = ?`,
        [runId, Date.now(), id],
      );
    }
    if (unique.length) this.persist();
  }

  /**
   * Explicit user criticism re-pends served research for human repair/keep/
   * reject review. It is suppressed immediately but never auto-rejected.
   */
  recordNegativeOutcome(ids: string[], opts: { runId: string; note: string }): void {
    const note = String(opts.note || "negative user outcome").replace(/\s+/g, " ").trim().slice(0, 500);
    const unique = [...new Set(ids.map(String).filter(Boolean))];
    for (const id of unique) {
      const row = this.getCapsule(id);
      if (!row) continue;
      const scarLine = `Outcome review (${opts.runId || "follow-up"}): ${note}`;
      const scar = row.scar.includes(scarLine)
        ? row.scar
        : [row.scar.trim(), scarLine].filter(Boolean).join("\n");
      this.db.run(
        `UPDATE research_capsules SET status = 'pending', scar = ?,
         negative_outcomes = negative_outcomes + 1, last_outcome_run_id = ?,
         last_outcome_note = ?, updated_at = ? WHERE id = ?`,
        [scar, opts.runId, note, Date.now(), id],
      );
    }
    if (unique.length) this.persist();
  }

  /** Replace fields of an existing capsule (keeps id). */
  updateCapsule(
    id: string,
    patch: Partial<
      Pick<
        ResearchCapsuleRow,
        | "title"
        | "cue"
        | "grasp"
        | "enact"
        | "exactAtoms"
        | "scar"
        | "anchor"
        | "sourceId"
        | "question"
        | "status"
        | "confidence"
      >
    >,
  ): ResearchCapsuleRow | null {
    const cur = this.getCapsule(id);
    if (!cur) return null;
    const liftedPatch =
      patch.enact !== undefined
        ? splitLegacyResearchExactPins(String(patch.enact))
        : null;
    const next: ResearchCapsuleRow = {
      ...cur,
      title: patch.title !== undefined ? String(patch.title).trim() : cur.title,
      cue: patch.cue !== undefined ? String(patch.cue).trim() : cur.cue,
      grasp: patch.grasp !== undefined ? String(patch.grasp).trim() : cur.grasp,
      enact: liftedPatch ? liftedPatch.enact : cur.enact,
      exactAtoms:
        patch.exactAtoms !== undefined
          ? parseExactAtoms(patch.exactAtoms)
          : liftedPatch?.exactAtoms.length
            ? [...new Set([...cur.exactAtoms, ...liftedPatch.exactAtoms])]
            : cur.exactAtoms,
      scar: patch.scar !== undefined ? String(patch.scar).trim() : cur.scar,
      anchor: patch.anchor !== undefined ? String(patch.anchor).trim() : cur.anchor,
      sourceId:
        patch.sourceId !== undefined ? String(patch.sourceId).trim() : cur.sourceId,
      question:
        patch.question !== undefined ? String(patch.question).trim() : cur.question,
      status: patch.status ?? cur.status,
      confidence:
        patch.confidence !== undefined && Number.isFinite(patch.confidence)
          ? Number(patch.confidence)
          : cur.confidence,
      updatedAt: Date.now(),
    };
    if (!next.title || !next.cue || !next.grasp) {
      throw new Error("research capsule needs title, cue, and grasp");
    }
    this.db.run(
      `UPDATE research_capsules SET
        title = ?, cue = ?, grasp = ?, enact = ?, exact_atoms = ?, scar = ?, anchor = ?,
        source_id = ?, question = ?, status = ?, confidence = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.title,
        next.cue,
        next.grasp,
        next.enact,
        JSON.stringify(next.exactAtoms),
        next.scar,
        next.anchor,
        next.sourceId,
        next.question,
        next.status,
        next.confidence,
        next.updatedAt,
        id,
      ],
    );
    this.persist();
    return this.getCapsule(id);
  }

  deleteCapsule(id: string): boolean {
    if (!this.getCapsule(id)) return false;
    this.db.run(`DELETE FROM research_capsules WHERE id = ?`, [id]);
    this.persist();
    return true;
  }

  /** All non-rejected capsules (or filter) for similarity scans. */
  listCapsules(opts?: {
    status?: ResearchCapsuleStatus | "any" | "active";
    limit?: number;
  }): ResearchCapsuleRow[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 80));
    const status = opts?.status ?? "active";
    let sql = `SELECT * FROM research_capsules`;
    const params: Array<string | number> = [];
    if (status === "active") {
      sql += ` WHERE status IN ('approved', 'pending')`;
    } else if (status !== "any") {
      sql += ` WHERE status = ?`;
      params.push(status);
    }
    sql += ` ORDER BY updated_at DESC LIMIT ?`;
    params.push(limit);
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const out: ResearchCapsuleRow[] = [];
    while (stmt.step()) out.push(mapCapsule(stmt.getAsObject() as Record<string, unknown>));
    stmt.free();
    return out;
  }

  getCapsule(id: string): ResearchCapsuleRow | null {
    const stmt = this.db.prepare(`SELECT * FROM research_capsules WHERE id = ?`);
    stmt.bind([id]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const row = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();
    return mapCapsule(row);
  }

  /** Keyword / LIKE holographic query — approved by default. */
  queryCapsules(opts: {
    q?: string;
    status?: ResearchCapsuleStatus | "any";
    limit?: number;
  }): ResearchCapsuleRow[] {
    const limit = Math.max(1, Math.min(40, opts.limit ?? 12));
    const status = opts.status ?? "approved";
    const q = String(opts.q || "").trim().toLowerCase();
    let sql = `SELECT * FROM research_capsules`;
    const params: Array<string | number> = [];
    const where: string[] = [];
    if (status !== "any") {
      where.push(`status = ?`);
      params.push(status);
    }
    if (q) {
      where.push(
        `(lower(title) LIKE ? OR lower(cue) LIKE ? OR lower(grasp) LIKE ? OR lower(enact) LIKE ? OR lower(exact_atoms) LIKE ? OR lower(question) LIKE ? OR lower(anchor) LIKE ?)`,
      );
      const like = `%${q.replace(/%/g, "")}%`;
      params.push(like, like, like, like, like, like, like);
    }
    if (where.length) sql += ` WHERE ` + where.join(" AND ");
    sql += ` ORDER BY updated_at DESC LIMIT ?`;
    params.push(limit);
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const out: ResearchCapsuleRow[] = [];
    while (stmt.step()) out.push(mapCapsule(stmt.getAsObject() as Record<string, unknown>));
    stmt.free();
    return out;
  }

  /** Compact peel for ## RESEARCH MEMORY prompt block. */
  renderServeBlock(tokenBudget = 800): string {
    const chars = Math.max(200, tokenBudget * 4);
    const rows = this.queryCapsules({ status: "approved", limit: 8 });
    if (!rows.length) return "";
    const lines = [
      "## RESEARCH MEMORY (hologram)",
      "Approved research capsules from .clasp/research.sqlite — peel only. " +
        "Escalate with research_query; store new findings with research_capsule_write (pending).",
    ];
    let used = lines.join("\n").length;
    for (const r of rows) {
      const block = [
        `### ${r.title} [${r.id}]`,
        `- cue: ${r.cue}`,
        `- grasp: ${r.grasp}`,
        r.enact ? `- enact: ${truncateOnWordBoundary(r.enact, 400)}` : null,
        r.anchor ? `- anchor: ${r.anchor}` : null,
      ]
        .filter(Boolean)
        .join("\n");
      if (used + block.length + 2 > chars) break;
      lines.push(block);
      used += block.length + 2;
    }
    return lines.join("\n\n");
  }

  countApprovedCapsules(): number {
    const stmt = this.db.prepare(
      `SELECT COUNT(*) AS n FROM research_capsules WHERE status = 'approved'`,
    );
    stmt.step();
    const n = Number((stmt.getAsObject() as { n?: number }).n ?? 0);
    stmt.free();
    return n;
  }

  /**
   * Task-ranked RESEARCH MEMORY peel (same physics as MEMORY serveField):
   * only capsules with BoW overlap vs the task; otherwise empty text → caller stubs.
   * 2.5: intent-aware depth ladder (cue-only / cue+grasp / +enact) + the
   * receiver-profile layer cap from the compiler.
   */
  renderServeForTask(
    task: string,
    tokenBudget = 800,
    opts?: {
      serveIntent?: "spark" | "perform" | "harden" | "audit";
      maxLayerCap?: number;
    },
  ): {
    text: string;
    servedIds: string[];
    served: Array<{ id: string; depth: number; facets: string[] }>;
    approvedCount: number;
  } {
    const approvedCount = this.countApprovedCapsules();
    const empty = {
      text: "",
      servedIds: [] as string[],
      served: [] as Array<{ id: string; depth: number; facets: string[] }>,
      approvedCount,
    };
    if (approvedCount <= 0) return empty;

    const query = String(task || "").trim();
    // Idle / placeholder tasks must not dump the whole hologram.
    if (!query || /^\(?idle/i.test(query) || query === "(idle preview)") {
      return empty;
    }

    const terms = tokenizeResearchQuery(query);
    if (!terms.length) return empty;

    const rows = this.queryCapsules({ status: "approved", limit: 40 });
    const ranked = rows
      .map((r) => ({ r, score: scoreResearchCapsule(r, terms, query) }))
      .filter((x) => x.score >= RESEARCH_SERVE_MIN_SCORE)
      .sort((a, b) => b.score - a.score || b.r.updatedAt - a.r.updatedAt);

    if (!ranked.length) return empty;

    const chars = Math.max(200, tokenBudget * 4);
    const lines = [
      "## RESEARCH MEMORY (hologram)",
      "Task-ranked approved research capsules — not the full store. " +
        "Escalate with research_query; store new findings with research_capsule_write (pending).",
    ];
    let used = lines.join("\n").length;
    const servedIds: string[] = [];
    const served: Array<{ id: string; depth: number; facets: string[] }> = [];
    const layer = researchServeLayer(opts);
    for (const { r } of ranked.slice(0, 8)) {
      const facets = [
        "cue",
        ...(layer >= 1 && r.grasp ? ["grasp"] : []),
        ...(layer >= 2 && r.enact ? ["enact"] : []),
        ...(layer >= 2 && r.exactAtoms.length ? ["exact"] : []),
        ...(layer >= 4 && r.scar ? ["scar"] : []),
        ...(layer >= 5 && r.anchor ? ["anchor"] : []),
      ];
      const effectiveDepth =
        facets.includes("anchor")
          ? 5
          : facets.includes("scar")
            ? 4
            : facets.includes("enact") || facets.includes("exact")
              ? 2
              : facets.includes("grasp")
                ? 1
                : 0;
      const block = [
        `### ${r.title} [${r.id} · depth ${effectiveDepth}]`,
        `- cue: ${r.cue}`,
        layer >= 1 ? `- grasp: ${r.grasp}` : null,
        layer >= 2 && r.enact ? `- enact: ${truncateOnWordBoundary(r.enact, 400)}` : null,
        layer >= 2 && r.exactAtoms.length
          ? `- exact: ${truncateOnWordBoundary(r.exactAtoms.join(" · "), 360)}`
          : null,
        layer >= 4 && r.scar ? `- scar: ${truncateOnWordBoundary(r.scar, 260)}` : null,
        layer >= 5 && r.anchor ? `- anchor: ${r.anchor}` : null,
      ]
        .filter(Boolean)
        .join("\n");
      if (used + block.length + 2 > chars) break;
      lines.push(block);
      used += block.length + 2;
      servedIds.push(r.id);
      served.push({ id: r.id, depth: effectiveDepth, facets });
    }
    if (!servedIds.length) return empty;
    return { text: lines.join("\n\n"), servedIds, served, approvedCount };
  }
}

/**
 * Truncate on a sentence/word boundary with an ellipsis — never mid-word
 * ("…to maint"). Prefers a sentence end inside the window, else the last
 * space; only splits hard when no boundary exists at all.
 */
export function truncateOnWordBoundary(text: string, maxChars: number): string {
  const t = String(text || "");
  if (t.length <= maxChars) return t;
  const window = t.slice(0, maxChars);
  const sentenceEnd = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? "),
    window.lastIndexOf(".\n"),
    window.lastIndexOf("\n"),
  );
  let cut: number;
  if (sentenceEnd >= Math.floor(maxChars * 0.5)) {
    cut = sentenceEnd + 1; // keep the punctuation, drop the trailing space
  } else {
    const space = window.lastIndexOf(" ");
    cut = space > 0 ? space : maxChars;
  }
  return t.slice(0, cut).trimEnd() + " …";
}

/** Research peel depth ladder (2.5) — mirrors the capsule serve intents:
 *  cue-only (calibrated B0 cap) / cue+grasp (spark) / +enact (perform+).
 *  maxLayerCap shallows the ladder, never deepens. */
function researchServeLayer(opts?: {
  serveIntent?: "spark" | "perform" | "harden" | "audit";
  maxLayerCap?: number;
}): number {
  let layer =
    opts?.serveIntent === "spark"
      ? 1
      : opts?.serveIntent === "audit"
        ? 5
        : opts?.serveIntent === "harden"
          ? 4
        : 2; // perform / unspecified — the stock peel
  if (opts?.maxLayerCap != null && Number.isFinite(opts.maxLayerCap)) {
    layer = Math.min(layer, Math.max(0, Math.floor(opts.maxLayerCap)));
  }
  return layer;
}

/** Minimum BoW overlap to inject a research capsule into the prompt. */
const RESEARCH_SERVE_MIN_SCORE = 0.12;

const RESEARCH_STOP = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "is",
  "are",
  "be",
  "this",
  "that",
  "it",
  "as",
  "at",
  "by",
  "from",
  "into",
  "fix",
  "make",
  "build",
  "please",
  "idle",
  "preview",
]);

export function tokenizeResearchQuery(q: string): string[] {
  // Any script: `[^a-z0-9+#.-]` emptied a non-Latin query, so the research store could never serve a
  // capsule for a Danish, Greek, Cyrillic, Arabic or CJK ask. Kept symbols and the ASCII path are
  // unchanged; stopwords stay English because they are English function words.
  return String(q || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}+#.-]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !RESEARCH_STOP.has(t));
}

function scoreResearchCapsule(
  r: ResearchCapsuleRow,
  terms: string[],
  query: string,
): number {
  const blob = `${r.title} ${r.cue} ${r.grasp} ${r.enact} ${r.exactAtoms.join(" ")} ${r.scar} ${r.question} ${r.anchor}`.toLowerCase();
  if (!blob.trim()) return 0;
  let hits = 0;
  for (const t of terms) {
    if (blob.includes(t)) hits += 1;
  }
  const coverage = hits / Math.max(1, terms.length);
  // Light boost when a distinctive multi-word fragment of the task appears.
  const q = query.toLowerCase();
  let phrase = 0;
  if (q.length >= 8 && blob.includes(q.slice(0, Math.min(40, q.length)))) phrase = 0.15;
  return Math.min(1, coverage + phrase);
}

function mapSource(row: Record<string, unknown>): ResearchSource {
  return {
    id: String(row.id ?? ""),
    url: String(row.url ?? ""),
    host: String(row.host ?? ""),
    title: String(row.title ?? ""),
    status: String(row.status ?? "pending") as ResearchSourceStatus,
    notes: String(row.notes ?? ""),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function mapCapsule(row: Record<string, unknown>): ResearchCapsuleRow {
  return {
    id: String(row.id ?? ""),
    title: String(row.title ?? ""),
    cue: String(row.cue ?? ""),
    grasp: String(row.grasp ?? ""),
    enact: String(row.enact ?? ""),
    exactAtoms: parseExactAtoms(row.exact_atoms),
    scar: String(row.scar ?? ""),
    anchor: String(row.anchor ?? ""),
    sourceId: String(row.source_id ?? ""),
    question: String(row.question ?? ""),
    status: String(row.status ?? "pending") as ResearchCapsuleStatus,
    confidence: Number(row.confidence ?? 0.6),
    uses: Math.max(0, Number(row.uses ?? 0)),
    wins: Math.max(0, Number(row.wins ?? 0)),
    negativeOutcomes: Math.max(0, Number(row.negative_outcomes ?? 0)),
    lastOutcomeRunId: String(row.last_outcome_run_id ?? ""),
    lastOutcomeNote: String(row.last_outcome_note ?? ""),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

/** Merge config allowlist with approved research hosts when gated. */
export function effectiveFetchAllowlist(opts: {
  gate: "gated" | "ungated";
  configAllowlist: string[];
  approvedHosts: string[];
}): string[] {
  if (opts.gate === "ungated") {
    // Empty = all hosts (legacy fetch policy).
    return opts.configAllowlist;
  }
  // Gated: only explicit config hosts + approved research hosts.
  const set = new Set(
    [...opts.configAllowlist, ...opts.approvedHosts]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  return [...set];
}

export type ResearchGate = "gated" | "ungated";

export function normalizeResearchGate(raw: unknown): ResearchGate {
  const s = String(raw ?? "gated").trim().toLowerCase();
  return s === "ungated" ? "ungated" : "gated";
}
