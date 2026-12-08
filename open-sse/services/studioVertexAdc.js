import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const home = homedir();
const cloudConfig = join(home, ".config", "gcloud");
const adcFile = join(cloudConfig, "application_default_credentials.json");

export async function validateWorkstationVertexProject(projectId) {
  if (typeof projectId !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    throw new Error("Invalid Vertex project ID");
  }
  let config;
  try { config = JSON.parse(await readFile(adcFile, "utf8")); } catch { /* no credentials */ }
  if (config?.type !== "external_account" || config.quota_project_id !== projectId) {
    throw new Error("Vertex project does not match the Studio workstation credentials");
  }
}

// A cold federation refresh can time out. Retry credential acquisition once
// before sending any inference request. Never include gcloud output in an error.
export async function mintWorkstationVertexToken(run = exec) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stdout } = await run(join(home, ".local", "bin", "gcloud"),
        ["auth", "application-default", "print-access-token", "--quiet"], {
          timeout: 30000, maxBuffer: 32768,
          env: { HOME: home, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", CLOUDSDK_CONFIG: cloudConfig, GOOGLE_APPLICATION_CREDENTIALS: adcFile },
        });
      const token = stdout.trim();
      if (!token || /\s/.test(token)) throw new Error();
      return token;
    } catch (error) {
      const timedOut = error?.killed === true || error?.code === "ETIMEDOUT";
      if (timedOut && attempt === 0) continue;
      throw new Error(timedOut ? "Studio Vertex workstation credential refresh timed out"
        : "Studio could not refresh its Vertex workstation credentials");
    }
  }
}

// Keep the access token only in this process. gcloud handles the actual lifetime.
export function createWorkstationTokenSource({ validate = validateWorkstationVertexProject, issue = mintWorkstationVertexToken, now = Date.now } = {}) {
  let cached, pending;
  return async (project, rejectedToken) => {
    await validate(project);
    if (cached?.project === project && cached.until > now() && cached.token !== rejectedToken) return cached.token;
    if (pending?.project === project) return pending.promise;
    const promise = Promise.resolve().then(issue).then(token => {
      cached = { project, token, until: now() + 240000 };
      return token;
    }).finally(() => { if (pending?.promise === promise) pending = undefined; });
    pending = { project, promise };
    return promise;
  };
}

export const getWorkstationVertexToken = createWorkstationTokenSource();
