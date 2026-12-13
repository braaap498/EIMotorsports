"use client";
// Shared by WebOrderShip (website) and ScanSession (eBay / Amazon / other): a KIT is picked piece by piece.
// A kit counts as picked only when EVERY piece is done: scanned (barcode), entered manually (the part is found by EI SKU / catalog SKU /
// manufacturer # / label and confirmed, see ManualPick) or replaced by an approved alternative ("Select alternative"). Alternatives exist for kits only, never for single parts.
import { useState } from "react";
import { api } from "../../../lib/adminApi";
import { Badge, btn2Cls } from "../ui";

export type Alt = { id: number; product_id: number; sku: string; title: string; qty_ratio: number; pieces_per_unit?: number; quantity_on_hand: number };
export type Stock = { id: number; sku: string; title: string; quantity_on_hand: number; alternatives: Alt[] };
export type Part = { kit_part_id: number; part_number: string; dist_sku?: string; mfr_number?: string | null; lead_number?: string; quantity: number; stock: Stock[] };
/** progress of one kit piece: got = pieces of the ORIGINAL part scanned or entered so far; manual = some were entered by hand (found by EI SKU / label, never a blind tick);
 *  alt = the approved alternative being used, altGot = how many pieces of this kit piece came from it. A piece can be split: some pieces original, the rest alternative. */
export type PieceState = { got: number; manual: boolean; alt: { product_id: number; sku: string; title: string } | null; altGot: number };
export type KitProg = Record<number, PieceState>; // by kit_part_id
export type KitParts = Record<number, Part[]>; // by kit product id (only real kits are present)

export async function loadKitParts(kitId: number): Promise<Part[]> {
  const r = await api<{ is_kit: boolean; parts: Part[] }>(`/inventory/alternatives/by-kit/${kitId}`);
  return r.is_kit ? r.parts : [];
}

const blank: PieceState = { got: 0, manual: false, alt: null, altGot: 0 };
export const pieceNeed = (p: Part, units: number) => Math.max(1, p.quantity) * units;
export const pieceDone = (p: Part, units: number, prog: KitProg) => {
  const s = prog[p.kit_part_id] ?? blank;
  return s.got + s.altGot >= pieceNeed(p, units);
};
/** every piece done => the kit counts as picked */
export const kitDone = (parts: Part[] | undefined, units: number, prog: KitProg) =>
  !!parts && parts.length > 0 && parts.every((p) => pieceDone(p, units, prog));
/** the swaps to send to /inventory/ship for this kit; units = how many pieces of that kit piece came off the alternative (the rest came off the original) */
export const kitSubs = (parts: Part[], prog: KitProg) =>
  parts
    .filter((p) => prog[p.kit_part_id]?.alt && (prog[p.kit_part_id]?.altGot ?? 0) > 0)
    .map((p) => ({ kit_part_id: p.kit_part_id, alt_product_id: prog[p.kit_part_id]!.alt!.product_id, units: prog[p.kit_part_id]!.altGot }));
export const kitHasManual = (parts: Part[], prog: KitProg) => parts.some((p) => prog[p.kit_part_id]?.manual);

