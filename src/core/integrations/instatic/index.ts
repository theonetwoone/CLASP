// Optional Instatic CMS integration — enable in SETUP.
// Delete this folder + wire points listed in README.md to remove entirely.

export {
  DEFAULT_INSTATIC,
  isInstaticEnabled,
  normalizeInstaticConfig,
  type InstaticConfig,
} from "./types";
export { instaticConstraint, isInstaticSiteAsk } from "./intent";
export {
  installInstatic,
  installManagedBun,
  managedBunPath,
  managedBunRoot,
  BUN_INSTALL_SCRIPT,
  startInstatic,
  statusInstatic,
  stopInstatic,
  whichBun,
} from "./process";
export { registerInstaticTools } from "./tools";
export { adminUrl, instaticDependenciesReady, instaticDir, instaticInstalled } from "./paths";
