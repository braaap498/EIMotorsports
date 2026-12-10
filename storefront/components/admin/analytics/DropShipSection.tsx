"use client";

// Drop ship view of the Analytics page, used by the eBay tab (All stores / one store) and the Amazon tab (All accounts / one account).
// Everything about the orders a distributor ships for us: how many, how much they sold for, what the distributor charged, margin,
// how fast we order and ship, where they get stuck, which distributor / shipping method / item / state they are.
// Data: GET /admin/dropship-analytics/overview?channel=ebay|amazon&store=&start=&end=   (read-only, see dropship_analytics.py).

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Notice } from "../ui";
import {
  Card, Columns, Donut, Empty, HBars, Kpi, Legend, LineChart, PALETTE, StackedBars, TileMap,
  money0, money2, monthLabel, num0, pct, type BarRow, type Series,
} from "./charts";

type Num = number;
type Kpis = {
  jobs: Num; taken_off: Num; orders: Num; live_orders: Num; cancelled_orders: Num; units: Num; items: Num; shipping_collected: Num; refunds: Num; fees: Num;
  shipped: Num; ordered: Num; problems: Num; held: Num; return_needed: Num; to_order: Num; in_transit: Num;
  costed_orders: Num; uncosted_orders: Num; m_items: Num; m_shipping: Num; m_refunds: Num; m_fees: Num; m_cost: Num; m_parts: Num; m_ship_cost: Num;
  ship_cost_known: Num; margin: Num; loss_orders: Num; loss_total: Num; src_invoice: Num; src_quote: Num; src_po: Num;
  avg_h_to_order: Num | null; med_h_to_order: Num | null; avg_h_supplier_ship: Num | null; med_h_supplier_ship: Num | null;
  avg_h_total: Num | null; med_h_total: Num | null; shipped_24h: Num; shipped_48h: Num; shipped_known: Num;
  first_date: string | null; last_date: string | null;
};
type ByStore = { store: string; orders: Num; units: Num; items: Num; refunds: Num; ordered: Num; shipped: Num; stuck: Num; costed_orders: Num; m_sales: Num; m_cost: Num; margin: Num };
type Monthly = { month: string; store: string; orders: Num; items: Num; refunds: Num; m_cost: Num; margin: Num };
type Supplier = { supplier: string; orders: Num; costed_orders: Num; m_cost: Num; m_parts: Num; m_ship_cost: Num; margin: Num; avg_h_to_order: Num | null; avg_h_supplier_ship: Num | null; stuck: Num };
type Method = { method: string; orders: Num; ship_cost: Num; ship_cost_known: Num; ship_collected: Num };
type Item = { item: string; title: string | null; label: string | null; units: Num; revenue: Num; orders: Num; parts_cost: Num; parts_margin: Num; costed_lines: Num };
type Loss = { ref: string; store: string | null; day: string; stage: string; sales: Num; refunds: Num; fees: Num; cost: Num; cost_src: string | null; margin: Num };
type Recent = {
  ref: string; store: string | null; day: string; stage: string; units: Num; sales: Num; refunds: Num; fees: Num; cost: Num | null; cost_src: string | null;
  vendor: string | null; ship_method: string | null; cancelled: boolean; margin: Num | null; h_to_order: Num | null; h_total: Num | null;
};
type Attention = { ref: string; store: string | null; stage: string; problem: string | null; created_at: string | null; day: string };
type Overview = {
  channel: "ebay" | "amazon"; kpi: Kpis; by_store: ByStore[]; monthly: Monthly[]; stages: { stage: string; orders: Num }[]; suppliers: Supplier[]; methods: Method[];
  buyer_service: { service: string; orders: Num }[]; weekday: { dow: Num; orders: Num; items: Num }[]; states: { state: string; orders: Num; items: Num }[];
  losses: Loss[]; recent: Recent[]; attention: Attention[];
  items: { by_revenue: Item[]; by_units: Item[]; by_margin: Item[] };
  share: { available: boolean; total: { store: string; orders: Num; net_sales: Num }[] };
};

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const GOOD = "#10b981";
const BAD = "#ef4444";

