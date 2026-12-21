"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Notice, btn2Cls, btnCls } from "../ui";
import {
  ebayOrderUrl,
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

   Skip picking: an order that is not shipped yet has a small "Skip picking and open the eBay label" button under the scan
   box, so someone in a hurry does not need to go round the website to eBay. It opens the label and moves to step 2 WITHOUT
   committing the parts. They stay set aside, so the shelf count does not change; once the order is marked shipped it sits in
   the list in green as "Shipped · waiting to be picked" until someone scans it out. The skip is written to the order activity log.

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

/** "label" = parts committed, on to the label. "label_skipped" = on to the label with the parts NOT picked (Skip picking). */
export type EbayPhase = "loading" | "pick" | "label" | "label_skipped" | "done" | "gone";

function Steps({ phase }: { phase: EbayPhase }) {
  const at = phase === "pick" ? 0 : phase === "label" || phase === "label_skipped" ? 1 : phase === "done" ? 3 : -1;
  const steps = [
    phase === "label_skipped" ? "1  Picking skipped" : "1  Pick and commit the parts",
    "2  Open the eBay label and print it",
    "3  Mark shipped",
  ];
  return (
    <ol className="flex flex-wrap gap-2 text-sm">
      {steps.map((s, i) => {
        const done = i < at;
        const current = i === at || ((phase === "label" || phase === "label_skipped") && i === 2);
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

/** Fix the pieces per sale of ONE line that is set aside and not picked yet (a 5-pack that came in while the listing still said 1). */
function PiecesFix({ line, onDone, onError }: { line: Line; onDone: () => void; onError: (m: string) => void }) {
  const current = line.pieces_per_sale ?? 1;
  const [val, setVal] = useState(String(current));
  const [busy, setBusy] = useState(false);
  const n = Number(val);
  const ok = Number.isInteger(n) && n >= 1 && n <= 999;
  async function save() {
    if (!ok || n === current) return;
    setBusy(true);
    try {
      await api(`/inventory/ebay-orders/lines/${line.id}/pieces`, { method: "POST", body: { pieces: n } });
      onDone();
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="truncate" title={line.title ?? undefined}>
        {line.sku ?? line.title ?? "Line"} · {line.quantity} sold × {current} = {line.units ?? line.quantity * current}
      </span>
      <span className="flex items-center gap-1.5">
        <input
          type="number"
          min={1}
          max={999}
          className="w-16 rounded border border-gray-300 px-2 py-1 text-sm"
          value={val}
          disabled={busy}
          onChange={(e) => setVal(e.target.value)}
          aria-label="Pieces per sale"
        />
        <button type="button" className={`${btn2Cls} !px-2 !py-1 !text-xs`} disabled={busy || !ok || n === current} onClick={() => void save()}>
          Save
        </button>
      </span>
    </div>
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
  onFinished,
}: {
  active: boolean;
  orderRef: string;
  /** Back to the list (the parent also lets go of the order). */
  onClose: () => void;
  /** Tells the parent where the order is, so Back can warn when the parts are committed but the order is not shipped. */
  onPhase?: (p: EbayPhase) => void;
  /** Called after a commit that leaves nothing to ship (an order eBay already showed as shipped), so the parent can go back to the list. */
  onFinished?: (message: string) => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [scanKey, setScanKey] = useState(0); // bumped after a pieces change so the parts-to-pick list is read again
  const [loaded, setLoaded] = useState(false);
  const [shippedDone, setShippedDone] = useState(false);
  // Skip picking was pressed: go on to the label with the parts still set aside (not committed)
  const [skipped, setSkipped] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const backfilled = useRef(false);
  const phaseRef = useRef(onPhase);
  phaseRef.current = onPhase;
  // set when a commit happens in this session, so a stale link to a finished order still shows the "nothing waiting" notice
  const justCommitted = useRef(false);
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;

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
  const listingIds = Array.from(new Set(lines.filter((l) => !l.cancelled).map((l) => l.ebay_item_id).filter(Boolean)));
  const phase: EbayPhase = !loaded
    ? "loading"
    : shippedDone
      ? "done"
      : toPick.length > 0
        ? skipped && !order?.shipped_at_ebay
          ? "label_skipped"
          : "pick"
        : picked.length > 0
          ? "label"
          : "gone";
  // Only an order that is not shipped yet has a label to open. One eBay already shows as shipped is picked here so the shelf count is right.
  const canSkip = !!order && !order.shipped_at_ebay && !order.cancelled;

  /** Skip picking: write it to the activity log, open the eBay label, and move to step 2. The parts stay set aside. */
  function skipPicking() {
    if (!order) return;
    setMsg(null);
    // window.open has to run inside the click, or the browser blocks it; if it is blocked the big Open eBay label button is right there.
    window.open(ebayOrderUrl(order.ebay_order_id), "_blank", "noopener,noreferrer");
    const body = { channel: "eBay", order_ref: order.ebay_order_id };
    void api("/inventory/activity/pick-skipped", { method: "POST", body }).catch(() => {});
    void api("/inventory/activity/label-opened", { method: "POST", body }).catch(() => {});
    void api("/inventory/pick-progress/clear", { method: "POST", body }).catch(() => {}); // picking is skipped: any saved scans no longer apply
    setSkipped(true);
  }

  useEffect(() => {
    phaseRef.current?.(phase);
  }, [phase]);

  // Committed the parts of an order eBay already showed as shipped: nothing is left to do here, so go back to the list.
  useEffect(() => {
    if (phase === "gone" && justCommitted.current) {
      justCommitted.current = false;
      finishedRef.current?.(`Order ${orderRef} committed.`);
    }
  }, [phase, orderRef]);

  /* tracking / shipped belong to the whole order: update every line of it on screen */
  const patchOrder = (p: Patch) => {
    setLines((ls) => ls.map((l) => ({ ...l, ...p })));
    if (p.shipped_at_ebay) setShippedDone(true);
  };

  if (phase === "loading") return <p className="text-sm text-gray-500">Loading the order…</p>;

  if (phase === "gone") {
    if (justCommitted.current) return null; // closing now; avoids a flash of the notice
    return (
      <div className="space-y-3">
        {msg && <Notice kind="error">{msg}</Notice>}
        <Notice kind="info">
          Nothing is waiting on order <strong>{orderRef}</strong> any more. It was shipped, released or cancelled.
        </Notice>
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
            {listingIds.length > 0 && (
              <div className="mt-0.5 text-xs text-gray-500">
                eBay listing #{" "}
                {listingIds.map((id, i) => (
                  <span key={id}>
                    {i > 0 && ", "}
                    <a href={`https://www.ebay.com/itm/${id}`} target="_blank" rel="noreferrer" className="font-mono text-blue-700 hover:underline">
                      {id}
                    </a>
                  </span>
                ))}
              </div>
            )}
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
          <ScanSession key={scanKey} mode="ship-other" strict active={active} initialReference={orderRef} progressChannel="eBay" shippedAtEbay={!!order?.shipped_at_ebay} onCommitted={() => {
              justCommitted.current = true;
              void load();
            }}
          />

          {toPick.some((l) => l.product_id) && (
            <div className="flex justify-end">
              <details className="max-w-md text-xs text-gray-600">
                <summary className="cursor-pointer select-none text-right underline">Wrong number of pieces for this order?</summary>
                <div className="mt-2 space-y-2 rounded border border-gray-200 bg-gray-50 p-3">
                  <p>
                    For a multi-pack that came in while the listing still said 1. Change it <strong>before you scan</strong>: the list above is
                    read again and scanning starts over. Not available once part of the line is picked, for a drop shipped order, or for a kit.
                  </p>
                  {toPick
                    .filter((l) => l.product_id)
                    .map((l) => (
                      <PiecesFix
                        key={`${l.id}-${l.pieces_per_sale ?? 1}`}
                        line={l}
                        onDone={() => {
                          setScanKey((k) => k + 1);
                          void load();
                        }}
                        onError={setMsg}
                      />
                    ))}
                </div>
              </details>
            </div>
          )}

          {canSkip && (
            <div className="flex flex-wrap items-center gap-3 rounded border border-gray-200 bg-gray-50 px-3 py-2">
              <button type="button" className={`${btn2Cls} !px-3 !py-1.5 !text-sm`} onClick={skipPicking}>
                Skip picking and open the eBay label
              </button>
              <span className="text-xs text-gray-600">
                In a hurry? Opens the label now. The parts are <strong>not</strong> taken off the shelf count; the order stays in the list, in green,
                until someone picks it.
              </span>
            </div>
          )}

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

      {(phase === "label" || phase === "label_skipped") && order && (
        <>
          {phase === "label" ? (
            <Notice kind="success">
              <strong>Parts committed.</strong> Next, open the eBay label and print it. When you come back here the tracking number is picked up
              by itself. If it is not, press Mark shipped and enter it.
            </Notice>
          ) : (
            <Notice kind="info">
              <strong>Picking skipped.</strong> The eBay label page was opened in a new tab. Print the label there, then come back here: the
              tracking number is picked up by itself. If it is not, press Mark shipped and enter it. The parts have <strong>not</strong> been
              taken off the shelf count.{" "}
              <button type="button" className="underline" onClick={() => setSkipped(false)}>
                Pick the parts now instead
              </button>
            </Notice>
          )}
          <ItemsList lines={phase === "label" ? picked : toPick} />
          <OrderShipControls o={order} stacked startWaiting={phase === "label_skipped"} onPatch={patchOrder} onError={setMsg} />
          <p className="text-xs text-gray-500">
            You can leave and come back. Until it is shipped the order stays in the Pick &amp; ship list as{" "}
            {phase === "label" ? (
              <Badge tone="blue">Picked · needs tracking</Badge>
            ) : (
              <Badge tone="amber">To pick</Badge>
            )}
            {phase === "label_skipped" && (
              <>
                {" "}
                and, once shipped, as <Badge tone="green">Shipped · waiting to be picked</Badge> until the parts are scanned out.
              </>
            )}
          </p>
        </>
      )}

      {phase === "done" && (
        <div className="space-y-3">
          <div className="rounded border-2 border-green-600 bg-green-50 px-4 py-3 text-green-900">
            <div className="text-base font-semibold">
              {toPick.length > 0 ? "✓ Shipped. The parts still need to be picked." : "✓ Shipped. This order is finished."}
            </div>
            {order?.tracking_number && (
              <div className="mt-1 text-sm">
                {order.tracking_carrier ? `${order.tracking_carrier} ` : ""}
                {order.tracking_number}
              </div>
            )}
          </div>
          {toPick.length > 0 && (
            <Notice kind="info">
              Picking was skipped, so the parts are still counted on the shelf. This order stays in the Pick &amp; ship list in green (
              <strong>Shipped · waiting to be picked</strong>) until someone scans the parts out.
            </Notice>
          )}
          <ItemsList lines={picked.length ? picked : lines} />
          <button type="button" className={btnCls} onClick={onClose}>
            Done: back to all orders
          </button>
        </div>
      )}
    </div>
  );
}
