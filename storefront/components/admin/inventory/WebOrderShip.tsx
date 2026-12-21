"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, apiBeacon, ApiError, errMsg } from "../../../lib/adminApi";
import { useAccess } from "../AdminAccess";
import { Badge, Notice, btnCls, btn2Cls, dangerCls, inputCls } from "../ui";
import ScanBox from "./ScanBox";
import { beep, lookupCode, newId, type Prod } from "./shared";
import ManualPick, { likelyParts } from "./ManualPick";
import SingleAltPanel, { altLineFields, loadSingleAlts, scanIntoSingleAlt, type SingleAltProg, type SingleAlts } from "./SingleAlt";
import KitPieceList, { kitDone, kitHasManual, kitSubs, loadKitParts, pieceNeed, scanIntoKit, type KitParts, type KitProg } from "./KitPieces";
import WarehouseCount, { type Wh } from "./WarehouseCount";

type Item = {
  item_id: number;
  product_id: number | null;
  sku: string | null;
  title: string;
  bin_location: string | null;
  ordered: number;
  shipped_before: number; // already picked (scanned out) and saved
  short_qty: number; // flagged: could not be found / damaged
  on_hand: number;
  wh?: Wh | null;
  thumb: string | null;
};
type Order = {
  order_number: string;
  status: string;
  customer_name: string | null;
  paid_at: string | null;
  picked_at: string | null;
  shipped_at: string | null;
  tracking_number: string | null;
  carrier: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  total_cents: number;
  refunded_cents: number;
  pays_by_stripe: boolean;
  attention: string[];
  shipping_method: string | null;
  ship_to: { name?: string; line1?: string; line2?: string; city?: string; region?: string; postal_code?: string };
  items: Item[];
};
/** What is saved on the server while an order is being picked (inventory/pick-progress), so the scans survive leaving the order or a refresh. */
type SavedScans = { scanned: Record<string, number>; kitProg: Record<string, KitProg>; manualPids: Record<string, boolean>; altUse?: SingleAltProg };
type SavedProgress = { data: SavedScans; done: number; total: number; by: string | null; at: string; mine: boolean };

type ToShip = {
  order_number: string;
  customer_name: string | null;
  paid_at: string | null;
  units: number;
  stage: "pick" | "ship";
  attention: string[];
};
type Flash = { kind: "success" | "error" | "info"; text: string };

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

/**
 * Website orders, in three steps:
 *   1. PICK    open the order, scan every part. Committing a pick takes the parts off the shelf count.
 *   2. SHIP    once everything is picked, enter the tracking number and mark it shipped. That completes it.
 *   3. If something goes wrong: flag a line as short, cancel the order, or (owner / admin) refund.
 * Orders with a red flag (a short pick, or not enough on the shelf to cover every paid order) sort to the top.
 */
