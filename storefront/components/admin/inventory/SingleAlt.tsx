"use client";
// A SINGLE part on an order (not a kit) filled from an approved ALTERNATIVE. Used by ScanSession (eBay / Amazon) and WebOrderShip (website).
// The same approved pairs (Inventory > Alternatives) serve kits and single parts: a pair is between two single-part products, works both
// ways, and applies to every kit that uses either part as well as to a sale of either part on its own.
// A part with no approved alternative can search for any single part here: choosing it saves it as an approved 1-for-1 alternative, then uses it.
// What is sent to /inventory/ship: the ORDERED product's line gets alt_product_id + alt_units; the stock then comes off the alternative.
import { useEffect, useState } from "react";
import { api, ApiError, errMsg } from "../../../lib/adminApi";
import { Notice, btn2Cls } from "../ui";
import ProductPicker, { type PickRow } from "./ProductPicker";

export type SingleAltUse = { alt: { product_id: number; sku: string; title: string }; units: number };
export type SingleAltProg = Record<number, SingleAltUse>; // by ORDERED product id
export type SingleAltRow = { product_id: number; sku: string; title: string; available: number };
export type SingleAlts = Record<number, SingleAltRow[]>; // approved alternatives, by ordered product id

export async function loadSingleAlts(productId: number): Promise<SingleAltRow[]> {
  const r = await api<{ items: SingleAltRow[] }>(`/inventory/alternatives?product_id=${productId}`);
  return r.items ?? [];
}

/** the lines to add to the /inventory/ship body for the alternatives in use: a part picked partly by scan and partly from the alternative
 *  has ONE line whose quantity is both together */
export function altLineFields(prog: SingleAltProg, productId: number) {
  const u = prog[productId];
  return u ? { alt_product_id: u.alt.product_id, alt_units: u.units } : {};
}

/** A scanned product that is NOT on the order: is it an approved alternative of a still-open single part on it? Returns the new progress,
 *  or a reason, or null when it is not an alternative of anything here. `picked(pid)` = units of the ordered part itself scanned so far. */
export function scanIntoSingleAlt(
  items: { product_id: number; sku: string; units: number }[],
  alts: SingleAlts,
  prog: SingleAltProg,
  picked: (pid: number) => number,
  productId: number,
  qty: number,
): { prog: SingleAltProg; text: string } | { error: string } | null {
  let error = "";
  for (const i of items) {
    const a = (alts[i.product_id] ?? []).find((x) => x.product_id === productId);
    if (!a) continue;
    const cur = prog[i.product_id];
    const left = i.units - picked(i.product_id) - (cur?.units ?? 0);
    if (left <= 0) {
      error = `${i.sku} is already complete.`;
      continue;
    }
    if (cur && cur.alt.product_id !== productId) {
      error = `${i.sku} already uses alternative ${cur.alt.sku}. Use one alternative per part (Undo to change it).`;
      continue;
    }
    if (qty > left) {
      error = `Only ${left} more of ${i.sku} needed on this order.`;
      continue;
    }
    return {
      prog: { ...prog, [i.product_id]: { alt: { product_id: a.product_id, sku: a.sku, title: a.title }, units: (cur?.units ?? 0) + qty } },
      text: `+${qty}  ${a.sku} — alternative for ${i.sku}`,
    };
  }
  return error ? { error } : null;
}

/** The "N from alternative X" note with its Undo, and the link that opens the picker. Small enough to sit in an item's row without making it taller. */
export function SingleAltNote({
  left,
  use,
  open,
  onToggle,
  onUndo,
}: {
  left: number;
  use: SingleAltUse | undefined;
  open: boolean;
  onToggle: () => void;
  onUndo: () => void;
}) {
  if (left <= 0 && !use) return null;
  return (
    <div className="mt-1 space-y-1 text-xs">
      {use && (
        <div className="text-gray-700">
          {use.units} from alternative {use.alt.sku} — {use.alt.title}. The ordered part&apos;s stock is not touched.{" "}
          <button type="button" className="text-red-700 underline" onClick={onUndo}>
            Undo
          </button>
        </div>
      )}
      {left > 0 && (
        <button type="button" className="font-medium underline" onClick={onToggle} aria-expanded={open}>
          Use an alternative for the rest (no scan)
        </button>
      )}
    </div>
  );
}

/** The picker itself: the approved alternatives, and a search for any other single part. Mount it only while it is open (it loads the list when it mounts).
 *  boxed = draw its own gray box; leave it off when the parent already gives it a gray background (an attached row under the item). */
