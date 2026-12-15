"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, apiBeacon, errMsg } from "../../../lib/adminApi";
import { Badge, Notice, Pager, btn2Cls, inputCls } from "../ui";
import ClearableInput from "../ClearableInput";
import { useAccess } from "../AdminAccess";
import ScanBox from "./ScanBox";
import ScanSession from "./ScanSession";
import WebOrderShip from "./WebOrderShip";
import EbayOrderFlow, { type EbayPhase } from "./EbayOrderFlow";
import AmazonOrdersToShip from "./AmazonOrdersToShip";
import AmazonAddressForm, { needsAddress } from "../AmazonAddressForm";
import { ItemSoldCell, OrderNumberCell, ShipToCell, type ShipTo } from "../EbayOrderActions";
import { beep } from "./shared";

/* Inventory > Pick & ship: ONE list of every order waiting to be picked or shipped, from every sales channel,
   oldest first, so no channel gets priority and the team works the list from the top.
   - Filter by sales channel, or search by order #, customer, item, label, title or tracking number.
   - Open an order by clicking it or by scanning its order number. That marks it "being picked by <you>" for
     everyone else (kept alive while it is open, dropped when you go back, or after 10 minutes of silence).
   - Website orders open the website pick screen; eBay orders open a step-by-step flow (pick and commit, then the label, then
     Mark shipped; Skip picking goes straight to the label; see EbayOrderFlow); Amazon orders open the scan-out screen plus the label / tracking controls. Orders that need a human look (short pick, oversold) are marked in red but stay in date order.
   - URGENT orders (too big for our shelf and a big share of the distributor's stock, or nothing can fill them) are pinned
     above the list in red until a person approves a drop ship or chooses our own stock. Recording the choice does not
     place the distributor order. */

type Row = {
  channel: string;
  order_ref: string;
  eio: string | null; // our EIO number for the order
  placed_at: string | null;
  units: number;
  summary: string | null;
  sub: string | null;
  ei_sku: string | null; // eBay orders only: our EI- SKU(s) of the items, comma separated
  custom_label: string | null; // eBay orders only: the custom label(s) of the items, comma separated
  status: "pick" | "ship" | "shipped" | "dropship";
  drop_ship: { job_id?: number; stage: string; label: string; po_number: number | null; problem: string | null } | null; // where its drop ship order is
  attention: string[];
  claimed_by: string | null; // the person's name
  claimed_by_email: string | null; // shown under the name
  /** scans saved on this order: how far it got, who made them, and whether nobody has it open right now (paused) */
  pick_progress: { done: number; total: number; by: string | null; by_email: string | null; paused: boolean; mine: boolean; at: string } | null;
  fulfillment: { kind: "dropship" | "warehouse" | "undecided"; source: string; po_number: number | null; po_pending: boolean };
  urgent: boolean; // waiting for a person to decide: drop ship or our own stock
  urgent_reasons: string[];
  decision: { decision: "dropship" | "stock"; by: string; at: string } | null;
  ship: ShipTo | null; // eBay orders only: the shipping method the buyer paid for and where it goes
  thumb: string | null; // main photo of the order's first part
};
type Resp = { total: number; channels: string[]; items: Row[] };

const LIMIT = 50;
const STATUS: Record<Row["status"], { label: string; tone: "amber" | "blue" | "green" }> = {
  pick: { label: "To pick", tone: "amber" },
  ship: { label: "Picked · needs tracking", tone: "blue" },
  shipped: { label: "Shipped · waiting to be picked", tone: "green" },
  dropship: { label: "Drop ship", tone: "blue" },
};

