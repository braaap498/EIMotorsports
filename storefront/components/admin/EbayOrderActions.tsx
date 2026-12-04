"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { Field, Modal, btnCls, btn2Cls, inputCls } from "./ui";

/* The buttons for one eBay order. They live on Inventory > Pick & ship > eBay orders (the Orders page under Sales
   channels only shows the result: shipped in green, plus the tracking link).

     OrderShipControls  - tracking (shown, or "Check eBay" to fetch it), Open eBay label, Mark shipped (turns green).
                          After Open eBay label is clicked, coming back to this tab checks eBay for the tracking number by itself.
     LineStockButtons   - Release for a line whose parts are set aside (picking is done by scanning on the Ship screen, never by a button)

   Tracking and shipping belong to the ORDER (every line of an order shows the same state); picking and
   releasing belong to the LINE. */

export type OrderLike = {
  id: number; // the order LINE id (used by pick / release)
  order_pk: number;
  store: string;
  ebay_order_id: string;
  state: string;
  cancelled: boolean;
  shipped_at_ebay: string | null;
  tracking_number: string | null;
  tracking_carrier: string | null;
  shipping_service: string | null;
  eio?: string | null; // our EIO number for the order
};

export type Patch = Partial<Pick<OrderLike, "shipped_at_ebay" | "tracking_number" | "tracking_carrier">>;

/* ---- Shared by Pick & ship (the list and an open order) and Sales channels > Orders, so the two columns below read the
   same on every page: "Item sold" (item, EI SKU, custom label, store) and "Ship via / Ship to". ---- */

export type ShipTo = {
  service: string | null; // eBay's code, e.g. "USPSPriority"
  name: string | null;
  street1: string | null;
  street2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  country: string | null;
  via_hub: boolean; // Global Shipping Program: the address is eBay's shipping center, not the buyer's
};

/** The ship-to fields of an order line as returned by /ebay-sales/lines and /inventory/ebay-orders/lines. */
export function shipOfLine(l: {
  shipping_service: string | null;
  ship_name: string | null;
  ship_street1: string | null;
  ship_street2: string | null;
  ship_city: string | null;
  ship_state: string | null;
  ship_zip: string | null;
  ship_country: string | null;
  ship_via_hub: boolean | null;
}): ShipTo {
  return {
    service: l.shipping_service,
    name: l.ship_name,
    street1: l.ship_street1,
    street2: l.ship_street2,
    city: l.ship_city,
    state: l.ship_state,
    zip: l.ship_zip,
    country: l.ship_country,
    via_hub: !!l.ship_via_hub,
  };
}

/** eBay's service code ("USPSPriority") as words ("USPS Priority"). */
export function serviceName(code: string | null): string {
  if (!code) return "";
  return code.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/_/g, " ");
}

