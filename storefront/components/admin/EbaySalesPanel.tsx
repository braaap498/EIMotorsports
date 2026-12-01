"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { Badge, Notice, Pager, btn2Cls, inputCls } from "./ui";
import { SortBar, SortTh, useSort } from "./SortHeader";
import { ItemSoldCell, OrderNumberCell, ShipToCell, shipOfLine, trackingUrl } from "./EbayOrderActions";

/* The list of eBay orders (Sales channels > eBay > Orders): a read-only, searchable record of every order. Shipped
   orders show in green with their tracking number as a link to follow the package. Printing labels, entering
   tracking (Mark shipped), Mark picked and Release are done on Inventory > Pick & ship > eBay orders. Checking
   stores for new orders (how often, "Check now", import 90 days, quantity updates) is on the Store API > Stores page. */

type StoreOption = { store: string; display_name: string | null };

type Line = {
  id: number;
  order_pk: number;
  store: string;
  ebay_order_id: string;
  eio: string | null;
  ebay_item_id: string;
  custom_label: string | null;
  title: string | null;
  quantity: number;
  pieces_per_sale?: number;
  units?: number;
  unit_price: string | null;
  state: string;
  product_id: number | null;
  sku: string | null;
  sale_date: string | null;
  cancelled: boolean;
  refund_total: string | null;
  shipped_at_ebay: string | null;
  tracking_number: string | null;
  tracking_carrier: string | null;
  shipping_service: string | null;
  ship_name: string | null;
  ship_street1: string | null;
  ship_street2: string | null;
  ship_city: string | null;
  ship_state: string | null;
  ship_zip: string | null;
  ship_country: string | null;
  ship_via_hub: boolean | null;
};

type SortKey = "date" | "store" | "order" | "item" | "title" | "sku" | "qty" | "price" | "state";

const LIMIT = 50;
const STATE_LABEL: Record<string, string> = {
  pending: "Not paid yet",
  reserved: "Set aside",
  dropship: "Drop ship",
  picked: "Picked",
  cancelled: "Cancelled",
  unmatched: "Not linked to a product",
  history: "History",
};
const STATE_TONE: Record<string, "gray" | "green" | "amber" | "blue"> = {
  pending: "gray",
  reserved: "blue",
  dropship: "amber",
  picked: "green",
  cancelled: "gray",
  unmatched: "amber",
  history: "gray",
};

