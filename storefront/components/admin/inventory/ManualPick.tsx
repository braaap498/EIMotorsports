"use client";
// The ONLY way around a barcode scan (bad code, or a part with no barcode set up yet): find the part by EI SKU, catalog SKU,
// manufacturer # or custom label, then confirm it. The site knows exactly which part it is, so the caller can check it against
// the order (and the kit pieces) and refuse a wrong one, the same as a scan. The pick still needs the final Commit.
import { useState } from "react";
import { btn2Cls, btnCls } from "../ui";
import ProductPicker, { type PickRow } from "./ProductPicker";

export default function ManualPick({ qty, onConfirm }: { qty: number; onConfirm: (p: PickRow) => void }) {
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState<PickRow | null>(null);
  const close = () => {
    setOpen(false);
    setSel(null);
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
              <ProductPicker onPick={setSel} actionLabel="Use part" noKits />
            </>
          ) : (
            <div className="space-y-2 text-sm">
              <div>
                Enter <b>+{qty}</b> of <b>{sel.sku}</b> — {sel.title} by hand, without scanning?
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={btnCls}
                  onClick={() => {
                    onConfirm(sel);
                    close();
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
