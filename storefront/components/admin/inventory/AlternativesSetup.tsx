"use client";
// Inventory > Alternatives. Alternatives are set per PART, not per kit: open a kit, pick the piece, add an approved alternative for it.
// The pair is saved between the two single-part products, so it applies to EVERY kit that uses that part.
import { useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { inputCls } from "../ui";
import ProductPicker, { PickRow } from "./ProductPicker";

type Alt = { id: number; product_id: number; sku: string; title: string; quantity_on_hand: number; qty_ratio: number };
type Stock = { id: number; sku: string; title: string; quantity_on_hand: number; alternatives: Alt[]; qty_blocked?: boolean };
type Part = { kit_part_id: number; part_number: string; quantity: number; alternatives_allowed?: boolean; stock: Stock[] };
type KitRow = { id: number; sku: string; title: string; label: string | null; pieces_saved: number };
type KitInfo = { is_kit: boolean; parts: Part[]; label?: string | null; label_parts?: string[]; pieces_saved?: number };

export default function AlternativesSetup() {
  const [q, setQ] = useState("");
  const [kits, setKits] = useState<KitRow[]>([]);
  const [kit, setKit] = useState<KitRow | null>(null);
  const [info, setInfo] = useState<KitInfo | null>(null);
  const [adding, setAdding] = useState<number | null>(null); // the single-part product an alternative is being added for
  const [err, setErr] = useState("");

  useEffect(() => {
    if (kit) return;
    const t = setTimeout(() => {
      api<{ items: KitRow[] }>(`/inventory/alternatives/kits?q=${encodeURIComponent(q.trim())}`)
        .then((r) => setKits(r.items))
        .catch((e) => setErr(errMsg(e)));
    }, 250);
    return () => clearTimeout(t);
  }, [q, kit]);

  async function load(k: KitRow) {
    try {
      setInfo(await api<KitInfo>(`/inventory/alternatives/by-kit/${k.id}`));
      setErr("");
    } catch (e) {
      setErr(errMsg(e));
    }
  }
  async function add(original: Stock, alt: PickRow) {
    try {
      await api("/inventory/alternatives", { method: "POST", body: { product_a: original.id, product_b: alt.id, qty_ratio: 1 } });
      setAdding(null);
      if (kit) await load(kit);
    } catch (e) {
      setErr(errMsg(e));
    }
  }
  async function remove(id: number) {
    try {
      await api(`/inventory/alternatives/${id}`, { method: "DELETE" });
      if (kit) await load(kit);
    } catch (e) {
      setErr(errMsg(e));
    }
  }

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">Part alternatives</h2>
      <p className="text-sm text-gray-600">
        Alternatives belong to a <b>part</b>, not to a whole kit. Open a kit, find the piece, and add an approved alternative for just that piece.
        It then applies to every kit that uses that part. Only kits are listed here (a custom label with two or more parts joined by xx).
      </p>
      {err && <div className="text-red-600">{err}</div>}

      {!kit && (
        <div className="space-y-2">
          <input className={`${inputCls} max-w-md`} placeholder="Search kits by title, SKU or custom label" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="divide-y divide-gray-100 rounded border border-gray-200 bg-white">
            {kits.map((k) => (
              <button
                key={k.id}
                type="button"
                className="block w-full px-3 py-2 text-left text-sm hover:bg-gray-50"
                onClick={() => {
                  setKit(k);
                  setInfo(null);
                  setAdding(null);
                  void load(k);
                }}
              >
                <div className="font-medium">{k.title}</div>
                <div className="text-xs text-gray-500">
                  {k.sku} · {k.label ?? "no label"} · {k.pieces_saved > 0 ? `${k.pieces_saved} pieces saved` : "pieces not saved"}
                </div>
              </button>
            ))}
            {kits.length === 0 && <div className="px-3 py-4 text-sm text-gray-500">No kits found.</div>}
          </div>
        </div>
      )}

      {kit && (
        <>
          <div className="flex items-center gap-3">
            <b>{kit.sku}</b> {kit.title}
            <button className="underline" onClick={() => { setKit(null); setInfo(null); setAdding(null); }}>Change kit</button>
          </div>

          {info && !info.is_kit && (
            <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm">
              This kit's custom label lists {info.label_parts?.length ?? 0} parts ({info.label ?? "no label"}), but {info.pieces_saved ?? 0} pieces are saved on
              it, so the system can't tell which single-part products make it up. Save the kit's pieces first (the kit builder), then come back. Until the
              pieces are saved, picking this kit also doesn't take its parts off the shelf.
            </div>
          )}

          {info?.parts.map((p) => (
            <div key={p.kit_part_id} className="space-y-2 rounded border p-3">
              <div>
                <b>{p.part_number}</b> × {p.quantity} <span className="text-xs text-gray-500">(one piece of this kit)</span>
              </div>
              {p.stock.length === 0 && (
                <div className="text-sm text-amber-700">
                  No single-part product matches this part, so there is nothing to attach an alternative to. Make or link the single-part product first.
                </div>
              )}
              {p.stock.map((s) => (
                <div key={s.id} className="space-y-1 pl-3">
                  <div>
                    {s.sku} {s.title} — free stock <b>{s.quantity_on_hand}</b>
                  </div>
                  {s.alternatives.length === 0 && <div className="pl-4 text-sm text-gray-500">No alternatives yet.</div>}
                  {s.alternatives.map((a) => (
                    <div key={a.id} className="flex gap-3 pl-4">
                      Alternative: {a.sku} {a.title} — free stock {a.quantity_on_hand}
                      <button className="text-red-600" onClick={() => remove(a.id)}>Remove</button>
                    </div>
                  ))}
                  {s.qty_blocked ? (
                    <div className="pl-4 text-sm text-amber-700">This product has a quantity above 1. It can't be used as an alternative or have one assigned.</div>
                  ) : p.alternatives_allowed === false ? (
                    <div className="pl-4 text-sm text-amber-700">This piece has a quantity of {p.quantity}. Alternatives are only allowed on pieces with a quantity of 1.</div>
                  ) : (
                    <button className="rounded border px-2 py-1 text-sm" onClick={() => setAdding(adding === s.id ? null : s.id)}>
                      Add alternative for {p.part_number}
                    </button>
                  )}
                  {adding === s.id && p.alternatives_allowed !== false && !s.qty_blocked && (
                    <div className="rounded border border-gray-200 p-2">
                      <p className="mb-1 text-xs text-gray-600">Pick the single-part product that can stand in for {p.part_number}. It will apply to every kit that uses this part.</p>
                      <ProductPicker onPick={(alt: PickRow) => add(s, alt)} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
