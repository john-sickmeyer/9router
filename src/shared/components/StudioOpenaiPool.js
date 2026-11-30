"use client";

import { useState } from "react";

const dateTime = value => new Date(value).toLocaleString();
export default function StudioOpenaiPool({ pool, reload }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState("");
  if (!pool?.enabled) return null;
  async function updatePreference(account) {
    setBusy(account.id); setError("");
    try {
      const response = await fetch("/api/studio/openai-pool", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set-fallback-only", connectionId: account.id, enabled: !account.fallbackOnly }) });
      if (!response.ok) throw new Error((await response.json()).error || "Could not update routing.");
      await reload();
    } catch (err) { setError(err.message); }
    finally { setBusy(null); }
  }
  return <section className="border border-border rounded-xl p-5 space-y-3" aria-label="OpenAI API availability">
    <h2 className="text-xl font-semibold">OpenAI API availability</h2>
    <p className="text-sm text-text-muted">New sessions share available API accounts and keep their account across turns. When OpenAI reports exhausted quota or invalid credentials, 9Router tries the other eligible accounts and checks the offline account again in seven days.</p>
    {pool.allAccounts.length === 0 && <p>No OpenAI Platform API accounts are connected.</p>}
    {pool.allAccounts.map(account => <div key={account.id} className="border-t border-border pt-3 flex flex-wrap items-center justify-between gap-3">
      <div><p className="font-medium">{account.name}</p>
        <p className="text-sm capitalize">{account.status}{account.reason && " · " + account.reason}{account.code && " (" + account.code + ")"}</p>
        {account.lastCheckedAt && <p className="text-sm text-text-muted">Last check {dateTime(account.lastCheckedAt)}{account.lastCheckModel && " · " + account.lastCheckModel}{account.lastCheckStatus && " · HTTP " + account.lastCheckStatus}</p>}
        {account.isActive && account.nextCheckAt && <p className="text-sm">Next availability check {dateTime(account.nextCheckAt)}</p>}
      </div>
      <label className="text-sm"><input type="checkbox" className="mr-2" checked={account.fallbackOnly} disabled={busy !== null}
        onChange={() => updatePreference(account)} />Route after Codex OAuth</label>
    </div>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
