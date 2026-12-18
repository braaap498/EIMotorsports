"use client";
// The Bin/Shelf and the counts for a part on the pick screens (Pick & ship, kit pieces), stacked in one block:
//   Bin/Shelf A-12   (or "Nothing saved" when the part has no Bin/Shelf; shown when showBin is set)
//   what is on our shelf: "E&I Warehouse on hand 6", or with several warehouses "Total on hand (all warehouses) 12 (E&I Warehouse 9 · Annex 3)"
//   what the distributor has: "Distributor 14 (Indiana 9 · Nevada 5)"
// `dist` overrides the distributor line of `wh` (a kit piece shows its own distributor part's count); dist={null} hides it.
export type Dist = { total: number; warehouses: { name: string; qty: number }[] };
export type Wh = { total: number; warehouses: { name: string; qty: number; main: boolean }[]; dist?: Dist | null };

export default function WarehouseCount({
  wh, dist, prefix, bin, showBin,
}: { wh?: Wh | null; dist?: Dist | null; prefix?: string; bin?: string | null; showBin?: boolean }) {
  const d = dist !== undefined ? dist : (wh?.dist ?? null);
  if (!wh && !d && !showBin) return null;
  const split = !!wh && wh.warehouses.some((w) => !w.main && w.qty > 0);
  const only = wh && wh.warehouses.length === 1 ? wh.warehouses[0].name : null;
  return (
    <span className="inline-flex flex-col">
      {prefix && <span className="whitespace-nowrap text-xs font-semibold text-gray-700">{prefix}</span>}
      {showBin && (
        <span className="whitespace-nowrap text-xs text-gray-500" title="Bin/Shelf, set on Barcodes and labels">
          Bin/Shelf{" "}
          {bin ? <span className="text-sm font-semibold text-gray-900">{bin}</span> : <span className="italic text-gray-400">Nothing saved</span>}
        </span>
      )}
      {wh && (
        <span
          className={`whitespace-nowrap text-xs font-medium ${wh.total <= 0 ? "text-red-700" : "text-gray-700"}`}
          title="Count on hand in our warehouses, before orders set parts aside"
        >
          {only ? `${only} on hand` : "Total on hand (all warehouses)"} {wh.total}
          {split ? ` (${wh.warehouses.filter((w) => w.qty > 0).map((w) => `${w.name} ${w.qty}`).join(" · ")})` : ""}
        </span>
      )}
      {d && (
        <span className={`whitespace-nowrap text-xs font-medium ${d.total <= 0 ? "text-red-700" : "text-purple-700"}`} title="Count at the distributor's warehouses">
          Distributor {d.total} ({d.warehouses.map((w) => `${w.name} ${w.qty}`).join(" · ")})
        </span>
      )}
    </span>
  );
}
