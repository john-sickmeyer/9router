import { getProviderConnections, getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { openaiAccountAvailability } from "@/lib/studio/openaiAvailability.js";
import { openaiRecoveryStatus } from "@/lib/studio/openaiRecovery.js";

export const dynamic = "force-dynamic";

export async function GET() {
  const connections = await getProviderConnections({ provider: "openai" });
  return Response.json({ accounts: connections.filter(c => c.authType === "apikey").map(openaiAccountAvailability),
    recovery: openaiRecoveryStatus() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request) {
  const body = await request.json().catch(() => null);
  if (body?.action !== "set-fallback-only" || typeof body.connectionId !== "string" || typeof body.enabled !== "boolean") {
    return Response.json({ error: "Expected an API connection and routing preference." }, { status: 400 });
  }
  const c = await getProviderConnectionById(body.connectionId);
  if (c?.provider !== "openai" || c.authType !== "apikey") return Response.json({ error: "OpenAI API connection not found." }, { status: 404 });
  const saved = await updateProviderConnection(c.id, { studioOpenaiFallbackOnly: body.enabled });
  if (!saved) return Response.json({ error: "OpenAI API connection was removed." }, { status: 404 });
  return Response.json({ account: openaiAccountAvailability(saved) });
}
