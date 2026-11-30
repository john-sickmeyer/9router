import { API_RECOVERY_INTERVAL_MS } from "../../../../open-sse/config/apiAvailability.js";

export function migrateOpenaiAvailability(db, now = Date.now()) {
  db.run("DELETE FROM _meta WHERE key='studioOpenaiCredits'");
  for (const row of db.all("SELECT id,data FROM providerConnections WHERE provider='openai' AND authType='apikey'")) {
    const data = JSON.parse(row.data);
    const legacy = ["studioOpenaiAdmin","studioOpenaiAdminRev","studioOpenaiOverage","studioBillingState"];
    if (!legacy.some(field => Object.hasOwn(data, field))) continue;
    const billing = data.studioBillingState;
    if (billing && !data.studioOpenaiAvailability) {
      const recorded = Date.parse(billing.blockedAt);
      const since = Number.isFinite(recorded) ? recorded : now;
      const next = billing.status === "retry" || !Number.isFinite(recorded) ? now : since + API_RECOVERY_INTERVAL_MS;
      data.studioOpenaiAvailability = { status: "offline", reason: "billing", code: billing.code || "insufficient_quota",
        offlineAt: new Date(since).toISOString(), nextCheckAt: new Date(next).toISOString() };
      data.lastError = "OpenAI API availability check pending.";
    }
    if (data.studioOpenaiOverage?.enabled === true) data.studioOpenaiFallbackOnly = true;
    for (const field of legacy) delete data[field];
    db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify(data), row.id]);
  }
}

export default { version: 2, name: "openai-api-availability", up: migrateOpenaiAvailability };
