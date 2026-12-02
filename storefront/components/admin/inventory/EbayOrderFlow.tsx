"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Notice, btnCls } from "../ui";
import {
  LineStockButtons,
  OrderNumberCell,
  OrderShipControls,
  ProductThumb,
  ShipToCell,
  shipOfLine,
  type OrderLike,
  type Patch,
} from "../EbayOrderActions";
import ScanSession from "./ScanSession";

/* Inventory > Pick & ship > an open eBay order. One step at a time, so an order cannot be left half done by accident:

     1. Pick the parts: scan each one (or enter it by hand), see it checked off with its picture, then Commit.
        The eBay label button is NOT shown until the parts are committed.
     2. Open the eBay label and print it. Coming back to this tab picks up the tracking number by itself, and if eBay
        already shows the order as shipped it is finished without another click.
     3. Mark shipped (under the label button), with the tracking number, if it was not finished automatically.

   Release (parts are still on the shelf and this sale should not hold stock) is not a normal way to finish an order, so it
   sits tucked away on the right, only while the parts have not been committed. After the commit the parts have left the
   shelf count, so the order stays in the Pick & ship list as "Picked · needs tracking" until it is shipped. */

type Line = OrderLike & {
  ebay_item_id: string;
  custom_label: string | null;
  title: string | null;
  quantity: number;
  pieces_per_sale?: number;
  units?: number;
  sku: string | null;
  product_id: number | null;
  thumb: string | null;
  ship_name: string | null;
  ship_street1: string | null;
  ship_street2: string | null;
  ship_city: string | null;
  ship_state: string | null;
  ship_zip: string | null;
  ship_country: string | null;
  ship_via_hub: boolean | null;
};

export type EbayPhase = "loading" | "pick" | "label" | "done" | "gone";

function Steps({ phase }: { phase: EbayPhase }) {
  const at = phase === "pick" ? 0 : phase === "label" ? 1 : phase === "done" ? 3 : -1;
  const steps = ["1  Pick and commit the parts", "2  Open the eBay label and print it", "3  Mark shipped"];
  return (
    <ol className="flex flex-wrap gap-2 text-sm">
      {steps.map((s, i) => {
        const done = i < at;
        const current = i === at || (phase === "label" && i === 2);
        return (
          <li
            key={s}
            className={`rounded border px-3 py-1.5 ${
              done
                ? "border-green-300 bg-green-50 text-green-800"
                : current
                  ? "border-gray-900 bg-white font-semibold text-gray-900"
                  : "border-gray-200 bg-gray-50 text-gray-400"
            }`}
          >
            {done ? "✓ " : ""}
            {s}
          </li>
        );
      })}
    </ol>
  );
}

function ItemsList({ lines }: { lines: Line[] }) {
  return (
    <div className="divide-y divide-gray-100 rounded border border-gray-200 bg-white">
      {lines.map((l) => (
        <div key={l.id} className="flex items-center gap-3 p-3">
          <ProductThumb src={l.thumb} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium" title={l.title ?? undefined}>
              {l.title ?? "(no title)"}
            </div>
            {l.sku && <div className="truncate text-xs text-gray-600">{l.sku}</div>}
            {l.custom_label && <div className="break-all text-xs font-medium text-blue-700">{l.custom_label}</div>}
          </div>
          <div className="whitespace-nowrap text-sm font-semibold">× {l.units ?? l.quantity}</div>
        </div>
      ))}
    </div>
  );
}

