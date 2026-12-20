"use client";

import PiecesBox from "./PiecesBox";
import ClearableInput from "./ClearableInput";
import CopyChip from "./CopyChip";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { Badge, Notice, Pager, btnCls, btn2Cls, inputCls } from "./ui";
import { PoReview, type DsJob } from "./DropShipReview";
import DropShipActivity from "./DropShipActivity";
import AmazonAddressJobs from "./AmazonAddressJobs";

/* Drop ship: every drop ship setting in one place.
   - the switches (count the distributor's stock, raise listings, make POs automatically)
   - Products and listings: each product folds open to show its eBay listings, each with its own Drop ship tick (the same
     tick as on the New listing and Live listing screens). Switching the whole product ON ticks every listing; switching it
     OFF either puts the listings back as they were or unticks them all.
   - Orders: the drop ship orders in progress, with the temporary check popups. */

type Health = { ticked: number; warnings: string[] };
type Settings = { manual_checks: boolean; last_scan_at: string | null; last_scan_note: string | null };
type Avail = {
  use_distributor_stock: boolean;
  auto_raise: boolean;
  display_default: string;
  safety_pct: number; // guard rail: % of the distributor's stock a listing never offers
  alert_kit_own_max: number; // dashboard message: kits our shelf can still make from a part
  alert_kit_dist_max: number; // ...and kits' worth the distributor has of it
};
type Listing = { listing_id: number; store: string; item_id: string; dropship_ok: boolean; pieces_per_sale: number; listing_qty?: number; source?: "distributor" | "our shelf" | "none"; drop_ship_paused?: boolean; status?: string; active?: boolean; title?: string | null };

/** Does this listing's item number match what was searched? (digits only, so pasted spaces or dashes do not matter) */
function matchesItem(itemId: string, term: string) {
  const t = term.replace(/\D/g, "");
  return t.length >= 4 && itemId.replace(/\D/g, "").includes(t);
}

/** The item number as a link to the listing on eBay. `hit` paints it yellow: it is the item number that was searched for. */
function ItemLink({ id, hit = false }: { id: string; hit?: boolean }) {
  return (
    <a
      href={`https://www.ebay.com/itm/${id}`}
      target="_blank"
      rel="noreferrer"
      className={hit ? "rounded bg-yellow-300 px-1 font-semibold text-black hover:underline" : "text-blue-700 hover:underline"}
      onClick={(e) => e.stopPropagation()}
    >
      {id}
    </a>
  );
}
type Item = {
  product_id: number;
  sku: string | null;
  title: string | null;
  custom_label: string | null;
  on_hand: number;
  own_available: number;
  distributor: number;
  indiana?: number; // Automatic Distributors, kits worth in each warehouse
  nevada?: number;
  distributor_usable?: number;
  rocky?: { total: number; utah: number; kentucky: number } | null; // all pieces are Rocky Mountain ATV parts: the live count from its feed
  piece_count: number;
  dropship_ok: boolean;
  has_prev: boolean;
  ticked: number;
  has_distributor: boolean;
  link_problem?: string | null; // why it cannot be drop shipped, when it cannot
  listings: Listing[];
};
type Page = { total: number; items: Item[] };

const PER = 40;
type Run = <T>(key: string, fn: () => Promise<T>, ok: (r: T) => string, after?: () => Promise<void> | void) => Promise<void>;
const REVIEW = ["review_po", "po_confirmed", "review_quote", "review_tracking"];
const STAGE: Record<string, string> = {
  review_po: "Waiting for you to check the PO",
  po_confirmed: "PO checked; quote not fetched",
  review_quote: "Waiting for you to check the quote",
  placing: "Placing the order…",
  placed: "Order placed; waiting for tracking",
  review_tracking: "Waiting for you to check the tracking",
  done: "Done: eBay told it shipped",
  held: "On hold",
  review_shipping: "Paid shipping: decide in Pick & ship",
  return_needed: "eBay order cancelled: needs you",
  problem: "Needs attention",
};

