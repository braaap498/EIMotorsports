"use client";

import { useState } from "react";
import Link from "next/link";
import { api, errMsg } from "../../lib/adminApi";
import { Notice, btnCls, inputCls } from "./ui";

/* The "Website products" tab for Rocky Mountain ATV/MC, like the one on the Automatic Distributors page: type a Rocky Mountain
   SKU, see the part, and make a website product from it. It uses the same routes as the Catalog tab's "Make product" button
   (GET /rmatv/items, POST /rmatv/items/{id}/make-product), so it needs nothing new on the server. */

type Part = {
  id: number;
  sku: string;
  mfr_number: string | null;
  manufacturer: string | null;
  name: string | null;
  list_price: number | null;
  my_cost: number | null;
  dealer_cost: number | null;
  qty_total: number;
  images: string[] | null;
  active: boolean;
  product_id: number | null;
  product_title: string | null;
  product_sku: string | null;
};
type Made = {
  product_id: number;
  title: string;
  custom_label: string | null;
  photos: number;
  photos_saving: boolean;
  fitment: { fitment_added?: number; error?: boolean } | null;
};

const money = (x: number | null | undefined) => (x == null ? "no price" : `$${Number(x).toFixed(2)}`);
const norm = (s: string) => s.replace(/[^A-Za-z0-9]/g, "").toUpperCase();

export default function RmatvProducts() {
  const [sku, setSku] = useState("");
  const [parts, setParts] = useState<Part[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [madeId, setMadeId] = useState<number | null>(null);

  async function find() {
    const t = sku.trim();
    if (!t) return;
    setBusy(true);
    setMsg(null);
    setParts(null);
    try {
      const p = new URLSearchParams({ q: t, field: "sku", sort: "sku", dir: "asc", limit: "10", offset: "0" });
      let r = await api<{ rows: Part[] }>(`/rmatv/items?${p}`);
      if (!r.rows.length) {
        // not a Rocky Mountain SKU: try the manufacturer number and the name too
        p.set("field", "all");
        r = await api<{ rows: Part[] }>(`/rmatv/items?${p}`);
      }
      setParts(r.rows);
      if (!r.rows.length) setMsg({ kind: "error", text: "Nothing in the Rocky Mountain catalog matches that. Check the SKU, and that the catalog has been imported (Import tab)." });
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function make(p: Part) {
    if (
      !window.confirm(
        `Make a product from ${p.sku}?\n\nIt is created unpublished, with this part as its distributor part and the custom label set to the SKU when that is free. Its photo links become the product's photos. Set a price and category on the product afterwards.`
      )
    )
      return;
    setBusy(true);
    setMsg(null);
    try {
      const m = await api<Made>(`/rmatv/items/${p.id}/make-product`, { method: "POST" });
      setMadeId(m.product_id);
      setMsg({
        kind: "info",
        text:
          `Made product #${m.product_id}: ${m.title}${m.custom_label ? ` (custom label ${m.custom_label})` : ". Its custom label was left blank: that number is already a label or cannot be one"}. ` +
          (m.photos
            ? `${m.photos} photo${m.photos === 1 ? "" : "s"} ${m.photos_saving ? "are being saved to storage" : "will be saved when the next photo run starts (Import tab, Photos)"}. `
            : "This part has no photo link. ") +
          (m.fitment ? (m.fitment.error ? "The fitment could not be added; add it with the fitment tool. " : `Fitment: ${m.fitment.fitment_added ?? 0} vehicle-year${m.fitment.fitment_added === 1 ? "" : "s"} added. `) : "") +
          "It is NOT published yet.",
      });
      setParts((prev) => (prev ? prev.map((x) => (x.id === p.id ? { ...x, product_id: m.product_id, product_title: m.title } : x)) : prev));
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 text-sm">
      <Notice kind="info">
        Make a website product from any Rocky Mountain ATV/MC part, in stock or not. The product is created unpublished with the part as its
        distributor part, its photo links as photos and, for vehicle parts, the fitment the catalog lists. The shelf count stays at 0 (distributor
        stock is never added to it). Then open it in Products to set the price and category and publish it.
      </Notice>

      <section className="max-w-3xl space-y-2 rounded border border-gray-200 p-3">
        <h3 className="font-semibold">Make one product from a Rocky Mountain SKU</h3>
        <div className="flex flex-wrap items-center gap-2">
          <input
            className={inputCls + " w-72"}
            placeholder="Rocky Mountain SKU (or manufacturer #)"
            value={sku}
            onChange={(e) => setSku(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && sku.trim() && void find()}
          />
          <button type="button" className={btnCls} disabled={busy || !sku.trim()} onClick={() => void find()}>
            {busy ? "Working…" : "Find part"}
          </button>
        </div>
        {msg && (
          <Notice kind={msg.kind}>
            {msg.text}
            {msg.kind === "info" && madeId != null && (
              <>
                {" "}
                <Link href={`/admin/products/${madeId}`} className="font-medium underline">
                  Open product #{madeId}
                </Link>
              </>
            )}
          </Notice>
        )}
        {parts?.map((p) => {
          const exact = norm(p.sku) === norm(sku);
          return (
            <div key={p.id} className="space-y-1 rounded bg-gray-50 p-3">
              <div className="font-medium">{[p.manufacturer, p.name].filter(Boolean).join(" ") || p.sku}</div>
              <div className="text-xs text-gray-600">
                SKU {p.sku}
                {p.mfr_number ? ` · Mfr # ${p.mfr_number}` : ""} · list {money(p.list_price)} (cost {money(p.my_cost ?? p.dealer_cost)}) ·{" "}
                {(p.qty_total ?? 0).toLocaleString("en-US")} in stock · {(p.images ?? []).length} photo link{(p.images ?? []).length === 1 ? "" : "s"}
                {!p.active && " · retired in the feed"}
                {!exact && " · not an exact SKU match"}
              </div>
              {p.product_id ? (
                <div className="text-xs text-amber-700">
                  Already a website product:{" "}
                  <Link href={`/admin/products/${p.product_id}`} className="font-medium underline">
                    #{p.product_id} {p.product_title ?? p.product_sku}
                  </Link>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className={btnCls} disabled={busy} onClick={() => void make(p)}>
                    Make website product
                  </button>
                  {p.list_price == null && <span className="text-xs text-gray-500">No list price in the catalog: set one on the product.</span>}
                </div>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}