export default function WebOrderShip({
  active,
  embedded = false,
  openNumber = null,
  onClosed,
}: {
  active: boolean;
  /** Shown inside the combined order queue: no list of its own, opens `openNumber`, and calls `onClosed` when the order is closed, shipped or partly picked. */
  embedded?: boolean;
  openNumber?: string | null;
  onClosed?: () => void;
}) {
  const { isAdmin } = useAccess();
  const scanRef = useRef<HTMLInputElement>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [scanned, setScanned] = useState<Record<number, number>>({});
  // Kits are picked piece by piece; a kit counts as picked only when every piece is scanned, entered manually or swapped for an alternative.
  const [kitParts, setKitParts] = useState<KitParts>({});
  const [kitProg, setKitProg] = useState<Record<number, KitProg>>({});
  const [manualPids, setManualPids] = useState<Record<number, boolean>>({}); // single parts entered by hand (damaged barcode)
  // a single part (not a kit) filled from an approved alternative, by the ORDERED part's id; singleAlts = the approved alternatives of each
  const [altUse, setAltUse] = useState<SingleAltProg>({});
  const [singleAlts, setSingleAlts] = useState<SingleAlts>({});
  const [list, setList] = useState<ToShip[]>([]);
  const [batchId, setBatchId] = useState(newId);
  const [perScan, setPerScan] = useState(1);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [drop, setDrop] = useState<{ order_number: string; id: number; po_number: number } | null>(null); // the drop ship PO just made for an order
  const [confirming, setConfirming] = useState(false);
  const [dropSel, setDropSel] = useState<Record<number, boolean>>({}); // parts ticked for drop shipping (default: the short ones)
  const [busy, setBusy] = useState(false);
  // saved scans: fetched when the order is opened, put back once the kit parts have loaded, then saved again after every scan
  const [savedScans, setSavedScans] = useState<SavedProgress | null>(null);
  const [kitReadyFor, setKitReadyFor] = useState<string | null>(null);
  const [hydratedFor, setHydratedFor] = useState<string | null>(null);
  const lastSig = useRef("");
  const pendingSave = useRef<{ sig: string; body: Record<string, unknown> } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // short pick
  const [shortFor, setShortFor] = useState<number | null>(null);
  const [shortQty, setShortQty] = useState("1");
  const [shortCount, setShortCount] = useState("");
  // ship
  const [tracking, setTracking] = useState("");
  const [carrier, setCarrier] = useState("");
  // cancel / refund
  const [cancelling, setCancelling] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [refundAmt, setRefundAmt] = useState("");
  const [refundConfirm, setRefundConfirm] = useState(false);

  const focus = () => setTimeout(() => scanRef.current?.focus(), 0);
  useEffect(() => {
    if (active) scanRef.current?.focus();
  }, [active]);

  const loadList = useCallback(() => {
    api<{ items: ToShip[] }>("/inventory/orders/to-ship")
      .then((r) => setList(r.items))
      .catch((e) => setFlash({ kind: "error", text: errMsg(e) }));
  }, []);
  useEffect(loadList, [loadList]);

  // Opened from the combined queue: load that order, and report back when it is closed.
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    // Only once per order: switching tabs and back must not reload it and lose scans that are not committed yet.
    if (openNumber && active && openedFor.current !== openNumber) {
      openedFor.current = openNumber;
      void openOrder(openNumber);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openNumber, active]);
  useEffect(() => {
    if (!order || order.status !== "paid" || order.picked_at) return;
    let live = true;
    const ids = Array.from(new Set(order.items.filter((i) => i.product_id != null && i.ordered - i.shipped_before > 0).map((i) => i.product_id as number)));
    const num = order.order_number;
    Promise.all(ids.map((id) => loadKitParts(id).then((parts) => [id, parts] as const).catch(() => [id, []] as const))).then(async (rows) => {
      const kp = Object.fromEntries(rows.filter(([, parts]) => parts.length > 0));
      const singles = ids.filter((id) => !kp[id]);
      const alts = await Promise.all(singles.map((id) => loadSingleAlts(id).then((a) => [id, a] as const).catch(() => [id, []] as const)));
      if (live) {
        setKitParts(kp);
        setSingleAlts(Object.fromEntries(alts));
        setKitReadyFor(num);
      }
    });
    return () => {
      live = false;
    };
  }, [order?.order_number, order?.status, order?.picked_at]); // eslint-disable-line react-hooks/exhaustive-deps
  const hadOrder = useRef(false);
  useEffect(() => {
    if (order) hadOrder.current = true;
    else if (hadOrder.current) {
      hadOrder.current = false;
      onClosed?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order]);

  function resetPanels() {
    setDropSel({});
    setShortFor(null);
    setCancelling(false);
    setCancelReason("");
    setRefundConfirm(false);
    setConfirming(false);
    setTracking("");
    setCarrier("");
  }

  // units of an item still to pick before this session's scans; for a kit this is the number of kits the pieces must cover
  const pickUnits = (i: Item) => i.ordered - i.shipped_before;
  const kitOf = (i: Item) => (i.product_id != null && (kitParts[i.product_id]?.length ?? 0) > 0 ? kitParts[i.product_id] : null);
  // a kit counts as scanned (all its units) only when every piece is done
  const scannedEff: Record<number, number> = { ...scanned };
  if (order)
    for (const i of order.items) {
      const parts = kitOf(i);
      if (parts && i.product_id != null) scannedEff[i.product_id] = kitDone(parts, pickUnits(i), kitProg[i.product_id] ?? {}) ? pickUnits(i) : 0;
      // a single part counts what was scanned plus what an approved alternative covers
      else if (i.product_id != null && altUse[i.product_id]) scannedEff[i.product_id] = (scanned[i.product_id] ?? 0) + altUse[i.product_id].units;
    }
  const left = (i: Item) => (i.product_id == null ? 0 : i.ordered - i.shipped_before - (scannedEff[i.product_id] ?? 0));
  const scannable = order ? order.items.filter((i) => i.product_id != null) : [];
  const complete = !!order && order.items.length > 0 && order.items.every((i) => i.product_id != null && left(i) === 0);
  const scannedUnits = Object.values(scannedEff).reduce((a, b) => a + b, 0);
  const totalLeft = order ? order.items.reduce((n, i) => n + Math.max(0, left(i)), 0) : 0;
  const pickedUnits = order ? order.items.reduce((n, i) => n + i.shipped_before, 0) : 0;

  const stage: "pick" | "ship" | "done" | "cancelled" = !order
    ? "pick"
    : order.status === "cancelled"
    ? "cancelled"
    : order.status !== "paid" || order.shipped_at
    ? "done"
    : order.picked_at
    ? "ship"
    : "pick";

  async function fetchOrder(num: string) {
    return api<Order>(`/inventory/orders/${encodeURIComponent(num.trim())}`);
  }

  // How far the pick is, in parts (a kit counts by its pieces): shown here and on the order list.
  const pieceTotals = (() => {
    let d = 0;
    let t = 0;
    if (order)
      for (const i of order.items) {
        const u = pickUnits(i);
        if (u <= 0 || i.product_id == null) continue;
        const parts = kitOf(i);
        if (parts) {
          const prog = kitProg[i.product_id] ?? {};
          for (const p of parts) {
            const need = pieceNeed(p, u);
            const st = prog[p.kit_part_id];
            t += need;
            d += Math.min(need, (st?.got ?? 0) + (st?.altGot ?? 0));
          }
        } else {
          t += u;
          d += Math.min(u, (scanned[i.product_id] ?? 0) + (altUse[i.product_id]?.units ?? 0));
        }
      }
    return { d, t };
  })();

  /** The saved scans, checked against the order as it is now. Anything that no longer fits (a line was cancelled, a kit changed) is dropped. */
  function sanitizeSaved(o: Order, sv: SavedScans) {
    let dropped = false;
    const outScanned: Record<number, number> = {};
    for (const [k, v] of Object.entries(sv.scanned ?? {})) {
      const item = o.items.find((i) => i.product_id === Number(k));
      if (!item || kitOf(item)) {
        dropped = true;
        continue;
      }
      const q = Math.min(Number(v) || 0, pickUnits(item));
      if (q < Number(v)) dropped = true;
      if (q > 0) outScanned[Number(k)] = q;
    }
    const outKit: Record<number, KitProg> = {};
    for (const [k, prog] of Object.entries(sv.kitProg ?? {})) {
      const item = o.items.find((i) => i.product_id === Number(k));
      const parts = kitParts[Number(k)];
      if (!item || !parts) {
        dropped = true;
        continue;
      }
      const units = pickUnits(item);
      const next: KitProg = {};
      for (const part of parts) {
        const st = prog[part.kit_part_id];
        if (!st) continue;
        const need = pieceNeed(part, units);
        const got = Math.min(st.got, need);
        const altGot = Math.min(st.altGot, need - got);
        if (got < st.got || altGot < st.altGot) dropped = true;
        if (got + altGot > 0) next[part.kit_part_id] = { ...st, got, altGot, alt: altGot > 0 ? st.alt : null };
      }
      if (Object.keys(prog).some((pid) => !parts.some((p) => String(p.kit_part_id) === pid))) dropped = true;
      if (Object.keys(next).length > 0) outKit[Number(k)] = next;
    }
    const outManual: Record<number, boolean> = {};
    for (const k of Object.keys(sv.manualPids ?? {})) if (outScanned[Number(k)]) outManual[Number(k)] = true;
    const outAlt: SingleAltProg = {};
    for (const [k, v] of Object.entries(sv.altUse ?? {})) {
      const item = o.items.find((i) => i.product_id === Number(k));
      if (!item || kitOf(item) || !v?.alt) {
        dropped = true;
        continue;
      }
      const u = Math.min(Number(v.units) || 0, pickUnits(item) - (outScanned[Number(k)] ?? 0));
      if (u < Number(v.units)) dropped = true;
      if (u > 0) outAlt[Number(k)] = { alt: v.alt, units: u };
    }
    return { scanned: outScanned, kitProg: outKit, manualPids: outManual, altUse: outAlt, dropped };
  }

  // Once the order and its kit parts are both loaded, put the saved scans back (and only then start saving, so nothing is overwritten).
  useEffect(() => {
    if (!order || stage !== "pick" || kitReadyFor !== order.order_number || hydratedFor === order.order_number) return;
    let sig = JSON.stringify({ scanned: {}, kitProg: {}, manualPids: {} });
    if (savedScans) {
      const r = sanitizeSaved(order, savedScans.data);
      setScanned(r.scanned);
      setKitProg(r.kitProg);
      setManualPids(r.manualPids);
      setAltUse(r.altUse);
      let d = 0;
      let t = 0;
      for (const i of order.items) {
        const u = pickUnits(i);
        if (u <= 0 || i.product_id == null) continue;
        const parts = kitOf(i);
        if (parts) {
          for (const p of parts) {
            const need = pieceNeed(p, u);
            const st = r.kitProg[i.product_id]?.[p.kit_part_id];
            t += need;
            d += Math.min(need, (st?.got ?? 0) + (st?.altGot ?? 0));
          }
        } else {
          t += u;
          d += Math.min(u, (r.scanned[i.product_id] ?? 0) + (r.altUse[i.product_id]?.units ?? 0));
        }
      }
      sig = JSON.stringify({ channel: "Website", order_ref: order.order_number, data: { scanned: r.scanned, kitProg: r.kitProg, manualPids: r.manualPids, altUse: r.altUse }, done: d, total: t });
      lastSig.current = r.dropped ? "" : sig; // when something was dropped, the cleaned copy is saved again
      if (d > 0) {
        const when = new Date(savedScans.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        setFlash({
          kind: r.dropped ? "info" : "success",
          text:
            `Picking on where it was left: ${d} of ${t} parts picked (saved ${savedScans.mine ? "by you" : `by ${savedScans.by ?? "someone"}`}, ${when}). Press Start over to clear them.` +
            (r.dropped ? " Some saved scans no longer match the order and were dropped." : ""),
        });
      }
    } else {
      lastSig.current = "none"; // nothing saved and nothing scanned yet: no need to save an empty order
    }
    setSavedScans(null);
    setHydratedFor(order.order_number);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.order_number, stage, kitReadyFor, hydratedFor, savedScans]);

  function flushSave() {
    const l = pendingSave.current;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!l) return;
    pendingSave.current = null;
    lastSig.current = l.sig;
    api("/inventory/pick-progress", { method: "POST", body: l.body }).catch((e) => {
      lastSig.current = "";
      setFlash({ kind: "error", text: `Your scans could not be saved: ${errMsg(e)}` });
    });
  }

  // Save the scans after every change (a short pause first, so a quick run of scans is one save).
  useEffect(() => {
    if (!order || stage !== "pick" || hydratedFor !== order.order_number) return;
    const body = {
      channel: "Website",
      order_ref: order.order_number,
      data: { scanned, kitProg, manualPids, altUse },
      done: pieceTotals.d,
      total: pieceTotals.t,
    };
    const sig = JSON.stringify(body);
    if (sig === lastSig.current || (body.done === 0 && lastSig.current === "none")) return;
    pendingSave.current = { sig, body };
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushSave, 300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanned, kitProg, manualPids, altUse, order?.order_number, stage, hydratedFor, pieceTotals.d, pieceTotals.t]);

  // Leaving the screen (Back to all orders, another tab, a refresh): send whatever was not saved yet.
  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      const l = pendingSave.current;
      if (l) apiBeacon("/inventory/pick-progress", l.body);
    },
    []
  );

  /** Throw away this order's scans (saved ones too) and begin again. */
  async function startOver() {
    if (!order) return;
    if (!window.confirm("Clear every part scanned so far on this order and start over? Put those parts back on the shelf first if you already pulled them.")) return;
    const num = order.order_number;
    pendingSave.current = null;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    try {
      await api("/inventory/pick-progress/clear", { method: "POST", body: { channel: "Website", order_ref: num } });
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
      return;
    }
    lastSig.current = JSON.stringify({ channel: "Website", order_ref: num, data: { scanned: {}, kitProg: {}, manualPids: {}, altUse: {} }, done: 0, total: pieceTotals.t });
    setScanned({});
    setKitProg({});
    setManualPids({});
    setAltUse({});
    setBatchId(newId());
    setFlash({ kind: "info", text: "Started over. Nothing is scanned on this order." });
    focus();
  }

  async function openOrder(num: string) {
    setFlash(null);
    try {
      const o = await fetchOrder(num);
      let prog: SavedProgress | null = null;
      try {
        const r = await api<{ progress: SavedProgress | null }>(
          `/inventory/pick-progress?channel=Website&order_ref=${encodeURIComponent(o.order_number)}`
        );
        prog = r.progress;
      } catch {
        prog = null; // the order still opens; it just starts with no saved scans
      }
      setSavedScans(prog);
      setKitReadyFor(null);
      setHydratedFor(null);
      lastSig.current = "";
      setOrder(o);
      setScanned({});
      setKitProg({});
      setManualPids({});
      setAltUse({});
      setBatchId(newId());
      resetPanels();
      setRefundAmt(((o.total_cents - o.refunded_cents) / 100).toFixed(2));
      beep(true);
    } catch (e) {
      beep(false);
      setFlash({ kind: "error", text: errMsg(e) });
    }
  }

  /** Re-read the open order from the server, keeping the scans that haven't been committed yet. */
  async function refreshOrder(num: string) {
    const o = await fetchOrder(num);
    setOrder(o);
    setRefundAmt(((o.total_cents - o.refunded_cents) / 100).toFixed(2));
    return o;
  }

  // manualProduct: the part was found by EI SKU / catalog SKU / manufacturer # / label (barcode bad or not set up); it is checked exactly like a scan
  async function handleScan(code: string, manualProduct?: Prod, qtyOverride?: number) {
    const n = qtyOverride ?? perScan; // a manual pick can set its own quantity
    setFlash(null);
    setConfirming(false);
    if (!order) {
      await openOrder(code); // with no order open, the scan box takes the order number
      focus();
      return;
    }
    if (stage !== "pick") {
      beep(false);
      setFlash({ kind: "info", text: "This order isn’t being picked, so there is nothing to scan." });
      return;
    }
    try {
      const r: { found: boolean; product?: Prod } = manualProduct ? { found: true, product: manualProduct } : await lookupCode(code);
      if (!r.found || !r.product) {
        beep(false);
        setFlash({ kind: "error", text: `Barcode ${code} isn’t linked to any part. Link it on the Barcodes tab first.` });
        return;
      }
      const item = order.items.find((i) => i.product_id === r.product!.id);
      if (item && kitOf(item)) {
        beep(false);
        setFlash({ kind: "error", text: `${item.sku} is a kit. Scan each of its pieces (or use Pick manually / Select alternative on a piece).` });
        return;
      }
      if (!item || left(item) === 0) {
        // not a plain line that still needs this part: it may be a piece of a kit on the order
        const kits = order.items.filter((i) => kitOf(i)).map((i) => ({ kitId: i.product_id as number, units: pickUnits(i) }));
        const hit = scanIntoKit(kits, kitParts, kitProg, r.product.id, n, !!manualProduct);
        if (hit && "error" in hit) {
          beep(false);
          setFlash({ kind: "error", text: hit.error });
          return;
        }
        if (hit) {
          setKitProg(hit.prog);
          setPerScan(1);
          beep(true);
          setFlash({ kind: "success", text: hit.text });
          focus();
          return;
        }
        // an approved ALTERNATIVE of a single part on this order: it counts toward that part
        const altHit = scanIntoSingleAlt(
          order.items.filter((i) => i.product_id != null && !kitOf(i)).map((i) => ({ product_id: i.product_id as number, sku: i.sku ?? "", units: pickUnits(i) })),
          singleAlts,
          altUse,
          (pid) => scanned[pid] ?? 0,
          r.product.id,
          n
        );
        if (altHit && "error" in altHit) {
          beep(false);
          setFlash({ kind: "error", text: altHit.error });
          return;
        }
        if (altHit) {
          setAltUse(altHit.prog);
          setPerScan(1);
          beep(true);
          setFlash({ kind: "success", text: altHit.text });
          focus();
          return;
        }
      }
      if (!item) {
        beep(false);
        setFlash({ kind: "error", text: `WRONG PART — ${r.product.sku} (${r.product.title}) is not on this order.` });
        return;
      }
      const remaining = left(item);
      if (n > remaining) {
        beep(false);
        setFlash({
          kind: "error",
          text:
            remaining === 0
              ? `${item.sku} is already fully scanned — that would be an extra unit.`
              : `Only ${remaining} more of ${item.sku} needed on this order.`,
        });
        return;
      }
      setScanned((s) => ({ ...s, [item.product_id as number]: (s[item.product_id as number] ?? 0) + n }));
      if (manualProduct) setManualPids((m) => ({ ...m, [item.product_id as number]: true }));
      setPerScan(1);
      beep(true);
      setFlash({ kind: "success", text: `+${n}  ${item.sku} — ${item.title}` });
    } catch (e) {
      beep(false);
      setFlash({ kind: "error", text: errMsg(e) });
    }
    focus();
  }

  /** Commit the pick: the scanned parts come off the shelf count and the order moves along. */
  async function commitPick() {
    if (!order) return;
    setBusy(true);
    setFlash(null);
    try {
      const r = await api<{ fully_picked: boolean }>("/inventory/ship", {
        method: "POST",
        body: {
          batch_id: batchId,
          order_number: order.order_number,
          partial: !complete,
          lines: Object.entries(scannedEff)
            .filter(([, q]) => q > 0)
            .map(([pid, q]) => {
              const id = Number(pid);
              const parts = kitParts[id];
              if (parts?.length) {
                const prog = kitProg[id] ?? {};
                return { product_id: id, quantity: q, manual: kitHasManual(parts, prog), substitutions: kitSubs(parts, prog) };
              }
              return { product_id: id, quantity: q, manual: !!manualPids[id], ...altLineFields(altUse, id) };
            }),
        },
      });
      setScanned({});
      setKitProg({});
      setManualPids({});
      setAltUse({});
      setBatchId(newId());
      loadList();
      if (r.fully_picked) {
        // Straight on to the shipping stage so the tracking number can be entered.
        await refreshOrder(order.order_number);
        setFlash({ kind: "success", text: `Order ${order.order_number} is fully picked. Enter the tracking number to ship it.` });
      } else {
        setFlash({
          kind: "success",
          text: `Partial pick saved for order ${order.order_number}. It stays open for the rest.`,
        });
        setOrder(null);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.message.startsWith("Already saved")) {
        setFlash({ kind: "success", text: "That pick was already saved the first time." });
        setOrder(null);
        setScanned({});
        setKitProg({});
        setManualPids({});
        setAltUse({});
        setBatchId(newId());
        loadList();
      } else {
        setFlash({ kind: "error", text: errMsg(e) });
      }
    } finally {
      setConfirming(false);
      setBusy(false);
      focus();
    }
  }

  async function submitShort(item: Item) {
    if (!order || item.product_id == null) return;
    const q = parseInt(shortQty, 10);
    const count = shortCount.trim() === "" ? null : parseInt(shortCount, 10);
    if (!Number.isInteger(q) || q < 1 || (count !== null && (!Number.isInteger(count) || count < 0))) {
      setFlash({ kind: "error", text: "Enter how many are missing, and (optionally) the real shelf count as a whole number." });
      return;
    }
    setBusy(true);
    try {
      await api(`/inventory/orders/${encodeURIComponent(order.order_number)}/short`, {
        method: "POST",
        body: { product_id: item.product_id, quantity: q, actual_on_hand: count },
      });
      await refreshOrder(order.order_number);
      loadList();
      setShortFor(null);
      beep(false);
      setFlash({ kind: "info", text: `${item.sku} flagged as short. The order is marked red until it is picked or cancelled.` });
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function markShipped() {
    if (!order) return;
    setBusy(true);
    setFlash(null);
    try {
      await api(`/inventory/orders/${encodeURIComponent(order.order_number)}/shipped`, {
        method: "POST",
        body: { tracking_number: tracking.trim(), carrier: carrier.trim() || null },
      });
      setFlash({ kind: "success", text: `Order ${order.order_number} shipped. Tracking ${tracking.trim()}.` });
      setOrder(null);
      resetPanels();
      loadList();
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  // Staff decide, order by order: drop ship from Automatic Distributors (straight to the customer) or use our own stock.
  // Short parts are ticked by default, but any part not yet picked can be ticked.
  const dropCandidates = order ? order.items.filter((i) => i.product_id != null && left(i) > 0) : [];
  const isDropOn = (i: Item) => dropSel[i.item_id] ?? i.on_hand < i.ordered - i.shipped_before;

  async function makeDropShipPo() {
    if (!order) return;
    const ids = dropCandidates.filter(isDropOn).map((i) => i.product_id as number);
    if (ids.length === 0) {
      setFlash({ kind: "error", text: "Tick at least one part to drop ship." });
      return;
    }
    setBusy(true);
    setFlash(null);
    try {
      const po = await api<{ id: number; po_number: number }>("/purchase-orders/from-web-order", {
        method: "POST",
        body: { order_number: order.order_number, product_ids: ids },
      });
      setDrop({ order_number: order.order_number, id: po.id, po_number: po.po_number });
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function cancelOrder() {
    if (!order) return;
    setBusy(true);
    setFlash(null);
    try {
      const r = await api<{ put_back: number; refundable_cents: number }>(
        `/inventory/orders/${encodeURIComponent(order.order_number)}/cancel`,
        { method: "POST", body: { reason: cancelReason.trim() || null } }
      );
      await refreshOrder(order.order_number);
      setScanned({});
      setKitProg({});
      setManualPids({});
      setAltUse({});
      resetPanels();
      loadList();
      setFlash({
        kind: "success",
        text:
          `Order ${order.order_number} cancelled. The parts are available to sell again` +
          (r.put_back > 0 ? ` and ${r.put_back} picked unit${r.put_back === 1 ? "" : "s"} went back onto the shelf count` : "") +
          `. The customer has NOT been refunded yet.`,
      });
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function refund() {
    if (!order) return;
    const cents = Math.round(parseFloat(refundAmt) * 100);
    if (!Number.isFinite(cents) || cents < 1) {
      setFlash({ kind: "error", text: "Enter the amount to refund, for example 24.99." });
      return;
    }
    setBusy(true);
    setFlash(null);
    try {
      const r = await api<{ left_cents: number }>(`/inventory/orders/${encodeURIComponent(order.order_number)}/refund`, {
        method: "POST",
        body: { amount_cents: cents },
      });
      await refreshOrder(order.order_number);
      setRefundConfirm(false);
      setFlash({
        kind: "success",
        text: `Refunded ${money(cents)} through Stripe.` + (r.left_cents > 0 ? ` ${money(r.left_cents)} is still unrefunded.` : " The order is fully refunded."),
      });
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  const a = order?.ship_to;
  const refundLeft = order ? order.total_cents - order.refunded_cents : 0;
  const flagged = list.filter((o) => o.attention.length > 0);
  const toPick = list.filter((o) => o.attention.length === 0 && o.stage === "pick");
  const toShip = list.filter((o) => o.attention.length === 0 && o.stage === "ship");

  const Row = ({ o }: { o: ToShip }) => (
    <li key={o.order_number} className={o.attention.length ? "bg-red-50" : ""}>
      <button
        type="button"
        onClick={() => openOrder(o.order_number)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm hover:bg-gray-50"
      >
        <span className="min-w-0">
          <span className="font-semibold">{o.order_number}</span>
          <span className="ml-2 text-gray-600">{o.customer_name}</span>
          {o.attention.map((t) => (
            <span key={t} className="mt-1 block text-xs font-semibold text-red-700">
              ⚠ {t}
            </span>
          ))}
        </span>
        <span className="shrink-0 text-gray-500">
          {o.stage === "ship" ? "picked · " : ""}
          {o.units} unit{o.units === 1 ? "" : "s"}
          {o.paid_at ? ` · paid ${new Date(o.paid_at).toLocaleDateString()}` : ""}
        </span>
      </button>
    </li>
  );
  const Group = ({ title, rows, tone }: { title: string; rows: ToShip[]; tone?: "red" }) =>
    rows.length === 0 ? null : (
      <div className="space-y-2">
        <h3 className={`text-sm font-semibold uppercase tracking-wide ${tone === "red" ? "text-red-700" : "text-gray-500"}`}>
          {title} ({rows.length})
        </h3>
        <ul
          className={`divide-y divide-gray-100 rounded-lg border bg-white ${tone === "red" ? "border-red-300" : "border-gray-200"}`}
        >
          {rows.map((o) => (
            <Row key={o.order_number} o={o} />
          ))}
        </ul>
      </div>
    );

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        Scan or type the order number to open it, then scan every part going in the box. Committing the pick takes those
        parts off the shelf count. When everything is picked, enter the tracking number to ship it. A part you can’t find
        or that is damaged can be flagged as short.
      </p>

      <div className="grid items-start gap-3 rounded border border-gray-200 bg-white p-3 md:grid-cols-[1fr_auto]">
        <ScanBox
          ref={scanRef}
          onScan={handleScan}
          placeholder={order ? (stage === "pick" ? "Scan a part…" : "Order open") : "Scan or type the order number…"}
        />
        {order && stage === "pick" && (
          <label className="flex h-14 items-center gap-2 text-sm font-medium text-gray-700">
            <span>Quantity for next scan</span>
            <input
              type="number"
              min={1}
              className="h-14 w-24 rounded-lg border-2 border-gray-400 bg-white px-3 text-center text-lg text-gray-900 focus:border-black focus:outline-none"
              value={perScan}
              onChange={(e) => setPerScan(Math.max(1, parseInt(e.target.value || "1", 10) || 1))}
            />
          </label>
        )}
      </div>

      {order && stage === "pick" && (
        <ManualPick
          qty={perScan}
          onConfirm={(p, n) => void handleScan(p.sku, p, n)}
          {...likelyParts(
            order.items.filter((i) => i.product_id != null && kitOf(i)).map((i) => ({ kitId: i.product_id as number, units: pickUnits(i) })),
            kitParts,
            kitProg,
            order.items.filter((i) => i.product_id != null && !kitOf(i) && left(i) > 0).map((i) => i.product_id as number),
            singleAlts,
          )}
        />
      )}

      {flash && <Notice kind={flash.kind}>{flash.text}</Notice>}

      {!order && embedded ? (
        <p className="text-sm text-gray-500">Opening order…</p>
      ) : !order ? (
        <div className="space-y-4">
          {list.length === 0 ? (
            <p className="rounded border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
              No website orders are waiting.
            </p>
          ) : (
            <>
              <Group title="Needs attention" rows={flagged} tone="red" />
              <Group title="To pick" rows={toPick} />
              <Group title="Picked, ready to ship (needs tracking)" rows={toShip} />
            </>
          )}
          <button className="text-sm underline" onClick={loadList}>
            Refresh list
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4">
            <div className="text-sm">
              <div className="flex flex-wrap items-center gap-2 text-lg font-semibold">
                Order {order.order_number}
                {stage === "pick" && <Badge tone="amber">picking</Badge>}
                {stage === "ship" && <Badge tone="blue">picked · ready to ship</Badge>}
                {stage === "done" && <Badge tone="green">{order.status}</Badge>}
                {stage === "cancelled" && <Badge tone="gray">cancelled</Badge>}
              </div>
              <div>{a?.name ?? order.customer_name}</div>
              <div className="text-gray-600">
                {[a?.line1, a?.line2].filter(Boolean).join(", ")}
                {a?.city ? `, ${a.city}` : ""} {a?.region} {a?.postal_code}
              </div>
              {order.shipping_method && <div className="mt-1 text-gray-600">Ship via: {order.shipping_method}</div>}
              {order.tracking_number && (
                <div className="mt-1 text-gray-600">
                  Tracking: {order.carrier ? `${order.carrier} ` : ""}
                  {order.tracking_number}
                </div>
              )}
              {order.cancelled_at && order.cancel_reason && (
                <div className="mt-1 text-gray-600">Cancel reason: {order.cancel_reason}</div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {stage === "pick" && pieceTotals.d > 0 && (
                <>
                  <Badge tone="amber">{pieceTotals.d} of {pieceTotals.t} picked</Badge>
                  <button className={btn2Cls} onClick={() => void startOver()}>
                    Start over
                  </button>
                </>
              )}
              <button
                className={btn2Cls}
                onClick={() => {
                  flushSave();
                  const kept = stage === "pick" ? pieceTotals.d : 0;
                  setOrder(null);
                  setScanned({});
                  setKitProg({});
                  setManualPids({});
                  setAltUse({});
                  resetPanels();
                  setFlash({
                    kind: "info",
                    text: kept > 0 ? `Order closed. Your ${kept} scanned parts are saved: open the order again to carry on.` : "Order closed.",
                  });
                  loadList();
                  focus();
                }}
              >
                Close order
              </button>
            </div>
          </div>

          {order.attention.length > 0 && (
            <div className="rounded-lg border-2 border-red-400 bg-red-50 p-3 text-sm font-semibold text-red-800">
              {order.attention.map((t) => (
                <div key={t}>⚠ {t}</div>
              ))}
              <div className="mt-1 font-normal text-red-700">
                Decide whether to wait for stock (mark the part On order on the Stock tab) or cancel this order.
              </div>
            </div>
          )}

          {stage === "pick" && dropCandidates.length > 0 && (
            <div className="space-y-2 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm">
              {drop && drop.order_number === order.order_number ? (
                <div>
                  Drop ship PO <b>{drop.po_number}</b> was made for this order. An owner or admin places it on{" "}
                  <a className="underline" href={`/admin/distributors/autodist?po=${drop.id}`}>
                    Distributors &gt; Automatic Distributors &gt; Orders
                  </a>
                  , where the address and parts are checked before it is sent.
                </div>
              ) : (
                <>
                  <div className="font-medium">Drop ship or use our stock?</div>
                  <div className="text-gray-700">
                    To order parts from Automatic Distributors shipping straight to this customer, tick them below. Otherwise
                    leave this alone and pick from the shelf (or wait for stock). Parts that are short are ticked for you.
                  </div>
                  <ul className="space-y-1">
                    {dropCandidates.map((i) => (
                      <li key={i.item_id}>
                        <label className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={isDropOn(i)}
                            onChange={(e) => setDropSel((d) => ({ ...d, [i.item_id]: e.target.checked }))}
                          />
                          <span>
                            {i.sku ?? i.title} × {i.ordered - i.shipped_before}
                            <span className="text-gray-500"> · shelf count {i.on_hand}</span>
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                  <button className={btn2Cls} disabled={busy} onClick={() => void makeDropShipPo()}>
                    Make drop ship PO for the ticked parts
                  </button>
                </>
              )}
            </div>
          )}

          <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
            {order.items.map((i) => {
              const done = i.product_id != null && left(i) === 0;
              const got = i.product_id != null ? i.shipped_before + (scannedEff[i.product_id] ?? 0) : 0;
              const canFlag = stage === "pick" && i.product_id != null && !done;
              return (
                <li key={i.item_id} className={`px-4 py-3 ${done ? "bg-green-50" : i.short_qty > 0 ? "bg-red-50" : ""}`}>
                  <div className="flex items-center gap-3">
                    {i.thumb ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={i.thumb} alt="" className="h-14 w-14 rounded border border-gray-200 object-contain" />
                    ) : (
                      <div className="h-14 w-14 rounded border border-gray-200 bg-gray-50" />
                    )}
                    <div className="min-w-0 flex-1 text-sm">
                      <div className="font-medium">{i.title}</div>
                      <div className="text-xs text-gray-500">
                        {i.sku ?? "no linked product"}
                        {` · Bin/Shelf ${i.bin_location ?? "Nothing saved"}`}
                        {stage === "pick" && !i.wh ? ` · shelf count ${i.on_hand}` : ""}
                        {stage === "pick" && i.wh && <span className="ml-3"><WarehouseCount wh={i.wh} /></span>}
                      </div>
                      {i.product_id == null && (
                        <div className="text-xs text-red-700">This line has no product attached, so it can’t be scanned.</div>
                      )}
                      {i.short_qty > 0 && (
                        <div className="text-xs font-semibold text-red-700">SHORT: {i.short_qty} could not be found or was damaged</div>
                      )}
                    </div>
                    <div className="text-right">
                      <div className="text-xl font-semibold">
                        {got} / {i.ordered}
                      </div>
                      {done ? <Badge tone="green">done</Badge> : <Badge tone="amber">{left(i)} to go</Badge>}
                    </div>
                  </div>
                  {stage === "pick" && i.product_id != null && pickUnits(i) > 0 && kitOf(i) && (
                    <div className="mt-2 pl-[68px]">
                      <KitPieceList
                        kitId={i.product_id}
                        kitSku={i.sku ?? ""}
                        kitTitle={i.title}
                        units={pickUnits(i)}
                        parts={kitOf(i)!}
                        prog={kitProg[i.product_id] ?? {}}
                        onChange={(next) => setKitProg((k) => ({ ...k, [i.product_id as number]: next }))}
                      />
                    </div>
                  )}
                  {stage === "pick" && i.product_id != null && pickUnits(i) > 0 && !kitOf(i) && (
                    <div className="mt-2 pl-[68px]">
                      <SingleAltPanel
                        productId={i.product_id}
                        sku={i.sku ?? ""}
                        left={left(i)}
                        use={altUse[i.product_id]}
                        onUse={(u) => setAltUse((a) => ({ ...a, [i.product_id as number]: u }))}
                        onUndo={() =>
                          setAltUse((a) => {
                            const { [i.product_id as number]: _gone, ...rest } = a;
                            return rest;
                          })
                        }
                      />
                    </div>
                  )}
                  {canFlag && (
                    <div className="mt-2 pl-[68px]">
                      {shortFor === i.product_id ? (
                        <div className="flex flex-wrap items-end gap-2 rounded border border-red-200 bg-white p-2 text-sm">
                          <label className="text-xs font-medium text-gray-700">
                            <span className="block">How many can’t you find?</span>
                            <input
                              type="number"
                              min={1}
                              max={left(i)}
                              className={`${inputCls} w-24`}
                              value={shortQty}
                              onChange={(e) => setShortQty(e.target.value)}
                            />
                          </label>
                          <label className="text-xs font-medium text-gray-700">
                            <span className="block">Real shelf count (optional)</span>
                            <input
                              type="number"
                              min={0}
                              className={`${inputCls} w-28`}
                              value={shortCount}
                              placeholder={`now ${i.on_hand}`}
                              onChange={(e) => setShortCount(e.target.value)}
                            />
                          </label>
                          <button className={dangerCls} disabled={busy} onClick={() => submitShort(i)}>
                            Flag as short
                          </button>
                          <button className={btn2Cls} disabled={busy} onClick={() => setShortFor(null)}>
                            Never mind
                          </button>
                        </div>
                      ) : (
                        <button
                          className="text-xs font-medium text-red-700 underline"
                          onClick={() => {
                            setShortFor(i.product_id);
                            setShortQty(String(Math.max(1, left(i))));
                            setShortCount("");
                          }}
                        >
                          Can’t find it / damaged
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {/* ---------------- step 1: pick ---------------- */}
          {stage === "pick" && (
            <div className="flex flex-wrap items-center gap-3">
              {!confirming ? (
                <button className={btnCls} disabled={busy || (scannedUnits === 0 && !complete)} onClick={() => setConfirming(true)}>
                  {complete
                    ? "Commit pick"
                    : scannedUnits === 0
                    ? "Scan items to pick"
                    : `Commit partial pick (${scannedUnits} scanned, ${totalLeft} not yet)`}
                </button>
              ) : (
                <>
                  <span className="text-sm font-medium">
                    {complete
                      ? `Commit the pick for order ${order.order_number}? The parts come off the shelf count and the order moves on to shipping.`
                      : `Only ${scannedUnits} of the units are scanned. Commit a partial pick and keep the order open?`}
                  </span>
                  <button className={btnCls} disabled={busy} onClick={commitPick}>
                    {busy ? "Saving…" : "Yes"}
                  </button>
                  <button className={btn2Cls} disabled={busy} onClick={() => setConfirming(false)}>
                    Go back
                  </button>
                </>
              )}
              {scannable.length < order.items.length && (
                <span className="text-sm text-amber-700">Some lines can’t be scanned; they will need a partial pick.</span>
              )}
            </div>
          )}

          {/* ---------------- step 2: ship ---------------- */}
          {stage === "ship" && (
            <div className="space-y-3 rounded-lg border border-blue-200 bg-blue-50 p-4">
              <div className="text-sm font-semibold text-blue-900">Every part is picked. Enter the tracking number to ship it.</div>
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-sm font-medium text-gray-700">
                  <span className="block">Carrier (optional)</span>
                  <input className={`${inputCls} w-40`} value={carrier} placeholder="USPS, UPS…" onChange={(e) => setCarrier(e.target.value)} />
                </label>
                <label className="min-w-[16rem] flex-1 text-sm font-medium text-gray-700">
                  <span className="block">Tracking number</span>
                  <input className={inputCls} value={tracking} onChange={(e) => setTracking(e.target.value)} />
                </label>
                <button className={btnCls} disabled={busy || tracking.trim().length < 3} onClick={markShipped}>
                  {busy ? "Saving…" : "Mark shipped"}
                </button>
              </div>
            </div>
          )}

          {/* ---------------- cancel (paid orders that haven't shipped) ---------------- */}
          {(stage === "pick" || stage === "ship") && (
            <div className="rounded-lg border border-gray-200 bg-white p-4">
              {!cancelling ? (
                <button className={dangerCls} onClick={() => setCancelling(true)}>
                  Cancel this order…
                </button>
              ) : (
                <div className="space-y-3 text-sm">
                  <div className="font-semibold text-red-800">Cancel order {order.order_number}?</div>
                  <p className="text-gray-700">
                    The parts that haven’t been picked are released and can be sold again.
                    {pickedUnits > 0
                      ? ` ${pickedUnits} unit${pickedUnits === 1 ? "" : "s"} already picked will be added back to the shelf count, so put them back on the shelf.`
                      : ""}{" "}
                    This does not refund the customer; you can do that next.
                  </p>
                  <label className="block max-w-md text-sm font-medium text-gray-700">
                    <span className="block">Reason (optional)</span>
                    <input className={inputCls} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
                  </label>
                  <div className="flex gap-2">
                    <button className={dangerCls} disabled={busy} onClick={cancelOrder}>
                      {busy ? "Cancelling…" : "Yes, cancel the order"}
                    </button>
                    <button className={btn2Cls} disabled={busy} onClick={() => setCancelling(false)}>
                      Keep the order
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ---------------- refund (owner / admin) ---------------- */}
          {(stage === "cancelled" || stage === "done") && order.paid_at && (
            <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-4 text-sm">
              <div className="font-semibold">Refund</div>
              <div className="text-gray-700">
                Order total {money(order.total_cents)} · refunded so far {money(order.refunded_cents)}
              </div>
              {!isAdmin ? (
                <div className="text-gray-500">Only an owner or admin can refund through Stripe.</div>
              ) : !order.pays_by_stripe ? (
                <div className="text-gray-500">This order wasn’t paid through Stripe on the website, so it can’t be refunded here.</div>
              ) : refundLeft <= 0 ? (
                <div className="font-medium text-green-800">Fully refunded.</div>
              ) : !refundConfirm ? (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="text-xs font-medium text-gray-700">
                    <span className="block">Amount to refund ($)</span>
                    <input
                      className={`${inputCls} w-32`}
                      value={refundAmt}
                      inputMode="decimal"
                      onChange={(e) => setRefundAmt(e.target.value)}
                    />
                  </label>
                  <button className={dangerCls} onClick={() => setRefundConfirm(true)}>
                    Refund through Stripe…
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-red-800">
                    Send {money(Math.round((parseFloat(refundAmt) || 0) * 100))} back to the customer’s card? This can’t be undone.
                  </span>
                  <button className={dangerCls} disabled={busy} onClick={refund}>
                    {busy ? "Refunding…" : "Yes, refund"}
                  </button>
                  <button className={btn2Cls} disabled={busy} onClick={() => setRefundConfirm(false)}>
                    Go back
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
