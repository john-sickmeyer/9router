"use client";

import { useState } from "react";

export default function StudioClaudeExtraUsage({ accounts, reload }) {
  const [saving, setSaving] = useState(null);
  const [message, setMessage] = useState("");
  if (!accounts) return null;

  async function update(account, enabled) {
    setSaving(account.id);
    setMessage("");
    try {
      const res = await fetch("/api/studio/claude-extra-usage", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connectionId: account.id, enabled }),
      });
      if (!res.ok) throw new Error((await res.json()).error || "Could not update Extra Usage.");
      await reload();
      setMessage(`${account.name} ${enabled ? "selected for" : "removed from"} Fast routing.`);
    } catch (error) { setMessage(error.message); }
    finally { setSaving(null); }
  }

  return <section className="border border-border rounded-xl p-5 space-y-3">
    <h2 className="font-semibold">Claude Extra Usage</h2>
    <p className="text-sm text-text-muted">Select the OAuth accounts Fast may use. Enable and fund Extra Usage in Claude for each selected account. Standard requests use other OAuth accounts with included capacity and Extra Usage turned off.</p>
    <div className="grid gap-2 sm:grid-cols-2">
      {accounts.map(account => <label key={account.id} className="flex items-center gap-2 break-all">
        <input type="checkbox" checked={account.selected} disabled={saving !== null || (!account.active && !account.selected)}
          onChange={event => update(account, event.target.checked)} />
        {account.name}{!account.active && " (inactive)"}
      </label>)}
    </div>
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}
