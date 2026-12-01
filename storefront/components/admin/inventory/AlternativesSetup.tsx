"use client";
// storefront/components/admin/inventory/AlternativesSetup.tsx  (NEW FILE)
// Setup screen: pick a kit, see each piece with its qty, add/remove alternatives.
// ADAPT: import paths / ProductPicker export style to match the project.
import { useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import ProductPicker, { PickRow } from "./ProductPicker";

type Alt = { id: number; product_id: number; sku: string; title: string; quantity_on_hand: number; qty_ratio: number };
type Stock = { id: number; sku: string; title: string; quantity_on_hand: number; alternatives: Alt[] };
type Part = { kit_part_id: number; part_number: string; quantity: number; stock: Stock[] };

export default function AlternativesSetup() {
  const [kit, setKit] = useState<PickRow | null>(null);
  const [parts, setParts] = useState<Part[]>([]);
  const [adding, setAdding] = useState<Stock | null>(null);
  const [err, setErr] = useState("");

  async function load(k: PickRow) {
    try {
      const r = (await api(`/inventory/alternatives/by-kit/${k.id}`)) as { parts: Part[] };
      setParts(r.parts); setErr("");
    } catch (e) { setErr(errMsg(e)); }
  }
  async function add(original: Stock, alt: PickRow) {
    try {
      await api("/inventory/alternatives", { method: "POST", body: { product_a: original.id, product_b: alt.id, qty_ratio: 1 } });
      setAdding(null); if (kit) await load(kit);
    } catch (e) { setErr(errMsg(e)); }
  }
  async function remove(id: number) {
    try { await api(`/inventory/alternatives/${id}`, { method: "DELETE" }); if (kit) await load(kit); }
    catch (e) { setErr(errMsg(e)); }
  }

  // Kits available from a piece = (original + alternatives, scaled by ratio) / qty per kit
  const pieceUnits = (s: Stock[]) =>
    s.reduce((t, x) => t + Math.max(0, x.quantity_on_hand) +
      x.alternatives.reduce((u, a) => u + Math.floor(Math.max(0, a.quantity_on_hand) / (a.qty_ratio || 1)), 0), 0);
  const kitsAvailable = parts.length
    ? Math.min(...parts.map(p => Math.floor(pieceUnits(p.stock) / Math.max(1, p.quantity)))) : 0;

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">Part alternatives</h2>
      {err && <div className="text-red-600">{err}</div>}
      {!kit && <ProductPicker onPick={(p: PickRow) => { setKit(p); load(p); }} browse paged rich />}
      {kit && (
        <>
          <div className="flex items-center gap-3">
            <b>{kit.sku}</b> {kit.title}
            <button className="underline" onClick={() => { setKit(null); setParts([]); setAdding(null); }}>Change kit</button>
          </div>
          <div>Kits available (original + alternatives): <b>{kitsAvailable}</b></div>
          {parts.map(p => (
            <div key={p.kit_part_id} className="border rounded p-3 space-y-2">
              <div><b>{p.part_number}</b> × {p.quantity}</div>
              {p.stock.length === 0 && <div className="text-amber-600">No matching single-part product</div>}
              {p.stock.map(s => (
                <div key={s.id} className="pl-3 space-y-1">
                  <div>{s.sku} {s.title} — on hand <b>{s.quantity_on_hand}</b></div>
                  {s.alternatives.map(a => (
                    <div key={a.id} className="pl-4 flex gap-3">
                      Alt: {a.sku} {a.title} — on hand {a.quantity_on_hand}
                      <button className="text-red-600" onClick={() => remove(a.id)}>Remove</button>
                    </div>
                  ))}
                  <button className="underline" onClick={() => setAdding(adding?.id === s.id ? null : s)}>+ Add alternative</button>
                  {adding?.id === s.id && <ProductPicker onPick={(alt: PickRow) => add(s, alt)} paged rich />}
                </div>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
