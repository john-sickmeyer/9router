"use client";

import { useState } from "react";

export default function StudioClaudeExtraUsage({ accounts, reload }) {
  const [saving, setSaving] = useState(null);
  const [message, setMessage] = useState("");
  if (!accounts) return null;

  const includedAccount = accounts.find(account => account.preferredIncludedFable);
  const standardAccount = accounts.find(account => account.standardFable);
  const backupAccount = accounts.find(account => account.standardFableBackup);
  async function update(account, enabled, mode = "fast") {
    setSaving(account.id);
    setMessage("");
    try {
      const res = await fetch("/api/studio/claude-extra-usage", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connectionId: account.id, enabled, mode }),
      });
      if (!res.ok) throw new Error((await res.json()).error || "Could not update Claude routing.");
      await reload();
      setMessage(`${account.name} ${enabled ? "selected for" : "removed from"} ${mode === "fast" ? "Fast" : "Standard Fable 5.2"} routing.`);
    } catch (error) { setMessage(error.message); }
    finally { setSaving(null); }
  }

  return <section className="border border-border rounded-xl p-5 space-y-3">
    <h2 className="font-semibold">Claude account routing</h2>
    <label className="block">Preferred included account for standard Fable 5.2
      <select className="block mt-1" value={includedAccount?.id || ""} disabled={saving !== null}
        onChange={event => {
          const next = accounts.find(account => account.id === event.target.value);
          if (next || includedAccount) update(next || includedAccount, Boolean(next), "fable-included");
        }}>
        <option value="">Use the normal account order</option>
        {accounts.filter(account => account.preferredIncludedFable || (account.active && !account.selected && !account.standardFable && !account.standardFableBackup)).map(account =>
          <option key={account.id} value={account.id}>{account.name}</option>)}
      </select>
    </label>
    <p className="text-sm text-text-muted">If the preferred account cannot serve a request, 9Router tries the other eligible included accounts.</p>
    <label className="block">Primary Extra Usage account for standard Fable 5.2
      <select className="block mt-1" value={standardAccount?.id || ""} disabled={saving !== null}
        onChange={event => {
          const next = accounts.find(account => account.id === event.target.value);
          if (next || standardAccount) update(next || standardAccount, Boolean(next), "fable-standard");
        }}>
        <option value="">Included capacity only</option>
        {accounts.filter(account => account.active || account.standardFable).map(account =>
          <option key={account.id} value={account.id}>{account.name}</option>)}
      </select>
    </label>
    {standardAccount && <label className="block">Backup Extra Usage account for standard Fable 5.2
      <select className="block mt-1" value={backupAccount?.id || ""} disabled={saving !== null}
        onChange={event => {
          const next = accounts.find(account => account.id === event.target.value);
          if (next || backupAccount) update(next || backupAccount, Boolean(next), "fable-standard-backup");
        }}>
        <option value="">No backup</option>
        {accounts.filter(account => !account.standardFable && (account.active || account.standardFableBackup)).map(account =>
          <option key={account.id} value={account.id}>{account.name}</option>)}
      </select>
    </label>}
    <p className="text-sm text-text-muted">Standard Fable 5.2 tries included capacity first. If the primary Extra Usage account cannot serve a request, 9Router tries the funded backup.</p>
    <p className="text-sm">Fast accounts</p>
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