/** Ship-to address as printable lines: name, street(s), "City, ST 12345", country when not the US. */
export function addressLines(s: ShipTo): string[] {
  const out: string[] = [];
  if (s.name) out.push(s.name);
  if (s.street1) out.push(s.street1);
  if (s.street2) out.push(s.street2);
  const cityLine = [s.city, [s.state, s.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  if (cityLine) out.push(cityLine);
  if (s.country && s.country.toUpperCase() !== "US") out.push(s.country);
  return out;
}

/** The inside of an "Order #" cell: our EIO number above the sales channel's own order number. */
export function OrderNumberCell({ eio, orderRef }: { eio?: string | null; orderRef: string }) {
  return (
    <>
      {eio && <div className="truncate font-mono text-xs font-normal text-gray-500" title={eio}>{eio}</div>}
      <div className="truncate" title={orderRef}>{orderRef}</div>
    </>
  );
}

/** The inside of a "Ship via / Ship to" cell. */
export function ShipToCell({ ship }: { ship: ShipTo }) {
  const lines = addressLines(ship);
  return (
    <>
      <div className="text-sm font-semibold text-gray-900">{serviceName(ship.service) || "Shipping method not available"}</div>
      {ship.via_hub && <div className="font-medium text-amber-700">Via eBay shipping center</div>}
      {lines.length > 0 ? (
        <address className="mt-1 not-italic leading-snug text-gray-700">
          {lines.map((t, i) => (
            <div key={i} className="break-words">{t}</div>
          ))}
        </address>
      ) : (
        <div className="mt-1 text-gray-400">Address not loaded yet</div>
      )}
    </>
  );
}

/** A part's main photo, the same picture the Products and Stock lists show. No photo (or a link that no longer loads) shows an empty frame. */
export function ProductThumb({ src, className = "h-14 w-14" }: { src?: string | null; className?: string }) {
  const [bad, setBad] = useState(false);
  if (!src || bad) return <div className={`${className} shrink-0 rounded border border-gray-200 bg-gray-50`} />;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      className={`${className} shrink-0 rounded border border-gray-200 bg-white object-contain`}
      onError={() => setBad(true)}
    />
  );
}

/** The inside of an "Item sold" cell: the item, then our EI SKU, then the custom label, then the store.
    Pass `thumb` (a photo link, or null for none) to show the part's picture beside the text. */
export function ItemSoldCell({
  title,
  titleText,
  sku,
  label,
  store,
  thumb,
}: {
  title: ReactNode; // the item (may be a link)
  titleText?: string | null; // plain text for the hover tooltip
  sku?: string | null;
  label?: string | null;
  store?: string | null;
  thumb?: string | null;
}) {
  const text = (
    <>
      <div className="truncate" title={titleText ?? undefined}>{title}</div>
      {sku && <div className="truncate text-xs text-gray-600" title={sku}>{sku}</div>}
      {label && <div className="break-all text-xs font-medium text-blue-700">{label}</div>}
      {store && <div className="truncate text-xs text-gray-500" title={store}>{store}</div>}
    </>
  );
  if (thumb === undefined) return text;
  return (
    <div className="flex items-start gap-3">
      <ProductThumb src={thumb} />
      <div className="min-w-0 flex-1">{text}</div>
    </div>
  );
}

/** The staff-accessible routes (inventory.ship), not the admin-only /ebay-sales ones. */
const BASE = "/inventory/ebay-orders";

const CARRIERS = ["USPS", "UPS", "FedEx", "DHL", "Other"] as const;

/** Where eBay's own page for this order lives (the "Print shipping label" button is on it). You must be signed in to
    the matching eBay account. If eBay ever changes the address, this is the one place to fix. */
export const ebayOrderUrl = (orderId: string) => `https://www.ebay.com/sh/ord/details?orderid=${encodeURIComponent(orderId)}`;

function normCarrier(c: string | null | undefined): string {
  const s = (c ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (!s) return "";
  if (s.includes("usps") || s.includes("postal")) return "USPS";
  if (s.includes("ups")) return "UPS";
  if (s.includes("fedex")) return "FedEx";
  if (s.includes("dhl")) return "DHL";
  return "Other";
}

/** Best guess of the carrier: what eBay already recorded, else what the buyer's shipping service says. */
function guessCarrier(o: OrderLike): string {
  return normCarrier(o.tracking_carrier) || normCarrier(o.shipping_service);
}

export function trackingUrl(carrier: string | null | undefined, num: string): string | null {
  const n = encodeURIComponent(num);
  switch (normCarrier(carrier)) {
    case "USPS":
      return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
    case "UPS":
      return `https://www.ups.com/track?tracknum=${n}`;
    case "FedEx":
      return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
    case "DHL":
      return `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}`;
    default:
      return null;
  }
}

export function OrderShipControls({
  o,
  onPatch,
  onError,
  stacked = false,
  startWaiting = false,
}: {
  o: OrderLike;
  onPatch: (p: Patch) => void;
  onError: (msg: string) => void;
  /** Open-order screen: big Open eBay label button with Mark shipped under it, tracking last. The table rows keep the compact layout. */
  stacked?: boolean;
  /** The eBay label page was just opened for this order by the parent (Skip picking): start watching for the tracking number as if Open eBay label had been pressed here. */
  startWaiting?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  // Set when Open eBay label is clicked: coming back to this tab then looks for the tracking number on eBay by itself.
  const [waiting, setWaiting] = useState(startWaiting);
  const [waitNote, setWaitNote] = useState(startWaiting ? "Print the label on eBay, then come back here. The tracking number is picked up automatically." : "");
  const checking = useRef(false);
  const lastBack = useRef(0);
  const shipped = !!o.shipped_at_ebay;

  /** Ask eBay for this order's tracking number and save it. `silent` (the automatic checks) shows no error, and gives
      back whether a number was found. */
  async function checkTracking(silent = false): Promise<boolean> {
    if (checking.current) return false;
    checking.current = true;
    if (!silent) setBusy(true);
    try {
      const r = await api<{ tracking_number: string | null; tracking_carrier: string | null; shipped: boolean; found: boolean }>(
        `${BASE}/orders/${o.order_pk}/refresh-tracking`,
        { method: "POST" }
      );
      onPatch({
        tracking_number: r.tracking_number,
        tracking_carrier: r.tracking_carrier,
        ...(r.shipped && !o.shipped_at_ebay ? { shipped_at_ebay: new Date().toISOString() } : {}),
      });
      if (!r.found && !silent) onError("eBay has no tracking number on this order yet. Print the label on eBay first, or use Mark shipped.");
      return r.found;
    } catch (e) {
      if (!silent) onError(errMsg(e));
      return false;
    } finally {
      checking.current = false;
      if (!silent) setBusy(false);
    }
  }
  // The effect below runs from a browser event, so it calls the newest copy of the function (it reads the current order).
  const checkRef = useRef(checkTracking);
  checkRef.current = checkTracking;

  useEffect(() => {
    if (!waiting) return;
    if (o.tracking_number) {
      setWaiting(false);
      setWaitNote("");
      return;
    }
    let timers: ReturnType<typeof setTimeout>[] = [];
    const attempt = async () => {
      const found = await checkRef.current(true);
      if (found) {
        setWaiting(false);
        setWaitNote("");
      }
      return found;
    };
    const onBack = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastBack.current < 1500) return; // focus and visibilitychange often fire together
      lastBack.current = now;
      timers.forEach(clearTimeout);
      timers = [];
      setWaitNote("Checking eBay for the tracking number…");
      void attempt().then((found) => {
        if (found) return;
        setWaitNote("eBay has no tracking yet. Checking again in a moment…");
        // eBay can take a little while to attach the number after the label is bought.
        [6000, 15000, 30000].forEach((ms) => timers.push(setTimeout(() => void attempt(), ms)));
        timers.push(setTimeout(() => setWaitNote("eBay still has no tracking. Press Show tracking after the label is bought."), 31000));
      });
    };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);
    return () => {
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onBack);
      timers.forEach(clearTimeout);
    };
  }, [waiting, o.tracking_number]);

  if (o.cancelled || o.state === "cancelled") return <span className="text-xs text-gray-400">Cancelled</span>;

  const link = o.tracking_number ? trackingUrl(o.tracking_carrier, o.tracking_number) : null;

  const trackingBlock = (
    <div className="text-xs">
        {o.tracking_number ? (
          <span className="text-gray-700">
            {o.tracking_carrier ? `${o.tracking_carrier} ` : ""}
            {link ? (
              <a className="font-medium text-blue-700 underline" href={link} target="_blank" rel="noopener noreferrer">
                {o.tracking_number}
              </a>
            ) : (
              <span className="font-medium">{o.tracking_number}</span>
            )}
          </span>
        ) : (
          <button type="button" className="text-blue-700 underline disabled:opacity-40" disabled={busy} onClick={() => void checkTracking()}>
            {busy ? "Checking eBay…" : "Show tracking"}
          </button>
        )}
        {waiting && !o.tracking_number && waitNote && <div className="mt-0.5 text-gray-500">{waitNote}</div>}
    </div>
  );

  return (
    <div className={stacked ? "space-y-3" : "space-y-1.5"}>
      {!stacked && trackingBlock}

      {/* label + shipped */}
      <div className={stacked ? "flex flex-col items-start gap-3" : "flex flex-wrap items-center gap-1.5"}>
        {!shipped && (
          <a
            className={stacked ? `${btnCls} !px-6 !py-3 !text-base` : `${btn2Cls} !px-2 !py-1 !text-xs`}
            href={ebayOrderUrl(o.ebay_order_id)}
            target="_blank"
            rel="noopener noreferrer"
            title="Opens this order on eBay, where you buy and print the label"
            onClick={() => {
              // Record who pressed it (the page still opens normally; a failed log never blocks the label).
              setWaiting(true);
              setWaitNote("Print the label on eBay, then come back here. The tracking number is picked up automatically.");
              void api("/inventory/activity/label-opened", {
                method: "POST",
                body: { channel: "eBay", order_ref: o.ebay_order_id },
              }).catch(() => {});
            }}
          >
            Open eBay label
          </a>
        )}
        {shipped ? (
          <button
            type="button"
            className="rounded bg-green-600 px-2 py-1 text-xs font-semibold text-white hover:bg-green-700"
            title={`Shipped ${new Date(o.shipped_at_ebay as string).toLocaleString()}. Click to change the tracking.`}
            onClick={() => setOpen(true)}
          >
            ✓ Shipped {new Date(o.shipped_at_ebay as string).toLocaleDateString()}
          </button>
        ) : (
          <button
            type="button"
            className={stacked ? `${btn2Cls} !px-4 !py-2 !text-sm` : `${btnCls} !px-2 !py-1 !text-xs`}
            onClick={() => {
              setOpen(true);
              if (!o.tracking_number) void checkTracking(true); // the window fills in the number if eBay already has it
            }}
          >
            Mark shipped
          </button>
        )}
      </div>

      {stacked && trackingBlock}

      {open && (
        <ShipModal
          o={o}
          shipped={shipped}
          onClose={() => setOpen(false)}
          onDone={(p) => {
            setOpen(false);
            onPatch(p);
          }}
        />
      )}
    </div>
  );
}

