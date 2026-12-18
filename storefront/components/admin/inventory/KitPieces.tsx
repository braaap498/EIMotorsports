"use client";
// Shared by WebOrderShip (website) and ScanSession (eBay / Amazon / other): a KIT is picked piece by piece.
// A kit counts as picked only when EVERY piece is done: scanned (barcode), entered manually (the part is found by EI SKU / catalog SKU /
// manufacturer # / label and confirmed, see ManualPick) or replaced by an approved alternative ("Select alternative"). Alternatives exist for kits only, never for single parts.
// A piece with no approved alternative (or not the right one) can search for any single part here: choosing it saves it as an approved 1-for-1 alternative, then uses it.
import { useState } from "react";
import { api, ApiError, errMsg } from "../../../lib/adminApi";
import { Badge, Notice, btn2Cls } from "../ui";
import ProductPicker, { type PickRow } from "./ProductPicker";
import WarehouseCount, { type Dist, type Wh } from "./WarehouseCount";

export type Alt = { id: number; product_id: number; sku: string; title: string; qty_ratio: number; pieces_per_unit?: number; quantity_on_hand: number };
export type Stock = { id: number; sku: string; title: string; quantity_on_hand: number; bin_location?: string | null; wh?: Wh | null; alternatives: Alt[] };
export type Part = { kit_part_id: number; part_number: string; dist_sku?: string; mfr_number?: string | null; lead_number?: string; quantity: number; dist?: Dist | null; stock: Stock[] };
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
  const [searchFor, setSearchFor] = useState<number | null>(null); // the piece whose "search for another part" box is open
  const [altErr, setAltErr] = useState("");
  const [altBusy, setAltBusy] = useState(false);
  const set = (id: number, s: PieceState) => onChange({ ...prog, [id]: s });
  const done = kitDone(parts, units, prog);

  /** A part found by search is used for the rest of this piece. If it is not an approved alternative yet it is saved as one first (1-for-1),
   *  because the server only lets a pick swap in an approved alternative. */
  async function useSearched(p: Part, s: PieceState, need: number, r: PickRow) {
    setAltErr("");
    const name = p.lead_number ?? p.part_number;
    const orig = p.stock[0];
    if (!orig) return setAltErr("This piece has no matching single-part product, so an alternative cannot be set up for it here.");
    if (p.stock.some((x) => x.id === r.id)) return setAltErr("That is the original part. Scan it, or choose a different part.");
    if (s.alt && s.alt.product_id !== r.id) return setAltErr(`This piece already uses alternative ${s.alt.sku}. Use one alternative per piece (Undo to change it).`);
    if ((r.quantity_on_hand ?? 0) <= 0) return setAltErr(`${r.sku} has none in stock.`);
    const known = p.stock.some((x) => x.alternatives.some((a) => a.product_id === r.id));
    if (
      !known &&
      !window.confirm(
        `Use ${r.sku} (${r.title}) in place of ${name}?\n\nIt will be saved as an approved 1-for-1 alternative for ${name}, in every kit that uses it, and its stock will count toward those kits. Only do this if it fits the same machine.`
      )
    )
      return;
    if (!known) {
      setAltBusy(true);
      try {
        await api("/inventory/alternatives", { method: "POST", body: { product_a: orig.id, product_b: r.id, qty_ratio: 1 } });
      } catch (e) {
        // 409 = the two are already alternatives (the list on screen was out of date): fine, carry on
        if (!(e instanceof ApiError && e.status === 409)) {
          setAltErr(errMsg(e));
          return;
        }
      } finally {
        setAltBusy(false);
      }
    }
    set(p.kit_part_id, { ...s, alt: { product_id: r.id, sku: r.sku, title: r.title }, altGot: s.altGot + Math.max(0, need - s.got - s.altGot) });
    setOpen(null);
    setSearchFor(null);
  }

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
                <div className="flex min-w-0 flex-1 basis-64 flex-wrap items-center gap-2">
                  <span className="font-medium">{p.lead_number ?? p.part_number}</span>
                  <span className="text-xs text-gray-500">
                    Dist. SKU # {p.dist_sku ?? p.part_number}
                    {p.mfr_number ? ` · Dist. Manuf. # ${p.mfr_number}` : ""}
                    {" · "}
                    {p.stock.map((x) => x.sku).join(", ") || "no matching single-part product"}
                  </span>
                </div>
                {/* each piece's own Bin/Shelf (the kit itself has none); nothing is shown for a piece that has none */}
                <div className="w-36 shrink-0 text-xs text-gray-500">
                  {p.stock.filter((x) => x.bin_location).map((x) => (
                    <div key={x.id} className="whitespace-nowrap">
                      {p.stock.length > 1 ? `${x.sku} · ` : ""}Bin/Shelf <span className="text-base font-semibold text-gray-900">{x.bin_location}</span>
                    </div>
                  ))}
                </div>
                {/* the counts get a column of their own, so they line up from piece to piece (where a single part shows its bin) */}
                <div className="flex w-[22rem] shrink-0 flex-col">
                  {p.stock.map((x) => <WarehouseCount key={x.id} wh={x.wh} dist={null} prefix={p.stock.length > 1 ? x.sku : undefined} />)}
                  <WarehouseCount dist={p.dist} />
                </div>
                <div className="flex w-36 shrink-0 items-center justify-end gap-2">
                  <span className="text-lg font-semibold">{s.got + s.altGot} / {need}</span>
                  {ok ? <Badge tone={done ? "green" : "orange"}>{s.altGot > 0 ? (s.got > 0 ? "split" : "alternative") : s.manual ? "manual" : "scan"}</Badge> : <Badge tone="amber">{need - s.got - s.altGot} to go</Badge>}
                </div>
              </div>
              {s.alt && s.altGot > 0 && (
                <div className="mt-1 text-xs text-gray-700">
                  {s.altGot} of {need} from alternative {s.alt.sku} — {s.alt.title}{s.got > 0 ? `, ${s.got} from the original` : ". The original part's stock is not touched."}
                </div>
              )}
              {!ok && <div className="mt-1 text-xs text-gray-500">Scan the original or its approved alternative; each scan counts toward this piece.</div>}
              <div className="mt-1 flex flex-wrap gap-3 text-xs">
                {!ok && (
                  <button type="button" className="font-medium underline" onClick={() => {
                      setOpen(open === p.kit_part_id ? null : p.kit_part_id);
                      setSearchFor(null);
                      setAltErr("");
                    }}>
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
                  {alts.length === 0 && <div className="text-xs text-gray-600">No approved alternative for this piece yet. Search for one below.</div>}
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
                  <div className="pt-1">
                    <button
                      type="button"
                      className="text-xs font-medium underline"
                      onClick={() => {
                        setAltErr("");
                        setSearchFor(searchFor === p.kit_part_id ? null : p.kit_part_id);
                      }}
                    >
                      {searchFor === p.kit_part_id ? "Hide search" : "Search for another part"}
                    </button>
                  </div>
                  {searchFor === p.kit_part_id && (
                    <div className="space-y-2">
                      <p className="text-xs text-gray-600">
                        Pick the part that fits in place of {p.lead_number ?? p.part_number}. If it is not approved yet, it is saved as an approved 1-for-1
                        alternative (also listed on Inventory → Alternatives) and used for the rest of this piece.
                      </p>
                      {altErr && <Notice kind="error">{altErr}</Notice>}
                      <fieldset disabled={altBusy} className={altBusy ? "opacity-60" : ""}>
                        <ProductPicker noKits actionLabel="Use" onPick={(r) => void useSearched(p, s, need, r)} />
                      </fieldset>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
