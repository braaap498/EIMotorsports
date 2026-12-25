"use client";

import { useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Notice } from "../../../components/admin/ui";

type Settings = { show_sku_assign: boolean };

export default function AdminSettingsPage() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<Settings>("/settings")
      .then(setSettings)
      .catch((e: unknown) => setError(errMsg(e)));
  }, []);

  async function save(patch: Partial<Settings>) {
    setBusy(true);
    setError("");
    try {
      setSettings(await api<Settings>("/settings", { method: "PUT", body: patch }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Settings</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {!settings && !error && <p className="text-sm text-gray-500">Loading…</p>}
      {settings && (
        <section className="space-y-2 rounded-lg border bg-white p-4">
          <h2 className="text-lg font-semibold">Products page</h2>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              role="switch"
              className="mt-1 h-4 w-4"
              checked={settings.show_sku_assign}
              disabled={busy}
              onChange={(e) => save({ show_sku_assign: e.target.checked })}
            />
            <span>
              <span className="block text-sm font-medium">Show the Catalog-ordered SKUs box</span>
              <span className="block text-sm text-gray-600">The renumbering tool at the top of the Products page. Changes save right away.</span>
            </span>
          </label>
        </section>
      )}
    </div>
  );
}
