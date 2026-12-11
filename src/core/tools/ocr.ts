import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { integrationManager } from "../integrations/manager";
import type { Registry, ToolResult } from "./registry";
import { resolveWithin } from "./fs";

const execFileAsync = promisify(execFile);

/** Optional OCR evidence adapter. It never installs implicitly or writes into the workspace. */
export function registerOcrTool(registry: Registry): void {
  registry.register({
    name: "ocr_extract",
    description:
      "Extract visible text from a project image with the optional CLASP-managed Tesseract component. " +
      "Use rendered page images for PDFs. OCR text is evidence, not a semantic judgment.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative image path." },
        language: { type: "string", description: "Installed Tesseract language code; defaults to eng." },
        pageSegmentationMode: { type: "integer", minimum: 0, maximum: 13 },
      },
      required: ["path"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const image = resolveWithin(ctx.root, String(args.path || ""));
      if (!fs.statSync(image, { throwIfNoEntry: false })?.isFile()) {
        return { ok: false, output: "", error: `image not found: ${args.path}` };
      }
      const status = integrationManager.status("tesseract");
      if (!status.installed || !status.healthy) {
        return { ok: false, output: "", error: status.repair || "Tesseract is not healthy in CLASP Tools & integrations." };
      }
      const language = String(args.language || "eng").trim();
      if (!/^[a-zA-Z0-9_+-]{2,32}$/.test(language)) {
        return { ok: false, output: "", error: "invalid Tesseract language code" };
      }
      const psm = Math.max(0, Math.min(13, Math.floor(Number(args.pageSegmentationMode ?? 3))));
      const lease = await integrationManager.acquire("tesseract", ctx.runId);
      try {
        const executable = path.join(status.installDir, process.platform === "win32" ? "tesseract.exe" : "tesseract");
        const { stdout, stderr } = await execFileAsync(executable, [image, "stdout", "-l", language, "--psm", String(psm)], {
          windowsHide: true,
          timeout: 60_000,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, TESSDATA_PREFIX: path.join(status.installDir, "tessdata") },
        });
        const text = String(stdout || "").trim();
        return {
          ok: true,
          output: `OCR ${path.relative(ctx.root, image).replace(/\\/g, "/")} (${language}, psm ${psm})\n${text || "(no text detected)"}`,
          data: { path: image, language, pageSegmentationMode: psm, chars: text.length, warnings: String(stderr || "").trim() },
        };
      } finally {
        await lease.release();
      }
    },
    // Optional integrations must not leak unusable schemas into the model's
    // active tool catalogue. The settings UI remains the place to install or
    // repair Tesseract; an agent run sees OCR only after the managed component
    // has passed its health check.
    availability: () => {
      const status = integrationManager.status("tesseract");
      return status.installed && status.healthy;
    },
    toolsets: ["core"],
    tier: "read",
  });
}
