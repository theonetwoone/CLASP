import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { getProviderApiKey, hasProviderApiKey } from "../core/secure-secrets";

/**
 * IMAGE STUDIO — additive manual-image mode.
 *
 * It reuses CLASP's existing Gemini/Nano Banana path, but deliberately does not
 * touch the run controller: the user can compose a reference plate, generate an
 * asset and place it in the project before (or between) prompts. Generated files
 * are written inside the current project only.
 */
const MODELS = ["gemini-3.1-flash-lite-image", "gemini-3.1-flash-image", "gemini-3-pro-image", "gemini-2.5-flash-image"];
const ASPECTS = ["1:1", "1:4", "4:1", "1:8", "8:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const SIZES = ["512", "1K", "2K", "4K"];
const MAX_REFERENCE_BYTES = 22 * 1024 * 1024;

type Studio = { win: BrowserWindow; root: string; lifetime: AbortController };
let studio: Studio | null = null;
let ipcReady = false;

function htmlPath(): string {
  return path.join(app.getAppPath(), "src", "renderer", "image-studio.html");
}

function preloadPath(): string {
  return path.join(__dirname, "image-studio-preload.js");
}

function insideRoot(root: string, candidate: string): { rel: string; abs: string } | null {
  try {
    if (!candidate || path.isAbsolute(candidate) || /^[a-z]:/i.test(candidate)) return null;
    const absRoot = path.resolve(root);
    const abs = path.resolve(absRoot, candidate);
    const rel = path.relative(absRoot, abs);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
    // A project may contain a link or junction to a folder outside the workspace.
    // Check existing ancestors even when the final output folder is new.
    let existing = abs;
    while (existing !== absRoot && !fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      existing = parent;
    }
    const realRel = path.relative(fs.realpathSync(absRoot), fs.realpathSync(existing));
    if (realRel === ".." || realRel.startsWith(".." + path.sep) || path.isAbsolute(realRel)) return null;
    return { rel: rel.split(path.sep).join("/"), abs };
  } catch {
    return null;
  }
}

function decodeImage(value: unknown): { mime: string; data: string } | null {
  const text = String(value || "").trim();
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(text);
  if (!match) return null;
  const data = match[2];
  if (Buffer.byteLength(data, "base64") > MAX_REFERENCE_BYTES) return null;
  return { mime: match[1].toLowerCase(), data };
}

function extensionFor(mime: string): string {
  if (/jpeg/i.test(mime)) return "jpg";
  if (/webp/i.test(mime)) return "webp";
  if (/gif/i.test(mime)) return "gif";
  return "png";
}

function slug(value: string): string {
  return String(value || "ui-reference")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "ui-reference";
}

function keyStatus(): "ready" | "unavailable" | "missing" {
  if (getProviderApiKey("gemini")?.trim()) return "ready";
  return hasProviderApiKey("gemini") ? "unavailable" : "missing";
}

async function generate(owner: Studio, payload: unknown): Promise<{ ok: boolean; error?: string; files?: Array<Record<string, unknown>>; note?: string }> {
  const request = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const prompt = String(request.prompt || "").trim();
  if (!prompt) return { ok: false, error: "Write a prompt first." };
  const key = String(getProviderApiKey("gemini") || "").trim();
  if (!key) return { ok: false, error: hasProviderApiKey("gemini")
    ? "CLASP cannot access the saved Gemini key. Check it in SETUP."
    : "Add a Gemini API key in SETUP to generate images." };

  const model = MODELS.includes(String(request.model)) ? String(request.model) : "gemini-3.1-flash-image";
  const aspectRatio = ASPECTS.includes(String(request.aspectRatio)) ? String(request.aspectRatio) : "1:1";
  const imageSize = SIZES.includes(String(request.imageSize)) ? String(request.imageSize) : "2K";
  const outputDir = String(request.outputDir || "").trim().replace(/\\/g, "/") || "assets/generated";
  const targetDir = insideRoot(owner.root, outputDir);
  if (!targetDir) return { ok: false, error: "Output folder must stay inside the current project." };
  if (fs.existsSync(targetDir.abs) && !fs.statSync(targetDir.abs).isDirectory()) {
    return { ok: false, error: "The output path is a file. Choose a folder." };
  }

  const parts: Array<Record<string, unknown>> = [{ text: prompt }];
  const template = decodeImage(request.templateDataUrl);
  if (request.templateDataUrl && !template) return { ok: false, error: "Could not read the selected base shape." };
  if (template) parts.push({ inlineData: { mimeType: template.mime, data: template.data } });
  const refs = Array.isArray(request.references) ? request.references.slice(0, 6) : [];
  for (const ref of refs) {
    const image = decodeImage(ref);
    if (!image) return { ok: false, error: "One of the reference images is invalid or too large." };
    parts.push({ inlineData: { mimeType: image.mime, data: image.data } });
  }

  let response: Response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            imageConfig: { aspectRatio, ...(model === "gemini-2.5-flash-image" ? {} : { imageSize }) },
          },
        }),
        signal: AbortSignal.any([owner.lifetime.signal, AbortSignal.timeout(300_000)]),
      },
    );
  } catch (error) {
    return { ok: false, error: `Gemini request failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    return { ok: false, error: `Gemini image generation HTTP ${response.status}: ${JSON.stringify(body).slice(0, 1_800)}` };
  }
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const images: Array<{ mime: string; data: string }> = [];
  const notes: string[] = [];
  for (const candidate of candidates) {
    const content = candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>).content : undefined;
    const candidateParts = content && typeof content === "object" ? (content as Record<string, unknown>).parts : undefined;
    if (!Array.isArray(candidateParts)) continue;
    for (const part of candidateParts) {
      if (!part || typeof part !== "object") continue;
      const obj = part as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text.trim()) notes.push(obj.text.trim());
      const inline = obj.inlineData && typeof obj.inlineData === "object" ? obj.inlineData as Record<string, unknown> : undefined;
      if (inline && typeof inline.data === "string") images.push({ mime: String(inline.mimeType || "image/png"), data: inline.data });
    }
  }
  if (!images.length) return { ok: false, error: `Gemini returned no image${notes.length ? `: ${notes.join(" ").slice(0, 500)}` : ""}` };

  if (studio !== owner || owner.lifetime.signal.aborted || owner.win.isDestroyed()) {
    return { ok: false, error: "Image Studio closed or changed workspace before generation completed." };
  }
  if (!insideRoot(owner.root, outputDir)) return { ok: false, error: "The output folder is no longer in this project." };
  fs.mkdirSync(targetDir.abs, { recursive: true });
  const stamp = Date.now().toString(36);
  const files: Array<Record<string, unknown>> = [];
  images.slice(0, 4).forEach((image, index) => {
    const ext = extensionFor(image.mime);
    const name = `${slug(prompt).slice(0, 32)}-${stamp}${index ? `-${index + 1}` : ""}.${ext}`;
    const rel = `${targetDir.rel ? `${targetDir.rel}/` : ""}${name}`;
    const target = insideRoot(owner.root, rel);
    if (!target) return;
    const bytes = Buffer.from(image.data, "base64");
    fs.writeFileSync(target.abs, bytes, { flag: "wx" });
    files.push({
      relPath: target.rel,
      dataUrl: `data:${image.mime};base64,${image.data}`,
      mime: image.mime,
      bytes: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    });
  });
  if (!files.length) return { ok: false, error: "Generated images could not be written inside the project." };
  return { ok: true, files, ...(notes.length ? { note: notes.join(" ").slice(0, 1_000) } : {}) };
}

function activeStudio(event: IpcMainInvokeEvent): Studio {
  const owner = studio;
  if (!owner || owner.win.isDestroyed() || event.sender !== owner.win.webContents ||
      event.senderFrame !== owner.win.webContents.mainFrame) {
    throw new Error("Image Studio is no longer active.");
  }
  return owner;
}

function registerIpc(): void {
  if (ipcReady) return;
  ipcReady = true;
  ipcMain.handle("clasp:image-studio:root", event => ({ root: activeStudio(event).root, keyStatus: keyStatus() }));
  ipcMain.handle("clasp:image-studio:generate", (event, payload) => generate(activeStudio(event), payload));
  ipcMain.handle("clasp:image-studio:reveal", (event, relPath) => {
    const target = insideRoot(activeStudio(event).root, String(relPath || ""));
    if (!target || !fs.existsSync(target.abs)) return { ok: false, error: "file not found" };
    shell.showItemInFolder(target.abs);
    return { ok: true };
  });
}

export function openImageStudio(root: string, parent?: BrowserWindow | null): { ok: boolean; error?: string } {
  try {
    const resolved = root && root.trim() ? path.resolve(root) : "";
    if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: "Open a project folder before launching Image Studio." };
    }
    if (studio && !studio.win.isDestroyed() && !path.relative(studio.root, resolved)) {
      const { win } = studio;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send("clasp:image-studio:refresh");
      return { ok: true };
    }
    if (!fs.existsSync(htmlPath()) || !fs.existsSync(preloadPath())) {
      return { ok: false, error: "Image Studio files are missing. Rebuild or reinstall CLASP." };
    }
    closeImageStudio();
    registerIpc();
    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 960,
      minHeight: 680,
      show: true,
      title: "CLASP · Image Studio",
      backgroundColor: "#090b07",
      autoHideMenuBar: true,
      parent: parent || undefined,
      webPreferences: {
        preload: preloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const owner = { win, root: resolved, lifetime: new AbortController() };
    studio = owner;
    win.once("closed", () => {
      owner.lifetime.abort();
      if (studio === owner) studio = null;
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    void win.loadFile(htmlPath()).catch(error => {
      if (studio !== owner) return;
      console.warn("Image Studio could not load", error);
      closeImageStudio();
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function closeImageStudio(): void {
  const owner = studio;
  studio = null;
  owner?.lifetime.abort();
  if (owner && !owner.win.isDestroyed()) owner.win.destroy();
}
