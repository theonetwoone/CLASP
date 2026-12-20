// Shadow checkpoints: before any mutating fs tool runs, the target file (if
// it exists) is copied under .clasp/checkpoints/<runId>/ and journaled, so a
// run can be rolled back with restore(). Plain file copies — no git.

import * as fs from "fs";
import * as path from "path";

export interface JournalEntry {
  seq: number;
  /** Project-relative path of the snapshotted file. */
  relPath: string;
  /** Absolute checkpoint copy path, or null when the file didn't exist yet. */
  checkpoint: string | null;
  time: number;
}

export class CheckpointStore {
  private seq = 0;
  /** Which run's journal this instance has already reconciled `seq` against. */
  private seqRunId = "";

  constructor(private readonly root: string) {}

  private dir(runId: string): string {
    return path.join(this.root, ".clasp", "checkpoints", runId);
  }

  private journalPath(runId: string): string {
    return path.join(this.dir(runId), "journal.json");
  }

  private readJournal(runId: string): JournalEntry[] {
    try {
      return JSON.parse(fs.readFileSync(this.journalPath(runId), "utf8")) as JournalEntry[];
    } catch {
      return [];
    }
  }

  /**
   * 7f — THE SEQUENCE SURVIVES A RESTART.
   *
   * `seq` was an in-memory counter starting at 0 for every instance. A restarted process (or a new
   * session resuming the same run) therefore numbered its first snapshot `0001__…` again — the SAME
   * checkpoint filename — and `copyFileSync` overwrote the earlier snapshot with the new file's
   * content. A rollback after a restart restored the wrong bytes while looking like it had worked.
   * The journal already holds every sequence number, so the counter is reconciled against it, per run,
   * with `Math.max` so switching runs can only ever move it forward.
   *
   * `CLASP_REVERT_CHECKPOINT_SEQ=1` restores the pre-7 behaviour (always start at 0).
   */
  private ensureSeq(runId: string): void {
    if (this.seqRunId === runId) return;
    this.seqRunId = runId;
    if (process.env.CLASP_REVERT_CHECKPOINT_SEQ === "1") return;
    const highest = this.readJournal(runId).reduce(
      (max, entry) => Math.max(max, Number(entry.seq) || 0),
      0,
    );
    if (highest > this.seq) this.seq = highest;
  }

  /**
   * 7f — THE JOURNAL IS REPLACED, NOT TRUNCATED IN PLACE.
   *
   * `writeFileSync` truncates first, so a process that dies mid-write leaves a partial JSON file —
   * and `readJournal` swallows the parse error and returns `[]`, which loses EVERY entry, not just the
   * interrupted one: the run's whole rollback boundary disappears silently. Writing beside the target
   * and renaming makes the visible journal either the previous complete list or the new one.
   *
   * `CLASP_REVERT_CHECKPOINT_JOURNAL_ATOMIC=1` restores the pre-7 in-place write.
   */
  private writeJournal(runId: string, entries: JournalEntry[], beforePublish?: () => void): void {
    const file = this.journalPath(runId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = JSON.stringify(entries, null, 2);
    if (!beforePublish && process.env.CLASP_REVERT_CHECKPOINT_JOURNAL_ATOMIC === "1") {
      fs.writeFileSync(file, body);
      return;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, "utf8");
    try {
      beforePublish?.();
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* retain original failure */ }
      throw error;
    }
  }

  /** Stage rollback before reserving a new file, but publish only after
   * exclusive creation succeeds. Otherwise a racing user's file would have
   * a null checkpoint and a later restore would delete it. */
  createExclusive(runId: string, absPath: string, content: string): JournalEntry {
    this.ensureSeq(runId);
    const relPath = path.relative(this.root, absPath).split(path.sep).join("/");
    const journal = this.readJournal(runId);
    const entry = { seq: ++this.seq, relPath, checkpoint: null, time: Date.now() };
    journal.push(entry);
    let fd: number | undefined;
    let published = false;
    try {
      this.writeJournal(runId, journal, () => {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fd = fs.openSync(absPath, "wx");
      });
      published = true;
      fs.writeFileSync(fd!, content, "utf8");
      return entry;
    } finally {
      if (fd !== undefined) {
        // If publication failed, remove only our still-empty reservation.
        if (!published) {
          try {
            const ours = fs.fstatSync(fd, { bigint: true });
            const current = fs.lstatSync(absPath, { bigint: true });
            if (ours.ino && ours.dev === current.dev && ours.ino === current.ino && !current.size) fs.unlinkSync(absPath);
          } catch { /* preserve the journal error */ }
        }
        fs.closeSync(fd);
      }
    }
  }

  /** Snapshot absPath (must already be confined to the root by the caller).
   *  Returns the journal entry; checkpoint is null for new files. */
  snapshot(runId: string, absPath: string): JournalEntry {
    this.ensureSeq(runId);
    const relPath = path.relative(this.root, absPath).split(path.sep).join("/");
    const dir = this.dir(runId);
    fs.mkdirSync(dir, { recursive: true });
    this.seq += 1;
    let checkpoint: string | null = null;
    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      const safeRel = relPath.replace(/[/\\:]/g, "__");
      checkpoint = path.join(dir, `${String(this.seq).padStart(4, "0")}__${safeRel}`);
      fs.copyFileSync(absPath, checkpoint);
    }
    const entry: JournalEntry = { seq: this.seq, relPath, checkpoint, time: Date.now() };
    const journal = this.readJournal(runId);
    journal.push(entry);
    this.writeJournal(runId, journal);
    return entry;
  }

  /** Retire only the just-reversed action. A null record left behind after
   * undoing a failed create could delete a later user file on manual restore.
   * Prepare the journal first and publish it only if the byte rollback succeeds. */
  rollbackLatest(
    runId: string, absPath: string, seq: number, checkpoint: string | null, rollback: () => void,
  ): boolean {
    const relPath = path.relative(this.root, absPath).split(path.sep).join("/");
    const journal = this.readJournal(runId);
    const index = journal.findIndex(entry => entry.seq === seq && entry.relPath === relPath && entry.checkpoint === checkpoint);
    if (index < 0 || journal.slice(index + 1).some(entry =>
      path.relative(absPath, path.resolve(this.root, entry.relPath)) === "",
    )) return false;
    journal.splice(index, 1);
    this.writeJournal(runId, journal, rollback);
    return true;
  }

  /** Restore every snapshotted file to its pre-run state, latest-first.
   *  Files that didn't exist at snapshot time are removed. */
  restore(runId: string): string[] {
    const journal = this.readJournal(runId);
    const restored: string[] = [];
    // The first snapshot is the pre-run state. Later snapshots are states before
    // later edits and must not replace the original rollback target.
    const seen = new Set<string>();
    for (const entry of journal) {
      if (seen.has(entry.relPath)) continue;
      seen.add(entry.relPath);
      const target = path.join(this.root, entry.relPath);
      if (entry.checkpoint && fs.existsSync(entry.checkpoint)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(entry.checkpoint, target);
      } else if (entry.checkpoint === null && fs.existsSync(target)) {
        fs.unlinkSync(target);
      } else {
        continue;
      }
      restored.push(entry.relPath);
    }
    return restored;
  }
}
