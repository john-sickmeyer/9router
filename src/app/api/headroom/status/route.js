import { studioSaverStatus } from "../../../../../open-sse/rtk/studioSavers.js";
import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { DEFAULT_HEADROOM_URL, getHeadroomStatus } from "@/lib/headroom/detect";
import { getManagedPid } from "@/lib/headroom/process";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const settings = await getSettings();
    const url = settings.headroomUrl || DEFAULT_HEADROOM_URL;
    const status = await getHeadroomStatus(url);
    const managed = studioSaverStatus();
    if (managed.installed && status.localUrl && url === "http://127.0.0.1:8787") {
      try {
        const response = await fetch(url + "/health", { cache: "no-store", signal: AbortSignal.timeout(3000) });
        const health = await response.json();
        if (response.ok && response.headers.get("x-9router-saver-release") === managed.id && health.mode === "verified-lossless-v1") {
          status.version = health.version;
          status.canStart = false;
          status.extras = { code: false, ml: false };
        }
      } catch {}
    }
    const managedPid = getManagedPid();
    return NextResponse.json({ ...status, url, managedPid });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