function ShipModal({
  o,
  shipped,
  onClose,
  onDone,
}: {
  o: OrderLike;
  shipped: boolean;
  onClose: () => void;
  onDone: (p: Patch) => void;
}) {
  const [carrier, setCarrier] = useState(guessCarrier(o) || "USPS");
  const [other, setOther] = useState("");
  const [num, setNum] = useState(o.tracking_number ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // The number can arrive while the window is open (the check started when it was opened): fill it in unless typed already.
  useEffect(() => {
    if (!num && o.tracking_number) {
      setNum(o.tracking_number);
      const c = guessCarrier(o);
      if (c) setCarrier(c);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.tracking_number]);

  async function submit() {
    const c = carrier === "Other" ? other.trim() : carrier;
    const t = num.replace(/\s+/g, "");
    if (!c) return setErr("Type the carrier name.");
    if (!t) return setErr("Enter the tracking number.");
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ tracking_number: string; tracking_carrier: string }>(`${BASE}/orders/${o.order_pk}/ship`, {
        method: "POST",
        body: { carrier: c, tracking_number: t },
      });
      onDone({
        tracking_number: r.tracking_number,
        tracking_carrier: r.tracking_carrier,
        shipped_at_ebay: o.shipped_at_ebay ?? new Date().toISOString(),
      });
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  }

  return (
    <Modal title={shipped ? "Change tracking" : "Mark shipped"} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-gray-600">
          Order <strong>{o.ebay_order_id}</strong> ({o.store}).{" "}
          {shipped
            ? "This order is already marked shipped on eBay. Saving adds this tracking number to it."
            : "eBay marks the order shipped and sends the buyer a shipped notice with this tracking number."}
        </p>
        {err && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
        <div className="flex flex-wrap gap-3">
          <Field label="Carrier" className="w-40">
            <select className={inputCls} value={carrier} onChange={(e) => setCarrier(e.target.value)}>
              {CARRIERS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          {carrier === "Other" && (
            <Field label="Carrier name" className="w-44">
              <input className={inputCls} value={other} onChange={(e) => setOther(e.target.value)} placeholder="e.g. OnTrac" />
            </Field>
          )}
          <Field label="Tracking number" className="min-w-[16rem] flex-1">
            <input
              className={inputCls}
              autoFocus
              value={num}
              onChange={(e) => setNum(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
              placeholder="Scan or paste it here"
            />
          </Field>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className={btn2Cls} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="rounded bg-green-600 px-4 py-2 text-sm font-semibold text-white hover:bg-green-700 disabled:opacity-40"
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? "Sending to eBay…" : shipped ? "Save tracking" : "Mark shipped"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Mark picked / Release for a line whose parts are set aside. Either one takes the line off the Inventory list. */
export function LineStockButtons({
  lineId,
  state,
  onDone,
  onError,
}: {
  lineId: number;
  state: string;
  onDone: () => void;
  onError: (msg: string) => void;
}) {
  if (state !== "reserved") return null;

  async function act(what: "release") {
    const q = "Release the hold on these parts? They become available again and the shelf count stays the same. Use this only if the part is still on the shelf.";
    if (!window.confirm(q)) return;
    try {
      await api(`${BASE}/lines/${lineId}/${what}`, { method: "POST" });
      onDone();
    } catch (e) {
      onError(errMsg(e));
    }
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      <button type="button" className={`${btn2Cls} !px-2 !py-1 !text-xs`} onClick={() => void act("release")}>
        Release
      </button>
    </div>
  );
}
