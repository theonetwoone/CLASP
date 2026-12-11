import { Registry, ToolResult } from "../../tools/registry";
import { normalizeInstaticConfig, InstaticConfig } from "./types";
import {
  installInstatic,
  startInstatic,
  statusInstatic,
  stopInstatic,
} from "./process";

export function registerInstaticTools(
  registry: Registry,
  opts: {
    getConfig: () => { instatic?: InstaticConfig } | null | undefined;
    openUrl?: (url: string) => Promise<string | null>;
  },
): void {
  const getCfg = () => normalizeInstaticConfig(opts.getConfig()?.instatic);

  registry.register(
    {
      name: "instatic_status",
      description:
        "Status of optional Instatic CMS (Bun, install dir, running pid, admin URL). " +
        "Only available when SETUP → INSTATIC is enabled.",
      parameters: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<ToolResult> => {
        const st = await statusInstatic(ctx.root, getCfg());
        return { ok: true, output: st.message, data: st };
      },
      toolsets: ["core"],
      tier: "read",
    },
    { owner: "instatic" },
  );

  registry.register(
    {
      name: "instatic_install",
      description:
        "Install the pinned, checksummed Instatic component in the CLASP-managed integration store. Needs approval.",
      parameters: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<ToolResult> => {
        const decision = await ctx.approval({
          tool: "instatic_install",
          args: {},
          summary: "install the pinned Instatic managed component",
          reason: "downloads a checksummed optional component into CLASP_HOME/integrations",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "instatic_install denied by user" };
        }
        const res = await installInstatic(ctx.root, getCfg());
        return {
          ok: res.ok,
          output: res.message,
          error: res.ok ? undefined : res.message,
          data: { dir: res.dir },
        };
      },
      toolsets: ["core"],
      tier: "shell",
    },
    { owner: "instatic" },
  );

  registry.register(
    {
      name: "instatic_start",
      description: "Acquire and health-check the CLASP-managed Instatic service.",
      parameters: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<ToolResult> => {
        const res = await startInstatic(ctx.root, getCfg());
        return {
          ok: res.ok,
          output: res.message,
          error: res.ok ? undefined : res.message,
          data: res.state ? { ...res.state } : {},
        };
      },
      toolsets: ["core"],
      tier: "shell",
    },
    { owner: "instatic" },
  );

  registry.register(
    {
      name: "instatic_stop",
      description: "Stop the Instatic dev server started by CLASP.",
      parameters: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<ToolResult> => {
        const res = await stopInstatic(ctx.root);
        return { ok: res.ok, output: res.message, error: res.ok ? undefined : res.message };
      },
      toolsets: ["core"],
      tier: "shell",
    },
    { owner: "instatic" },
  );

  registry.register(
    {
      name: "instatic_open",
      description: "Open the Instatic admin URL in the system browser.",
      parameters: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<ToolResult> => {
        const st = await statusInstatic(ctx.root, getCfg());
        if (!opts.openUrl) {
          return {
            ok: false,
            output: "",
            error: `open unavailable — visit ${st.url} manually`,
          };
        }
        const err = await opts.openUrl(st.url);
        if (err) return { ok: false, output: "", error: err };
        return { ok: true, output: `Opened ${st.url}`, data: { url: st.url } };
      },
      toolsets: ["core"],
      tier: "read",
    },
    { owner: "instatic" },
  );
}
