/**
 * User-selected Pinterest inspiration.
 *
 * Pinterest's developer guidelines prohibit automated scraping / data extraction
 * and prohibit soliciting or storing login credentials or session cookies. This
 * module therefore implements the USER-ASSISTED path only: a visible CLASP browser
 * opens Pinterest, the user signs in and selects images manually, and CLASP saves
 * only the crops the user picked + their source pin URL as local reference material.
 * No pin library is crawled, no password is captured, and nothing is uploaded.
 */
import * as fs from "fs";
import * as path from "path";

export const INSPIRATION_DIR = ".clasp-inspiration";
export const INSPIRATION_INDEX = "last.json";

export interface InspirationItem {
  pageUrl: string;
  imageUrl?: string;
  alt?: string;
  cropPath: string;
  width: number;
  height: number;
}

export interface InspirationSelection {
  version: 1;
  source: "pinterest";
  capturedAt: string;
  pageUrl: string;
  items: InspirationItem[];
  note: string;
}

export function inspirationDir(projectRoot: string): string {
  return path.join(projectRoot, INSPIRATION_DIR);
}

export function inspirationIndexPath(projectRoot: string): string {
  return path.join(inspirationDir(projectRoot), INSPIRATION_INDEX);
}

export function readInspiration(projectRoot: string): InspirationSelection | null {
  try {
    const raw = JSON.parse(fs.readFileSync(inspirationIndexPath(projectRoot), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const value = raw as Partial<InspirationSelection>;
    if (!Array.isArray(value.items) || !value.items.length) return null;
    return {
      version: 1,
      source: "pinterest",
      capturedAt: String(value.capturedAt || ""),
      pageUrl: String(value.pageUrl || ""),
      note: String(value.note || ""),
      items: value.items
        .map((item) => ({
          pageUrl: String(item?.pageUrl || ""),
          imageUrl: item?.imageUrl ? String(item.imageUrl) : undefined,
          alt: item?.alt ? String(item.alt) : undefined,
          cropPath: String(item?.cropPath || ""),
          width: Math.max(0, Math.floor(Number(item?.width) || 0)),
          height: Math.max(0, Math.floor(Number(item?.height) || 0)),
        }))
        .filter((item) => item.cropPath && item.pageUrl)
        .slice(0, 24),
    };
  } catch {
    return null;
  }
}

export function renderPinterestInspirationBlock(projectRoot: string): string {
  const selection = readInspiration(projectRoot);
  if (!selection) return "";
  const lines = [
    "## USER-SELECTED PINTEREST INSPIRATION",
    "The user manually selected these visual references in CLASP's Pinterest browser. They are local crops of the user's own selection, not crawled pin data.",
    "Use them as visual language / composition / material references. Do not copy branded content, text, logos or one-to-one layouts. Do not scrape Pinterest.",
    "Read the crops together. Identify which relationships give them character and how those relationships serve this brief. Keep meaningful differences between the picks. Distinguish visible features from hypotheses about motion or implementation.",
    "Inspect the local crop paths when a visual decision matters; attribution page URLs are included for the user's reference.",
    ...selection.items.slice(0, 12).map((item, index) =>
      `- ${index + 1}. ${item.cropPath}${item.alt ? ` — ${item.alt.slice(0, 120)}` : ""}${item.pageUrl ? ` (source: ${item.pageUrl})` : ""}`,
    ),
  ];
  return lines.join("\n");
}
