// Compile only. Never launch the helper or download a build dependency.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
if (process.platform === "win32") {
  const root = path.resolve(__dirname, "..");
  const framework = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319");
  const compiler = path.join(framework, "csc.exe");
  if (!fs.existsSync(compiler)) throw new Error("Windows desktop helper compilation requires the Windows .NET Framework C# compiler. No dependency was installed.");
  const destination = path.join(root, "dist", "native", "windows-desktop");
  fs.mkdirSync(destination, { recursive: true });
  const executable = path.join(destination, "clasp-desktop.exe");
  execFileSync(compiler, ["/nologo", "/target:exe", "/platform:x64", "/optimize+", `/out:${executable}`,
    ...["System.dll", "System.Core.dll", "System.Drawing.dll", "System.Windows.Forms.dll", "System.Web.Extensions.dll",
      "WPF/WindowsBase.dll", "WPF/UIAutomationClient.dll", "WPF/UIAutomationTypes.dll"].map(name => `/reference:${path.join(framework, name)}`),
    path.join(root, "native", "windows-desktop", "Program.cs")], { windowsHide: true, stdio: "inherit" });
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(executable)).digest("hex");
  fs.writeFileSync(path.join(destination, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "windows-desktop", version: `1-${sha256.slice(0, 16)}`, sha256, executable: "clasp-desktop.exe", platform: "win32", arch: "x64" }, null, 2));
  const ownerDir = path.join(root, "dist", "native", "mcp-stdio-owner");
  fs.mkdirSync(ownerDir, { recursive: true });
  const ownerExe = path.join(ownerDir, "clasp-mcp-owner.exe");
  execFileSync(compiler, ["/nologo", "/target:exe", "/platform:x64", "/optimize+", `/out:${ownerExe}`,
    `/reference:${path.join(framework, "System.Web.Extensions.dll")}`, path.join(root, "native", "mcp-stdio-owner", "Program.cs")], { windowsHide: true, stdio: "inherit" });
  const ownerHash = crypto.createHash("sha256").update(fs.readFileSync(ownerExe)).digest("hex");
  fs.writeFileSync(path.join(ownerDir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "mcp-stdio-owner", version: `1-${ownerHash.slice(0, 16)}`, sha256: ownerHash, executable: "clasp-mcp-owner.exe", platform: "win32", arch: "x64" }, null, 2));
  // Keep the GUI helper in app.asar. Only a verified copy runs outside the install tree.
  const updateDir = path.join(root, "dist", "native", "windows-update");
  fs.mkdirSync(updateDir, { recursive: true });
  const updater = path.join(updateDir, "clasp-update.exe");
  const icon = path.join(root, "assets", "icon.ico");
  execFileSync(compiler, ["/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/out:" + updater,
    ...(fs.existsSync(icon) ? ["/win32icon:" + icon] : []),
    ...["System.dll", "System.Drawing.dll", "System.Windows.Forms.dll"].map(name => "/reference:" + path.join(framework, name)),
    path.join(root, "native", "windows-update", "Program.cs")], { windowsHide: true, stdio: "inherit" });
  const updateHash = crypto.createHash("sha256").update(fs.readFileSync(updater)).digest("hex");
  fs.writeFileSync(path.join(updateDir, "manifest.json"), JSON.stringify({ sha256: updateHash, executable: "clasp-update.exe" }));
}
