import { API_RECOVERY_TICK_MS, API_RECOVERY_INTERVAL_MS } from "open-sse/config/apiAvailability.js";
import { probeOpenaiKey } from "open-sse/services/openaiAvailabilityProbe.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { saveRequestUsage } from "@/lib/db/repos/usageRepo.js";
import { claimOpenaiProbe, finishOpenaiProbe } from "./openaiAvailability.js";
import { isControlDraining } from "./audit.js";

const runtime = globalThis[Symbol.for("9router.studio.openaiRecovery")] ||= { timer: null, lastScanAt: null };
async function probeConnection(connection) {
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  return probeOpenaiKey(connection.apiKey, (url, options) => proxyAwareFetch(url, options, proxy));
}

export async function runOpenaiRecovery({ claimNext = claimOpenaiProbe, finish = finishOpenaiProbe,
  probe = probeConnection, recordUsage = saveRequestUsage, draining = isControlDraining } = {}) {
  while (!draining()) {
    const connection = await claimNext();
    if (!connection) break;
    let result;
    try { result = await probe(connection); }
    catch { result = { ok: false, status: null, reason: "transport" }; }
    await finish(connection, result);
    if (result.usage && result.model) {
      await recordUsage({ provider: "openai", model: result.model, connectionId: connection.id,
        endpoint: "openai-availability", tokens: result.usage, billingContext: { serviceTier: "default" } });
    }
  }
  runtime.lastScanAt = new Date().toISOString();
}

export function startOpenaiRecovery() {
  if (runtime.timer) return;
  const schedule = delay => {
    runtime.timer = setTimeout(async () => {
      try { await runOpenaiRecovery(); }
      catch { console.warn("[Studio] OpenAI availability scan could not finish"); }
      finally { schedule(API_RECOVERY_TICK_MS); }
    }, delay);
    runtime.timer.unref?.();
  };
  schedule(5000);
}

export function openaiRecoveryStatus() {
  return { running: Boolean(runtime.timer), lastScanAt: runtime.lastScanAt,
    recheckIntervalMs: API_RECOVERY_INTERVAL_MS, modelSource: "openai-models-api" };
}
