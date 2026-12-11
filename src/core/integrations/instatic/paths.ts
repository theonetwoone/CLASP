import * as fs from "fs";
import * as path from "path";
import { claspHome } from "../../paths";
import { normalizeInstaticConfig, InstaticConfig } from "./types";

export function instaticDir(projectRoot: string, cfg?: InstaticConfig): string {
  void projectRoot;
  void normalizeInstaticConfig(cfg);
  return path.join(claspHome(), "integrations", "instatic", "pinned-managed-v1", "app");
}

export function instaticRuntimePath(projectRoot: string): string {
  void projectRoot;
  return path.join(claspHome(), "integrations", "instatic", "runtime.json");
}

export function instaticInstalled(projectRoot: string, cfg?: InstaticConfig): boolean {
  const dir = instaticDir(projectRoot, cfg);
  return fs.existsSync(path.join(dir, "package.json"));
}

export function instaticDependenciesReady(projectRoot: string, cfg?: InstaticConfig): boolean {
  void cfg;
  void projectRoot;
  return fs.existsSync(
    path.join(claspHome(), "integrations", "instatic", "pinned-managed-v1", "installed.json"),
  );
}

export function adminUrl(port: number): string {
  return `http://localhost:${port}`;
}
