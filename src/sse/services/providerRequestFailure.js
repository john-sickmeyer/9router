import { markAccountUnavailable } from "./auth.js";
import { noteOpenaiRefusal } from "@/lib/studio/openaiAvailability.js";

export async function markProviderRequestUnavailable(credentials, result, provider, model, errorText = result.error) {
  if (provider === "openai") {
    const kind = await noteOpenaiRefusal(credentials._connection, result);
    if (kind === "billing" || kind === "credentials") return { shouldFallback: true };
    return markAccountUnavailable(credentials.connectionId, result.status, errorText, provider, model, result.resetsAtMs);
  }
  return markAccountUnavailable(credentials.connectionId, result.status, errorText, provider, model);
}
