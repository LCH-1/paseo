export async function loadMermaidRuntimeHtml(): Promise<string> {
  const { mermaidRuntimeHtml } = await import("./html.gen");
  return mermaidRuntimeHtml;
}
