import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { evaluateReportExpression, type ReportSpec } from "./spec";
import { resolveArtifactPath } from "../tools/fs";
import type { ToolContext } from "../tools/registry";

export const reportAssetsRoot = path.resolve(__dirname, "../../../assets/reports");
export interface ReportDownload { label: string; file: string }
function safeJson(value: unknown): string { return JSON.stringify(value).replace(/</g,"\\u003c").replace(/>/g,"\\u003e").replace(/&/g,"\\u0026").replace(/\u2028/g,"\\u2028").replace(/\u2029/g,"\\u2029"); }
function escape(value: string): string { return value.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"); }
export function renderReportHtml(spec: ReportSpec, ctx: ToolContext, downloads: ReportDownload[] = []): string {
  const images: Record<string,string> = {};
  let embeddedImageBytes=0;
  for (const [index, section] of spec.sections.entries()) {
    if (section.type !== "image") continue;
    const file = resolveArtifactPath(ctx, section.imagePath!);
    const mime = ({ ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp", ".gif":"image/gif", ".svg":"image/svg+xml" } as Record<string,string>)[path.extname(file).toLowerCase()];
    const imageBytes=fs.statSync(file).size;
    if (!mime || imageBytes > 10*1024*1024) throw new Error(`Report image must be a project image under 10 MB: ${section.imagePath}`);
    embeddedImageBytes+=imageBytes;
    if(embeddedImageBytes>20*1024*1024)throw new Error("Report images exceed 20 MB in total; resize or split them before embedding to keep the report responsive.");
    images[index]=`data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
  }
  const land = spec.sections.some(s=>s.type==="map") ? JSON.parse(fs.readFileSync(path.join(reportAssetsRoot,"world-land.json"),"utf8")) : {features:[]};
  const css=fs.readFileSync(path.join(reportAssetsRoot,"report.css"),"utf8");
  const js=fs.readFileSync(path.join(reportAssetsRoot,"runtime.js"),"utf8");
  const nonce=crypto.randomBytes(18).toString("base64");
  const json=(id:string,value:unknown)=>`<script type="application/json" id="${id}">${safeJson(value)}</script>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="clasp-native-report" content="1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>${escape(spec.title)}</title><style>${css}</style></head><body data-theme="${spec.theme||"dark"}"><main></main>${json("report-spec",spec)}${json("report-images",images)}${json("report-land",land)}${json("report-exports",downloads)}<script nonce="${nonce}">window.ClaspReportEvaluate=${evaluateReportExpression.toString()};\n${js}</script></body></html>`;
}