/** A scanned product: does it ARE a still-open piece of one of these kits? Returns the new progress, or a reason. */
export function scanIntoKit(
  kits: { kitId: number; units: number }[], parts: KitParts, prog: Record<number, KitProg>, productId: number, qty: number, manual = false,
): { prog: Record<number, KitProg>; text: string } | { error: string } | null {
  let sawFull = false;
  let altError = "";
  for (const k of kits) {
    for (const p of parts[k.kitId] ?? []) {
      const st = prog[k.kitId]?.[p.kit_part_id] ?? blank;
      if (p.stock.some((s) => s.id === productId)) {
        if (pieceDone(p, k.units, prog[k.kitId] ?? {})) { sawFull = true; continue; }
        const need = pieceNeed(p, k.units);
        if (st.got + st.altGot + qty > need) return { error: `Only ${need - st.got - st.altGot} more of ${p.lead_number ?? p.part_number} needed for this kit.` };
        const next = { ...(prog[k.kitId] ?? {}), [p.kit_part_id]: { ...st, got: st.got + qty, manual: st.manual || manual } };
        return { prog: { ...prog, [k.kitId]: next }, text: `+${qty}  ${p.lead_number ?? p.part_number} (kit piece)` };
      }
      // an approved ALTERNATIVE of this piece was scanned: it counts toward the piece (a piece can be split between original and alternative)
      const alt = p.stock.flatMap((s) => s.alternatives).find((a) => a.product_id === productId);
      if (alt) {
        if (pieceDone(p, k.units, prog[k.kitId] ?? {})) { sawFull = true; continue; }
        if (st.alt && st.alt.product_id !== productId) { altError = `${p.lead_number ?? p.part_number} already uses alternative ${st.alt.sku}. Use one alternative per piece (Undo to change it).`; continue; }
        const need = pieceNeed(p, k.units);
        const eq = Math.max(1, qty * Math.max(1, alt.pieces_per_unit ?? 1)); // pieces of the kit piece this many alternative units stand in for (e.g. 3 single units = 3 pieces)
        if (st.got + st.altGot + eq > need) { altError = `Only ${need - st.got - st.altGot} more of ${p.lead_number ?? p.part_number} needed for this kit.`; continue; }
        const next = { ...(prog[k.kitId] ?? {}), [p.kit_part_id]: { ...st, altGot: st.altGot + eq, alt: { product_id: alt.product_id, sku: alt.sku, title: alt.title } } };
        return { prog: { ...prog, [k.kitId]: next }, text: `+${qty}  ${alt.sku} — alternative for ${p.lead_number ?? p.part_number}` };
      }
    }
  }
  if (altError) return { error: altError };
  if (sawFull) return { error: "That kit piece is already complete." };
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
            <li
              key={p.kit_part_id}
              className={`rounded border p-2 ${done ? "border-green-300 bg-green-100" : ok ? "border-orange-300 bg-orange-100" : "border-gray-100"}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {/* the number the kit's custom label is written with leads, so the piece matches the label above it */}
                <span className="font-medium">{p.lead_number ?? p.part_number}</span>
                <span className="text-xs text-gray-500">
                  Dist. SKU # {p.dist_sku ?? p.part_number}
                  {p.mfr_number ? ` · Dist. Manuf. # ${p.mfr_number}` : ""}
                  {" · "}
                  {p.stock.map((x) => x.sku).join(", ") || "no matching single-part product"}
                </span>
                <span className="ml-auto text-lg font-semibold">{s.got + s.altGot} / {need}</span>
                {ok ? <Badge tone={done ? "green" : "orange"}>{s.altGot > 0 ? (s.got > 0 ? "split" : "alternative") : s.manual ? "manual" : "scan"}</Badge> : <Badge tone="amber">{need - s.got - s.altGot} to go</Badge>}
              </div>
              {s.alt && s.altGot > 0 && (
                <div className="mt-1 text-xs text-gray-700">
                  {s.altGot} of {need} from alternative {s.alt.sku} — {s.alt.title}{s.got > 0 ? `, ${s.got} from the original` : ". The original part's stock is not touched."}
                </div>
              )}
              {!ok && <div className="mt-1 text-xs text-gray-500">Scan the original or its approved alternative; each scan counts toward this piece.</div>}
              <div className="mt-1 flex flex-wrap gap-3 text-xs">
                {!ok && (
                  <button type="button" className="font-medium underline" onClick={() => setOpen(open === p.kit_part_id ? null : p.kit_part_id)}>
                    Use an alternative for the rest (no scan)
                  </button>
                )}
                {(ok || s.got > 0 || s.altGot > 0) && (
                  <button type="button" className="text-red-700 underline" onClick={() => set(p.kit_part_id, { got: 0, manual: false, alt: null, altGot: 0 })}>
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
                      disabled={a.quantity_on_hand <= 0 || (!!s.alt && s.alt.product_id !== a.product_id)}
                      className={`${btn2Cls} block w-full !text-left !text-xs disabled:opacity-50`}
                      onClick={() => {
                        set(p.kit_part_id, { ...s, alt: { product_id: a.product_id, sku: a.sku, title: a.title }, altGot: s.altGot + Math.max(0, need - s.got - s.altGot) });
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
