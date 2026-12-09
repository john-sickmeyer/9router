import { getProviderConnectionById, updateSettings } from "@/lib/localDb";
import { claudeLoginEmail } from "@/lib/db/repos/connectionsRepo";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh";
import { getClaudeExtraUsageAccounts } from "open-sse/config/studioControls.js";
import { readClaudeOAuthAccount } from "open-sse/services/claudeFastAccount.js";

export async function PUT(request) {
  const body = await request.json().catch(() => null);
  if (typeof body?.connectionId !== "string" || !body.connectionId || typeof body.enabled !== "boolean") {
    return Response.json({ error: "Select a Claude OAuth connection and a routing setting." }, { status: 400 });
  }
  const { connectionId, enabled } = body;
  const mode = body.mode ?? "fast";
  if (!["fast", "fable-standard", "fable-standard-backup", "fable-included"].includes(mode)) return Response.json({ error: "Unknown Claude routing mode." }, { status: 400 });
  let binding;
  if (enabled) {
    const connection = await getProviderConnectionById(connectionId);
    if (connection?.provider !== "claude" || connection.authType !== "oauth" || connection.isActive === false) {
      return Response.json({ error: "Select an active Claude OAuth connection." }, { status: 400 });
    }
    try {
      const credentials = await checkAndRefreshToken("claude", connection);
      const proxy = await resolveConnectionProxyConfig(credentials.providerSpecificData || {});
      const account = await readClaudeOAuthAccount(credentials.accessToken, proxy);
      const email = claudeLoginEmail(connection);
      const storedId = connection.providerSpecificData?.claudeAccountId;
      if (!account?.uuid || (storedId && storedId !== account.uuid)
        || (email && claudeLoginEmail({ email: account.email }) !== email) || (!email && !storedId)) {
        return Response.json({ error: "Reauthorize this connection to verify its Claude account." }, { status: 409 });
      }
      binding = { connectionId, accountUuid: account.uuid };
      if (mode === "fable-included" && email) binding.accountEmail = email;
    } catch {
      return Response.json({ error: "Claude could not verify this account. Try again or reauthorize the connection." }, { status: 502 });
    }
  }
  // Migrate the verified legacy binding on first edit. Independent toggles are atomic.
  let conflict;
  await updateSettings(current => {
    if (mode === "fable-included") {
      if (!enabled && current.studioClaudeFableIncludedAccount?.connectionId !== connectionId) return {};
      return { studioClaudeFableIncludedAccount: binding || null };
    }
    if (mode === "fable-standard") {
      if (!enabled && current.studioClaudeFableStandardExtraUsageAccount?.connectionId !== connectionId) return {};
      const clearBackup = !enabled || current.studioClaudeFableStandardExtraUsageBackup?.connectionId === connectionId;
      return { studioClaudeFableStandardExtraUsageAccount: binding || null,
        ...(clearBackup && { studioClaudeFableStandardExtraUsageBackup: null }) };
    }
    if (mode === "fable-standard-backup") {
      const primary = current.studioClaudeFableStandardExtraUsageAccount;
      if (enabled && (!primary?.accountUuid || !primary.connectionId || primary.connectionId === connectionId)) {
        conflict = "Choose a different primary Standard Fable Extra Usage account first.";
        return {};
      }
      if (!enabled && current.studioClaudeFableStandardExtraUsageBackup?.connectionId !== connectionId) return {};
      return { studioClaudeFableStandardExtraUsageBackup: binding || null };
    }
    const accounts = getClaudeExtraUsageAccounts(current).filter(a => a.connectionId !== connectionId);
    if (binding) accounts.push(binding);
    return { studioClaudeExtraUsageAccounts: accounts };
  });
  if (conflict) return Response.json({ error: conflict }, { status: 409 });
  return Response.json({ connectionId, enabled });
}
