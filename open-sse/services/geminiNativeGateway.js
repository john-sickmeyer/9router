// Preserve the native Vertex response and signed tool history.
function unwrap(value) {
  const native = value;
  if (!native || (!Array.isArray(native.candidates) && !native.promptFeedback && !native.usageMetadata && !native.error)) {
    throw new Error("Invalid Gemini gateway response");
  }
  return native;
}

function unwrapEvents(body) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const send = (event, out) => {
    const fields = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart());
    if (!fields.length) return;
    const data = fields.join("\n");
    if (!data || data.trim() === "[DONE]") return;
    const value = JSON.parse(data);
    const payload = value;
    if (payload && typeof payload === "object" && Object.keys(payload).length === 0) return;
    out.enqueue(encoder.encode(`data: ${JSON.stringify(unwrap(value))}\n\n`));
  };
  const drain = out => {
    let end;
    while ((end = /\r?\n\r?\n/.exec(buffer))) {
      send(buffer.slice(0, end.index), out);
      buffer = buffer.slice(end.index + end[0].length);
    }
  };
  return body.pipeThrough(new TransformStream({
    transform(chunk, out) {
      buffer += decoder.decode(chunk, { stream: true });
      drain(out);
    },
    flush(out) {
      buffer += decoder.decode();
      drain(out);
      if (buffer.trim()) send(buffer, out);
    },
  }));
}

export async function handleStudioGemini(request, native, route, handleChat) {
  const stream = route.action === "streamGenerateContent";
  if (!stream && route.action !== "generateContent") {
    return Response.json({ error: { code: 501, message: "Unsupported Gemini gateway action" } }, { status: 501 });
  }
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  const googleKey = headers.get("x-goog-api-key") || url.searchParams.get("key");
  if (googleKey && !headers.has("authorization")) headers.set("authorization", `Bearer ${googleKey}`);
  url.searchParams.delete("key");
  headers.delete("x-goog-api-key");
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  headers.set("accept", stream ? "text/event-stream" : "application/json");
  const response = await handleChat(new Request(url, {
    method: "POST", headers, signal: request.signal,
    body: JSON.stringify({ ...native, model: route.model, stream }),
  }));
  if (!response.ok) return response;
  const resultHeaders = new Headers(response.headers);
  for (const key of ["content-length", "content-encoding", "etag"]) resultHeaders.delete(key);
  if (stream && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
    return new Response(unwrapEvents(response.body), { headers: resultHeaders });
  }
  try {
    const data = unwrap(await response.json());
    if (stream) {
      resultHeaders.set("content-type", "text/event-stream");
      return new Response(`data: ${JSON.stringify(data)}\n\n`, { headers: resultHeaders });
    }
    return Response.json(data, { headers: resultHeaders });
  } catch {
    return Response.json({ error: { code: 502, message: "Invalid Gemini gateway response" } }, { status: 502 });
  }
}
