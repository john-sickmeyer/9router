"use client";

import { useEffect, useState } from "react";
import Button from "./Button";
import Input from "./Input";
import Modal from "./Modal";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

export default function ClaudeReauthorizeModal({ connection, onClose, onAuthorized }) {
  const endpoint = "/api/providers/" + encodeURIComponent(connection.id) + "/reauthorize";
  const [attempt, setAttempt] = useState(null);
  const [generation, setGeneration] = useState(0);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const [quotaStatus, setQuotaStatus] = useState("");
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    const controller = new AbortController();
    setAttempt(null);
    setCode("");
    setError("");
    async function start() {
      const response = await fetch(endpoint, { method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start" }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not start Claude sign-in.");
      if (!controller.signal.aborted) setAttempt(data);
    }
    start().catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [endpoint, generation]);

  async function finish(event) {
    event.preventDefault();
    if (saving || !attempt) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "complete", state: attempt.state, code, email }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save the Claude login.");
      setCode("");
      setAttempt(null);
      setSaved(data.email);
      setQuotaStatus("Checking quotas…");
      try {
        const usage = await onAuthorized(data.id);
        setQuotaStatus(Object.keys(usage?.quotas || {}).length ? "Quotas refreshed." :
          usage?.message || usage?.error || "Quota data is currently unavailable.");
      } catch { setQuotaStatus("Quota data is currently unavailable."); }
    } catch (err) {
      setError(err.message);
    } finally { setSaving(false); }
  }

  return (
    <Modal isOpen title="Reauthorize Claude Code" onClose={onClose} size="md">
      {saved ? (
        <div className="space-y-4" role="status">
          <p>Login updated for <strong>{saved}</strong>. {quotaStatus}</p>
          <Button onClick={onClose}>Done</Button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={finish}>
          <p className="text-sm">Sign in to Claude as <strong>{attempt?.email || connection.name || connection.email || "the account for this connection"}</strong>, then paste the code Claude gives you here.</p>
          {attempt ? (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <a className="font-semibold text-primary underline" href={attempt.authUrl} target="_blank" rel="noopener noreferrer">Open Claude sign-in</a>
                <Button type="button" variant="ghost" size="sm" onClick={() => copy(attempt.authUrl, "claude-login")}>
                  {copied === "claude-login" ? "Copied" : "Copy sign-in link"}
                </Button>
              </div>
              {attempt.needsEmail && <Input type="email" label="Claude account email" aria-label="Claude account email" required value={email} onChange={e => setEmail(e.target.value)} />}
              <Input type="password" label="Authorization code" aria-label="Authorization code" autoComplete="off" required value={code} onChange={e => setCode(e.target.value)} />
            </>
          ) : !error && <p className="text-sm text-text-muted" role="status">Preparing sign-in…</p>}
          {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={saving} disabled={!attempt || !code.trim() || (attempt.needsEmail && !email.trim())}>Save login</Button>
            {error && <Button type="button" variant="secondary" onClick={() => setGeneration(n => n + 1)}>Start fresh sign-in</Button>}
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
