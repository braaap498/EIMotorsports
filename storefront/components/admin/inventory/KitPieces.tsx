"use client";
// Shared by WebOrderShip (website) and ScanSession (eBay / Amazon / other): a KIT is picked piece by piece.
// A kit counts as picked only when EVERY piece is done: scanned (barcode), entered manually (damaged barcode) or
// replaced by an approved alternative ("Select alternative"). Alternatives exist for kits only, never for single parts.
import { useState } from "react";
import { api } from "../../../lib/adminApi";
import { Badge, btn2Cls } from "../ui";

export type Alt = { id: number; product_id: number; sku: string; title: string; qty_ratio: number; quantity_on_hand: number };
export type Stock = { id: number; sku: string; title: string; quantity_on_hand: number; alternatives: Alt[] };
export type Part = { kit_part_id: number; part_number: string; quantity: number; stock: Stock[] };
/** progress of one kit piece: got = pieces scanned so far; manual = entered by hand; alt = replaced by this alternative */
export type PieceState = { got: number; manual: boolean; alt: { product_id: number; sku: string; title: string } | null };
export type KitProg = Record<number, PieceState>; // by kit_part_id
export type KitParts = Record<number, Part[]>; // by kit product id (only real kits are present)

export async function loadKitParts(kitId: number): Promise<Part[]> {
  const r = await api<{ is_kit: boolean; parts: Part[] }>(`/inventory/alternatives/by-kit/${kitId}`);
  return r.is_kit ? r.parts : [];
}

const blank: PieceState = { got: 0, manual: false, alt: null };
export const pieceNeed = (p: Part, units: number) => Math.max(1, p.quantity) * units;
export const pieceDone = (p: Part, units: number, prog: KitProg) => {
  const s = prog[p.kit_part_id] ?? blank;
  return !!s.alt || s.manual || s.got >= pieceNeed(p, units);
};
/** every piece done => the kit counts as picked */
export const kitDone = (parts: Part[] | undefined, units: number, prog: KitProg) =>
  !!parts && parts.length > 0 && parts.every((p) => pieceDone(p, units, prog));
/** the swaps to send to /inventory/ship for this kit */
export const kitSubs = (parts: Part[], prog: KitProg) =>
  parts.filter((p) => prog[p.kit_part_id]?.alt).map((p) => ({ kit_part_id: p.kit_part_id, alt_product_id: prog[p.kit_part_id]!.alt!.product_id }));
export const kitHasManual = (parts: Part[], prog: KitProg) => parts.some((p) => prog[p.kit_part_id]?.manual);

/** A scanned product: does it ARE a still-open piece of one of these kits? Returns the new progress, or a reason. */
export function scanIntoKit(
  kits: { kitId: number; units: number }[], parts: KitParts, prog: Record<number, KitProg>, productId: number, qty: number,
): { prog: Record<number, KitProg>; text: string } | { error: string } | null {
  let sawFull = false;
  let sawAlt = false;
  for (const k of kits) {
    for (const p of parts[k.kitId] ?? []) {
      const st = prog[k.kitId]?.[p.kit_part_id] ?? blank;
      if (p.stock.some((s) => s.id === productId)) {
        if (pieceDone(p, k.units, prog[k.kitId] ?? {})) { sawFull = true; continue; }
        const need = pieceNeed(p, k.units);
        if (st.got + qty > need) return { error: `Only ${need - st.got} more of ${p.part_number} needed for this kit.` };
        const next = { ...(prog[k.kitId] ?? {}), [p.kit_part_id]: { ...st, got: st.got + qty } };
        return { prog: { ...prog, [k.kitId]: next }, text: `+${qty}  ${p.part_number} (kit piece)` };
      }
      if (p.stock.some((s) => s.alternatives.some((a) => a.product_id === productId))) sawAlt = true;
    }
  }
  if (sawFull) return { error: "That kit piece is already complete." };
  if (sawAlt) return { error: "That is an approved alternative, not the kit's own part. Use “Select alternative” on that piece." };
  return null;
}

export default function KitPieceList({
  kitSku, kitTitle, kitId, units, parts, prog, onChange,
}: {
  kitSku: string; kitTitle: string; kitId: number; units: number; parts: Part[]; prog: KitProg; onChange: (next: KitProg) => void;
}) {
  const [open, setOpen] = useState<number | null>(null); // the piece whose alternatives are being chosen
  const set = (id: number, s: PieceState) => onChange({ ...prog, [id]: s });
  const done = kitDone(parts, units, prog);
  return (
    <div className={`rounded-lg border p-3 text-sm ${done ? "border-green-300 bg-green-50" : "border-gray-200 bg-white"}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="font-medium">
          Kit {kitSku} × {units} <span className="font-normal text-gray-600">{kitTitle}</span>
        </div>
        {done ? <Badge tone="green">kit complete</Badge> : <Badge tone="amber">scan every piece</Badge>}
      </div>
      <ul className="space-y-2">
        {parts.map((p) => {
          const s = prog[p.kit_part_id] ?? blank;
          const need = pieceNeed(p, units);
          const ok = pieceDone(p, units, prog);
          const alts = p.stock.flatMap((x) => x.alternatives).filter((a, i, all) => all.findIndex((b) => b.product_id === a.product_id) === i);
          return (
            <li key={p.kit_part_id} className="rounded border border-gray-100 p-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{p.part_number}</span>
                <span className="text-xs text-gray-500">{p.stock.map((x) => x.sku).join(", ") || "no matching single-part product"}</span>
                <span className="ml-auto text-lg font-semibold">{s.alt || s.manual ? need : s.got} / {need}</span>
                {ok ? <Badge tone="green">{s.alt ? "alternative" : s.manual ? "manual" : "done"}</Badge> : <Badge tone="amber">{need - s.got} to go</Badge>}
              </div>
              {s.alt && <div className="mt-1 text-xs text-gray-700">Using alternative {s.alt.sku} — {s.alt.title}. The original part's stock is not touched.</div>}
              <div className="mt-1 flex flex-wrap gap-3 text-xs">
                {!ok && (
                  <button type="button" className="font-medium underline" onClick={() => set(p.kit_part_id, { got: need, manual: true, alt: null })}>
                    Pick manually (barcode damaged)
                  </button>
                )}
                {!s.alt && !ok && (
                  <button type="button" className="font-medium underline" onClick={() => setOpen(open === p.kit_part_id ? null : p.kit_part_id)}>
                    Select alternative
                  </button>
                )}
                {(ok || s.got > 0) && (
                  <button type="button" className="text-red-700 underline" onClick={() => set(p.kit_part_id, { got: 0, manual: false, alt: null })}>
                    Undo
                  </button>
                )}
              </div>
              {open === p.kit_part_id && !ok && (
                <div className="mt-2 space-y-1 rounded border border-gray-200 bg-gray-50 p-2">
                  {alts.length === 0 && <div className="text-xs text-gray-600">No approved alternative for this piece. Set them up on Inventory → Alternatives.</div>}
                  {alts.map((a) => (
                    <button
                      key={a.product_id}
                      type="button"
                      disabled={a.quantity_on_hand <= 0}
                      className={`${btn2Cls} block w-full !text-left !text-xs disabled:opacity-50`}
                      onClick={() => {
                        set(p.kit_part_id, { got: 0, manual: false, alt: { product_id: a.product_id, sku: a.sku, title: a.title } });
                        setOpen(null);
                      }}
                    >
                      {a.sku} — {a.title} · free stock {a.quantity_on_hand}
                      {a.quantity_on_hand <= 0 ? " (none in stock)" : ""}
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
