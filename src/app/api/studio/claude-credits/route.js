import { saveClaudeCreditLink } from "@/lib/db/repos/claudeCreditsRepo.js";

export async function POST(request) {
  try {
    await saveClaudeCreditLink(await request.json());
    return Response.json({ saved: true });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 400 });
  }
}
