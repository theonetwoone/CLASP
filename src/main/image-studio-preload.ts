import { contextBridge, ipcRenderer } from "electron";

/**
 * Narrow bridge for the Image Studio window. The renderer never receives Node
 * or filesystem access; it can only ask main to generate inside the current
 * project root and reveal a project-relative output.
 */
contextBridge.exposeInMainWorld("claspStudio", {
  root: () => ipcRenderer.invoke("clasp:image-studio:root"),
  generate: (payload: unknown) => ipcRenderer.invoke("clasp:image-studio:generate", payload),
  reveal: (relativePath: unknown) => ipcRenderer.invoke("clasp:image-studio:reveal", relativePath),
});
