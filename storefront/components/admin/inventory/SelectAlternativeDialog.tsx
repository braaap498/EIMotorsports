"use client";
// storefront/components/admin/inventory/SelectAlternativeDialog.tsx  (NEW FILE)
// "Select alternative" flow for the pick screens (WebOrderShip / ScanSession):
//   1) which kit piece is being replaced  2) choose replacement (known alternatives
//   pinned on top, then searchable list of all products)  3) Pick another / Complete.
// Returns substitutions in the shape /inventory/ship expects: {kit_part_id, alt_product_id}.
// ADAPT: import paths / ProductPicker export style to match the project.
import { useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import ProductPicker, { PickRow } from "./ProductPicker";

type Alt = { id: number; product_id: number; sku: string; title: string; quantity_on_hand: number };
type Part = {
  kit_part_id: number; part_number: string; quantity: number;
  stock: { id: number; sku: string; title: string; quantity_on_hand: number; alternatives: Alt[] }[];
};
export type Substitution = { kit_part_id: number; alt_product_id: number; label: string };

export default function SelectAlternativeDialog({
  kitId, existing = [], onComplete, onCancel,
}: {
  kitId: number;
  existing?: Substitution[];              // swaps already chosen on this pick
  onComplete: (subs: Substitution[]) => void;
  onCancel: () => void;
}) {
  const [parts, setParts] = useState<Part[]>([]);
  const [subs, setSubs] = useState<Substitution[]>(existing);
  const [piece, setPiece] = useState<Part | null>(null);
  const [step, setStep] = useState<"piece" | "replacement" | "after">("piece");
  const [err, setErr] = useState("");

  useEffect(() => {
    api(`/inventory/alternatives/by-kit/${kitId}`)
      .then(r => setParts((r as { parts: Part[] }).parts)).catch(e => setErr(errMsg(e)));
  }, [kitId]);

  const known: Alt[] = piece ? piece.stock.flatMap(s => s.alternatives) : [];

  function choose(altId: number, label: string) {
    if (!piece) return;
    // one swap per kit piece: replace any earlier choice for the same piece
    setSubs(s => [...s.filter(x => x.kit_part_id !== piece.kit_part_id),
      { kit_part_id: piece.kit_part_id, alt_product_id: altId, label }]);
    setStep("after");
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
      <div className="bg-white rounded p-4 w-full max-w-xl max-h-[90vh] overflow-auto space-y-3">
        <div className="flex justify-between">
          <h3 className="font-semibold">Select alternative</h3>
          <button onClick={onCancel}>Close</button>
        </div>
        {err && <div className="text-red-600">{err}</div>}

        {step === "piece" && (
          <>
            <div>Which part of the kit is being replaced?</div>
            {parts.map(p => (
              <button key={p.kit_part_id} className="block w-full text-left border rounded p-2"
                onClick={() => { setPiece(p); setStep("replacement"); }}>
                {p.part_number} × {p.quantity}
                {subs.find(s => s.kit_part_id === p.kit_part_id) && " (alternative chosen)"}
              </button>
            ))}
          </>
        )}

        {step === "replacement" && piece && (
          <>
            <div>Replace <b>{piece.part_number}</b> with:</div>
            {known.length > 0 && (
              <div className="border rounded p-2 space-y-1">
                <div className="text-sm text-gray-600">Known alternatives</div>
                {known.map(a => (
                  <button key={a.id} className="block w-full text-left underline"
                    onClick={() => choose(a.product_id, `${a.sku} ${a.title}`)}>
                    {a.sku} {a.title} — on hand {a.quantity_on_hand}
                    {a.quantity_on_hand <= 0 && " (none in stock)"}
                  </button>
                ))}
              </div>
            )}
            <div className="text-sm text-gray-600">All products</div>
            <ProductPicker onPick={(p: PickRow) => choose(p.id, `${p.sku} ${p.title}`)} paged rich />
            <button className="underline" onClick={() => setStep("piece")}>Back</button>
          </>
        )}

        {step === "after" && (
          <>
            <ul className="list-disc pl-5">
              {subs.map(s => <li key={s.kit_part_id}>{parts.find(p => p.kit_part_id === s.kit_part_id)?.part_number} → {s.label}</li>)}
            </ul>
            <div className="flex gap-3">
              <button className="border rounded px-3 py-1" onClick={() => setStep("piece")}>Pick another</button>
              <button className="border rounded px-3 py-1 bg-black text-white" onClick={() => onComplete(subs)}>Complete</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