export default function EbaySalesPanel() {
  const [stores, setStores] = useState<StoreOption[]>([]);
  const [msg, setMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const [lines, setLines] = useState<Line[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [fStore, setFStore] = useState("");
  const [fState, setFState] = useState("");
  const [q, setQ] = useState("");
  const [qInput, setQInput] = useState("");
  const [fFrom, setFFrom] = useState("");
  const [fTo, setFTo] = useState("");
  const [fetching, setFetching] = useState(false);
  const { sort, toggle } = useSort<SortKey>();

  const loadSettings = useCallback(async () => {
    try {
      const r = await api<{ stores: StoreOption[] }>("/ebay-sales/settings");
      setStores(r.stores);
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    }
  }, []);

  const loadLines = useCallback(async () => {
    try {
      const p = new URLSearchParams({ offset: String(offset), limit: String(LIMIT) });
      if (fStore) p.set("store", fStore);
      if (fState) p.set("state", fState);
      if (q) p.set("q", q);
      if (fFrom) p.set("date_from", fFrom);
      if (fTo) p.set("date_to", fTo);
      if (sort.key) {
        p.set("sort", sort.key);
        p.set("dir", sort.dir);
      }
      const r = await api<{ total: number; items: Line[] }>(`/ebay-sales/lines?${p.toString()}`);
      setLines(r.items);
      setTotal(r.total);
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    }
  }, [offset, fStore, fState, q, fFrom, fTo, sort.key, sort.dir]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    void loadLines();
  }, [loadLines]);

  /* orders eBay shows as shipped from before tracking was saved here: ask eBay for their tracking, 100 at a time */
  async function fetchMissingTracking() {
    setFetching(true);
    setMsg(null);
    try {
      const r = await api<{ checked: number; found: number; remaining: number }>("/ebay-sales/backfill-tracking", {
        method: "POST",
        body: { store: fStore },
      });
      setMsg({
        kind: "success",
        text:
          r.checked === 0
            ? "Nothing left to look up: every shipped order has been checked."
            : `Checked ${r.checked} shipped orders: ${r.found} had tracking on eBay.` +
              (r.remaining > 0 ? ` ${r.remaining} more to check. Press the button again.` : ""),
      });
      await loadLines();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setFetching(false);
    }
  }

  const onSort = (k: SortKey) => {
    toggle(k);
    setOffset(0);
  };

  return (
    <div className="rounded border border-gray-200 bg-white p-4">
      <h2 className="text-sm font-semibold">eBay orders</h2>
      <p className="mt-1 text-xs text-gray-500">
        Recent orders from every store. How often stores are checked, Check now and Import 90 days are under{" "}
        <Link className="underline" href="/admin/ebay-stores">Store API &rsaquo; Stores</Link>.
      </p>

      {(
        <div className="mt-3 space-y-4">
          {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

          <p className="text-xs text-gray-500">
            An order sets its parts aside at once, so <strong>available</strong> drops. The shelf count (<strong>on hand</strong>) drops when
            the part is scanned out on the Ship screen with the eBay order number. Labels, tracking, Mark shipped, Mark picked and Release are on Inventory &rsaquo; Pick &amp; ship &rsaquo; eBay orders.
          </p>

          <div className="flex flex-wrap items-end gap-2">
            <select className={`${inputCls} !w-auto`} value={fStore} onChange={(e) => { setFStore(e.target.value); setOffset(0); }}>
              <option value="">All stores</option>
              {stores.map((s) => (
                <option key={s.store} value={s.store}>
                  {s.display_name || s.store}
                </option>
              ))}
            </select>
            <select className={`${inputCls} !w-auto`} value={fState} onChange={(e) => { setFState(e.target.value); setOffset(0); }}>
              <option value="">Any state</option>
              {Object.entries(STATE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <input
              className={`${inputCls} !w-[28rem] max-w-full`}
              placeholder="Order #, item #, tracking #, EI SKU, label or title"
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  setQ(qInput.trim());
                  setOffset(0);
                }
              }}
            />
            <label className="text-xs text-gray-500">
              <span className="mb-1 block">From</span>
              <input type="date" className={`${inputCls} !w-auto`} value={fFrom} max={fTo || undefined} onChange={(e) => { setFFrom(e.target.value); setOffset(0); }} />
            </label>
            <label className="text-xs text-gray-500">
              <span className="mb-1 block">To</span>
              <input type="date" className={`${inputCls} !w-auto`} value={fTo} min={fFrom || undefined} onChange={(e) => { setFTo(e.target.value); setOffset(0); }} />
            </label>
            {(fFrom || fTo) && (
              <button type="button" className={btn2Cls} onClick={() => { setFFrom(""); setFTo(""); setOffset(0); }}>
                Clear dates
              </button>
            )}
            <button type="button" className={btn2Cls} onClick={() => { setQ(qInput.trim()); setOffset(0); }}>
              Search
            </button>
            <button
              type="button"
              className={btn2Cls}
              disabled={fetching}
              title="Asks eBay for the tracking numbers of shipped orders we have none for yet"
              onClick={() => void fetchMissingTracking()}
            >
              {fetching ? "Asking eBay…" : "Fetch missing tracking"}
            </button>
          </div>

          <Pager total={total} limit={LIMIT} offset={offset} onChange={setOffset} />

          <div>
            {/* Fits the screen with no sideways scroll. Every column has a fixed width sized for its longest content (same on every page, nothing wraps),
                and only the Item sold column (the flexible one) cuts off long text. To widen or narrow a column, change its width in this list. */}
            <table className="w-full table-fixed text-left text-sm">
              <colgroup>
                <col className="w-[6.5rem]" /> {/* Date (date on one line, time under it) */}
                <col className="w-[8rem]" /> {/* Order # */}
                <col /> {/* Item sold: item, EI SKU, custom label, store. Takes the rest */}
                <col className="w-[3.5rem]" /> {/* Qty */}
                <col className="w-[5.5rem]" /> {/* Price */}
                <col className="w-[12.5rem]" /> {/* State */}
                <col className="w-[14.5rem]" /> {/* Shipping (room for a 22-digit USPS number plus a gap before the edge) */}
                <col className="w-[15rem]" /> {/* Ship via / Ship to */}
              </colgroup>
              <thead className="bg-gray-50 text-xs text-gray-500">
                <tr>
                  <SortTh label="Date" k="date" sort={sort} onSort={onSort} className="px-2 py-2" />
                  <SortTh label="Order #" k="order" sort={sort} onSort={onSort} className="px-2 py-2" />
                  <th className="px-2 py-2">
                    <div className="uppercase">Item sold</div>
                    <SortBar
                      options={[
                        { k: "title" as SortKey, label: "Item" },
                        { k: "sku" as SortKey, label: "EI SKU" },
                        { k: "item" as SortKey, label: "Label" },
                        { k: "store" as SortKey, label: "Store" },
                      ]}
                      sort={sort}
                      onSort={onSort}
                    />
                  </th>
                  <SortTh label="Qty" k="qty" sort={sort} onSort={onSort} className="px-2 py-2" />
                  <SortTh label="Price" k="price" sort={sort} onSort={onSort} className="px-2 py-2" />
                  <SortTh label="State" k="state" sort={sort} onSort={onSort} className="px-2 py-2" />
                  <th className="whitespace-nowrap px-2 py-2">Shipping</th>
                  <th className="whitespace-nowrap px-2 py-2">Ship via / Ship to</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {lines.map((l) => (
                  <tr key={l.id} className={l.shipped_at_ebay && !l.cancelled ? "bg-green-50" : ""}>
                    <td className="whitespace-nowrap px-2 py-2 text-gray-600">
                      {l.sale_date ? (
                        <>
                          <div>{new Date(l.sale_date).toLocaleDateString()}</div>
                          <div>{new Date(l.sale_date).toLocaleTimeString()}</div>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-2 py-2"><OrderNumberCell eio={l.eio} orderRef={l.ebay_order_id} /></td>
                    <td className="px-2 py-2">
                      <ItemSoldCell
                        title={
                          l.product_id ? (
                            <a className="hover:underline" href={`/admin/products/${l.product_id}`} target="_blank" rel="noopener noreferrer">
                              {l.title ?? "(no title)"}
                            </a>
                          ) : (
                            l.title ?? "(no title)"
                          )
                        }
                        titleText={`${l.title ?? ""}${l.ebay_item_id ? ` (eBay item ${l.ebay_item_id})` : ""}`}
                        sku={l.sku}
                        label={l.custom_label}
                        store={l.store}
                      />
                    </td>
                    <td className="whitespace-nowrap px-2 py-2">
                      {l.quantity}
                      {(l.pieces_per_sale ?? 1) > 1 && <span className="block text-xs text-amber-700">× {l.pieces_per_sale} = {l.units} pcs</span>}
                    </td>
                    <td className="whitespace-nowrap px-2 py-2">{l.unit_price ? `$${Number(l.unit_price).toFixed(2)}` : "—"}</td>
                    <td className="whitespace-nowrap px-2 py-2">
                      {l.state === "dropship" && l.shipped_at_ebay && !l.cancelled ? (
                        <Badge tone="green">Drop ship · Shipped</Badge>
                      ) : (
                        <Badge tone={STATE_TONE[l.state] ?? "gray"}>{STATE_LABEL[l.state] ?? l.state}</Badge>
                      )}
                      {Number(l.refund_total) > 0 && (
                        <div className="mt-1 text-xs font-medium text-red-700">Refunded ${Number(l.refund_total).toFixed(2)}</div>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-2 pl-2 pr-4">
                      {l.cancelled || l.state === "cancelled" ? (
                        <span className="text-xs text-gray-400">—</span>
                      ) : (
                        <div className="space-y-1">
                          {l.shipped_at_ebay ? (
                            <span className="inline-block whitespace-nowrap rounded bg-green-600 px-2 py-0.5 text-xs font-semibold text-white">
                              ✓ Shipped {new Date(l.shipped_at_ebay).toLocaleDateString()}
                            </span>
                          ) : (
                            <Badge tone="gray">Not shipped</Badge>
                          )}
                          {!l.tracking_number && l.shipped_at_ebay && (
                            <div className="whitespace-nowrap text-xs text-gray-400">No tracking number on eBay</div>
                          )}
                          {l.tracking_number && (
                            <div className="whitespace-nowrap text-xs text-gray-700">
                              {l.tracking_carrier ? `${l.tracking_carrier} ` : ""}
                              {trackingUrl(l.tracking_carrier, l.tracking_number) ? (
                                <a
                                  className="font-medium text-blue-700 underline"
                                  href={trackingUrl(l.tracking_carrier, l.tracking_number) as string}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title="Follow this package"
                                >
                                  {l.tracking_number}
                                </a>
                              ) : (
                                <span className="font-medium">{l.tracking_number}</span>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-2 py-2 align-top text-xs">
                      {l.cancelled || l.state === "cancelled" ? <span className="text-gray-400">—</span> : <ShipToCell ship={shipOfLine(l)} />}
                    </td>
                  </tr>
                ))}
                {lines.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-3 py-6 text-center text-gray-500">
                      No eBay orders recorded yet. Turn on order checking for a store under Store API › Stores, or press Check now there.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <Pager total={total} limit={LIMIT} offset={offset} onChange={setOffset} />
        </div>
      )}
    </div>
  );
}
