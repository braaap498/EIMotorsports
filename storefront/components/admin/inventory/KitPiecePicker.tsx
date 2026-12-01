"use client";
// storefront/components/admin/inventory/KitPiecePicker.tsx  (NEW FILE)
// Expands one kit order line into its pieces. Controlled: the parent pick screen
// (WebOrderShip / ScanSession) owns the counts and decides how piece-level picks
// roll up into the kit-level `scanned` count (kit counts when every piece is done).
// A scan matches a piece by part number / its stock product id; "Pick manually"
// is for damaged barcodes and flags the piece as manual for the ship payload.
// ADAPT: import paths to match the project.
import { useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";

type Part = {
  kit_part_id: number; part_number: string; quantity: number;
  stock: { id: number; sku: string; title: string; quantity_on_hand: number }[];
};
export type PieceState = Record<number, { qty: number; manual: boolean }>;

export default function KitPiecePicker({
  kitId, kitUnits, state, onChange, substituted = {},
}: {
  kitId: number;
  kitUnits: number;                                   // kits still to pick on this line
  state: PieceState;                                  // kit_part_id -> picked qty
  onChange: (kitPartId: number, qty: number, manual: boolean) => void;
  substituted?: Record<number, string>;               // kit_part_id -> alternative label
}) {
  const [parts, setParts] = useState<Part[]>([]);
  const [err, setErr] = useState("");

  useEffect(() => {
    api(`/inventory/alternatives/by-kit/${kitId}`)
      .then(r => setParts((r as { parts: Part[] }).parts)).catch(e => setErr(errMsg(e)));
  }, [kitId]);

  return (
    <div className="pl-4 space-y-1">
      {err && <div className="text-red-600">{err}</div>}
      {parts.map(p => {
        const need = p.quantity * kitUnits;
        const got = state[p.kit_part_id]?.qty ?? 0;
        const done = got >= need;
        return (
          <div key={p.kit_part_id} className={`flex items-center gap-3 ${done ? "text-green-700" : ""}`}>
            <span className="flex-1">
              {p.part_number}
              {substituted[p.kit_part_id] && <em> → {substituted[p.kit_part_id]}</em>}
              {state[p.kit_part_id]?.manual && <span className="text-xs"> (manual)</span>}
            </span>
            <span>{got}/{need}</span>
            <button className="border rounded px-2" disabled={done}
              onClick={() => onChange(p.kit_part_id, got + 1, true)}>Pick manually</button>
            {got > 0 && <button className="underline"
              onClick={() => onChange(p.kit_part_id, got - 1, state[p.kit_part_id]?.manual ?? false)}>Undo</button>}
          </div>
        );
      })}
    </div>
  );
}

// Parent helper: a kit line is fully picked when every piece reaches need.
export function kitComplete(parts: { kit_part_id: number; quantity: number }[], units: number, s: PieceState) {
  return parts.length > 0 && parts.every(p => (s[p.kit_part_id]?.qty ?? 0) >= p.quantity * units);
}
