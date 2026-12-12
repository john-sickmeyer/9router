import { getProviderConnections, getSettings } from "@/lib/localDb";
import { refreshOpenaiControlCapabilities } from "@/lib/studio/capabilities";
import { isOpenaiPoolEnabled, OPENAI_POOL_MODELS, OPENAI_CURRENT_EFFORTS, OPENAI_METADATA_REVIEWED_AT, OPENAI_METADATA_TTL_MS } from "open-sse/config/openaiPlatform.js";
import { controlStatus } from "@/lib/studio/audit";
import { ultrafastStatus } from "@/lib/studio/ultrafastHealth.js";
import { claudeCreditDashboard } from "@/lib/db/repos/claudeCreditsRepo.js";
import { claudeCreditRecoveryStatus } from "@/lib/studio/claudeCreditRecovery.js";
import { openaiAccountAvailability } from "@/lib/studio/openaiAvailability.js";
import { openaiRecoveryStatus } from "@/lib/studio/openaiRecovery.js";
import { CODEX_EFFORTS, CLAUDE_EFFORTS, CLAUDE_FAST_MODELS, getClaudeExtraUsageAccounts, claudeFastEnabled, STUDIO_VISIBLE_MODELS, STUDIO_CODEX_PICKER_SPEEDS, ASTRA_MODEL, pickerSpeeds, isStudioCuratedCatalogEnabled, CAPABILITY_TTL_MS } from "open-sse/config/studioControls.js";
import { STUDIO_KIMI_MODELS } from "open-sse/config/moonshot.js";
import { STUDIO_GEMINI_MODELS } from "open-sse/config/studioGemini.js";
import { LITHOS_KIMI_ROUTE } from "open-sse/config/lithosai.js";

export const dynamic = "force-dynamic";

export async function GET() {
  const allConnections = await getProviderConnections();
  const settings = await getSettings();
  const extraAccounts = getClaudeExtraUsageAccounts(settings);
  const fastEnabled = claudeFastEnabled(extraAccounts);
  const selected = new Set(extraAccounts.map(a => a.connectionId));
  const connections = allConnections.filter(c => c.isActive !== false);
  // A temporarily suspended pool still advertises the model. Admission
  // returns retryable capacity and its worker keeps checking for recovery.
  const configured = new Set(allConnections.filter(c => c.isActive !== false ||
    (c.provider === "codex" && c.studioUltrafastAutoOff)).map(c => c.provider));
  const choices = [];
  for (const [provider, prefix, models] of [["codex", "cx", CODEX_EFFORTS], ["claude", "cc", CLAUDE_EFFORTS]]) {
    if (!configured.has(provider)) continue;
    for (const [model, efforts] of Object.entries(models)) {
      if (isStudioCuratedCatalogEnabled() && !STUDIO_VISIBLE_MODELS.some(entry => entry.id === `${prefix}/${model}`)) continue;
      const speeds = provider === "codex" ? [...pickerSpeeds(model)] : ["standard"];
      if (provider === "claude" && fastEnabled && CLAUDE_FAST_MODELS.has(model)) speeds.push("fast");
      choices.push({ id: `${prefix}/${model}`, speeds, efforts, ...(provider === "codex" && model === ASTRA_MODEL ? { persistent: true } : {}) });
    }
  }
  return Response.json({
    release: process.env.STUDIO_RELEASE || "development",
    ultrafastHealth: await ultrafastStatus(),
    choices,
    claudeFastConfigured: fastEnabled,
    claudeFableIncludedAccount: settings.studioClaudeFableIncludedAccount || null,
    claudeExtraUsageAccounts: allConnections.filter(c => c.provider === "claude" && c.authType === "oauth")
      .map(c => ({ id: c.id, name: c.email || c.name || c.id, active: c.isActive !== false, selected: selected.has(c.id),
        preferredIncludedFable: c.id === settings.studioClaudeFableIncludedAccount?.connectionId,
        standardFable: c.id === settings.studioClaudeFableStandardExtraUsageAccount?.connectionId,
        standardFableBackup: c.id === settings.studioClaudeFableStandardExtraUsageBackup?.connectionId })),
    connectionIdentities: allConnections.map(c => ({ id: c.id, provider: c.provider })),
    geminiModels: configured.has("vertex") ? STUDIO_GEMINI_MODELS.map(m => m.id) : [],
    kimiModels: connections.some(c => c.provider === "moonshot") ? STUDIO_KIMI_MODELS.map(m => m.id) : [],
    lithosModels: configured.has("lithosai") ? [LITHOS_KIMI_ROUTE] : [],
    poolChoices: isOpenaiPoolEnabled() ? OPENAI_POOL_MODELS.map(id => ({ id,
      speeds: pickerSpeeds(id), persistent: id === ASTRA_MODEL, efforts: OPENAI_CURRENT_EFFORTS })) : [],
    claudeCredits: { ...await claudeCreditDashboard(allConnections), recovery: claudeCreditRecoveryStatus() },
    openaiPool: {
      recovery: openaiRecoveryStatus(),
      allAccounts: allConnections.filter(c => c.provider === "openai" && c.authType === "apikey").map(openaiAccountAvailability),
      order: ["api", "codex", "api-fallback", "codex-slow-ultrafast"],
      enabled: isOpenaiPoolEnabled(), priority: ["openai", "codex"],
      metadataReviewedAt: OPENAI_METADATA_REVIEWED_AT,
      metadataStale: Date.now() - Date.parse(OPENAI_METADATA_REVIEWED_AT) > OPENAI_METADATA_TTL_MS,
      accounts: connections.filter(c => c.provider === "openai").map(c => ({
        id: c.id, name: c.name, provider: c.provider,
        checkedAt: c.providerSpecificData?.studioCapabilities?.checkedAt || null,
        catalogStale: !Number.isFinite(Date.parse(c.providerSpecificData?.studioCapabilities?.checkedAt))
          || Date.now() - Date.parse(c.providerSpecificData?.studioCapabilities?.checkedAt) > CAPABILITY_TTL_MS,
      })),
    },
    accounts: connections.filter(c => ["codex", "claude"].includes(c.provider)).map(c => ({
      id: c.id, name: c.name || c.email, provider: c.provider,
      speeds: c.provider === "codex" ? STUDIO_CODEX_PICKER_SPEEDS
        : selected.has(c.id) && c.authType === "oauth" ? (fastEnabled ? ["fast"] : []) : ["standard"],
    })),
    ...await controlStatus(),
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST() {
  const results = await refreshOpenaiControlCapabilities({ force: true });
  return Response.json({ results });
}
