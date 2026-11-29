import { CREDIT_PROBE } from "open-sse/config/claudeCredits.js";
import { probeClaudeCreditKey } from "open-sse/services/claudeCredits.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { claimClaudeCreditProbe, finishClaudeCreditProbe } from "@/lib/db/repos/claudeCreditsRepo.js";
import { saveRequestUsage } from "@/lib/db/repos/usageRepo.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { isControlDraining } from "./audit.js";

const runtime = globalThis[Symbol.for("9router.studio.claudeCreditRecovery")] ||= { timer: null, lastScanAt: null };

async function probeConnection(claim) {
  const proxy = await resolveConnectionProxyConfig(claim.providerSpecificData);
  return probeClaudeCreditKey(claim.apiKey, (url, options) => proxyAwareFetch(url, options, proxy));
}

export async function runClaudeCreditRecovery({ claimNext = claimClaudeCreditProbe, probe = probeConnection,
  finish = finishClaudeCreditProbe, recordUsage = saveRequestUsage, draining = isControlDraining } = {}) {
  while (!draining()) {
    const claim = await claimNext();
    if (!claim) {
      runtime.lastScanAt = new Date().toISOString();
      return;
    }
    let result;
    try {
      result = await probe(claim);
    } catch {
      result = { ok: false, status: null };
    }
    if (result.model) runtime.lastProbeModel = result.model;
    if (result.usage && result.model) {
      await recordUsage({ provider: "anthropic", model: result.model, connectionId: claim.keyId,
        claudeCreditRevision: claim.revision, endpoint: "claude-credit-recovery", tokens: result.usage });
    }
    await finish(claim, result);
  }
}

export function startClaudeCreditRecovery() {
  if (runtime.timer) return;
  const schedule = delay => {
    runtime.timer = setTimeout(async () => {
      try {
        await runClaudeCreditRecovery();
      } catch {
        console.warn("[Studio] Claude credit recovery scan could not finish");
      } finally {
        schedule(CREDIT_PROBE.tickMs);
      }
    }, delay);
    runtime.timer.unref?.();
  };
  schedule(5000);
}

export function claudeCreditRecoveryStatus() {
  return { running: Boolean(runtime.timer), lastScanAt: runtime.lastScanAt, model: runtime.lastProbeModel ?? null,
    modelSource: "anthropic-models-api", preferredLines: CREDIT_PROBE.lines };
}
