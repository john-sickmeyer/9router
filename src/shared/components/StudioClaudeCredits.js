"use client";

import { useState } from "react";
import Link from "next/link";

const offlineReasons = {
  balance: "provider refused credit", credentials: "credentials refused",
  capacity: "provider capacity unavailable", "grant-expired": "recorded grant expired",
  "estimate-exhausted": "estimated balance exhausted", "unpriced-usage": "usage could not be priced",
};

const probeReasons = {
  "catalog": "Could not read the model catalog", "no-suitable-model": "No suitable active Haiku or Sonnet",
  "model-unavailable": "Listed models unavailable", "incomplete-message": "Inference could not be verified",
};

export default function StudioClaudeCredits({ data, reload }) {
  const [accountId, setAccount] = useState("");
  const [keyId, setKey] = useState("");
  const [balance, setBalance] = useState("");
  const [expiry, setExpiry] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  if (!data) return null;

  async function save(payload) {
    setBusy(true);
    try {
      const response = await fetch("/api/studio/claude-credits", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (!response.ok) throw new Error((await response.json()).error);
      await reload();
      setConfirmed(false); setBalance(""); setExpiry(""); setKey(""); setAccount("");
      setMessage(payload.action === "unlink" ? "Link removed." : "Credit routing enabled.");
    } catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  }

  const field = "block w-full border border-border rounded bg-bg p-2 mt-1";
  return <section className="border border-border rounded-xl p-5 space-y-4">
    <h2 className="text-xl font-semibold">Claude API credits</h2>
    <p>Link a Claude account to an API key from its promotional-credit organization.
      Use an explicit Anthropic API model to spend linked Console credits on Fable. Standard Claude sessions use the subscription pool.
      Opus, other Claude models, and Claude Code sessions use the subscription pool.</p>
    <Link className="underline" href="/dashboard/providers/anthropic">Add or test an Anthropic API key</Link>
    {data.links.map(link => {
      const account = data.accounts.find(a => a.id === link.accountId);
      const key = data.keys.find(k => k.id === link.keyId);
      const status = link.status === "paused" ? "Paused. Check accounts and relink a replaced key."
        : link.status === "offline" ? `Offline (${offlineReasons[link.offlineReason] || "provider unavailable"}). Next check ${new Date(link.retryAt).toLocaleString()}`
        : link.status === "cooldown" ? `Capacity cooldown until ${new Date(link.cooldownUntil).toLocaleString()}`
        : "Online";
      return <div key={link.keyId} className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <strong>{account?.name || "Removed account"}</strong><span>{key?.name || "Removed key"}</span>
        <span>{status}</span><span>{link.remainingUsd === null ? "Provider-enforced balance" : `Estimated $${link.remainingUsd.toFixed(2)} left`}</span>
        {link.lastProbeAt && <span>Last check {new Date(link.lastProbeAt).toLocaleString()}
          {link.lastProbeModel && ` · ${link.lastProbeModel}`}
          {link.lastProbeStatus && ` · HTTP ${link.lastProbeStatus}`}
          {probeReasons[link.lastProbeReason] && ` · ${probeReasons[link.lastProbeReason]}`}
          {!link.lastProbeStatus && !probeReasons[link.lastProbeReason] && " · No response"}</span>}
        {link.expiresAt && <span>Expires {new Date(link.expiresAt).toLocaleString()}</span>}
        <button disabled={busy} className="underline" onClick={() => save({ action: "unlink", keyId: link.keyId })}>Unlink</button>
      </div>;
    })}
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); save({ action: "link", keyId, accountId,
      promoOnly: confirmed, balanceUsd: balance === "" ? null : Number(balance),
      expiresAt: expiry ? new Date(expiry).toISOString() : null }); }}>
      <div className="grid gap-3 md:grid-cols-2">
        <label>Claude account<select className={field} required value={accountId} onChange={e => setAccount(e.target.value)}>
          <option value="">Select account</option>{data.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <label>Anthropic API key<select className={field} required value={keyId} onChange={e => setKey(e.target.value)}>
          <option value="">Select saved key</option>{data.keys.map(k => <option key={k.id} value={k.id}>{k.name}</option>)}</select></label>
      </div>
      <label className="block"><input type="checkbox" checked={confirmed} required onChange={e => setConfirmed(e.target.checked)} /> This key belongs to the selected account’s Console organization. It has only promotional credits, with auto-reload off and no invoiced billing.</label>
      <details><summary>Track the remaining grant in Studio (optional)</summary>
        <p className="text-sm text-text-muted my-2">Studio subtracts observed usage from a recorded grant. Every seven days, an offline key gets a small inference check using an active model from its Anthropic catalog. Studio tries Haiku first, then Sonnet. A successful check restores Fable routing. An exhausted or expired estimate stays unknown until you enter a new amount.</p>
        <div className="grid gap-3 md:grid-cols-2">
          <label>Remaining USD<input className={field} type="number" step="0.01" min="0" required={Boolean(expiry)} value={balance} onChange={e => setBalance(e.target.value)} /></label>
          <label>Expiry in local time<input className={field} type="datetime-local" required={balance !== ""} value={expiry} onChange={e => setExpiry(e.target.value)} /></label>
        </div></details>
      <button className="border border-border rounded px-4 py-2" disabled={busy || !confirmed}>Save credit link</button>
      <span className="ml-3" role="status">{message}</span>
    </form>
  </section>;
}