export default function DropShipAdmin() {
  const [tab, setTab] = useState<"products" | "orders" | "activity">("products");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [avail, setAvail] = useState<Avail | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const loadSettings = useCallback(async () => {
    // each request on its own, so one failing never hides the others (the switches used to disappear together)
    const [s, a, h] = await Promise.allSettled([api<Settings>("/dropship/settings"), api<Avail>("/availability/settings"), api<Health>("/dropship/health")]);
    if (s.status === "fulfilled") setSettings(s.value);
    else setMsg({ kind: "error", text: "Could not load the drop ship switches: " + errMsg(s.reason) });
    if (a.status === "fulfilled") setAvail(a.value);
    if (h.status === "fulfilled") setHealth(h.value);
  }, []);
  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  async function run<T>(key: string, fn: () => Promise<T>, ok: (r: T) => string, after?: () => Promise<void> | void) {
    setBusy(key);
    setMsg(null);
    try {
      const r = await fn();
      setMsg({ kind: "success", text: ok(r) });
      await loadSettings();
      if (after) await after();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy("");
    }
  }

  const saveAvail = (patch: Partial<Avail>) =>
    run("avail", () => api<Avail>("/availability/settings", { method: "PUT", body: patch }), () => "Saved.");

  const tabBtn = (k: "products" | "orders" | "activity", label: string) => (
    <button
      type="button"
      onClick={() => setTab(k)}
      className={`rounded px-3 py-2 text-sm font-medium ${tab === k ? "bg-black text-white" : "border border-gray-300 bg-white text-gray-800 hover:bg-gray-50"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="w-full space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Drop ship</h1>
        <p className="text-sm text-gray-600">
          A ticked listing is drop shipped automatically, whatever our shelf holds: every paid order for it makes its own PO and runs to eBay being
          told it shipped. An unticked listing that is short on our shelf asks you on Pick &amp; ship whether to drop ship it or ship it from our own stock.
          Only a product with its parts matched to the Automatic Distributors catalog can be ticked.
        </p>
      </div>

      {/* Amazon orders that stopped for a ship-to address; renders nothing when there are none */}
      <AmazonAddressJobs onChanged={() => void loadSettings()} />

      {/* floats over the page, so a message appearing never pushes the rows (and the arrows you are clicking) down */}
      {msg && (
        <div className="fixed bottom-4 right-4 z-50 max-w-md shadow-lg" role="status">
          <Notice kind={msg.kind}>
            <span className="flex items-start gap-3">
              <span className="min-w-0 flex-1">{msg.text}</span>
              <button type="button" className="text-xs underline" onClick={() => setMsg(null)}>Dismiss</button>
            </span>
          </Notice>
        </div>
      )}
      {health && health.warnings.length > 0 && (
        <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          <p className="font-medium">Drop ship will not run by itself until this is fixed:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {health.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <button
        type="button"
        className="flex w-full items-center gap-2 rounded border border-gray-200 bg-white px-4 py-3 text-left text-sm font-semibold hover:bg-gray-50"
        aria-expanded={settingsOpen}
        onClick={() => setSettingsOpen((v) => !v)}
      >
        <span className="w-4 text-gray-500">{settingsOpen ? "▾" : "▸"}</span>
        Drop ship settings
      </button>

      {settingsOpen && (
      <div className="space-y-3 rounded border border-gray-200 bg-white p-4 text-sm">
        {settings && (
          <>
            <div className="rounded border border-amber-200 bg-amber-50 p-3">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={settings.manual_checks}
                  disabled={busy !== ""}
                  onChange={(e) =>
                    void run("manual", () => api<Settings>("/dropship/settings", { method: "PUT", body: { manual_checks: e.target.checked } }), (r) =>
                      r.manual_checks
                        ? "Manual checks are ON: drop ship orders stop at the PO, quote and tracking steps for you."
                        : "Manual checks are OFF: drop ship orders now run all the way by themselves."
                    )
                  }
                />
                <span>
                  <span className="font-medium">Manual checks (for testing)</span>
                  <span className="block text-xs text-gray-600">
                    OFF (normal): every drop ship order runs by itself, start to finish. ON: it stops at the three checks below and waits for you.
                  </span>
                </span>
              </label>
              <ol className="mt-2 list-decimal space-y-1 pl-9 text-xs text-gray-700">
                <li>
                  <span className="font-medium">PO check.</span> The PO is made from the eBay order and waits for you to look at it. Your OK gets the quote from
                  Automatic Distributors. OFF: the PO is accepted and the quote is fetched at once.
                </li>
                <li>
                  <span className="font-medium">Quote check and place the order.</span> The quote waits for you to look at the price and the shipping option (you can
                  change it), then the button places the real order (owner or admin only). OFF: the shipping option closest to what the buyer picked on eBay is used
                  and the order is placed at once, still under the test/live server and live switch safeguards.
                </li>
                <li>
                  <span className="font-medium">Tracking check.</span> When the distributor's tracking arrives it waits for you to check it, then the button tells
                  eBay the order shipped (eBay notifies the buyer). OFF: eBay is told the moment the tracking arrives, and the order is marked shipped and leaves Pick
                  &amp; ship.
                </li>
              </ol>
              <p className="mt-2 text-xs text-gray-600">
                Either way an order stops for a person if something goes wrong (no matching shipping option, a refused quote or order, eBay refusing the tracking) and
                shows the reason under Orders, with a button for the way out. A refused quote and a refused tracking number are tried again a few times by themselves; an
                order is never sent to the distributor twice. The automatic tracking check on the Distributor data feed tab and the eBay order check both have to be on.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={btn2Cls} disabled={busy !== ""} onClick={() => void run("scan", () => api<{ note: string }>("/dropship/scan", { method: "POST" }), (r) => r.note)}>
                {busy === "scan" ? "Checking…" : "Check for new orders and tracking now"}
              </button>
              {settings.last_scan_note && <span className="text-xs text-gray-500">Last check: {settings.last_scan_note}</span>}
            </div>
          </>
        )}
        {avail && (
          <>
            <label className="flex items-start gap-2 border-t border-gray-100 pt-3">
              <input type="checkbox" className="mt-1" checked={avail.use_distributor_stock} disabled={busy !== ""} onChange={(e) => void saveAvail({ use_distributor_stock: e.target.checked })} />
              <span>
                <span className="font-medium">Count distributor stock</span>
                <span className="block text-xs text-gray-500">
                  Watches every product with an eBay listing, not only the ticked ones, and sends listing quantities when they change (a check
                  about every 10 minutes). A product or listing ticked Drop ship shows ONE source at a time, never a total: the better
                  distributor warehouse (Indiana or Nevada, after the safety margin below) while it can fill a sale, then our own shelf once it
                  cannot (drop ship is paused for that listing and it ships from us), then 0. Anything unticked uses our own shelf only, and a kit
                  uses the kits our own parts can make.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={avail.auto_raise} disabled={busy !== "" || !avail.use_distributor_stock} onChange={(e) => void saveAvail({ auto_raise: e.target.checked })} />
              <span>
                <span className="font-medium">Raise listings automatically</span>
                <span className="block text-xs text-gray-500">When the distributor gets stock back, a listing that went to 0 goes back up. When OFF it stays at 0.</span>
              </span>
            </label>
            <GuardRail avail={avail} busy={busy !== ""} save={saveAvail} />
          </>
        )}
      </div>
      )}

      <div className="flex gap-2">
        {tabBtn("products", "Products and listings")}
        {tabBtn("orders", "Orders")}
        {tabBtn("activity", "Activity")}
      </div>

      {tab === "products" ? <ProductsTab avail={avail} setMsg={setMsg} /> : tab === "activity" ? <DropShipActivity /> : <OrdersTab busy={busy} run={run} setMsg={setMsg} />}
    </div>
  );
}

/* ------------------------------------------------------------------ the guard rail (safety margin) */

function GuardRail({ avail, busy, save }: { avail: Avail; busy: boolean; save: (patch: Partial<Avail>) => Promise<void> }) {
  const [pct, setPct] = useState(String(avail.safety_pct));
  const [own, setOwn] = useState(String(avail.alert_kit_own_max));
  const [dist, setDist] = useState(String(avail.alert_kit_dist_max));
  useEffect(() => {
    setPct(String(avail.safety_pct));
    setOwn(String(avail.alert_kit_own_max));
    setDist(String(avail.alert_kit_dist_max));
  }, [avail.safety_pct, avail.alert_kit_own_max, avail.alert_kit_dist_max]);
  const n = Number(pct);
  const okPct = pct.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 90;
  const example = okPct ? Math.floor((6 * (100 - n)) / 100) : null;
  const whole = (v: string) => v.trim() !== "" && Number.isInteger(Number(v)) && Number(v) >= 0;
  return (
    <div className="space-y-3 rounded border border-blue-200 bg-blue-50 p-3">
      <div>
        <span className="font-medium">Safety margin (guard rail)</span>
        <p className="text-xs text-gray-600">
          The distributor&rsquo;s numbers can change under us, so a drop ship listing never offers all of them. This percent of the distributor&rsquo;s stock is held back (rounded in our
          favor). Once what is left at both warehouses is too small for one sale, drop ship pauses for that listing: it shows our own shelf (or 0) and orders ship from us, until the distributor restocks. Example: the distributor shows 6 and a 5-pack is listed &rarr; with{" "}
          {okPct ? `${n}%` : "this %"} the usable count is {example ?? "?"}, so the 5-pack shows {example !== null && example >= 5 ? "1" : "0"}.
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input className={`${inputCls} w-20`} inputMode="numeric" value={pct} disabled={busy} onChange={(e) => setPct(e.target.value)} aria-label="Safety margin percent" />
          <span className="text-sm">% held back (0 = off, up to 90)</span>
          <button type="button" className={btn2Cls} disabled={busy || !okPct || n === avail.safety_pct} onClick={() => void save({ safety_pct: n })}>
            Save
          </button>
          {!okPct && <span className="text-xs text-red-700">Enter a whole number from 0 to 90.</span>}
        </div>
      </div>
      <div>
        <span className="font-medium">Which number a drop ship listing shows</span>
        <p className="text-xs text-gray-600">
          One source at a time, never added together. First the better of Indiana and Nevada (after the safety margin). When that warehouse falls to the safety line, the other
          warehouse&rsquo;s count takes over. When neither can fill a sale the listing uses our own shelf, and shows 0 if we are out too.
        </p>
      </div>
      <div>
        <span className="font-medium">Dashboard message: a kit part running low</span>
        <p className="text-xs text-gray-600">Shown when one part of a kit is at or under both numbers: kits our shelf can still make from it, and kits&rsquo; worth at the distributor.</p>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
          <input className={`${inputCls} w-16`} inputMode="numeric" value={own} disabled={busy} onChange={(e) => setOwn(e.target.value)} aria-label="Kits our shelf can make" />
          kits on our shelf and
          <input className={`${inputCls} w-16`} inputMode="numeric" value={dist} disabled={busy} onChange={(e) => setDist(e.target.value)} aria-label="Kits worth at the distributor" />
          at the distributor
          <button
            type="button"
            className={btn2Cls}
            disabled={busy || !whole(own) || !whole(dist) || (Number(own) === avail.alert_kit_own_max && Number(dist) === avail.alert_kit_dist_max)}
            onClick={() => void save({ alert_kit_own_max: Number(own), alert_kit_dist_max: Number(dist) })}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ products and listings */

function ProductsTab({ avail, setMsg }: { avail: Avail | null; setMsg: (m: { kind: "error" | "success"; text: string } | null) => void }) {
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [show, setShow] = useState<"all" | "on" | "off" | "zero" | "ended">("all");
  const [kind, setKind] = useState<"all" | "single" | "kit">("all");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<Page | null>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ show, kind, page: String(Math.floor(offset / PER) + 1), per_page: String(PER) });
      if (applied.trim()) qs.set("q", applied.trim());
      setData(await api<Page>(`/availability/products?${qs}`));
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setLoading(false);
    }
  }, [show, kind, applied, offset, setMsg]);
  useEffect(() => {
    void load();
  }, [load]);

  // After a search, fold open every product that holds the item number searched for and scroll to the first hit.
  const handledSearch = useRef("");
  useEffect(() => {
    if (!data || !applied.trim()) return;
    // only once per search: saving a quantity reloads the page data and must not re-open rows or scroll the page
    const key = `${applied}|${offset}|${show}|${kind}`;
    if (handledSearch.current === key) return;
    handledSearch.current = key;
    const hits = data.items.filter((i) => i.listings.some((l) => matchesItem(l.item_id, applied)));
    if (hits.length === 0) return;
    setOpen((s) => {
      const n = new Set(s);
      hits.forEach((i) => n.add(i.product_id));
      return n;
    });
    const t = window.setTimeout(() => document.querySelector("[data-search-hit]")?.scrollIntoView({ block: "center", behavior: "smooth" }), 80);
    return () => window.clearTimeout(t);
  }, [data, applied, offset, show, kind]);

  /** Empty search: show the whole list again, with every product folded. */
  const resetSearch = () => {
    setQ("");
    setApplied("");
    setOffset(0);
    setOpen(new Set());
    handledSearch.current = "";
  };

  const toggleOpen = (id: number) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  async function post(path: string, body: unknown, ok: (r: { queued?: number }) => string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ queued?: number }>(path, { method: "POST", body });
      setMsg({ kind: "success", text: ok(r) });
      await load();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }
  const queuedText = (r: { queued?: number }) => (r.queued ? ` ${r.queued} eBay listing${r.queued === 1 ? "" : "s"} queued to update.` : "");

  const tickListing = (l: Listing, on: boolean) =>
    post(`/availability/listings/${l.listing_id}/dropship`, { on }, (r) => `Drop ship ${on ? "on" : "off"} for ${l.store} ${l.item_id}.${queuedText(r)}`);
  const productOn = (it: Item) => {
    if (it.ticked > 0 && it.ticked < it.listings.length && !window.confirm("This ticks EVERY listing of the product and overwrites the ones set one by one. Their earlier ticks are remembered so you can put them back. Continue?")) return;
    void post(`/availability/products/${it.product_id}/dropship`, { on: true }, (r) => `Every listing of this product is now drop shipped.${queuedText(r)}`);
  };
  const productOff = (it: Item, mode: "restore" | "reset") =>
    post(`/availability/products/${it.product_id}/dropship`, { on: false, off_mode: mode }, (r) =>
      (mode === "restore" ? "Listings put back the way they were." : "Every listing of this product is unticked.") + queuedText(r)
    );

  async function applyZeros() {
    if (!window.confirm("Queue an eBay quantity update of 0 for every listing whose product has nothing to sell now? Only stores with live pushes and sales quantity updates ON are touched.")) return;
    await post("/availability/apply-zeros", {}, () => "Queued. They are sent within about a minute.");
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <select className={`${inputCls} w-auto`} value={show} onChange={(e) => { setShow(e.target.value as typeof show); setOffset(0); }}>
          <option value="all">All products with an eBay listing</option>
          <option value="on">Drop ship ticked</option>
          <option value="off">Not ticked</option>
          <option value="zero">At 0 (nothing to sell)</option>
          <option value="ended">Has an ended listing</option>
        </select>
        <select className={`${inputCls} w-auto`} value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setOffset(0); }} aria-label="Singles or kits">
          <option value="all">Singles and kits</option>
          <option value="single">Singles only (no kits)</option>
          <option value="kit">Kits only</option>
        </select>
        <ClearableInput
          className={`${inputCls} w-64`}
          placeholder="Search title, SKU, label, item number"
          value={q}
          onClear={resetSearch}
          onChange={(e) => {
            setQ(e.target.value);
            if (e.target.value === "") resetSearch(); // emptied by hand (backspace): back to the full list
          }}
          onKeyDown={(e) => { if (e.key === "Enter") { setApplied(q); setOffset(0); } }}
        />
        <button type="button" className={btn2Cls} onClick={() => { setApplied(q); setOffset(0); }}>Search</button>
        <button type="button" className={btn2Cls} disabled={busy || !avail?.use_distributor_stock} title={avail?.use_distributor_stock ? "" : "Turn on Count distributor stock first"} onClick={() => void applyZeros()}>
          Set listings to 0 now
        </button>
        <button type="button" className="text-xs underline" onClick={() => setOpen(open.size ? new Set() : new Set((data?.items ?? []).map((i) => i.product_id)))}>
          {open.size ? "Fold all" : "Open all on this page"}
        </button>
      </div>

      {data && <Pager total={data.total} limit={PER} offset={offset} onChange={setOffset} />}
      <p className="h-5 text-sm text-gray-500">{loading ? "Loading…" : ""}</p>

      <div className="space-y-2">
        {data?.items.map((it) => {
          const isOpen = open.has(it.product_id);
          const n = it.listings.filter((l) => l.active !== false).length; // ended listings cannot be drop shipped
          return (
            <div key={it.product_id} className="rounded border border-gray-200 bg-white text-sm">
              <div
                role="button"
                tabIndex={0}
                className="flex w-full cursor-pointer items-start gap-2 p-3 text-left"
                aria-expanded={isOpen}
                onClick={() => {
                  if (window.getSelection()?.toString()) return; // text was just selected to copy: do not open or close the row
                  toggleOpen(it.product_id);
                }}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    toggleOpen(it.product_id);
                  }
                }}
              >
                <span className="mt-0.5 w-4 text-gray-500">{isOpen ? "▾" : "▸"}</span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{it.title}</span>
                  <span className="block text-xs text-gray-500">
                    {it.sku && <CopyChip text={it.sku} tone="blue" />}
                    {it.custom_label && (
                      <>
                        {" "}
                        <CopyChip text={it.custom_label} tone="violet" />
                      </>
                    )}
                    {" "}· E&I warehouse {it.on_hand} ·{" "}
                    {it.rocky ? (
                      <>
                        Rocky Mountain ATV {it.rocky.total}
                        {it.rocky.utah > 0 || it.rocky.kentucky > 0 ? ` (Utah ${it.rocky.utah}, Kentucky ${it.rocky.kentucky})` : ""}
                      </>
                    ) : (
                      <>
                        Automatic Distributors {it.distributor}
                        {typeof it.indiana === "number" && typeof it.nevada === "number" && (it.indiana > 0 || it.nevada > 0) ? ` (Indiana ${it.indiana}, Nevada ${it.nevada})` : ""}
                        {typeof it.distributor_usable === "number" && it.distributor_usable !== it.distributor ? ` (${it.distributor_usable} usable after the safety margin)` : ""}
                      </>
                    )}
                  </span>
                </span>
                <span className="flex flex-wrap justify-end gap-1">
                  <Badge tone="gray">{it.piece_count > 1 ? `Kit of ${it.piece_count}` : it.piece_count === 1 ? "Single part" : "No distributor part"}</Badge>
                  {!it.has_distributor && <Badge tone="amber">Cannot drop ship: {it.link_problem ?? "link a distributor part"}</Badge>}
                  {it.dropship_ok ? <Badge tone="amber">Whole product</Badge> : it.ticked > 0 ? <Badge tone="amber">{it.ticked} of {n} ticked</Badge> : <Badge tone="gray">Not ticked</Badge>}
                </span>
              </div>
              {isOpen && (
                <div className="space-y-2 border-t border-gray-100 p-3">
                  {n === 0 && it.listings.length > 0 && <p className="text-xs text-gray-500">All of this product&rsquo;s eBay listings have ended, so there is nothing to tick. You can still set pieces per sale on each one below.</p>}
                  {it.listings.length > 0 && (
                    <div className="-mx-2 hidden gap-x-4 px-2 text-[11px] font-semibold uppercase tracking-wide text-gray-400 sm:grid sm:grid-cols-[minmax(0,1fr)_15rem_12rem]">
                      <span>Listing</span>
                      <span>Pieces per sale</span>
                      <span>On eBay now</span>
                    </div>
                  )}
                  {it.listings.map((l, i) => { const hit = matchesItem(l.item_id, applied); const zebra = i % 2 === 1 ? "bg-gray-100" : "bg-white"; return l.active === false ? (
                    <div key={l.listing_id} data-search-hit={hit ? "" : undefined} className={`grid grid-cols-1 items-center gap-x-4 gap-y-1 sm:min-h-[3rem] sm:grid-cols-[minmax(0,1fr)_15rem_12rem] -mx-2 rounded px-2 py-1.5 text-gray-500 ${hit ? "bg-yellow-100 ring-2 ring-yellow-400" : zebra}`}>
                      <span>
                        {l.store} · item <ItemLink id={l.item_id} hit={hit} />{l.title ? ` · ${l.title}` : ""} · <Badge tone="gray">{l.status ?? "ended"}</Badge> (no Drop ship tick: the listing is not live)
                      </span>
                      {/* Pieces per sale stays editable on an ended listing, so it is already right if the listing is ever revived. */}
                      <span className="flex items-center justify-between gap-2 text-gray-700" title="How many units of this product one sale of this listing uses (a 3-pack = 3). Set it now so it is already right if this ended listing is ever revived.">
                        Pieces per sale
                        {it.piece_count > 1 ? (
                          <input
                            type="number"
                            value={1}
                            readOnly
                            disabled
                            aria-label="Pieces per sale"
                            title="A kit takes its quantities from the product's parts, so this stays 1."
                            className={`${inputCls} w-16 cursor-not-allowed bg-gray-100 text-gray-400`}
                          />
                        ) : (
                          <PiecesBox
                            listingId={l.listing_id}
                            value={l.pieces_per_sale}
                            disabled={busy}
                            onError={(t) => setMsg({ kind: "error", text: t })}
                            onSaved={(pc) => {
                              setMsg({ kind: "success", text: `${l.store} ${l.item_id} (not live): ${pc} piece${pc === 1 ? "" : "s"} per sale.` });
                              void load();
                            }}
                          />
                        )}
                      </span>
                      <span />
                    </div>
                  ) : (
                    <div key={l.listing_id} data-search-hit={hit ? "" : undefined} className={`grid grid-cols-1 items-center gap-x-4 gap-y-1 sm:min-h-[3rem] sm:grid-cols-[minmax(0,1fr)_15rem_12rem] -mx-2 rounded px-2 py-1.5 ${hit ? "bg-yellow-100 ring-2 ring-yellow-400" : `${zebra} hover:bg-sky-100`}`}>
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={l.dropship_ok} disabled={busy || (!it.has_distributor && !l.dropship_ok)} title={!it.has_distributor && !l.dropship_ok ? "No Automatic Distributors part is linked to this product" : ""} onChange={(e) => void tickListing(l, e.target.checked)} />
                        <span>
                          Drop ship <span className="text-gray-600">{l.store} · item <ItemLink id={l.item_id} hit={hit} />{l.title ? ` · ${l.title}` : ""}</span>
                        </span>
                      </label>
                      <span className="flex items-center justify-between gap-2 text-gray-700" title="How many units of this product one sale of this listing uses (a 3-pack = 3). It applies to every order of this listing, drop shipped or not. The listing shows units available divided by this, and each order sets aside quantity x this.">
                        Pieces per sale
                        {it.piece_count > 1 ? (
                          <input
                            type="number"
                            value={1}
                            readOnly
                            disabled
                            aria-label="Pieces per sale"
                            title="A kit takes its quantities from the product's parts, so this stays 1."
                            className={`${inputCls} w-16 cursor-not-allowed bg-gray-100 text-gray-400`}
                          />
                        ) : (
                        <PiecesBox
                          listingId={l.listing_id}
                          value={l.pieces_per_sale}
                          disabled={busy}
                          onError={(t) => setMsg({ kind: "error", text: t })}
                          onSaved={(pc, queued) => {
                            setMsg({ kind: "success", text: `${l.store} ${l.item_id}: ${pc} piece${pc === 1 ? "" : "s"} per sale.${queuedText({ queued })}` });
                            void load();
                          }}
                        />
                        )}
                      </span>
                      <span className="h-8 overflow-hidden text-xs leading-4 text-gray-500">
                        {typeof l.listing_qty === "number" ? `shows ${l.listing_qty} on eBay` : ""}
                        {l.dropship_ok || it.dropship_ok ? (l.source === "distributor" ? " · from the distributor" : l.source === "our shelf" ? " · drop ship paused, using our shelf" : l.source === "none" ? " · drop ship paused, nothing to sell" : "") : ""}
                      </span>
                    </div>
                  ); })}
                  <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2">
                    {!it.dropship_ok ? (
                      <button type="button" className={btn2Cls} disabled={busy || n === 0 || !it.has_distributor} onClick={() => productOn(it)}>
                        Drop ship the whole product (every listing)
                      </button>
                    ) : (
                      <>
                        {it.has_prev && (
                          <button type="button" className={btn2Cls} disabled={busy} onClick={() => void productOff(it, "restore")}>
                            Turn off and put the listings back as they were
                          </button>
                        )}
                        <button type="button" className={btn2Cls} disabled={busy} onClick={() => void productOff(it, "reset")}>
                          Turn off and untick all
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {data && data.items.length === 0 && !loading && <p className="text-sm text-gray-500">Nothing here.</p>}
      </div>
      {/* the same page controls under the list; changing page from down here returns to the top of the new page */}
      {data && data.items.length > 0 && (
        <Pager
          total={data.total}
          limit={PER}
          offset={offset}
          onChange={(o) => {
            setOffset(o);
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ orders */

function TrackingForm({ job, busy, run, reload }: { job: DsJob; busy: string; run: Run; reload: () => Promise<void> | void }) {
  const [carrier, setCarrier] = useState("UPS");
  const [num, setNum] = useState("");
  const [open, setOpen] = useState(false);
  if (!open && !job.problem) {
    return (
      <button type="button" className="mt-2 text-xs underline" onClick={() => setOpen(true)}>
        Enter the tracking myself
      </button>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-gray-200 bg-gray-50 p-2">
      <span className="text-xs text-gray-600">Tell eBay it shipped with:</span>
      <select className={`${inputCls} w-auto`} value={carrier} onChange={(e) => setCarrier(e.target.value)}>
        {["UPS", "FedEx", "USPS", "DHL", "Other"].map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
      <input className={`${inputCls} max-w-xs`} placeholder="Tracking number" value={num} onChange={(e) => setNum(e.target.value)} />
      <button
        type="button"
        className={btnCls}
        disabled={busy !== "" || num.trim().length < 6}
        onClick={() =>
          void run("track", () => api(`/dropship/jobs/${job.id}/tracking`, { method: "POST", body: { carrier, tracking_number: num.trim() } }), () => "eBay was told the order shipped.", reload)
        }
      >
        Send to eBay
      </button>
    </div>
  );
}

function OrdersTab({
  busy,
  run,
  setMsg,
}: {
  busy: string;
  run: <T>(key: string, fn: () => Promise<T>, ok: (r: T) => string, after?: () => Promise<void> | void) => Promise<void>;
  setMsg: (m: { kind: "error" | "success"; text: string } | null) => void;
}) {
  const [jobs, setJobs] = useState<DsJob[]>([]);
  const [order, setOrder] = useState("");
  const [open, setOpen] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      setJobs((await api<{ jobs: DsJob[] }>("/dropship/jobs")).jobs);
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    }
  }, [setMsg]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 rounded border border-gray-200 bg-white p-3 text-sm">
        <input className={`${inputCls} max-w-xs`} placeholder="eBay order number, to test with" value={order} onChange={(e) => setOrder(e.target.value)} />
        <button
          type="button"
          className={btnCls}
          disabled={busy !== "" || order.trim().length < 3}
          onClick={() =>
            void run("order", () => api<{ po_number: number }>("/dropship/jobs/from-order", { method: "POST", body: { order: order.trim() } }), (r) => {
              setOrder("");
              return `PO ${r.po_number} made.`;
            }, load)
          }
        >
          {busy === "order" ? "Making…" : "Make the PO now"}
        </button>
        <span className="text-xs text-gray-500">Needs the listing ticked, or a drop ship you approved on Pick &amp; ship.</span>
      </div>

      {jobs.length === 0 && <p className="text-sm text-gray-500">No drop ship orders yet.</p>}
      {jobs.map((j) => (
        <div key={j.id} className="rounded border border-gray-200 bg-white p-3 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="font-mono">{j.ebay_order_id}</span>
            {j.po_number != null && <span>PO {j.po_number}</span>}
            {j.buyer_name && <span>{j.buyer_name}</span>}
            {j.ship_service && <span className="text-gray-600">{j.ship_service}</span>}
            <span className={`ml-auto rounded px-2 py-0.5 text-xs ${j.stage === "problem" || j.stage === "return_needed" ? "bg-red-50 text-red-700" : REVIEW.includes(j.stage) ? "bg-amber-50 text-amber-800" : "bg-gray-100 text-gray-700"}`}>
              {STAGE[j.stage] ?? j.stage}
            </span>
          </div>
          {j.problem && <p className="mt-1 text-xs text-red-700">{j.problem}</p>}
          {j.note && <p className="mt-1 text-xs text-amber-700">{j.note}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {REVIEW.includes(j.stage) && (
              <button type="button" className={btn2Cls} onClick={() => setOpen(open === j.id ? null : j.id)}>
                {open === j.id ? "Close" : "Review"}
              </button>
            )}
            {j.stage === "return_needed" && (
              <button
                type="button"
                className={btn2Cls}
                disabled={busy !== ""}
                title="Use this once the return, or the cancel at the distributor, has been taken care of"
                onClick={() => {
                  if (!window.confirm("Clear this order? Only do this after the return (or the cancel at the distributor) has been taken care of.")) return;
                  void run("dismiss", () => api(`/dropship/jobs/${j.id}/dismiss`, { method: "POST" }), () => "Cleared.", load);
                }}
              >
                Return / cancel handled: clear
              </button>
            )}
            {j.stage === "problem" && (
              <button type="button" className={btn2Cls} disabled={busy !== ""} onClick={() => void run("retry", () => api(`/dropship/jobs/${j.id}/retry`, { method: "POST" }), () => "It will be tried again at the next check.", load)}>
                Try again
              </button>
            )}
            {["problem", "review_shipping", "review_po", "po_confirmed", "review_quote", "held"].includes(j.stage) && (
              <button
                type="button"
                className={btn2Cls}
                disabled={busy !== ""}
                title="Cancels this order's PO if it has one and sends the order to Pick & ship to ship from our own shelf"
                onClick={() => {
                  if (!window.confirm("Ship this order from our own stock instead? Its PO (if any) is cancelled and it goes to Pick & ship.")) return;
                  void run("stock", () => api(`/dropship/jobs/${j.id}/ship-from-stock`, { method: "POST" }), () => "Moved to Pick & ship to ship from our own stock.", load);
                }}
              >
                Ship from our stock instead
              </button>
            )}
          </div>
          {["placed", "review_tracking"].includes(j.stage) && <TrackingForm job={j} busy={busy} run={run} reload={load} />}
          {open === j.id && REVIEW.includes(j.stage) && (
            <div className="mt-3 border-t border-gray-100 pt-3">
              <PoReview job={j} onDone={() => { setOpen(null); void load(); }} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
