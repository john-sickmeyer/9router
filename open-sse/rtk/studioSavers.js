import { readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const releaseId = /^[0-9a-f]{64}$/;
const bundles = new Map();
export const studioSaverRoot = () => process.env.STUDIO_SAVER_ROOT
  || path.join(process.env.DATA_DIR || path.join(homedir(), ".9router"), "token-savers");

function activeBundle(root) {
  const id = path.basename(readlinkSync(path.join(root, "current")));
  if (!releaseId.test(id)) throw new Error("Invalid token saver release");
  const dir = path.join(root, "releases", id);
  if (!bundles.has(dir)) {
    const read = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    const value = { id, manifest: read("manifest.json"), quality: read("quality.json"), prompts: read("prompts.json") };
    if (bundles.size >= 16) bundles.delete(bundles.keys().next().value);
    bundles.set(dir, value);
  }
  return bundles.get(dir);
}

export function studioSaverStatus(root = studioSaverRoot()) {
  let status = null;
  try { status = JSON.parse(readFileSync(path.join(root, "status.json"), "utf8")); } catch {}
  try {
    const { id, manifest, quality } = activeBundle(root);
    return { installed: true, id, versions: manifest.versions, fixedSettings: quality.fixedSettings || null, update: status };
  } catch { return { installed: false, update: status }; }
}

function step(id, method) {
  const suffix = method === "headroom" ? "" : "/" + method;
  return { method, url: "http://127.0.0.1:8787/bundles/" + id + suffix };
}

function fixed(bundle, model, route) {
  const profile = bundle.quality.fixedSettings;
  if (profile?.version !== 1 || !profile.routes?.[model]?.includes(route)) return null;
  const { headroom, caveman, rtk, ponytail } = profile.tools;
  if (!["verified-tables", "off"].includes(headroom.mode) || !["verified-toon", "off"].includes(caveman.tables)
    || !["verified-search", "off"].includes(rtk.mode)
    || (headroom.mode !== "off" && caveman.tables !== "off")) return null;
  const steps = [];
  if (headroom.mode !== "off") steps.push(step(bundle.id, "headroom"));
  if (caveman.tables !== "off") steps.push(step(bundle.id, "caveman-data"));
  if (rtk.mode !== "off") steps.push(step(bundle.id, "rtk"));
  const prompts = [];
  for (const [tool, level] of [["ponytail", ponytail.coding], ["caveman", caveman.writing]]) {
    if (level === "off") continue;
    const instruction = bundle.prompts[tool]?.[level];
    if (!["lite", "full", "ultra"].includes(level) || !instruction) return null;
    prompts.push(instruction);
  }
  return { id: bundle.id, mode: "fixed", steps, prompt: prompts.join("\n\n") };
}

function manual(bundle, settings, model, route) {
  const mode = settings.verified ? (settings.headroom ? "headroom" : null)
    : settings.ponytail ? "ponytail" : settings.caveman ? "caveman" : settings.rtk ? "rtk" : settings.headroom ? "headroom" : null;
  if (!mode) return null;
  const level = mode === "ponytail" ? settings.ponytailLevel : mode === "caveman" ? settings.cavemanLevel : "full";
  const benchmark = { ponytail: "development", caveman: "handoff", rtk: "search", headroom: "general" }[mode];
  if (!bundle.quality.controls?.[benchmark]?.[mode + ":" + level]?.[model]?.includes(route)) return null;
  return { id: bundle.id, mode, level, steps: ["headroom","rtk"].includes(mode) ? [step(bundle.id, mode)] : [],
    prompt: bundle.prompts[mode]?.[level] };
}

// Only installation settings and tested transport controls are inputs. Topics,
// transcript contents and session history cannot select a different profile.
export function selectStudioSaver({ headers = {}, model, provider, tier, effort, settings, root = studioSaverRoot() }) {
  try {
    if (headers["x-9router-token-saver"]?.toLowerCase() === "off") return null;
    if (!settings.managed && !(settings.headroom || settings.rtk || settings.caveman || settings.ponytail)) return null;
    const bundle = activeBundle(root);
    const route = [provider, tier, effort].join("/");
    return settings.managed ? fixed(bundle, model, route) : manual(bundle, settings, model, route);
  } catch { return null; }
}
