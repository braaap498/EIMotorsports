"use client";
// The counts for a part on the pick screens (Pick & ship, kit pieces), in the empty space beside the bin:
//   line 1: what is on our shelf, across every warehouse; when another of our warehouses holds some, the split follows: "On hand 12 (E&I Warehouse 9 · Annex 3)"
//   line 2: what the distributor has: "Distributor 14 (Indiana 9 · Nevada 5)"
// `dist` overrides the distributor line of `wh` (a kit piece shows its own distributor part's count).
export type Dist = { total: number; warehouses: { name: string; qty: number }[] };
export type Wh = { total: number; warehouses: { name: string; qty: number; main: boolean }[]; dist?: Dist | null };

export default function WarehouseCount({ wh, dist, prefix }: { wh?: Wh | null; dist?: Dist | null; prefix?: string }) {
  const d = dist !== undefined ? dist : (wh?.dist ?? null);   // dist={null} hides the distributor line
  if (!wh && !d) return null;
  const split = !!wh && wh.warehouses.some((w) => !w.main && w.qty > 0);
  return (
    <span className="inline-flex flex-col">
      {wh && (
        <span className={`whitespace-nowrap text-xs font-medium ${wh.total <= 0 ? "text-red-700" : "text-gray-700"}`} title="Count on hand across all our warehouses">
          {prefix ? `${prefix} · ` : ""}On hand {wh.total}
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
