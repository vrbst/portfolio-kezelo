/** The JSON object in a model answer that may carry text around it. */
export function extractJson(output: unknown): unknown {
  if (typeof output !== "string") return output;
  const from = output.indexOf("{");
  const to = output.lastIndexOf("}");
  if (from < 0 || to < from) throw new Error("A válaszban nincs JSON-objektum.");
  return JSON.parse(output.slice(from, to + 1));
}
