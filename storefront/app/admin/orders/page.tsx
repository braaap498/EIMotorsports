"use client";

import { Fragment, useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Notice, btn2Cls, inputCls } from "../../../components/admin/ui";
import CustomerHistory from "../../../components/admin/CustomerHistory";

type Order = {
  channel: string; ref: string; store: string | null; at: string | null; state: string; fulfillment: string; total: number | string | null;
  buyer: string | null; contact: string | null; address: string; tracking: string | null;
  items: { qty: number; title: string | null; sku: string | null; item?: string | null }[] | null;
};

export default function CustomerOrdersPage() {
  const [f, setF] = useState({ q: "", channel: "", state: "", fulfillment: "", start: "", end: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ total: number; items: Order[] } | null>(null);
  const [open, setOpen] = useState("");
  const [error, setError] = useState("");
  const [customer, setCustomer] = useState<{ channel: string; ref: string } | null>(null);
  const set = (k: keyof typeof f, v: string) => { setF({ ...f, [k]: v }); setPage(1); };

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ page: String(page) });
      Object.entries(f).forEach(([k, v]) => v && query.set(k, v));
      api<{ total: number; items: Order[] }>(`/order-history?${query}`)
        .then((r) => { if (live) { setData(r); setError(""); } })
        .catch((e) => live && setError(errMsg(e)));
    }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [f, page]);

  const pick = (k: "channel" | "state" | "fulfillment", all: string, values: string[]) => (
    <select className={inputCls + " !w-auto"} value={f[k]} aria-label={all} onChange={(e) => set(k, e.target.value)}>
      <option value="">{all}</option>
      {values.map((v) => <option key={v} value={v}>{v}</option>)}
    </select>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input className={inputCls + " !w-96 max-w-full"} placeholder="Buyer, email, address, order #, SKU, tracking" value={f.q} onChange={(e) => set("q", e.target.value)} />
        {pick("channel", "All channels", ["Website", "eBay", "Amazon"])}
        {pick("state", "Any status", ["open", "shipped", "cancelled"])}
        {pick("fulfillment", "Any fulfillment", ["drop ship", "EI"])}
        <label className="text-xs">From <input type="date" className={inputCls + " !w-auto"} value={f.start} onChange={(e) => set("start", e.target.value)} /></label>
        <label className="text-xs">To <input type="date" className={inputCls + " !w-auto"} value={f.end} onChange={(e) => set("end", e.target.value)} /></label>
      </div>
      {customer && <CustomerHistory channel={customer.channel} orderRef={customer.ref} onClose={() => setCustomer(null)} />}
      {error && <Notice kind="error">{error}</Notice>}
      <p className="text-xs text-gray-500">{data ? `${data.total} orders. Click one for details.` : "Loading…"}</p>
      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-gray-500">
            <tr>{["Date", "Channel", "Order", "Buyer", "Fulfilled by", "Status", "Total"].map((h) => <th key={h} className="p-2">{h}</th>)}</tr>
          </thead>
          <tbody>
            {data?.items.map((o) => {
              const key = `${o.channel}:${o.store}:${o.ref}`;
              return (
                <Fragment key={key}>
                  <tr className="cursor-pointer border-t hover:bg-gray-50" onClick={() => setOpen(open === key ? "" : key)}>
                    <td className="p-2">{o.at ? new Date(o.at).toLocaleDateString() : ""}</td>
                    <td className="p-2">{o.channel}{o.store ? ` (${o.store})` : ""}</td>
                    <td className="p-2"><button type="button" className="underline" aria-expanded={open === key}>{o.ref}</button></td>
                    <td className="p-2">{o.buyer || o.contact || "—"}</td>
                    <td className="p-2">{o.fulfillment === "both" ? "EI + drop ship" : o.fulfillment}</td>
                    <td className="p-2">{o.state}</td>
                    <td className="p-2">{o.total === null ? "" : `$${Number(o.total).toFixed(2)}`}</td>
                  </tr>
                  {open === key && (
                    <tr className="bg-gray-50">
                      <td colSpan={7} className="space-y-1 p-3">
                        <p>{[o.buyer, o.contact].filter(Boolean).join(" · ")}</p>
                        <p>{o.address || "No address on file"}</p>
                        <p>Tracking: {o.tracking || "none"}</p>
                        {o.channel === "eBay" && (
                          <button type="button" className={btn2Cls} onClick={() => { setCustomer({ channel: o.channel, ref: o.ref }); window.scrollTo({ top: 0, behavior: "smooth" }); }}>
                            This customer’s history
                          </button>
                        )}
                        <ul className="list-disc pl-5">
                          {o.items?.map((i, n) => <li key={n}>{i.qty} × {i.title} <span className="text-gray-500">{[i.sku, i.item].filter(Boolean).join(" · ")}</span></li>)}
                        </ul>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 text-sm">
        <button type="button" className={btn2Cls} disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
        Page {page}
        <button type="button" className={btn2Cls} disabled={!data || page * 50 >= data.total} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </div>
  );
}
