import { CLAUDE_API_HEADERS } from "../shared.js";

// Both auth modes belong to Kimi Code. API Platform keys use `moonshot`.
// CLIProxyAPI parity: client_id, auth.kimi.com device+token, X-Msh-* headers, device_id.
export default {
  id: "kimi",
  priority: 170,
  alias: "kimi",
  // Legacy id + short alias from former kimi-coding registry entry
  aliases: ["kimi-coding", "kmc"],
  display: {
    name: "Kimi Code",
    icon: "psychology",
    color: "#1E3A8A",
    textIcon: "KM",
    website: "https://www.kimi.com/code",
    notice: {
      text: "Kimi Code subscription credentials only. For platform.kimi.ai / platform.moonshot.ai keys, select Kimi API Platform.",
      apiKeyUrl: "https://www.kimi.com/code/console",
      signupUrl: "https://www.kimi.com/code",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  transport: {
    baseUrl: "https://api.kimi.com/coding/v1/messages",
    format: "claude",
    urlSuffix: "?beta=true",
    headers: { ...CLAUDE_API_HEADERS },
    clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
    tokenUrl: "https://auth.kimi.com/api/oauth/token",
    refreshUrl: "https://auth.kimi.com/api/oauth/token",
    auth: {
      combined: true,
      header: "x-api-key",
      scheme: "raw",
      hooks: ["kimiHeaders"],
    },
  },
  // Multi-endpoint: pick the transport matching client sourceFormat to skip translation.
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.kimi.com/coding/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer", hooks: ["kimiHeaders"] },
    },
    {
      format: "claude",
      baseUrl: "https://api.kimi.com/coding/v1/messages",
      urlSuffix: "?beta=true",
      headers: { ...CLAUDE_API_HEADERS },
      auth: { combined: true, header: "x-api-key", scheme: "raw", hooks: ["kimiHeaders"] },
    },
    // Kimi Code natively serves the OpenAI Responses API (Codex wire_api = "responses").
    {
      format: "openai-responses",
      baseUrl: "https://api.kimi.com/coding/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer", hooks: ["kimiHeaders"] },
    },
  ],
  models: [
    { id: "k3", name: "Kimi K3 (Code)" },
    { id: "k3.1-pro", name: "Kimi K3.1 Pro (Code)" },
    { id: "k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed (Code)" },
    // Kimi Code subscription stable ids.
    { id: "kimi-for-coding", name: "Kimi for Coding" },
    { id: "kimi-for-coding-highspeed", name: "Kimi for Coding Highspeed" },
  ],
  serviceKinds: ["llm"],
  oauth: {
    clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
    deviceCodeUrl: "https://auth.kimi.com/api/oauth/device_authorization",
    tokenUrl: "https://auth.kimi.com/api/oauth/token",
    refreshUrl: "https://auth.kimi.com/api/oauth/token",
    // CLIProxyAPI refreshThresholdSeconds = 300
    refreshLeadMs: 300000,
    authorizeDeviceUrl: "https://www.kimi.com/code/authorize_device",
  },
  features: {
    usage: true,
    // API-key connections also hit /v1/usages (x-api-key) — need usageApikey
    // so isUsageEligible + /api/usage allow non-oauth authType.
    usageApikey: true,
  },
};