export default function EbayOrderFlow({
  active,
  orderRef,
  onClose,
  onPhase,
}: {
  active: boolean;
  orderRef: string;
  /** Back to the list (the parent also lets go of the order). */
  onClose: () => void;
  /** Tells the parent where the order is, so Back can warn when the parts are committed but the order is not shipped. */
  onPhase?: (p: EbayPhase) => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [shippedDone, setShippedDone] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const backfilled = useRef(false);
  const phaseRef = useRef(onPhase);
  phaseRef.current = onPhase;

  const load = useCallback(async () => {
    try {
      const p = new URLSearchParams({ q: orderRef, limit: "200", awaiting_ship: "true" });
      const r = await api<{ items: Line[] }>(`/inventory/ebay-orders/lines?${p.toString()}`);
      // the search matches pieces of a number; keep only this order
      let mine = r.items.filter((l) => l.ebay_order_id.toLowerCase() === orderRef.toLowerCase());
      setLines(mine);
      /* Orders saved before the address was kept: ask eBay for it once, then show it. A failure here is not shown. */
      if (!backfilled.current && mine.some((x) => !x.ship_street1 && !x.cancelled)) {
        backfilled.current = true;
        try {
          const b = await api<{ updated: number }>("/inventory/ebay-orders/backfill-address", { method: "POST" });
          if (b.updated > 0) {
            const r2 = await api<{ items: Line[] }>(`/inventory/ebay-orders/lines?${p.toString()}`);
            mine = r2.items.filter((l) => l.ebay_order_id.toLowerCase() === orderRef.toLowerCase());
            setLines(mine);
          }
        } catch {
          /* the address stays blank; Show tracking on the order also fills it in */
        }
      }
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setLoaded(true);
    }
  }, [orderRef]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const toPick = lines.filter((l) => l.state === "reserved" && !l.cancelled);
  const picked = lines.filter((l) => l.state === "picked" && !l.cancelled);
  // items on the order that are not linked to a product: they cannot be scanned, so they would silently block the order
  const unlinked = toPick.filter((l) => !l.product_id);
  const order = lines[0];
  const phase: EbayPhase = !loaded ? "loading" : shippedDone ? "done" : toPick.length > 0 ? "pick" : picked.length > 0 ? "label" : "gone";

  useEffect(() => {
    phaseRef.current?.(phase);
  }, [phase]);

  /* tracking / shipped belong to the whole order: update every line of it on screen */
  const patchOrder = (p: Patch) => {
    setLines((ls) => ls.map((l) => ({ ...l, ...p })));
    if (p.shipped_at_ebay) setShippedDone(true);
  };

  if (phase === "loading") return <p className="text-sm text-gray-500">Loading the order…</p>;

  if (phase === "gone") {
    return (
      <div className="space-y-3">
        {msg && <Notice kind="error">{msg}</Notice>}
        <Notice kind="info">
          Nothing is waiting on order <strong>{orderRef}</strong> any more. It was shipped, released or cancelled.
        </Notice>
        <button type="button" className={btnCls} onClick={onClose}>
          Back to all orders
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Steps phase={phase} />
      {msg && <Notice kind="error">{msg}</Notice>}

      {order && (
        <div className="grid gap-3 rounded border border-gray-200 bg-white p-3 md:grid-cols-[14rem_1fr]">
          <div>
            <div className="text-xs uppercase text-gray-500">Order #</div>
            <div className="font-medium">
              <OrderNumberCell eio={order.eio} orderRef={order.ebay_order_id} />
            </div>
            <div className="mt-1 text-xs text-gray-500">{order.store}</div>
          </div>
          <div className="text-xs">
            <div className="mb-1 uppercase text-gray-500">Ship via / Ship to</div>
            <ShipToCell ship={shipOfLine(order)} />
          </div>
        </div>
      )}

      {phase === "pick" && (
        <>
          {order?.shipped_at_ebay && (
            <Notice kind="info">
              eBay already shows this order as shipped. Scan and commit the parts anyway so the shelf count is right.
            </Notice>
          )}
          {unlinked.length > 0 && (
            <Notice kind="error">
              <strong>
                {unlinked.length === 1 ? "This item is not linked to a product" : `${unlinked.length} items are not linked to a product`}, so{" "}
                {unlinked.length === 1 ? "it cannot" : "they cannot"} be scanned and this order cannot be finished here:
              </strong>
              <ul className="mt-1 list-disc pl-5">
                {unlinked.map((l) => (
                  <li key={l.id}>
                    {l.title ?? "(no title)"} × {l.units ?? l.quantity}
                    {l.custom_label ? ` (${l.custom_label})` : ""}
                  </li>
                ))}
              </ul>
              <div className="mt-1">
                Link {unlinked.length === 1 ? "it" : "them"} to a product, then reopen this order. If {unlinked.length === 1 ? "it does" : "they do"} not come
                off our shelf, use Release below for {unlinked.length === 1 ? "that item" : "those items"}.
              </div>
            </Notice>
          )}
          <ScanSession mode="ship-other" strict active={active} initialReference={orderRef} onCommitted={() => void load()} />

          {/* Release is not a normal way to finish an order: small, on the right, behind a click. */}
          <div className="flex justify-end">
            <details key={unlinked.length ? "open" : "closed"} open={unlinked.length > 0} className="max-w-md text-xs text-gray-600">
              <summary className="cursor-pointer select-none text-right underline">Cannot pick this order?</summary>
              <div className="mt-2 space-y-2 rounded border border-gray-200 bg-gray-50 p-3">
                <p>
                  Release is not a normal way to finish an order. It stops holding these parts <strong>without</strong> taking them off the shelf
                  count. Use it only when the parts are still on the shelf and this sale should not hold stock.
                </p>
                {toPick.map((l) => (
                  <div key={l.id} className="flex items-center justify-between gap-3">
                    <span className="truncate" title={l.title ?? undefined}>
                      {l.sku ?? l.title ?? "Line"} × {l.units ?? l.quantity}
                    </span>
                    <LineStockButtons lineId={l.id} state={l.state} onDone={() => void load()} onError={setMsg} />
                  </div>
                ))}
              </div>
            </details>
          </div>
        </>
      )}

      {phase === "label" && order && (
        <>
          <Notice kind="success">
            <strong>Parts committed.</strong> Next, open the eBay label and print it. When you come back here the tracking number is picked up
            by itself. If it is not, press Mark shipped and enter it.
          </Notice>
          <ItemsList lines={picked} />
          <OrderShipControls o={order} stacked onPatch={patchOrder} onError={setMsg} />
          <p className="text-xs text-gray-500">
            You can leave and come back. Until it is shipped the order stays in the Pick &amp; ship list as <Badge tone="blue">Picked · needs tracking</Badge>
          </p>
        </>
      )}

      {phase === "done" && (
        <div className="space-y-3">
          <div className="rounded border-2 border-green-600 bg-green-50 px-4 py-3 text-green-900">
            <div className="text-base font-semibold">✓ Shipped. This order is finished.</div>
            {order?.tracking_number && (
              <div className="mt-1 text-sm">
                {order.tracking_carrier ? `${order.tracking_carrier} ` : ""}
                {order.tracking_number}
              </div>
            )}
          </div>
          <ItemsList lines={picked.length ? picked : lines} />
          <button type="button" className={btnCls} onClick={onClose}>
            Done: back to all orders
          </button>
        </div>
      )}
    </div>
  );
}