const STAGE: Record<string, string> = {
  review_shipping: "Needs a shipping decision",
  review_po: "PO to check",
  po_confirmed: "PO checked",
  review_quote: "Quote to check",
  placing: "Placing the order",
  placed: "Ordered, waiting for tracking",
  review_tracking: "Tracking to check",
  done: "Shipped",
  held: "On hold",
  return_needed: "Order cancelled, needs you",
  problem: "Needs attention",
  dismissed: "Taken off drop ship",
};
const STAGE_TONE: Record<string, "gray" | "green" | "amber" | "blue" | "yellow"> = {
  done: "green", placed: "blue", review_tracking: "blue", held: "amber", return_needed: "amber", problem: "amber", dismissed: "gray",
};
const SRC: Record<string, string> = { invoice: "Distributor invoice", quote: "Quote", po: "PO parts only" };

function monthRange(months: string[]): string[] {
  if (!months.length) return [];
  const sorted = [...months].sort();
  const out: string[] = [];
  let [y, m] = sorted[0].split("-").map(Number);
  const [ey, em] = sorted[sorted.length - 1].split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

const fmtDate = (d: string) => new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const hrs = (h: number | null | undefined) => (h === null || h === undefined ? "—" : h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`);
const signed = (n: number) => `${n < 0 ? "−" : ""}${money2(Math.abs(n))}`;
const signed0 = (n: number) => `${n < 0 ? "−" : ""}${money0(Math.abs(n))}`;
const tone = (n: number) => (n < 0 ? "text-red-600" : "text-gray-900");

export default function DropShipSection({
  channel, store, start, end, accent, colorOf,
}: {
  channel: "ebay" | "amazon";
  store: string;                       // "all" or the eBay store / Amazon account
  start?: string;
  end?: string;
  accent: string;                      // the tab's colour
  colorOf: (store: string) => string;  // the colour the page gave each store / account
}) {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [itemBy, setItemBy] = useState<"revenue" | "units" | "margin">("revenue");
  const unit = channel === "ebay" ? "store" : "account";

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const q = new URLSearchParams({ channel });
      if (store !== "all") q.set("store", store);
      if (start) q.set("start", start);
      if (end) q.set("end", end);
      setData(await api<Overview>(`/dropship-analytics/overview?${q.toString()}`));
    } catch (e) {
      setData(null);
      setError(errMsg(e));
    }
    setLoading(false);
  }, [channel, store, start, end]);

  useEffect(() => { load(); }, [load]);

  const view = useMemo(() => {
    if (!data) return null;
    const months = monthRange(data.monthly.map((m) => m.month));
    const present = Array.from(new Set(data.monthly.map((m) => m.store))).sort();
    const pick = (s: string, f: (m: Monthly) => number) => {
      const by = new Map(data.monthly.filter((m) => m.store === s).map((m) => [m.month, f(m)]));
      return months.map((mo) => by.get(mo) ?? 0);
    };
    const salesSeries: Series[] = present.map((s) => ({ key: s, label: s, color: colorOf(s), values: pick(s, (m) => m.items - m.refunds) }));
    const tot = (f: (m: Monthly) => number) => months.map((mo) => data.monthly.filter((m) => m.month === mo).reduce((a, m) => a + f(m), 0));
    const sales = tot((m) => m.items - m.refunds);
    const cost = tot((m) => m.m_cost);
    const orders = tot((m) => m.orders);
    const margin = tot((m) => m.margin);
    const costSeries: Series[] = [
      { key: "sales", label: "Sales", color: accent, values: sales },
      { key: "cost", label: "Distributor cost", color: "#64748b", values: cost },
    ];
    const table = months.map((mo, i) => ({ month: mo, orders: orders[i], sales: sales[i], cost: cost[i], margin: margin[i] })).reverse().slice(0, 12);
    return { months, salesSeries, costSeries, table };
  }, [data, accent]); // eslint-disable-line react-hooks/exhaustive-deps

  const k = data?.kpi;
  const channelTotals = useMemo(() => {
    const m = new Map<string, { orders: number; net: number }>();
    data?.share.total.forEach((t) => m.set(t.store, { orders: t.orders, net: t.net_sales }));
    return m;
  }, [data]);
  const chanOrders = data ? data.share.total.reduce((a, t) => a + t.orders, 0) : 0;
  const chanNet = data ? data.share.total.reduce((a, t) => a + t.net_sales, 0) : 0;

  if (loading && !data) return <p className="py-6 text-sm text-gray-400">Loading drop ship numbers…</p>;
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!data || !k || !view) return null;
  if (k.orders === 0 && k.taken_off === 0) {
    return <Empty text={`No drop shipped ${channel === "ebay" ? "eBay" : "Amazon"} orders in this ${unit === "store" ? "store" : "account"} and date range.`} />;
  }

  const net = k.items - k.refunds;
  const marginBase = k.m_items + k.m_shipping;
  const marginPct = marginBase ? k.margin / marginBase : 0;
  const attention = k.problems + k.held + k.return_needed;
  const shipPaid = k.m_ship_cost;
  const shipCollectedKnown = data.methods.reduce((a, m) => a + m.ship_collected, 0);
  const sold = k.live_orders;
  const itemRows = itemBy === "revenue" ? data.items.by_revenue : itemBy === "units" ? data.items.by_units : data.items.by_margin;
  const showStoreTable = store === "all" && data.by_store.length > 1;

  return (
    <div className={loading ? "space-y-4 opacity-60 transition-opacity" : "space-y-4 transition-opacity"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
        {k.first_date && k.last_date && <span>{fmtDate(k.first_date)} – {fmtDate(k.last_date)}</span>}
        {loading && <span className="text-gray-400">Loading…</span>}
      </div>

      {k.uncosted_orders > 0 && (
        <Notice kind="info">
          {num0(k.uncosted_orders)} ordered {k.uncosted_orders === 1 ? "order has" : "orders have"} no cost yet (no PO, quote or distributor invoice), so {k.uncosted_orders === 1 ? "it is" : "they are"} left out of cost and margin.
        </Notice>
      )}

      {/* ---- money */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi
          label="Drop shipped orders" value={num0(k.orders)} accent={accent}
          sub={data.share.available && chanOrders ? `${pct(k.orders / chanOrders)} of ${channel === "ebay" ? "eBay" : "Amazon"} orders · ${num0(k.units)} units` : `${num0(k.units)} units`}
        />
        <Kpi
          label="Drop ship sales" value={money0(net)} accent={accent}
          sub={`${money0(k.items)} before refunds${data.share.available && chanNet ? ` · ${pct(net / chanNet)} of channel sales` : ""}`}
        />
        <Kpi label="Distributor cost" value={money0(k.m_cost)} accent={accent} sub={`${money0(k.m_parts)} parts + ${money0(k.m_ship_cost)} shipping, ${num0(k.costed_orders)} orders`} />
        <Kpi label="Estimated margin" value={signed0(k.margin)} accent={k.margin < 0 ? BAD : GOOD} sub={`${pct(marginPct)} of sales on ${num0(k.costed_orders)} costed orders`} />
        <Kpi label="Margin per order" value={k.costed_orders ? signed(k.margin / k.costed_orders) : "—"} sub={`average order ${money2(sold ? net / sold : 0)}`} />
        <Kpi label="Losing orders" value={num0(k.loss_orders)} accent={k.loss_orders ? BAD : undefined} sub={k.loss_orders ? `${signed0(k.loss_total)} lost, ${pct(k.costed_orders ? k.loss_orders / k.costed_orders : 0)} of costed orders` : "none cost more than they brought in"} />
        <Kpi label="Refunded" value={money0(k.refunds)} sub={`${pct(k.items ? k.refunds / k.items : 0)} of sales${k.cancelled_orders ? ` · ${num0(k.cancelled_orders)} cancelled orders` : ""}`} />
        <Kpi label={channel === "ebay" ? "eBay fees" : "Amazon fees"} value={money0(k.fees)} sub={`${pct(k.items ? k.fees / k.items : 0)} of sales (when the channel reports them)`} />
      </div>

      {/* ---- speed and state */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Shipped" value={num0(k.shipped)} sub={`${num0(k.in_transit)} ordered, waiting for tracking`} />
        <Kpi label="Needs you" value={num0(attention)} accent={attention ? "#f59e0b" : undefined} sub={`${num0(k.problems)} problem · ${num0(k.held)} held · ${num0(k.return_needed)} cancelled`} />
        <Kpi label="Time to order" value={hrs(k.med_h_to_order)} sub={`median, order received to placed with the distributor (avg ${hrs(k.avg_h_to_order)})`} />
        <Kpi label="Time to ship" value={hrs(k.med_h_total)} sub={k.shipped_known ? `median, received to shipped · ${pct(k.shipped_24h / k.shipped_known, 0)} within a day` : "median, received to shipped"} />
      </div>

      {/* ---- trend */}
      <Card title="Drop ship sales by month" sub={`${store === "all" && view.salesSeries.length > 1 ? `Stacked by ${unit}. ` : ""}After refunds. Hover a month for the breakdown.`}>
        <StackedBars labels={view.months} series={view.salesSeries} />
        {view.salesSeries.length > 1 && <Legend items={view.salesSeries.map((s) => ({ label: s.label, color: s.color }))} />}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Sales against distributor cost" sub="Cost counts only orders already placed with the distributor, so the newest month can look cheap.">
          <LineChart labels={view.months.map((m) => monthLabel(m))} series={view.costSeries} />
          <Legend items={view.costSeries.map((s) => ({ label: s.label, color: s.color }))} />
        </Card>
        <Card title="Month by month" sub="Last 12 months. Margin = sales − distributor cost on costed orders (fees and refunds are inside sales and margin).">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[26rem] text-left text-sm">
              <thead className="text-xs text-gray-500">
                <tr><th className="py-1 pr-3 font-medium">Month</th><th className="pr-3 text-right font-medium">Orders</th><th className="pr-3 text-right font-medium">Sales</th><th className="pr-3 text-right font-medium">Cost</th><th className="text-right font-medium">Margin</th></tr>
              </thead>
              <tbody>
                {view.table.map((r) => (
                  <tr key={r.month} className="border-t border-gray-100">
                    <td className="py-1.5 pr-3 font-medium">{monthLabel(r.month)}</td>
                    <td className="pr-3 text-right tabular-nums">{num0(r.orders)}</td>
                    <td className="pr-3 text-right tabular-nums">{money0(r.sales)}</td>
                    <td className="pr-3 text-right tabular-nums">{money0(r.cost)}</td>
                    <td className={`text-right font-medium tabular-nums ${tone(r.margin)}`}>{signed0(r.margin)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      {/* ---- per store / account */}
      {showStoreTable && (
        <Card title={unit === "store" ? "Store comparison" : "Account comparison"} sub="Drop shipped orders only. Share is of that store’s orders on the channel.">
          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-left text-sm">
                <thead className="text-xs text-gray-500">
                  <tr>
                    <th className="py-1 pr-3 font-medium">{unit === "store" ? "Store" : "Account"}</th><th className="pr-3 text-right font-medium">Orders</th><th className="pr-3 text-right font-medium">Share</th>
                    <th className="pr-3 text-right font-medium">Sales</th><th className="pr-3 text-right font-medium">Cost</th><th className="pr-3 text-right font-medium">Margin</th>
                    <th className="pr-3 text-right font-medium">Margin %</th><th className="pr-3 text-right font-medium">Shipped</th><th className="text-right font-medium">Stuck</th>
                  </tr>
                </thead>
                <tbody>
                  {data.by_store.map((s) => {
                    const ch = channelTotals.get(s.store);
                    return (
                      <tr key={s.store} className="border-t border-gray-100">
                        <td className="py-1.5 pr-3 font-medium"><span className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ background: colorOf(s.store) }} />{s.store}</td>
                        <td className="pr-3 text-right tabular-nums">{num0(s.orders)}</td>
                        <td className="pr-3 text-right tabular-nums">{ch && ch.orders ? pct(s.orders / ch.orders) : "—"}</td>
                        <td className="pr-3 text-right tabular-nums">{money0(s.items - s.refunds)}</td>
                        <td className="pr-3 text-right tabular-nums">{money0(s.m_cost)}</td>
                        <td className={`pr-3 text-right font-medium tabular-nums ${tone(s.margin)}`}>{signed0(s.margin)}</td>
                        <td className={`pr-3 text-right tabular-nums ${tone(s.margin)}`}>{s.m_sales ? pct(s.margin / s.m_sales) : "—"}</td>
                        <td className="pr-3 text-right tabular-nums">{num0(s.shipped)}</td>
                        <td className="text-right tabular-nums">{s.stuck ? <span className="text-amber-600">{num0(s.stuck)}</span> : "0"}</td>
                      </tr>
                    );
                  })}
                  <tr className="border-t-2 border-gray-200 font-semibold">
                    <td className="py-1.5 pr-3">All {unit === "store" ? "stores" : "accounts"}</td>
                    <td className="pr-3 text-right tabular-nums">{num0(k.orders)}</td>
                    <td className="pr-3 text-right tabular-nums">{chanOrders ? pct(k.orders / chanOrders) : "—"}</td>
                    <td className="pr-3 text-right tabular-nums">{money0(net)}</td>
                    <td className="pr-3 text-right tabular-nums">{money0(k.m_cost)}</td>
                    <td className={`pr-3 text-right tabular-nums ${tone(k.margin)}`}>{signed0(k.margin)}</td>
                    <td className={`pr-3 text-right tabular-nums ${tone(k.margin)}`}>{marginBase ? pct(marginPct) : "—"}</td>
                    <td className="pr-3 text-right tabular-nums">{num0(k.shipped)}</td>
                    <td className="text-right tabular-nums">{num0(attention)}</td>
                  </tr>
                </tbody>
              </table>
              <p className="mt-1 text-[11px] text-gray-400">“Stuck” = on hold, a problem, or the buyer cancelled after we ordered. Margin and cost only cover orders placed with the distributor.</p>
            </div>
            <Donut
              rows={data.by_store.map((s) => ({ label: s.store, value: Math.max(s.items - s.refunds, 0), color: colorOf(s.store) }))}
              fmt={money0}
              center={{ big: money0(net), small: "drop ship sales" }}
            />
          </div>
        </Card>
      )}

      {/* ---- where the money goes, and shipping */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Where the money goes" sub="Costed orders only: what a dollar of drop ship sales turns into.">
          <HBars
            labelWidth="w-36" color={accent} fmt={money0}
            rows={[
              { label: "Refunds", value: k.m_refunds, sub: pct(marginBase ? k.m_refunds / marginBase : 0) },
              { label: channel === "ebay" ? "eBay fees" : "Amazon fees", value: k.m_fees, sub: pct(marginBase ? k.m_fees / marginBase : 0) },
              { label: "Distributor parts", value: k.m_parts, sub: pct(marginBase ? k.m_parts / marginBase : 0) },
              { label: "Distributor shipping", value: k.m_ship_cost, sub: pct(marginBase ? k.m_ship_cost / marginBase : 0) },
              { label: "Margin", value: Math.max(k.margin, 0), sub: pct(marginPct), color: GOOD },
            ] as BarRow[]}
          />
          <p className="mt-2 text-xs text-gray-500">Sales here include the shipping buyers paid ({money0(k.m_shipping)}). Percentages are of items + shipping collected ({money0(marginBase)}).</p>
        </Card>

        <Card title="Shipping: collected vs paid" sub="Costed orders where the distributor’s shipping charge is known.">
          {k.ship_cost_known ? (
            <>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div><div className="text-xs text-gray-500">Buyers paid</div><div className="text-xl font-semibold">{money0(shipCollectedKnown)}</div></div>
                <div><div className="text-xs text-gray-500">Distributor charged</div><div className="text-xl font-semibold">{money0(shipPaid)}</div></div>
                <div><div className="text-xs text-gray-500">Difference</div><div className={`text-xl font-semibold ${tone(shipCollectedKnown - shipPaid)}`}>{signed0(shipCollectedKnown - shipPaid)}</div></div>
              </div>
              <p className="mt-3 text-xs text-gray-500">Average shipping bill {money2(shipPaid / k.ship_cost_known)} per order across {num0(k.ship_cost_known)} orders.</p>
            </>
          ) : (
            <Empty text="No distributor shipping charges known yet." />
          )}
          <div className="mt-4 text-xs font-medium text-gray-700">Where the cost number comes from</div>
          <HBars
            labelWidth="w-36" color={PALETTE[5]} fmt={num0}
            rows={[
              { label: SRC.invoice, value: k.src_invoice },
              { label: SRC.quote, value: k.src_quote },
              { label: SRC.po, value: k.src_po },
            ] as BarRow[]}
          />
          <p className="mt-1 text-[11px] text-gray-400">The distributor invoice is the real figure. A quote or the PO is an estimate until the invoice syncs.</p>
        </Card>
      </div>

      {/* ---- the road an order takes */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Where orders are on the road" sub="Every drop ship order of the range, by its step right now.">
          <HBars
            labelWidth="w-48" color={PALETTE[0]} fmt={num0}
            rows={data.stages.map((s): BarRow => ({
              label: STAGE[s.stage] ?? s.stage, value: s.orders,
              color: s.stage === "done" ? GOOD : ["problem", "held", "return_needed"].includes(s.stage) ? "#f59e0b" : s.stage === "dismissed" ? "#cbd5e1" : undefined,
            }))}
          />
          {k.taken_off > 0 && <p className="mt-2 text-xs text-gray-500">{num0(k.taken_off)} {k.taken_off === 1 ? "order was" : "orders were"} taken off drop ship (shipped from our own shelf instead) and {k.taken_off === 1 ? "is" : "are"} left out of every number above.</p>}
        </Card>

        <Card title="How fast" sub="Hours from the order reaching us.">
          <div className="grid grid-cols-3 gap-3 text-center">
            <div><div className="text-xs text-gray-500">To order</div><div className="text-xl font-semibold">{hrs(k.med_h_to_order)}</div><div className="text-[11px] text-gray-400">avg {hrs(k.avg_h_to_order)}</div></div>
            <div><div className="text-xs text-gray-500">Distributor ships</div><div className="text-xl font-semibold">{hrs(k.med_h_supplier_ship)}</div><div className="text-[11px] text-gray-400">avg {hrs(k.avg_h_supplier_ship)}</div></div>
            <div><div className="text-xs text-gray-500">Start to finish</div><div className="text-xl font-semibold">{hrs(k.med_h_total)}</div><div className="text-[11px] text-gray-400">avg {hrs(k.avg_h_total)}</div></div>
          </div>
          {k.shipped_known > 0 ? (
            <div className="mt-4">
              <HBars
                labelWidth="w-40" color={GOOD} fmt={num0}
                rows={[
                  { label: "Shipped within 24 hours", value: k.shipped_24h, sub: pct(k.shipped_24h / k.shipped_known, 0) },
                  { label: "Shipped within 48 hours", value: k.shipped_48h, sub: pct(k.shipped_48h / k.shipped_known, 0) },
                  { label: "All shipped", value: k.shipped_known },
                ] as BarRow[]}
              />
            </div>
          ) : (
            <Empty text="No shipped orders in this range yet." />
          )}
          <p className="mt-2 text-[11px] text-gray-400">Medians are the typical order; averages are pulled up by the slow ones.</p>
        </Card>
      </div>

      {/* ---- distributors and methods */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Distributors" sub="Who fills the orders, and what it costs.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[30rem] text-left text-sm">
              <thead className="text-xs text-gray-500">
                <tr><th className="py-1 pr-3 font-medium">Distributor</th><th className="pr-3 text-right font-medium">Orders</th><th className="pr-3 text-right font-medium">Parts</th><th className="pr-3 text-right font-medium">Shipping</th><th className="pr-3 text-right font-medium">Margin</th><th className="text-right font-medium">Ships in</th></tr>
              </thead>
              <tbody>
                {data.suppliers.map((s) => (
                  <tr key={s.supplier} className="border-t border-gray-100">
                    <td className="py-1.5 pr-3 font-medium">{s.supplier}{s.stuck > 0 && <span className="ml-1.5"><Badge tone="amber">{s.stuck} stuck</Badge></span>}</td>
                    <td className="pr-3 text-right tabular-nums">{num0(s.orders)}</td>
                    <td className="pr-3 text-right tabular-nums">{money0(s.m_parts)}</td>
                    <td className="pr-3 text-right tabular-nums">{money0(s.m_ship_cost)}</td>
                    <td className={`pr-3 text-right font-medium tabular-nums ${tone(s.margin)}`}>{s.costed_orders ? signed0(s.margin) : "—"}</td>
                    <td className="text-right tabular-nums">{hrs(s.avg_h_supplier_ship)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title="Shipping methods" sub="The service we chose with the distributor, and what buyers picked.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[26rem] text-left text-sm">
              <thead className="text-xs text-gray-500">
                <tr><th className="py-1 pr-3 font-medium">Method</th><th className="pr-3 text-right font-medium">Orders</th><th className="pr-3 text-right font-medium">Avg cost</th><th className="pr-3 text-right font-medium">Buyers paid</th><th className="text-right font-medium">Difference</th></tr>
              </thead>
              <tbody>
                {data.methods.map((m) => (
                  <tr key={m.method} className="border-t border-gray-100">
                    <td className="py-1.5 pr-3 font-medium">{m.method}</td>
                    <td className="pr-3 text-right tabular-nums">{num0(m.orders)}</td>
                    <td className="pr-3 text-right tabular-nums">{m.ship_cost_known ? money2(m.ship_cost / m.ship_cost_known) : "—"}</td>
                    <td className="pr-3 text-right tabular-nums">{m.ship_cost_known ? money2(m.ship_collected / m.ship_cost_known) : "—"}</td>
                    <td className={`text-right tabular-nums ${tone(m.ship_collected - m.ship_cost)}`}>{m.ship_cost_known ? signed((m.ship_collected - m.ship_cost) / m.ship_cost_known) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 text-xs font-medium text-gray-700">What buyers chose at checkout</div>
          <HBars labelWidth="w-40" color={PALETTE[4]} fmt={num0} rows={data.buyer_service.map((s): BarRow => ({ label: s.service.replace(/^USPS /, ""), value: s.orders }))} />
        </Card>
      </div>

      {/* ---- products */}
      <Card
        title={itemBy === "revenue" ? "Top drop shipped items by sales" : itemBy === "units" ? "Top drop shipped items by units" : "Top drop shipped items by parts margin"}
        sub="Parts margin = item sales minus the PO cost of that part, before shipping, fees and refunds. Only lines already ordered have it."
      >
        <div className="mb-2 flex gap-1 text-xs">
          {([["revenue", "By sales"], ["units", "By units"], ["margin", "By parts margin"]] as const).map(([v, label]) => (
            <button key={v} type="button" onClick={() => setItemBy(v)} className={`rounded px-2.5 py-1 font-medium ${itemBy === v ? "bg-black text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"}`}>{label}</button>
          ))}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[38rem] text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr><th className="py-1 pr-3 font-medium">Item</th><th className="pr-3 text-right font-medium">Units</th><th className="pr-3 text-right font-medium">Orders</th><th className="pr-3 text-right font-medium">Sales</th><th className="pr-3 text-right font-medium">Parts cost</th><th className="text-right font-medium">Parts margin</th></tr>
            </thead>
            <tbody>
              {itemRows.map((it) => (
                <tr key={it.item} className="border-t border-gray-100 align-top">
                  <td className="py-1.5 pr-3">
                    {channel === "ebay" ? (
                      <a href={`https://www.ebay.com/itm/${it.item}`} target="_blank" rel="noreferrer" className="line-clamp-2 hover:underline">{it.title ?? it.item}</a>
                    ) : (
                      <span className="line-clamp-2">{it.title ?? it.item}</span>
                    )}
                    <span className="text-[11px] text-gray-400">{it.item}{it.label ? ` · ${it.label}` : ""}</span>
                  </td>
                  <td className="pr-3 text-right tabular-nums">{num0(it.units)}</td>
                  <td className="pr-3 text-right tabular-nums">{num0(it.orders)}</td>
                  <td className="pr-3 text-right font-medium tabular-nums">{money0(it.revenue)}</td>
                  <td className="pr-3 text-right tabular-nums">{it.costed_lines ? money0(it.parts_cost) : "—"}</td>
                  <td className={`text-right tabular-nums ${tone(it.parts_margin)}`}>{it.costed_lines ? signed0(it.parts_margin) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {/* ---- where and when */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Where drop shipped orders go" sub="US states by sales. Hover a tile.">
          <TileMap data={data.states.map((s) => ({ state: s.state, value: s.items, orders: s.orders }))} />
        </Card>
        <div className="grid gap-4">
          <Card title="Top states"><HBars labelWidth="w-10" color={accent} rows={data.states.slice(0, 8).map((s): BarRow => ({ label: s.state, value: s.items, sub: `${num0(s.orders)} orders` }))} /></Card>
          <Card title="Orders by day of week">
            <Columns rows={DOW.map((d, i): BarRow => ({ label: d, value: data.weekday.find((w) => w.dow === i)?.orders ?? 0 }))} color={accent} />
          </Card>
        </div>
      </div>

      {/* ---- the orders themselves */}
      {data.attention.length > 0 && (
        <Card title="Stuck right now" sub="Waiting on a person, whatever the date range. Oldest first.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[34rem] text-left text-sm">
              <thead className="text-xs text-gray-500"><tr><th className="py-1 pr-3 font-medium">Order</th><th className="pr-3 font-medium">{unit === "store" ? "Store" : "Account"}</th><th className="pr-3 font-medium">Step</th><th className="pr-3 font-medium">Since</th><th className="font-medium">Why</th></tr></thead>
              <tbody>
                {data.attention.map((a) => (
                  <tr key={a.ref + a.stage} className="border-t border-gray-100 align-top">
                    <td className="py-1.5 pr-3 font-mono text-xs">{a.ref}</td>
                    <td className="pr-3">{a.store ?? "—"}</td>
                    <td className="pr-3"><Badge tone={STAGE_TONE[a.stage] ?? "gray"}>{STAGE[a.stage] ?? a.stage}</Badge></td>
                    <td className="pr-3 whitespace-nowrap">{a.created_at ? fmtDate(a.created_at) : "—"}</td>
                    <td className="text-xs text-gray-600">{a.problem ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {data.losses.length > 0 && (
        <Card title="Orders that lost money" sub="Worst first: sales + shipping − refunds − fees − distributor cost.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[38rem] text-left text-sm">
              <thead className="text-xs text-gray-500"><tr><th className="py-1 pr-3 font-medium">Order</th><th className="pr-3 font-medium">{unit === "store" ? "Store" : "Account"}</th><th className="pr-3 font-medium">Date</th><th className="pr-3 text-right font-medium">Sales</th><th className="pr-3 text-right font-medium">Refund</th><th className="pr-3 text-right font-medium">Fees</th><th className="pr-3 text-right font-medium">Cost</th><th className="text-right font-medium">Margin</th></tr></thead>
              <tbody>
                {data.losses.map((o) => (
                  <tr key={o.ref} className="border-t border-gray-100">
                    <td className="py-1.5 pr-3 font-mono text-xs">{o.ref}</td>
                    <td className="pr-3">{o.store ?? "—"}</td>
                    <td className="pr-3 whitespace-nowrap">{fmtDate(o.day)}</td>
                    <td className="pr-3 text-right tabular-nums">{money2(o.sales)}</td>
                    <td className="pr-3 text-right tabular-nums">{o.refunds ? money2(o.refunds) : "—"}</td>
                    <td className="pr-3 text-right tabular-nums">{o.fees ? money2(o.fees) : "—"}</td>
                    <td className="pr-3 text-right tabular-nums" title={o.cost_src ? SRC[o.cost_src] : undefined}>{money2(o.cost)}{o.cost_src !== "invoice" && <span className="text-gray-400">*</span>}</td>
                    <td className="text-right font-medium tabular-nums text-red-600">{signed(o.margin)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-1 text-[11px] text-gray-400">* an estimate (quote or PO), not yet a distributor invoice.</p>
        </Card>
      )}

      <Card title="Latest drop shipped orders" sub="The 40 newest of the range.">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[52rem] text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr>
                <th className="py-1 pr-3 font-medium">Order</th><th className="pr-3 font-medium">{unit === "store" ? "Store" : "Account"}</th><th className="pr-3 font-medium">Date</th><th className="pr-3 font-medium">Step</th>
                <th className="pr-3 text-right font-medium">Sales</th><th className="pr-3 text-right font-medium">Cost</th><th className="pr-3 text-right font-medium">Margin</th><th className="pr-3 font-medium">Distributor</th>
                <th className="pr-3 text-right font-medium">To order</th><th className="text-right font-medium">To ship</th>
              </tr>
            </thead>
            <tbody>
              {data.recent.map((o) => (
                <tr key={o.ref} className={`border-t border-gray-100 ${o.cancelled ? "text-gray-400" : ""}`}>
                  <td className="py-1.5 pr-3 font-mono text-xs">{o.ref}</td>
                  <td className="pr-3">{o.store ?? "—"}</td>
                  <td className="pr-3 whitespace-nowrap">{fmtDate(o.day)}</td>
                  <td className="pr-3"><Badge tone={STAGE_TONE[o.stage] ?? "gray"}>{o.cancelled ? "Cancelled" : STAGE[o.stage] ?? o.stage}</Badge></td>
                  <td className="pr-3 text-right tabular-nums">{money2(o.sales)}</td>
                  <td className="pr-3 text-right tabular-nums" title={o.cost_src ? SRC[o.cost_src] : undefined}>{o.cost === null ? "—" : money2(o.cost)}{o.cost !== null && o.cost_src !== "invoice" && <span className="text-gray-400">*</span>}</td>
                  <td className={`pr-3 text-right font-medium tabular-nums ${o.margin === null ? "" : tone(o.margin)}`}>{o.margin === null ? "—" : signed(o.margin)}</td>
                  <td className="pr-3">{o.vendor ?? "—"}</td>
                  <td className="pr-3 text-right tabular-nums">{hrs(o.h_to_order)}</td>
                  <td className="text-right tabular-nums">{hrs(o.h_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <p className="pb-4 text-xs text-gray-500">
        Notes: a drop shipped order is one sent down the Drop ship chain on the Drop ship screen; orders taken off it (shipped from our shelf) are not counted. Sales tax is left out everywhere and cancelled orders
        are left out of sales. Cost is the distributor&rsquo;s invoice when it has synced, otherwise the quote taken before ordering, otherwise the PO&rsquo;s parts; margin only counts orders already placed with the
        distributor and with a known cost. Share of channel uses {channel === "ebay" ? "the imported eBay order reports" : "the Amazon order rollup"}.
        {!data.share.available && " (That channel total isn’t available yet, so shares are hidden.)"}
      </p>
    </div>
  );
}
