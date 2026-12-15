// Standalone offline regression. No credentials, real provider, or loaded profile.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-provider-rebind-"));
  const home = path.join(root, "home");
  Object.assign(process.env, {
    CLASP_HOME: home, CLASP_PROVIDER_PROVIDER: "mock", CLASP_ALLOW_MOCK: "1",
  });
  delete process.env.CLASP_PROVIDER_MODEL;
  delete process.env.CLASP_PROVIDER_API_KEY;
  globalThis.fetch = async () => { throw new Error("offline regression"); };
  try {
    const { EngineSession } = await import("../main/engine-session");
    const { MockProvider } = await import("../core/providers/mock");
    function config(dir: string, model: string) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ provider: { provider: "mock", model } }));
    }
    config(home, "global-model");
    const a = path.join(root, "a"), b = path.join(root, "b"), fallback = path.join(root, "no-override");
    config(path.join(a, ".clasp"), "model-a");
    config(path.join(b, ".clasp"), "model-b");
    fs.mkdirSync(fallback);
    const session = (projectRoot: string, provider?: InstanceType<typeof MockProvider>) =>
      new EngineSession({ projectRoot, provider, emit: () => {}, askPermission: async () => "deny" });
    const id = (s: InstanceType<typeof EngineSession>) => {
      const { runtimeFingerprint } = s.getProviderCapabilities() as { runtimeFingerprint?: string };
      assert.ok(runtimeFingerprint, "configured mock must have a runtime fingerprint");
      return runtimeFingerprint;
    };
    const active = session(a);
    const original = id(active), expected = id(session(b)), global = id(session(fallback));
    assert.equal(new Set([original, expected, global]).size, 3);
    active.setProjectRoot(b);
    assert.equal(id(active), expected);
    active.setProjectRoot(fallback);
    assert.equal(id(active), global);
    active.setProjectRoot(a);
    assert.equal(id(active), original);
    process.env.CLASP_PROVIDER_MODEL = "environment-override";
    active.setProjectRoot(b);
    assert.notEqual(id(active), expected);
    assert.equal(id(active), id(session(a)));
    const injected = new MockProvider();
    const explicit = session(a, injected);
    explicit.setProjectRoot(b);
    assert.deepEqual(explicit.getProviderCapabilities(), injected.capabilities());
    await new Promise<void>(resolve => setImmediate(resolve));
    console.log("Project, global and environment configuration follow fresh-session provider identity. Explicit injection preserved.");
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
if (require.main === module) void main().catch(error => { console.error(error); process.exitCode = 1; });
