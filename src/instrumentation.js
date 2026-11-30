export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    if (process.env.STUDIO_CURATED_CATALOG === "1" && process.env.NEXT_PHASE !== "phase-production-build") {
      const { startClaudeCreditRecovery } = await import("@/lib/studio/claudeCreditRecovery.js");
      startClaudeCreditRecovery();
    }
    if (process.env.STUDIO_OPENAI_POOL_ENABLED === "1" && process.env.NEXT_PHASE !== "phase-production-build") {
      const { startOpenaiRecovery } = await import("@/lib/studio/openaiRecovery.js");
      startOpenaiRecovery();
    }
  }
}
