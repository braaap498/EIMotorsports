"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { Notice, btn2Cls } from "./ui";

type Row = { channel: string; ref: string; at: string | null; total: number | string | null; removed: boolean; items: { qty: number; title: string | null }[] | null };
type History = { key: string | null; name?: string; address?: string; items: Row[] };

export default function CustomerHistory({ channel, orderRef, onClose }: { channel: string; orderRef: string; onClose: () => void }) {
  const [h, setH] = useState<History | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () => api<History>(`/order-history/customer?${new URLSearchParams({ channel, ref: orderRef })}`).then(setH).catch((e) => setError(errMsg(e))),
    [channel, orderRef],
  );
  useEffect(() => { setH(null); setError(""); void load(); }, [load]);

  function toggle(r: Row) {
    api("/order-history/customer/remove", { method: "POST", body: { key: h?.key, channel: r.channel, ref: r.ref, removed: !r.removed } })
      .then(load)
      .catch((e) => setError(errMsg(e)));
  }

  return (
    <div className="space-y-2 rounded-lg border border-gray-300 bg-white p-4 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">{h?.name ? `History for ${h.name}` : "Customer history"}</h2>
          <p className="text-gray-500">{h?.address}</p>
        </div>
        <button type="button" className={btn2Cls} onClick={onClose}>Close</button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!h && !error && <p>Loading…</p>}
      {h && !h.key && <p>This order has no full name, street and ZIP to match on.</p>}
      <ul className="divide-y divide-gray-100">
        {h?.items.map((r) => (
          <li key={`${r.channel}:${r.ref}`} className="flex flex-wrap items-center gap-2 py-2">
            <span className={`mr-auto ${r.removed ? "text-gray-400 line-through" : ""}`}>
              {r.at ? new Date(r.at).toLocaleDateString() : ""} · {r.channel} {r.ref} · {r.total === null ? "" : `$${Number(r.total).toFixed(2)}`} · {r.items?.map((i) => `${i.qty} × ${i.title}`).join(", ")}
            </span>
            <button type="button" className={btn2Cls} onClick={() => toggle(r)}>{r.removed ? "Put back" : "Not this customer"}</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
