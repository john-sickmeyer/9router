import { CONTROL_EVENTS as E, MAX_CONTROL_FRAME_BYTES, SPEEDS, CODEX_UNCONFIRMED_SPEED_WARNING } from "../config/studioControls.js";
import { createUltrafastMeasurement } from "./ultrafastMeasurement.js";

// Inspect only envelope metadata. Tool calls, output, and reasoning are never logged.
// Keep sent controls distinct from provider confirmation. ChatGPT's Codex backend
// can return default even when controlled measurements show acceleration.
export async function observeControlResponse(response, controls, onEvent = async () => {}, billingContext, speedSample = null) {
  if (!controls || !response.ok) return response;
  const codex = controls.provider === "codex";
  const openai = controls.provider === "openai";
  const responses = codex || openai;
  let chatFinished = false;
  const expected = controls.tier;
  const measurement = responses && speedSample && (expected === "ultrafast" || typeof speedSample.expectedText === "string") ? createUltrafastMeasurement(speedSample.expectedText ?? null) : null;
  const upstreamId = measurement && (response.headers.get("x-request-id") || response.headers.get("x-oai-request-id"));
  let reportedTier = null;
  let reportedEffort = null;
  let reportedModel = null;
  let earlyPending = false;
  let terminal = false;
  let failed = false;
  let cancelled = false;
  const reject = async (message) => {
    failed = true;
    await onEvent({ state: "failed", reportedTier, reportedEffort, error: message });
    throw new Error(message);
  };
  const complete = async () => {
    if (terminal) return reject("Duplicate upstream completion");
    const unconfirmedCodexSpeed = responses && expected && expected !== "default" && reportedTier === "default";
    if (expected && expected !== "default" && reportedTier !== expected) {
      if (!unconfirmedCodexSpeed) return reject(`Requested ${expected}, but upstream reported ${reportedTier || "no speed"}`);
    }
    if (reportedEffort && controls.effort && reportedEffort !== controls.effort) {
      return reject(`Requested effort ${controls.effort}, but upstream reported ${reportedEffort}`);
    }
    terminal = true;
    await onEvent({ state: "completed", reportedTier, reportedEffort, speedVerified: Boolean(expected && reportedTier === expected),
      ...(measurement ? { delivery: { ...await measurement.finish(), reportedModel,
        upstreamRequestId: typeof upstreamId === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(upstreamId) ? upstreamId : null } } : {}),
      ...(unconfirmedCodexSpeed ? { warning: codex ? CODEX_UNCONFIRMED_SPEED_WARNING : "OpenAI reported Standard for an accelerated request; served speed is unconfirmed." } : {}) });
  };
  const inspect = async (data, eventType, readAt) => {
    const type = data.type || eventType;
    if (eventType && data.type && eventType !== data.type) return reject("Conflicting upstream event types");
    measurement?.observe(eventType && !data.type ? { ...data, type:eventType } : data, readAt);
    if (measurement && !earlyPending && measurement.dueForLiveCheck()) {
      earlyPending = true;
      void measurement.finish(false).then(async delivery => {
        if (Number.isFinite(delivery.tps) && !cancelled && !failed && !terminal) {
          await onEvent({ state:"ultrafast-live-sample",
            delivery:{ ...delivery, reportedModel, partial:true } });
        }
      }).catch(() => {}).finally(() => { earlyPending = false; });
    }
    if ([E.error, E.failed, E.incomplete].includes(type)) return reject("Upstream response failed or was incomplete");
    const envelope = responses ? data.response || data : data.message || data;
    if (measurement && typeof envelope.model === "string") reportedModel = envelope.model.slice(0,100);
    if (responses && ["failed", "incomplete"].includes(envelope.status)) return reject("Upstream response did not complete successfully");
    const speed = responses ? envelope.service_tier : envelope.usage?.speed || data.usage?.speed;
    if (openai && billingContext) {
      if (speed) Object.assign(billingContext, { serviceTier: speed, serviceTierSource: "reported" });
      if (envelope.usage) billingContext.usage = envelope.usage;
    }
    if (speed) reportedTier = SPEEDS[speed] || speed;
    if (controls.claudeFastAccount && speed && speed !== "fast") return reject("Anthropic did not serve the requested Fast mode.");
    reportedEffort = envelope.reasoning?.effort || envelope.output_config?.effort || reportedEffort;
    if (openai && data.choices?.some(choice => choice.finish_reason)) chatFinished = true;
    if ((responses && [E.completed, E.done].includes(type)) || (!responses && type === E.messageStop)) {
      if (responses && envelope.status && envelope.status !== "completed") return reject("Upstream response did not complete successfully");
      await complete();
    }
  };
  // Codex forces SSE, including when its gateway omits/mislabels content-type.
  // Match the existing Responses converter's transport rule, not just the header.
  if (!codex && !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); await inspect(parsed); if (!terminal) await complete(); }
    catch (error) { if (!failed) await reject("Invalid upstream JSON response"); throw error; }
    if (controls.pickerModel && parsed.model === controls.model) {
      const headers = new Headers(response.headers);
      headers.delete("content-length"); headers.delete("content-encoding");
      return Response.json({ ...parsed, model: controls.pickerModel }, { status: response.status, headers });
    }
    return new Response(text, { status: response.status, headers: response.headers });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const frame = async (raw, readAt) => {
    const lines = raw.split(/\r?\n/);
    const data = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
    const event = lines.find(l => l.startsWith("event:"))?.slice(6).trim();
    if (data === "[DONE]") {
      if (openai && chatFinished && !terminal) await complete();
      if (!terminal) await reject("Upstream ended without a verified completion");
    } else if (data) {
      let parsed;
      try { parsed = JSON.parse(data); } catch { return reject("Invalid upstream SSE JSON"); }
      if (terminal) return reject("Upstream sent data after completion");
      await inspect(parsed, event, readAt);
      // Happier reconciles its current selection from message_start.model.
      // Report its public picker ID while leaving every signed content event intact.
      if (controls.pickerModel && (parsed.type || event) === E.messageStart && parsed.message?.model === controls.model) {
        parsed.message.model = controls.pickerModel;
        return [...lines.filter(line => !line.startsWith("data:")), "data: " + JSON.stringify(parsed), "", ""].join("\n");
      }
      // Recent Codex backends use response.done; existing translators expect completed.
      if (codex && (event === E.done || parsed.type === E.done)) {
        parsed.type = E.completed;
        return `event: ${E.completed}\ndata: ${JSON.stringify(parsed)}\n\n`;
      }
    }
    return `${raw}\n\n`;
  };
  let previousPullEnd;
  const stream = new ReadableStream({
    async pull(controller) {
      if (measurement && previousPullEnd !== undefined) measurement.consumerPause(performance.now() - previousPullEnd);
      try {
        let emitted = false;
        while (!emitted) {
        const { done, value } = await reader.read();
        const readAt = measurement ? performance.now() : null;
        buffer += decoder.decode(value, { stream: !done });
        let separator;
        while ((separator = /\r?\n\r?\n/.exec(buffer))) {
          const raw = buffer.slice(0, separator.index);
          buffer = buffer.slice(separator.index + separator[0].length);
          if (raw.length > MAX_CONTROL_FRAME_BYTES) await reject("Upstream SSE frame exceeds inspection limit");
          controller.enqueue(encoder.encode(await frame(raw, readAt)));
          emitted = true;
        }
        if (buffer.length > MAX_CONTROL_FRAME_BYTES) await reject("Upstream SSE frame exceeds inspection limit");
        if (done) {
          if (buffer.trim()) controller.enqueue(encoder.encode(await frame(buffer, readAt)));
          if (!terminal) await reject("Upstream disconnected before completion");
          controller.close();
          return;
        }
        }
      } catch (error) {
        if (cancelled) return;
        // The completion frame already contains the final output and usage.
        // A later socket reset/abort is transport cleanup, not a failed model
        // response. Explicit protocol violations still set failed via reject().
        if (terminal && !failed) {
          await reader.cancel().catch(() => {});
          try { controller.close(); } catch { /* downstream already closed */ }
          return;
        }
        if (!failed) await onEvent({ state: "failed", reportedTier, reportedEffort, error: "Upstream stream interrupted" });
        await reader.cancel().catch(() => {});
        controller.error(error);
      } finally {
        if (measurement) previousPullEnd = performance.now();
      }
    },
    async cancel(reason) {
      cancelled = true;
      // Native Codex closes as soon as it reads response.completed. That is
      // successful consumption, not a cancelled or interrupted model turn.
      if (!terminal && !failed) await onEvent({ state: "cancelled", reportedTier, reportedEffort });
      await reader.cancel(reason);
    },
  });
  const headers = new Headers(response.headers);
  headers.set("content-type", "text/event-stream");
  if (controls.pickerModel) { headers.delete("content-length"); headers.delete("content-encoding"); }
  return new Response(stream, { status: response.status, headers });
}
