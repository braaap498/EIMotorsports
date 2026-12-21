"use client";
// The ONLY way around a barcode scan (bad code, or a part with no barcode set up yet): find the part by EI SKU, catalog SKU,
// manufacturer # or custom label, then confirm it. The site knows exactly which part it is, so the caller can check it against
// the order (and the kit pieces) and refuse a wrong one, the same as a scan. The pick still needs the final Commit.
import { useState } from "react";
import { btn2Cls, btnCls } from "../ui";
import ProductPicker, { type PickRow } from "./ProductPicker";
import { pieceDone, type KitParts, type KitProg } from "./KitPieces";
import type { SingleAlts } from "./SingleAlt";

/** The product ids the order still wants (its open single parts and open kit pieces), and the approved alternatives of those. */
export function likelyParts(
  kits: { kitId: number; units: number }[],
  parts: KitParts,
  prog: Record<number, KitProg>,
  singles: number[],
  singleAlts: SingleAlts,
) {
  const preferred = [...singles];
  const alternates = singles.flatMap((id) => (singleAlts[id] ?? []).map((a) => a.product_id));
  for (const k of kits)
    for (const p of parts[k.kitId] ?? []) {
      if (pieceDone(p, k.units, prog[k.kitId] ?? {})) continue;
      for (const s of p.stock) {
        preferred.push(s.id);
        alternates.push(...s.alternatives.map((a) => a.product_id));
      }
    }
  return { preferred, alternates };
}

export default function ManualPick({
  qty,
  onConfirm,
  preferred,
  alternates,
}: {
  qty: number;
  onConfirm: (p: PickRow, qty: number) => void;
  preferred?: number[];
  alternates?: number[];
}) {
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState<PickRow | null>(null);
  const [n, setN] = useState(1); // how many to enter for the chosen part: a pack of 5, or a kit piece that needs several
  const close = () => {
    setOpen(false);
    setSel(null);
  };
  // after a part is entered the search box stays open for the next part of the same order (a new order starts closed again)
  const done = () => {
    setSel(null);
    setN(1);
  };
  return (
    <div>
      <button type="button" className="text-sm font-medium underline" onClick={() => (open ? close() : setOpen(true))}>
        Barcode damaged or not set up? Find the part by EI SKU, catalog SKU, manufacturer # or label
      </button>
      {open && (
        <div className="mt-2 space-y-2 rounded border border-gray-200 p-2">
          {!sel ? (
            <>
              <p className="text-xs text-gray-600">Type the EI SKU, catalog SKU, manufacturer # or custom label, then click the part or its Use part button.</p>
              <ProductPicker
                onPick={(r) => {
                  setSel(r);
                  setN(Math.max(1, qty)); // starts at the "Quantity for next scan" box, then it can be changed here
                }}
                actionLabel="Use part"
                noKits
                preferred={preferred}
                alternates={alternates}
              />
            </>
          ) : (
            <div className="space-y-2 text-sm">
              <div>
                Enter <b>+{n}</b> of <b>{sel.sku}</b> — {sel.title} by hand, without scanning?
              </div>
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
                <span>Quantity</span>
                <input
                  type="number"
                  min={1}
                  className="h-10 w-24 rounded-lg border-2 border-gray-400 bg-white px-3 text-center text-base text-gray-900 focus:border-black focus:outline-none"
                  value={n}
                  onChange={(e) => setN(Math.max(1, parseInt(e.target.value || "1", 10) || 1))}
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => {
                    onConfirm(sel, n);
                    done();
                  }}
                >
                  Yes, that is the part
                </button>
                <button type="button" className={btn2Cls} onClick={() => setSel(null)}>
                  Search again
                </button>
                <button type="button" className={btn2Cls} onClick={close}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
