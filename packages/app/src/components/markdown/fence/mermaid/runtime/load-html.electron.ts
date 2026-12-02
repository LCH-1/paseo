export async function loadMermaidRuntimeHtml(): Promise<string> {
  // Desktop installations can serve the renderer from a local app bundle.
  const { mermaidRuntimeHtml } = require("./html.gen") as typeof import("./html.gen");
  return mermaidRuntimeHtml;
}
