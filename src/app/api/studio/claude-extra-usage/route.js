import { getProviderConnectionById, updateSettings } from "@/lib/localDb";
import { claudeLoginEmail } from "@/lib/db/repos/connectionsRepo";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh";
import { getClaudeExtraUsageAccounts } from "open-sse/config/studioControls.js";
import { readClaudeOAuthAccount } from "open-sse/services/claudeFastAccount.js";

export async function PUT(request) {
  const body = await request.json().catch(() => null);
  if (typeof body?.connectionId !== "string" || !body.connectionId || typeof body.enabled !== "boolean") {
    return Response.json({ error: "Select a Claude OAuth connection and an Extra Usage setting." }, { status: 400 });
  }
  const { connectionId, enabled } = body;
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
    } catch {
      return Response.json({ error: "Claude could not verify this account. Try again or reauthorize the connection." }, { status: 502 });
    }
  }
  // Migrate the verified legacy binding on first edit. Independent toggles are atomic.
  await updateSettings(current => {
    const accounts = getClaudeExtraUsageAccounts(current).filter(a => a.connectionId !== connectionId);
    if (binding) accounts.push(binding);
    return { studioClaudeExtraUsageAccounts: accounts };
  });
  return Response.json({ connectionId, enabled });
}
