/* CLASP IDE MODE — module bootstrap (owner: Lead).
   Loaded before every ide/* module so registration is available no matter what
   order the classical scripts execute in. Modules may use either form:

     const IDE = window.ClaspIDE;
     IDE.modules.editor = { init(runtime) { return api; } };
     // …or the explicit helper (same result, added for robustness):
     window.ClaspIDE.registerModule("editor", { init(runtime) { return api; } });

   main.js consumes window.ClaspIDE.modules in the contract order. */
(() => {
  "use strict";
  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.version = 1;
  IDE.modules = IDE.modules || {};
  if (typeof IDE.registerModule !== "function") {
    IDE.registerModule = function registerModule(name, definition) {
      if (!name || !definition) return definition;
      IDE.modules[name] = definition;
      return definition;
    };
  }
})();