export function SingleAltBody({
  productId,
  sku,
  left,
  use,
  onUse,
  onClose,
  boxed = true,
}: {
  productId: number; // the part on the order
  sku: string;
  left: number; // units of it not yet scanned and not yet covered by an alternative
  use: SingleAltUse | undefined;
  onUse: (u: SingleAltUse) => void;
  onClose: () => void;
  boxed?: boolean;
}) {
  const [searching, setSearching] = useState(false);
  const [alts, setAlts] = useState<SingleAltRow[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    loadSingleAlts(productId)
      .then((a) => live && setAlts(a))
      .catch((e) => {
        if (!live) return;
        setAlts([]);
        setErr(errMsg(e));
      });
    return () => {
      live = false;
    };
  }, [productId]);

  function choose(a: { product_id: number; sku: string; title: string }) {
    onUse({ alt: { product_id: a.product_id, sku: a.sku, title: a.title }, units: (use?.units ?? 0) + left });
    onClose();
  }

  /** A part found by search: if it is not an approved alternative yet it is saved as one first (1-for-1), because the server only lets a pick use an approved one. */
  async function pickSearched(r: PickRow) {
    setErr("");
    if (r.id === productId) return setErr("That is the part on the order. Scan it, or choose a different part.");
    if (use && use.alt.product_id !== r.id) return setErr(`This part already uses alternative ${use.alt.sku}. Use one alternative per part (Undo to change it).`);
    if ((r.quantity_on_hand ?? 0) <= 0) return setErr(`${r.sku} has none in stock.`);
    const known = (alts ?? []).some((a) => a.product_id === r.id);
    if (
      !known &&
      !window.confirm(
        `Use ${r.sku} (${r.title}) in place of ${sku}?\n\nIt will be saved as an approved 1-for-1 alternative for ${sku}, for single sales and in every kit that uses it, and its stock will count toward those kits. Only do this if it fits the same machine.`
      )
    )
      return;
    if (!known) {
      setBusy(true);
      try {
        await api("/inventory/alternatives", { method: "POST", body: { product_a: productId, product_b: r.id, qty_ratio: 1 } });
      } catch (e) {
        // 409 = the two are already alternatives (the list on screen was out of date): fine, carry on
        if (!(e instanceof ApiError && e.status === 409)) {
          setErr(errMsg(e));
          return;
        }
      } finally {
        setBusy(false);
      }
    }
    choose({ product_id: r.id, sku: r.sku, title: r.title });
  }

  if (left <= 0) return null;
  return (
    <div className={`space-y-1 text-xs ${boxed ? "rounded border border-gray-200 bg-gray-50 p-2" : ""}`}>
      {alts === null && <div className="text-gray-600">Loading…</div>}
      {alts !== null && alts.length === 0 && <div className="text-gray-600">No approved alternative for this part yet. Search for one below.</div>}
      {(alts ?? []).map((a) => (
        <button
          key={a.product_id}
          type="button"
          disabled={a.available <= 0 || (!!use && use.alt.product_id !== a.product_id)}
          className={`${btn2Cls} block w-full !text-left !text-xs disabled:opacity-50`}
          onClick={() => choose(a)}
        >
          {a.sku} — {a.title} · free stock {a.available}
          {a.available <= 0 ? " (none in stock)" : ""}
        </button>
      ))}
      <div className="flex gap-4 pt-1">
        <button type="button" className="font-medium underline" onClick={() => { setErr(""); setSearching((v) => !v); }}>
          {searching ? "Hide search" : "Search for another part"}
        </button>
        <button type="button" className="text-gray-600 underline" onClick={onClose}>
          Close
        </button>
      </div>
      {err && <Notice kind="error">{err}</Notice>}
      {searching && (
        <div className="space-y-2">
          <p className="text-gray-600">
            Pick the part that fits in place of {sku}. If it is not approved yet, it is saved as an approved 1-for-1 alternative (also listed on
            Inventory → Alternatives) and used for the rest of this part.
          </p>
          <fieldset disabled={busy} className={busy ? "opacity-60" : ""}>
            <ProductPicker noKits actionLabel="Use" onPick={(r) => void pickSearched(r)} />
          </fieldset>
        </div>
      )}
    </div>
  );
}

/** Note + picker together, one under the other (the website order screen, where each item already has room under its row). */
export default function SingleAltPanel({
  productId,
  sku,
  left,
  use,
  onUse,
  onUndo,
}: {
  productId: number;
  sku: string;
  left: number;
  use: SingleAltUse | undefined;
  onUse: (u: SingleAltUse) => void;
  onUndo: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <SingleAltNote left={left} use={use} open={open} onToggle={() => setOpen((v) => !v)} onUndo={onUndo} />
      {open && left > 0 && (
        <div className="mt-1">
          <SingleAltBody productId={productId} sku={sku} left={left} use={use} onUse={onUse} onClose={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
