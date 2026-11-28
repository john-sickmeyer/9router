import { getProviderConnections, getOpenaiCreditBalance } from "@/lib/localDb";
import { refreshOpenaiControlCapabilities } from "@/lib/studio/capabilities";
import { isOpenaiPoolEnabled, OPENAI_POOL_MODELS, OPENAI_CURRENT_EFFORTS, OPENAI_METADATA_REVIEWED_AT, OPENAI_METADATA_TTL_MS } from "open-sse/config/openaiPlatform.js";
import { controlStatus } from "@/lib/studio/audit";
import { ultrafastStatus } from "@/lib/studio/ultrafastHealth.js";
import { claudeCreditDashboard } from "@/lib/db/repos/claudeCreditsRepo.js";
import { claudeCreditRecoveryStatus } from "@/lib/studio/claudeCreditRecovery.js";
import { getOpenaiAdminBalances } from "@/lib/studio/openaiAdminBalance.js";
import { CODEX_EFFORTS, CLAUDE_EFFORTS, CLAUDE_FAST_MODELS, CLAUDE_FAST_ENABLED, STUDIO_VISIBLE_MODELS, STUDIO_CODEX_PICKER_SPEEDS, isStudioCuratedCatalogEnabled, CAPABILITY_TTL_MS } from "open-sse/config/studioControls.js";
import { STUDIO_KIMI_MODELS } from "open-sse/config/moonshot.js";
import { LITHOS_KIMI_ROUTE } from "open-sse/config/lithosai.js";

export const dynamic = "force-dynamic";

export async function GET() {
  const allConnections = await getProviderConnections();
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
      const speeds = provider === "codex" ? [...STUDIO_CODEX_PICKER_SPEEDS] : ["standard"];
      if (provider === "claude" && CLAUDE_FAST_ENABLED && CLAUDE_FAST_MODELS.has(model)) speeds.push("fast");
      choices.push({ id: `${prefix}/${model}`, speeds, efforts });
    }
  }
  return Response.json({
    release: process.env.STUDIO_RELEASE || "development",
    ultrafastHealth: await ultrafastStatus(),
    choices,
    connectionIdentities: allConnections.map(c => ({ id: c.id, provider: c.provider })),
    kimiModels: connections.some(c => c.provider === "moonshot") ? STUDIO_KIMI_MODELS.map(m => m.id) : [],
    lithosModels: configured.has("lithosai") ? [LITHOS_KIMI_ROUTE] : [],
    poolChoices: isOpenaiPoolEnabled() ? OPENAI_POOL_MODELS.map(id => ({ id,
      speeds: ["standard", "fast", "ultrafast"], efforts: OPENAI_CURRENT_EFFORTS })) : [],
    claudeCredits: { ...await claudeCreditDashboard(allConnections), recovery: claudeCreditRecoveryStatus() },
    openaiPool: {
      credit: await getOpenaiCreditBalance(),
      // Cached admin-key balances for every OpenAI connection, including paused ones. No network here.
      balances: await getOpenaiAdminBalances(allConnections),
      allAccounts: allConnections.filter(c => c.provider === "openai").map(c => ({ id: c.id, name: c.name, isActive: c.isActive !== false,
        billing: c.studioBillingState || null, paidUsage: c.studioOpenaiOverage?.enabled === true })),
      order: ["api-credits", "codex", "api-paid-usage", "codex-slow-ultrafast"],
      enabled: isOpenaiPoolEnabled(), priority: ["openai", "codex"],
      metadataReviewedAt: OPENAI_METADATA_REVIEWED_AT,
      metadataStale: Date.now() - Date.parse(OPENAI_METADATA_REVIEWED_AT) > OPENAI_METADATA_TTL_MS,
      accounts: connections.filter(c => c.provider === "openai").map(c => ({
        id: c.id, name: c.name, provider: c.provider,
        billing: c.studioBillingState || null,
        checkedAt: c.providerSpecificData?.studioCapabilities?.checkedAt || null,
        catalogStale: !Number.isFinite(Date.parse(c.providerSpecificData?.studioCapabilities?.checkedAt))
          || Date.now() - Date.parse(c.providerSpecificData?.studioCapabilities?.checkedAt) > CAPABILITY_TTL_MS,
      })),
    },
    accounts: connections.filter(c => ["codex", "claude"].includes(c.provider)).map(c => ({
      id: c.id, name: c.name || c.email, provider: c.provider,
      speeds: c.provider === "codex" ? STUDIO_CODEX_PICKER_SPEEDS : ["standard"],
    })),
    ...await controlStatus(),
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST() {
  const results = await refreshOpenaiControlCapabilities({ force: true });
  return Response.json({ results });
}
