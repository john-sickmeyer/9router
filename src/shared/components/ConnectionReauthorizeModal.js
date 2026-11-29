"use client";

import { useEffect, useRef, useState } from "react";
import Button from "./Button";
import Input from "./Input";
import Modal from "./Modal";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

export default function ConnectionReauthorizeModal({ connection, onClose, onAuthorized }) {
  const endpoint = "/api/providers/" + encodeURIComponent(connection.id) + "/reauthorize";
  const codex = connection.provider === "codex";
  const service = codex ? "OpenAI" : "Claude";
  const [method, setMethod] = useState(codex ? "device" : "browser");
  const [attempt, setAttempt] = useState(null);
  const [generation, setGeneration] = useState(0);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const [quotaStatus, setQuotaStatus] = useState("");
  const authorized = useRef(onAuthorized);
  authorized.current = onAuthorized;
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    const controller = new AbortController();
    setAttempt(null);
    setCode("");
    setError("");
    async function start() {
      const response = await fetch(endpoint, { method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start", method }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not start sign-in.");
      if (!controller.signal.aborted) setAttempt(data);
    }
    start().catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [endpoint, method, generation]);

  async function showSaved(data) {
    setCode("");
    setAttempt(null);
    setError("");
    setSaved(data.email);
    setQuotaStatus("Checking quotas…");
    try {
      const usage = await authorized.current(data.id);
      setQuotaStatus(Object.keys(usage?.quotas || {}).length ? "Quotas refreshed." :
        usage?.message || usage?.error || "Quota data is currently unavailable.");
    } catch { setQuotaStatus("Quota data is currently unavailable."); }
  }

  useEffect(() => {
    if (!attempt?.userCode || (attempt.needsEmail && !email.trim())) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const response = await fetch(endpoint, { method: "POST", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "complete", state: attempt.state, email }) });
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (data.pending && response.status === 202) {
          timer = setTimeout(poll, (data.interval || attempt.interval) * 1000);
        } else if (response.ok) {
          await showSaved(data);
        } else {
          setError(data.error || "Could not complete OpenAI sign-in.");
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err.message);
      }
    }
    timer = setTimeout(poll, attempt.interval * 1000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [endpoint, attempt, email]);

  async function finish(event) {
    event.preventDefault();
    if (saving || !attempt || attempt.userCode) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "complete", state: attempt.state, code, email }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save the login.");
      await showSaved(data);
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  }

  return (
    <Modal isOpen title={codex ? "Reauthorize Codex" : "Reauthorize Claude Code"} onClose={onClose} size="md">
      {saved ? (
        <div className="space-y-4" role="status">
          <p>Login updated for <strong>{saved}</strong>. {quotaStatus}</p>
          <Button onClick={onClose}>Done</Button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={finish}>
          <p className="text-sm">Sign in to {service} as <strong>{attempt?.email || connection.email || connection.name || "the account for this connection"}</strong>.</p>
          {attempt ? (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <a className="font-semibold text-primary underline" href={attempt.authUrl} target="_blank" rel="noopener noreferrer">Open {service} sign-in</a>
                <Button type="button" variant="ghost" size="sm" onClick={() => copy(attempt.authUrl, "reauth-link")}>
                  {copied === "reauth-link" ? "Copied" : "Copy sign-in link"}
                </Button>
              </div>
              {attempt.needsEmail && <Input type="email" label={service + " account email"} aria-label={service + " account email"} required value={email} onChange={e => setEmail(e.target.value)} />}
              {attempt.userCode ? (
                <div className="space-y-2">
                  <p className="text-sm">Enter this code on OpenAI’s sign-in page. Keep this dialog open until the account reconnects.</p>
                  <div className="flex items-center gap-3"><strong className="select-all font-mono text-lg">{attempt.userCode}</strong>
                    <Button type="button" variant="ghost" size="sm" onClick={() => copy(attempt.userCode, "reauth-code")}>{copied === "reauth-code" ? "Copied" : "Copy code"}</Button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-sm">{codex ? "After sign-in, copy the complete localhost address from the browser’s address bar and paste it below." : "Paste the authorization code Claude gives you below."}</p>
                  <Input type="password" label={codex ? "Callback URL" : "Authorization code"} aria-label={codex ? "Callback URL" : "Authorization code"} autoComplete="off" required value={code} onChange={e => setCode(e.target.value)} />
                </>
              )}
            </>
          ) : !error && <p className="text-sm text-text-muted" role="status">Preparing sign-in…</p>}
          {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
          <div className="flex flex-wrap gap-2">
            {(!codex || method === "browser") && <Button type="submit" loading={saving} disabled={!attempt || !code.trim() || (attempt.needsEmail && !email.trim())}>Save login</Button>}
            {error && <Button type="button" variant="secondary" onClick={() => setGeneration(n => n + 1)}>Start fresh sign-in</Button>}
            {codex && <Button type="button" variant="ghost" disabled={saving} onClick={() => setMethod(method === "device" ? "browser" : "device")}>{method === "device" ? "Use browser callback" : "Use device code"}</Button>}
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
