const families = {
  Carbon: ["Low", "Medium", "High"],
  Neon: ["Low", "Medium", "High", "XHigh"],
  Hydrogen: ["Low", "Medium", "High", "XHigh"],
};

// Vertex takes the model in the URL and the reasoning level in the request body.
export const STUDIO_GEMINI_MODELS = Object.entries(families).flatMap(([family, levels]) =>
  levels.map(level => ({
    id: `vx/gemini-4-${family.toLowerCase()}-${level.toLowerCase()}`,
    provider: "vertex",
    name: `Gemini 4 ${family} (${level})`,
    upstreamModel: `gemini-4-${family.toLowerCase()}`,
    thinkingLevel: level.toUpperCase(),
  }))
);

const presets = new Map(STUDIO_GEMINI_MODELS.map(row => [row.id.slice(3), row]));
export const studioVertexPreset = name => presets.get(name);

export function googleStudioRoute(parts) {
  // Older Happier chats may still send these eleven saved ag/ selections.
  if (parts.length !== 2 || !["vx", "vertex", "ag", "antigravity"].includes(parts[0])) return null;
  const fields = parts[1].split(":");
  if (fields.length !== 2) return null;
  const preset = studioVertexPreset(fields[0]);
  return preset ? { model: preset.id, action: fields[1] } : null;
}
