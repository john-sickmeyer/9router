const families = {
  Carbon: ["Low", "Medium", "High"],
  Neon: ["Low", "Medium", "High", "XHigh"],
  Hydrogen: ["Low", "Medium", "High", "XHigh"],
};

// Google advertises each reasoning level as a separately routable model.
export const STUDIO_GEMINI_MODELS = Object.entries(families).flatMap(([family, levels]) =>
  levels.map(level => ({
    id: `ag/gemini-4-${family.toLowerCase()}-${level.toLowerCase()}`,
    provider: "antigravity",
    name: `Gemini 4 ${family} (${level})`,
  }))
);

const routes = new Set(STUDIO_GEMINI_MODELS.map(model => model.id));
export function googleStudioRoute(parts) {
  if (parts.length !== 2 || !["ag", "antigravity"].includes(parts[0])) return null;
  const [name, action] = parts[1].split(":");
  const model = `ag/${name}`;
  return routes.has(model) ? { model, action } : null;
}
