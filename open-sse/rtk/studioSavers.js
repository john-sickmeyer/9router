import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { extractClientSessionId } from "../utils/sessionManager.js";

const releaseId = /^[0-9a-f]{64}$/;
const domains = new Set(["general", "finance", "pricing", "legal", "development", "handoff", "search"]);
const bundles = new Map();
export const studioSaverRoot = () => process.env.STUDIO_SAVER_ROOT
  || path.join(process.env.DATA_DIR || path.join(homedir(), ".9router"), "token-savers");

function active(root) {
  const id = path.basename(readlinkSync(path.join(root, "current")));
  if (!releaseId.test(id)) throw new Error("Invalid token saver release");
  return id;
}

function bundle(root, id) {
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
    const { id, manifest, quality } = bundle(root, active(root));
    return { installed: true, id, versions: manifest.versions, profiles: quality.profiles, levels: quality.levels, results: quality.summary, update: status };
  } catch { return { installed: false, update: status }; }
}

function conversation(body) {
  const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  const user = items.find((m) => m?.role === "user");
  const text = typeof body.input === "string" ? body.input : typeof user?.content === "string" ? user.content
    : user?.content?.find?.((part) => part?.type === "text" || part?.type === "input_text")?.text;
  const command = typeof text === "string" ? /^\s*\/saver\s+(finance|pricing|legal|development|handoff|search|general|off)\b/i.exec(text)?.[1]?.toLowerCase() : null;
  const resumed = Boolean(body.previous_response_id) || items.some((m) => ["assistant", "tool", "function"].includes(m?.role)
    || ["function_call", "function_call_output", "reasoning", "custom_tool_call", "custom_tool_call_output"].includes(m?.type));
  return { command, resumed };
}

function selection(quality, domain, settings) {
  if (domain === "off") return ["off", "full"];
  if (settings.managed) {
    const profile = domains.has(domain) ? domain : "general";
    return [quality.profiles[profile] || "off", quality.levels?.[profile] || "full"];
  }
  const requested = settings.verified ? (settings.headroom ? "headroom" : "off")
    : settings.ponytail ? "ponytail" : settings.caveman ? "caveman" : settings.rtk ? "rtk" : settings.headroom ? "headroom" : "off";
  const level = requested === "ponytail" ? settings.ponytailLevel : requested === "caveman" ? settings.cavemanLevel : "full";
  return quality.allowed[requested]?.includes(level) ? [requested, level] : ["off", "full"];
}

export function selectStudioSaver({ body, headers = {}, apiKey, model, provider, settings, root = studioSaverRoot() }) {
  try {
    if (headers["x-9router-token-saver"]?.toLowerCase() === "off") return null;
    if (!settings.managed && !(settings.headroom || settings.rtk || settings.caveman || settings.ponytail)) return null;
    const { command, resumed } = conversation(body);
    const domain = String(headers["x-9router-token-saver-profile"] || command || "general").toLowerCase();
    const session = extractClientSessionId(headers, body, "openai-platform", false);
    let pin;
    if (session) {
      const key = createHash("sha256").update(JSON.stringify([apiKey || "", session])).digest("hex");
      const pins = path.join(root, "sessions");
      mkdirSync(pins, { recursive: true, mode: 0o700 });
      const file = path.join(pins, key);
      try { pin = readlinkSync(file); } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const current = bundle(root, active(root));
        const tested = ["codex", "openai"].includes(provider) && current.quality.models?.includes(model);
        const [mode, level] = resumed || !tested ? ["off", "full"] : selection(current.quality, domain, settings);
        try { symlinkSync([current.id, mode, level].join("."), file); } catch (e) { if (e.code !== "EEXIST") throw e; }
        pin = readlinkSync(file);
      }
    } else {
      if (resumed) return null;
      const current = bundle(root, active(root));
      pin = [current.id, ...selection(current.quality, domain, settings)].join(".");
    }
    const [id, mode, level] = pin.split(".");
    if (mode === "off") return null;
    const pinned = bundle(root, id);
    if (!["codex", "openai"].includes(provider) || !pinned.quality.models?.includes(model)) return null;
    if (!pinned.quality.allowed[mode]?.includes(level)) return null;
    return { id, mode, level, prompt: pinned.prompts[mode]?.[level],
      url: "http://127.0.0.1:8787/bundles/" + id + (mode === "rtk" ? "/rtk" : "") };
  } catch { return null; }
}