export default function OrderQueue({ active }: { active: boolean }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [channels, setChannels] = useState<string[]>(["Website", "eBay", "Amazon"]);
  const [offset, setOffset] = useState(0);
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [channel, setChannel] = useState("");
  const [show, setShow] = useState<"" | "pick" | "ship" | "shipped">(""); // "" = every order in the list (the default); the filter is next to the sales channel one
  const [msg, setMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Row | null>(null);
  const [takenBy, setTakenBy] = useState<string | null>(null); // someone took the open order over
  const [me, setMe] = useState<string | null>(null); // my name as the others see it on the list
  const [reloadKey, setReloadKey] = useState(0);
  // set after a pick is committed on an eBay / Amazon order: the order is NOT finished until its tracking is entered and it is marked shipped
  const [needsShip, setNeedsShip] = useState(false);
  // where the open eBay order is (pick / label / done), so Back can warn when the parts are committed but it is not shipped
  const [ebayPhase, setEbayPhase] = useState<EbayPhase | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const { isAdmin } = useAccess();
  // eBay order numbers ticked for a bulk Mark picked / Release. Admins only; website orders are picked by scanning, so they have no tick box.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const addrState = useRef<"idle" | "busy" | "done">("idle");
  const openRef = useRef<Row | null>(null);
  openRef.current = open;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams({ offset: String(offset), limit: String(LIMIT) });
      if (q) p.set("q", q);
      if (channel) p.set("channel", channel);
      if (show) p.set("status", show);
      const r = await api<Resp>(`/inventory/queue?${p.toString()}`);
      setRows(r.items);
      setTotal(r.total);
      // keep only ticks for orders still in the list, so a bulk action never touches an order you cannot see
      const here = new Set(r.items.filter((i) => i.channel === "eBay").map((i) => i.order_ref));
      setSelected((prev) => (prev.size === 0 ? prev : new Set([...prev].filter((id) => here.has(id)))));
      if (r.channels?.length) setChannels(r.channels);
      // eBay orders saved before the address was kept: ask eBay for it (40 at a time), then re-read the list. Runs in the
      // background; stops when eBay has nothing more to fill in, so the 15 second refresh never loops on it.
      if (addrState.current === "idle" && r.items.some((i) => i.ship && !i.ship.street1)) {
        addrState.current = "busy";
        void (async () => {
          try {
            const b = await api<{ updated: number }>("/inventory/ebay-orders/backfill-address", { method: "POST" });
            addrState.current = b.updated > 0 ? "idle" : "done";
            if (b.updated > 0) {
              const r2 = await api<Resp>(`/inventory/queue?${p.toString()}`);
              setRows(r2.items);
            }
          } catch {
            addrState.current = "done"; // the address stays blank; Refresh tracking on the order also fills it in
          }
        })();
      }
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [offset, q, channel, show]);

  // The newest copy of load, for code that runs after a request finishes (it must not read an old list setup)
  const loadRef = useRef(load);
  loadRef.current = load;

  // Read the list when the tab is shown, and keep it fresh while nobody is working inside an order.
  useEffect(() => {
    if (!active || open) return;
    void load();
    const t = setInterval(() => void load(), 15000);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [active, open, load]);

  // Coming back to this tab (from Stock, Barcodes...) starts on All orders again, from the first page.
  useEffect(() => {
    if (!active) return;
    setShow("");
    setOffset(0);
  }, [active]);

  // Wait for a pause in typing before searching.
  useEffect(() => {
    if (qInput.trim() === q) return;
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(t);
  }, [qInput, q]);

  // Whether this screen has let go of the open order (the tab was left, the page hidden or closing). Nothing is sent as "still working" then.
  const releasedRef = useRef(false);

  // The name on an order means "someone is working inside it right now". Only an open order on a SHOWN tab and a VISIBLE page counts:
  //  - the other inventory tabs are hidden, not closed, so leaving this tab with an order open lets go of it, and coming back takes it again;
  //  - a page that is hidden for 30 seconds (phone locked, another app) lets go, and takes it again when shown;
  //  - closing or reloading the page lets go at once (a closed browser that cannot is cleared by the 10 minute timeout).
  useEffect(() => {
    if (!open) {
      releasedRef.current = false;
      return;
    }
    const body = { channel: open.channel, order_ref: open.order_ref };
    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
    const letGo = (closing: boolean) => {
      if (releasedRef.current) return;
      releasedRef.current = true;
      if (closing) apiBeacon("/inventory/claims/release", body);
      else void api("/inventory/claims/release", { method: "POST", body }).catch(() => new Promise((res) => setTimeout(res, 1500)).then(() => api("/inventory/claims/release", { method: "POST", body }))).catch(() => {});
    };
    const takeBack = () => {
      if (!releasedRef.current) return;
      api("/inventory/claims", { method: "POST", body: { ...body, take_over: false } })
        .then(() => { releasedRef.current = false; setTakenBy(null); })
        .catch((e) => {
          if (e instanceof ApiError && e.status === 409) { releasedRef.current = false; setTakenBy("Someone else"); }
        });
    };
    if (!active) {
      letGo(false);
      return;
    }
    takeBack();
    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        hiddenTimer = setTimeout(() => letGo(false), 30000);
      } else {
        if (hiddenTimer) clearTimeout(hiddenTimer);
        hiddenTimer = null;
        takeBack();
      }
    };
    const onHide = () => letGo(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pagehide", onHide);
    // every minute, tell the server the order is still being worked on
    const t = setInterval(() => {
      if (releasedRef.current || document.visibilityState === "hidden") return;
      api<{ held: boolean; by: string | null }>("/inventory/claims/heartbeat", { method: "POST", body })
        .then((r) => setTakenBy(r.held ? null : r.by ?? "Someone else"))
        .catch(() => {});
    }, 60000);
    return () => {
      clearInterval(t);
      if (hiddenTimer) clearTimeout(hiddenTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pagehide", onHide);
    };
  }, [open, active]);

  // Leaving the page with an order open: let go of it (the 10 minute timeout covers a closed browser).
  useEffect(
    () => () => {
      const o = openRef.current;
      if (o) apiBeacon("/inventory/claims/release", { channel: o.channel, order_ref: o.order_ref });
    },
    []
  );

  async function decide(r: Row, decision: "dropship" | "stock") {
    const what =
      decision === "dropship"
        ? "APPROVE A DROP SHIP for"
        : "SHIP FROM OUR OWN STOCK instead for";
    if (!window.confirm(`${what} ${r.channel} order ${r.order_ref}?\n\n${r.urgent_reasons.join("\n")}\n\n${r.drop_ship?.stage === "review_shipping" && decision === "dropship" ? "This makes the drop ship PO and quote, then stops so you can set the shipping and place the order on the Drop ship page." : "This records your decision. It does not place the distributor order."}`)) return;
    setMsg(null);
    setDeciding(`${r.channel}:${r.order_ref}`);
    try {
      await api("/inventory/fulfillment/decision", { method: "POST", body: { channel: r.channel, order_ref: r.order_ref, decision } });
      await load();
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setDeciding(null);
    }
  }

  const canSelect = (r: Row) => isAdmin && r.channel === "eBay" && r.status !== "dropship"; // nothing to pick or release on a drop ship
  const selectable = rows.filter(canSelect);
  const allTicked = selectable.length > 0 && selectable.every((r) => selected.has(r.order_ref));
  const someTicked = selectable.some((r) => selected.has(r.order_ref));

  function toggleOne(ref: string) {
    setOkMsg(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  }

  function toggleAll() {
    setOkMsg(null);
    setSelected(allTicked ? new Set() : new Set(selectable.map((r) => r.order_ref)));
  }

  async function bulk(action: "pick" | "release") {
    const ids = [...selected];
    if (ids.length === 0) return;
    const n = `${ids.length} selected eBay order${ids.length === 1 ? "" : "s"}`;
    const q =
      action === "pick"
        ? `Mark ALL parts of ${n} as picked? This removes them from the shelf count now. Use this only if the parts have already left and were never scanned out.`
        : `Release the hold on ALL parts of ${n}? They become available again and the shelf count stays the same. Use this only if the parts are still on the shelf.`;
    if (!window.confirm(q)) return;
    setMsg(null);
    setOkMsg(null);
    setBulkBusy(true);
    try {
      const r = await api<{ lines: number; orders: number; failed: { order_id: string; detail: string }[] }>("/inventory/ebay-orders/lines/bulk", {
        method: "POST",
        body: { order_ids: ids, action },
      });
      if (r.lines > 0) setOkMsg(`${action === "pick" ? "Marked picked" : "Released"}: ${r.lines} line${r.lines === 1 ? "" : "s"} on ${r.orders} order${r.orders === 1 ? "" : "s"}.`);
      if (r.failed.length) setMsg(`Could not do ${r.failed.length} line${r.failed.length === 1 ? "" : "s"}: ${r.failed.map((f) => `${f.order_id} (${f.detail})`).join("; ")}`);
      else if (r.lines === 0) setMsg("Nothing to do: those orders have no parts set aside any more.");
      setSelected(new Set());
      await load();
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setBulkBusy(false);
    }
  }

  async function openRow(r: Row, takeOver = false) {
    setMsg(null);
    if (r.status === "dropship") {
      setMsg(`${r.channel} order ${r.order_ref} is being drop shipped, so there is nothing to pick. Follow it on the Drop ship page, Activity tab. It leaves this list once ${r.channel} is told it shipped.`);
      return;
    }
    if (r.urgent && !takeOver && !window.confirm(`This order is URGENT and still waiting for a decision (drop ship or our own stock).\n\nOpen it anyway?`)) return;
    // Somebody already picked part of this order: their parts are on their cart, so only an admin takes it over, and carries on from their scans.
    const pp = r.pick_progress;
    if (pp && !pp.mine && !takeOver) {
      const who = pp.by ?? "Someone";
      if (!isAdmin) {
        setMsg(`${who} has already picked ${pp.done} of ${pp.total} on order ${r.order_ref}. Ask an admin to take it over.`);
        return;
      }
      if (!window.confirm(`${who} has already picked ${pp.done} of ${pp.total} on this order${pp.paused ? " and paused it" : " and has it open now"}.\n\nTake it over and finish it? Their scans are kept, so you carry on from ${pp.done} of ${pp.total}.`)) return;
      takeOver = true;
    }
    try {
      const c = await api<{ ok: boolean; by?: string }>("/inventory/claims", {
        method: "POST",
        body: { channel: r.channel, order_ref: r.order_ref, take_over: takeOver },
      });
      setMe(c.by ?? null);
      setTakenBy(null);
      setReloadKey(0);
      setOpen(r);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && !takeOver && !isAdmin && errMsg(e).includes("already picked")) {
        setMsg(errMsg(e)); // the list was out of date: the order has saved scans now
        void load();
      } else if (e instanceof ApiError && e.status === 409 && !takeOver) {
        if (window.confirm(`${errMsg(e)} Open it anyway and take it over?`)) await openRow(r, true);
        else void load();
      } else {
        setMsg(errMsg(e));
      }
    }
  }

  const closeOrder = useCallback(() => {
    const o = openRef.current;
    if (!o) return;
    openRef.current = null;
    setOpen(null);
    setNeedsShip(false);
    setEbayPhase(null);
    setTakenBy(null);
    /* Let go of the order, and only THEN re-read the list: reading it at the same moment can bring back the old "being picked by"
       name. A failed release is tried once more, because a name left behind stays on the list for 10 minutes. */
    const release = () => api("/inventory/claims/release", { method: "POST", body: { channel: o.channel, order_ref: o.order_ref } });
    void release()
      .catch(() => new Promise((res) => setTimeout(res, 1500)).then(release))
      .catch(() => {})
      .finally(() => {
        setRows((prev) => prev.map((r) => (r.channel === o.channel && r.order_ref === o.order_ref ? { ...r, claimed_by: null, claimed_by_email: null } : r)));
        void loadRef.current();
      });
    setTimeout(() => scanRef.current?.focus(), 0);
  }, []);

  function leaveOrder() {
    if (
      open?.channel === "eBay" &&
      ebayPhase === "label" &&
      !window.confirm(
        "The parts are committed, but this order is not shipped yet.\n\nIt will stay in the list as “Picked · needs tracking” so you can finish it later. Leave it now?"
      )
    )
      return;
    if (
      open?.channel === "eBay" &&
      ebayPhase === "label_skipped" &&
      !window.confirm(
        "Picking was skipped, so the parts are still counted on the shelf, and this order is not shipped yet.\n\nIt will stay in the list as “To pick” so you can finish it later. Leave it now?"
      )
    )
      return;
    closeOrder();
  }

  /** A scanned (or typed) order number opens that order; anything else just filters the list. */
  async function scanOrder(code: string) {
    setMsg(null);
    try {
      const p = new URLSearchParams({ q: code, limit: "10" });
      const r = await api<Resp>(`/inventory/queue?${p.toString()}`);
      const exact = r.items.filter((i) => i.order_ref.toLowerCase() === code.toLowerCase());
      const hit = exact.length === 1 ? exact[0] : r.items.length === 1 ? r.items[0] : null;
      if (hit) {
        beep(true);
        await openRow(hit);
        return;
      }
      beep(false);
      setQInput(code);
      setMsg(
        r.items.length === 0
          ? `No order waiting for “${code}”.`
          : `More than one order matches “${code}”. Pick the right one from the list.`
      );
    } catch (e) {
      beep(false);
      setMsg(errMsg(e));
    }
  }

  if (open) {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={btn2Cls} onClick={leaveOrder}>
            ← Back to all orders
          </button>
          <span className="flex items-center gap-2 text-sm text-gray-700">
            <Badge tone={open.channel === "Website" ? "blue" : open.channel === "Amazon" ? "green" : "amber"}>{open.channel}</Badge>
            order <strong>{open.order_ref}</strong>
          </span>
          {!takenBy && <Badge tone="amber">Being picked by you{me ? ` (${me})` : ""}</Badge>}
        </div>
        {takenBy && (
          <Notice kind="error">
            {takenBy} has taken this order over. Check with them before you commit anything, so you don’t both pick it.
          </Notice>
        )}
        {needsShip && open.channel === "Amazon" && (
          <Notice kind="info">
            <strong>Pick committed. This order is not finished.</strong> Enter the tracking number and press <strong>Mark shipped</strong> in the table
            below. It stays in the queue until you do. To abandon it instead, press Back to all orders.
          </Notice>
        )}
        {open.channel === "Website" ? (
          <WebOrderShip active={active} embedded openNumber={open.order_ref} onClosed={closeOrder} />
        ) : open.channel === "eBay" ? (
          <EbayOrderFlow
            key={open.order_ref}
            active={active}
            orderRef={open.order_ref}
            onClose={closeOrder}
            onPhase={setEbayPhase}
            onFinished={(m) => {
              setOkMsg(m);
              closeOrder();
            }}
          />
        ) : (
          <div className="space-y-6">
            <ScanSession
              mode="ship-other"
              active={active}
              initialReference={open.order_ref}
              progressChannel={open.channel === "Amazon" ? "Amazon" : undefined}
              onCommitted={() => {
                setReloadKey((k) => k + 1);
                setNeedsShip(true);
              }}
            />
            <AmazonOrdersToShip active={active} embedded initialQ={open.order_ref} reloadKey={reloadKey} onEmpty={closeOrder} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-500">
        Every order waiting to be picked or shipped, from all sales channels, oldest first. The filter narrows the list to orders already shipped on the channel but not picked, orders not shipped and not picked, or orders picked but not shipped. Click an order, or scan its
        order number, to work on it. <strong>Being picked by</strong> shows who already has an order open. If they scanned some parts and left, it stays held in their name with how many parts are picked (paused), for 12 hours after their last scan; only an admin can take it over and finish it. <strong>Fulfillment source</strong> shows
        whether the parts come from one of our warehouses or from a drop ship.
      </p>
      {msg && <Notice kind="error">{msg}</Notice>}
      {okMsg && <Notice kind="success">{okMsg}</Notice>}

      <div className="rounded border border-gray-200 bg-white p-3">
        <ScanBox ref={scanRef} onScan={(c) => void scanOrder(c)} placeholder="Scan or type an order number to open it…" />
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <ClearableInput
          className="min-w-[16rem] flex-1 rounded border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900"
          placeholder="Search title, order number, item number, custom label or SKU"
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
          onClear={() => {
            setQInput("");
            setQ("");
            setOffset(0);
          }}
        />
        <select
          className={`${inputCls} !w-48 shrink-0`}
          value={channel}
          onChange={(e) => {
            setChannel(e.target.value.toLowerCase());
            setOffset(0);
          }}
          aria-label="Sales channel"
        >
          <option value="">All sales channels</option>
          {channels.map((c) => (
            <option key={c} value={c.toLowerCase()}>
              {c}
            </option>
          ))}
        </select>
        <select
          className={`${inputCls} !w-52 shrink-0`}
          value={show}
          onChange={(e) => {
            setShow(e.target.value as "" | "pick" | "ship" | "shipped");
            setOffset(0);
          }}
          aria-label="Shipped status"
        >
          <option value="">All orders</option>
          <option value="shipped">Shipped (unpicked)</option>
          <option value="pick">Unshipped (unpicked)</option>
          <option value="ship">Unshipped (picked)</option>
        </select>
        <button type="button" className={`${btn2Cls} !w-28 shrink-0 text-center`} disabled={loading} onClick={() => { setMsg(null); void load(); }}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {rows.some((r) => r.urgent) && (
        <div className="rounded border-2 border-red-600 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800">
          {rows.filter((r) => r.urgent).length} order{rows.filter((r) => r.urgent).length === 1 ? "" : "s"} waiting for a human decision. Approve a
          drop ship or choose our own stock; they stay pinned at the top until you do.
        </div>
      )}

      <Pager total={total} limit={LIMIT} offset={offset} onChange={setOffset} />

      {isAdmin && selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded border border-gray-300 bg-gray-50 px-3 py-2 text-sm">
          <span className="font-medium">{selected.size} eBay order{selected.size === 1 ? "" : "s"} selected</span>
          <button type="button" className={btn2Cls} disabled={bulkBusy} onClick={() => void bulk("pick")}>
            {bulkBusy ? "Working…" : "Mark picked"}
          </button>
          <button type="button" className={btn2Cls} disabled={bulkBusy} onClick={() => void bulk("release")}>
            Release
          </button>
          <button type="button" className="text-xs underline" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
        </div>
      )}

      <div className="overflow-x-auto rounded border border-gray-200 bg-white">
        {/* Column widths are only a starting size. There is no minimum table width, so when the page is zoomed in or the window is
            narrow the columns shrink and the text wraps onto more lines instead of pushing the last columns off the right edge. */}
        <table className="w-full text-left text-sm">
          <colgroup>
            {isAdmin && <col className="w-[2.5rem]" />} {/* tick box (admin only) */}
            <col className="w-[7rem]" /> {/* Date (date, time under it) */}
            <col className="w-[7rem]" /> {/* Channel */}
            <col className="w-[11rem]" /> {/* Order # */}
            <col /> {/* Item sold: takes the rest */}
            <col className="w-[16rem]" /> {/* Ship via / Ship to */}
            <col className="w-[5rem]" /> {/* Units */}
            <col className="w-[12rem]" /> {/* Fulfillment source */}
            <col className="w-[16rem]" /> {/* Status */}
            <col className="w-[11rem]" /> {/* Being picked by (name, email under it): narrow so Item sold gets the room */}
          </colgroup>
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              {isAdmin && (
                <th className="px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label="Select all eBay orders on this page"
                    disabled={selectable.length === 0 || bulkBusy}
                    checked={allTicked}
                    ref={(el) => {
                      if (el) el.indeterminate = someTicked && !allTicked;
                    }}
                    onChange={toggleAll}
                  />
                </th>
              )}
              <th className="px-3 py-2">Date</th>
              <th className="px-3 py-2">Channel</th>
              <th className="px-3 py-2">Order #</th>
              <th className="px-3 py-2">Item sold</th>
              <th className="px-3 py-2">Ship via / Ship to</th>
              <th className="px-3 py-2">Units</th>
              <th className="px-3 py-2">Fulfillment source</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Being picked by</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((r) => {
              const st = STATUS[r.status] ?? STATUS.pick;
              return (
                <tr
                  key={`${r.channel}:${r.order_ref}`}
                  tabIndex={0}
                  onClick={() => void openRow(r)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void openRow(r);
                  }}
                  className={`cursor-pointer ${
                    r.urgent
                      ? "bg-red-100 hover:bg-red-200"
                      : `hover:bg-gray-50 ${r.attention.length ? "bg-red-50" : r.status === "shipped" ? "bg-green-50" : ""}`
                  }`}
                >
                  {isAdmin && (
                    <td
                      className={`px-3 py-2 ${r.urgent ? "border-l-4 border-red-600" : ""}`}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      {canSelect(r) && (
                        <input
                          type="checkbox"
                          aria-label={`Select eBay order ${r.order_ref}`}
                          disabled={bulkBusy}
                          checked={selected.has(r.order_ref)}
                          onChange={() => toggleOne(r.order_ref)}
                        />
                      )}
                    </td>
                  )}
                  <td className={`px-3 py-2 text-gray-600 ${r.urgent && !isAdmin ? "border-l-4 border-red-600" : ""}`}>
                    {r.placed_at ? (
                      <>
                        <div>{new Date(r.placed_at).toLocaleDateString()}</div>
                        <div>{new Date(r.placed_at).toLocaleTimeString()}</div>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={r.channel === "Website" ? "blue" : r.channel === "Amazon" ? "green" : "amber"}>{r.channel}</Badge>
                  </td>
                  <td className="px-3 py-2 font-medium [&_.truncate]:overflow-visible [&_.truncate]:whitespace-normal [&_.truncate]:break-all">
                    <OrderNumberCell eio={r.eio} orderRef={r.order_ref} />
                  </td>
                  <td className="px-3 py-2 [&_.truncate]:overflow-visible [&_.truncate]:whitespace-normal [&_.truncate]:break-words">
                    <ItemSoldCell title={r.summary ?? "(no title)"} titleText={r.summary} sku={r.ei_sku} label={r.custom_label} store={r.sub} thumb={r.thumb ?? null} />
                    {r.urgent_reasons.map((t) => (
                      <div key={t} className="whitespace-normal text-xs font-semibold text-red-800">
                        URGENT: {t}
                      </div>
                    ))}
                    {r.attention.map((t) => (
                      <div key={t} className="text-xs font-semibold text-red-700">
                        ⚠ {t}
                      </div>
                    ))}
                  </td>
                  <td className="px-3 py-2 align-top text-xs">
                    {r.ship ? <ShipToCell ship={r.ship} /> : <span className="text-gray-400">—</span>}
                  </td>
                  <td className="px-3 py-2">{r.units}</td>
                  <td className="px-3 py-2">
                    {r.fulfillment?.kind === "dropship" ? (
                      <>
                        <Badge tone="blue">{r.fulfillment.source}</Badge>
                        <div className="text-xs text-gray-500">{r.fulfillment.po_number ? `PO ${r.fulfillment.po_number}` : "PO not made yet"}</div>
                      </>
                    ) : r.fulfillment?.kind === "undecided" ? (
                      <span className="text-xs font-semibold text-red-700">{r.fulfillment.source}</span>
                    ) : (
                      <Badge tone="gray">{r.fulfillment?.source ?? "—"}</Badge>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {r.urgent ? (
                      <div className="space-y-1" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                        <span className="inline-block rounded bg-red-600 px-2 py-0.5 text-xs font-bold text-white">URGENT · needs a decision</span>
                        <div>
                          <Badge tone={st.tone}>{st.label}</Badge>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            className="rounded bg-black px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
                            disabled={deciding === `${r.channel}:${r.order_ref}`}
                            onClick={() => void decide(r, "dropship")}
                          >
                            Approve drop ship
                          </button>
                          <button
                            type="button"
                            className="rounded border border-gray-400 bg-white px-2 py-1 text-xs font-medium text-gray-800 disabled:opacity-50"
                            disabled={deciding === `${r.channel}:${r.order_ref}`}
                            onClick={() => void decide(r, "stock")}
                          >
                            Ship from our stock
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <Badge tone={st.tone}>{st.label}</Badge>
                        {r.drop_ship && (
                          <div className={`text-xs ${r.drop_ship.stage === "problem" ? "font-semibold text-red-700" : "text-gray-600"}`}>
                            {r.drop_ship.label}
                            {r.drop_ship.problem ? `: ${r.drop_ship.problem}` : ""}
                          </div>
                        )}
                        {r.drop_ship?.stage === "problem" && r.drop_ship.job_id && needsAddress(r.drop_ship.problem) && (
                          <AmazonAddressForm jobId={r.drop_ship.job_id} orderRef={r.order_ref} onDone={() => void load()} />
                        )}
                        {r.decision && (
                          <div>
                            <Badge tone="blue">
                              {r.decision.decision === "dropship" ? "Drop ship approved" : "Ship from our stock"} · {r.decision.by}
                            </Badge>
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {r.claimed_by || r.pick_progress ? (
                      <>
                        <div className="break-words" title={r.claimed_by ?? r.pick_progress?.by ?? ""}>
                          <Badge tone="amber">{r.claimed_by ?? r.pick_progress?.by ?? "Someone"}</Badge>
                        </div>
                        {(r.claimed_by_email ?? r.pick_progress?.by_email) && (
                          <div className="break-all text-xs text-gray-500" title={r.claimed_by_email ?? r.pick_progress?.by_email ?? ""}>{r.claimed_by_email ?? r.pick_progress?.by_email}</div>
                        )}
                        {r.pick_progress && (
                          <div className="mt-1 text-xs font-medium text-amber-800">
                            {r.pick_progress.done} of {r.pick_progress.total} parts picked{r.pick_progress.paused ? " · paused" : ""}
                          </div>
                        )}
                      </>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={isAdmin ? 10 : 9} className="px-3 py-6 text-center text-gray-500">
                  {loading ? "Loading…" : q || channel || show ? "No orders match." : "No orders waiting. Everything has been picked and shipped."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Pager total={total} limit={LIMIT} offset={offset} onChange={setOffset} />
    </div>
  );
}
