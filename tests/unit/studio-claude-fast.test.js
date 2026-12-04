import { describe, expect, it, vi } from "vitest";
import { verifyClaudeFastIdentity } from "../../open-sse/services/claudeFastAccount.js";
import { observeControlResponse } from "../../open-sse/services/controlResponse.js";
import * as transport from "../../open-sse/utils/proxyFetch.js";

const model = "claude-fable-5-2";
const account = { connectionId: "authorized-row", accountUuid: "verified-provider-identity" };
const controls = { provider: "claude", model, tier: "priority", claudeFastAccount: account, pickerModel: model + "@fast" };
const credentials = { connectionId: account.connectionId, accessToken: "test-token", studioControls: controls };
const headers = { authorization: "Bearer test-token" };

describe("Claude Fast account identity and selected model", () => {
  it("verifies the provider identity before billing and rechecks it on token rotation", async () => {
    const lookup = vi.spyOn(transport, "proxyAwareFetch").mockResolvedValueOnce(Response.json({ account: { uuid: account.accountUuid } }))
      .mockResolvedValueOnce(Response.json({ account: { uuid: "different-user" } }));
    try {
      const verify = (c, h) => verifyClaudeFastIdentity("claude", { model }, c, h);
      await expect(verify({ ...credentials, connectionId: "other-row" }, headers)).rejects.toThrow(/designated/);
      await expect(verify(credentials, { ...headers, "x-api-key": "wrong" })).rejects.toThrow(/designated/);
      expect(lookup).not.toHaveBeenCalled();
      await verify(credentials, headers);
      await verify(credentials, headers);
      expect(lookup).toHaveBeenCalledTimes(1);
      await expect(verify({ ...credentials, accessToken: "reconnected" }, { authorization: "Bearer reconnected" })).rejects.toThrow(/identity/);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally { lookup.mockRestore(); }
  });
  it("reports the Fast model selection and preserves signed SSE content and verified speed", async () => {
    const start = { type: "message_start", message: { model, usage: { speed: "fast" } } };
    const signed = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"opaque+/="}}\n\n';
    const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const wire = "event: message_start\ndata: " + JSON.stringify(start) + "\n\n" + signed + stop;
    const result = await observeControlResponse(new Response(wire, { headers: { "Content-Type": "text/event-stream" } }), controls);
    const text = await result.text();
    expect(text).toContain('"model":"claude-fable-5-2@fast"');
    expect(text).toContain(signed + stop);
    await expect(observeControlResponse(Response.json({ type: "message", model, usage: { speed: "standard" } }), controls)).rejects.toThrow(/Fast mode/);
  });
});
