import { studioSaverStatus } from "../../../../../open-sse/rtk/studioSavers.js";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(studioSaverStatus(), { headers: { "Cache-Control": "no-store" } });
}
