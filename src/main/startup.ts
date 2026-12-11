// Small boot seam: optional integrations must not keep the application window hidden.
export async function bootDesktop(deps: {
  initialize(): Promise<void>;
  createWindow(): void;
  registerEmergencyStop(): void;
  connectOptional(): Promise<unknown>;
  report(error: unknown, fatal: boolean): void;
}): Promise<void> {
  try {
    await deps.initialize();
    deps.createWindow();
  } catch (error) { deps.report(error, true); return; }
  try { deps.registerEmergencyStop(); }
  catch (error) { deps.report(error, false); }
  try { await deps.connectOptional(); }
  catch (error) { deps.report(error, false); }
}
