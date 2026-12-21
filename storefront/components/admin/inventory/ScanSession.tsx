"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, apiBeacon, ApiError, errMsg } from "../../../lib/adminApi";
import { Notice, btnCls, btn2Cls, inputCls, Field } from "../ui";
import { useAccess } from "../AdminAccess";
import ScanBox from "./ScanBox";
import UnknownCode from "./UnknownCode";
import EbayDropShip from "./EbayDropShip";
import { beep, lookupCode, newId, useLines, type Prod } from "./shared";
import ManualPick, { likelyParts } from "./ManualPick";
import { ProductThumb } from "../EbayOrderActions";
import { SingleAltBody, SingleAltNote, altLineFields, loadSingleAlts, scanIntoSingleAlt, type SingleAltProg, type SingleAlts } from "./SingleAlt";
import KitPieceList, { kitDone, kitHasManual, kitSubs, loadKitParts, pieceNeed, scanIntoKit, type KitParts, type KitProg } from "./KitPieces";
import WarehouseCount, { type Wh } from "./WarehouseCount";

type ShipItem = { product_id: number; sku: string; custom_label?: string | null; wh?: Wh | null; title: string; units: number; is_kit: boolean; thumb?: string | null; bin_location?: string | null };

type Flash = { kind: "success" | "error" | "info"; text: string };

/** What is saved on the server while an eBay / Amazon order is being picked (inventory/pick-progress). */
type SavedLine = { product: Prod; qty: number; barcodeId: number | null };
type SavedScans = { lines: SavedLine[]; kitProg: Record<string, KitProg>; manualPids: Record<string, boolean>; altUse?: SingleAltProg };
type SavedProgress = { data: SavedScans; done: number; total: number; by: string | null; at: string; mine: boolean };

/**
 * Receive: scan parts in, then Commit to add them to stock.
 * Ship (eBay / other): scan parts going out on an order that isn't on the website, then Commit
 * to record it. Nothing is saved until Commit, and Commit is applied only once.
 */
export default function ScanSession({
  mode,
  active,
  initialReference = "",
  onCommitted,
  strict = false,
  progressChannel,
  shippedAtEbay = false,
}: {
  mode: "receive" | "ship-other";
  active: boolean;
  /** The order number to start with (opened from the combined order queue). */
  initialReference?: string;
  onCommitted?: () => void;
  /** eBay open-order screen: shows the order's parts with pictures, accepts only parts that are on the order, and keeps
      Commit locked until every part is scanned (or entered by hand) in full. The order number cannot be changed. */
  strict?: boolean;
  /** Set for an order opened from the order queue ("eBay" or "Amazon"): the scans are saved as they are made, so leaving the
      order or refreshing does not lose them, and the queue shows how far the pick got. */
  progressChannel?: "eBay" | "Amazon";
  /** eBay already shows this order as shipped: there is no label to buy after the commit, so the "label comes next" words are left out. */
  shippedAtEbay?: boolean;
}) {
  const { can } = useAccess();
  const receive = mode === "receive";
  const scanRef = useRef<HTMLInputElement>(null);
  const { lines, add, setQty, remove, clear, setAll, units: lineUnits } = useLines();
  // eBay / Amazon orders: the order's kits are picked piece by piece. A kit counts as picked only when every piece is scanned,
  // entered manually (damaged barcode) or replaced by an approved alternative.
  const [shipItems, setShipItems] = useState<ShipItem[]>([]);
  const [kitParts, setKitParts] = useState<KitParts>({});
  const [kitProg, setKitProg] = useState<Record<number, KitProg>>({});
  const [manualPids, setManualPids] = useState<Record<number, boolean>>({});
  // a single part (not a kit) filled from an approved alternative: by the ORDERED part's id. singleAlts = the approved alternatives of each.
  const [altUse, setAltUse] = useState<SingleAltProg>({});
  const [singleAlts, setSingleAlts] = useState<SingleAlts>({});
  const [openAlt, setOpenAlt] = useState<number | null>(null); // the part whose alternative picker is open (shown as a gray row attached under it)
  const altUnits = (pid: number) => altUse[pid]?.units ?? 0;
  const altList = Object.entries(altUse).filter(([, u]) => u.units > 0);
  const kitItems = shipItems.filter((i) => (kitParts[i.product_id]?.length ?? 0) > 0);
  const doneKits = kitItems.filter((i) => kitDone(kitParts[i.product_id], i.units, kitProg[i.product_id] ?? {}));
  const units = lineUnits + doneKits.reduce((n, i) => n + i.units, 0) + altList.reduce((n, [, u]) => n + u.units, 0);
  const [batchId, setBatchId] = useState(newId);
  const [perScan, setPerScan] = useState(1);
  const [keepQty, setKeepQty] = useState(false);
  const [reference, setReference] = useState(initialReference);
  const [note, setNote] = useState("");
  const [unknown, setUnknown] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // saved scans: fetched when the order opens, put back once the order's parts and kit pieces are loaded, then saved after every change
  const saveOn = !!progressChannel && !receive && !!initialReference;
  const [savedScans, setSavedScans] = useState<SavedProgress | null | undefined>(undefined); // undefined = not fetched yet
  const [shipReadyFor, setShipReadyFor] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const lastSig = useRef("");
  const pendingSave = useRef<{ sig: string; body: Record<string, unknown> } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const focus = () => setTimeout(() => scanRef.current?.focus(), 0);
  useEffect(() => {
    if (active) scanRef.current?.focus();
  }, [active]);

  const loadShipLines = useCallback(async (ref: string) => {
    if (!ref.trim()) {
      setShipItems([]);
      setKitParts({});
      return;
    }
    try {
      const r = await api<{ items: ShipItem[] }>(`/inventory/ship-lines?reference=${encodeURIComponent(ref.trim())}`);
      setShipItems(r.items);
      const kits = r.items.filter((i) => i.is_kit);
      const rows = await Promise.all(kits.map((i) => loadKitParts(i.product_id).then((parts) => [i.product_id, parts] as const).catch(() => [i.product_id, []] as const)));
      setKitParts(Object.fromEntries(rows.filter(([, parts]) => parts.length > 0)));
      const singles = r.items.filter((i) => !i.is_kit);
      const alts = await Promise.all(singles.map((i) => loadSingleAlts(i.product_id).then((a) => [i.product_id, a] as const).catch(() => [i.product_id, []] as const)));
      setSingleAlts(Object.fromEntries(alts));
    } catch {
      setShipItems([]); // an order number we don't know: plain scanning, as before
      setKitParts({});
      setSingleAlts({});
    }
    setShipReadyFor(ref.trim());
  }, []);

  // The scans saved on this order, fetched once when it opens.
  useEffect(() => {
    if (!saveOn) return;
    let live = true;
    api<{ progress: SavedProgress | null }>(`/inventory/pick-progress?channel=${progressChannel}&order_ref=${encodeURIComponent(initialReference)}`)
      .then((r) => live && setSavedScans(r.progress))
      .catch(() => live && setSavedScans(null)); // the order still opens; it just starts with no saved scans
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveOn, progressChannel, initialReference]);
  useEffect(() => {
    if (receive) return;
    setKitProg({}); // a different order number: the kit progress belongs to the old one
    setAltUse({});
    const t = setTimeout(() => void loadShipLines(reference), 400);
    return () => clearTimeout(t);
  }, [receive, reference, loadShipLines]);

  /** A part scanned (or picked by hand): a plain line, or a piece of a kit on this order. Returns false if it was refused. */
  function place(product: Prod, barcodeId: number | null, manual: boolean, qtyOverride?: number): boolean {
    const n = qtyOverride ?? perScan; // a manual pick can set its own quantity
    const item = shipItems.find((i) => i.product_id === product.id);
    if (item && kitParts[item.product_id]?.length) {
      beep(false);
      setFlash({ kind: "error", text: `${item.sku} is a kit. Scan each of its pieces (or use Pick manually / Select alternative on a piece).` });
      return false;
    }
    if (!item) {
      const hit = scanIntoKit(kitItems.map((i) => ({ kitId: i.product_id, units: i.units })), kitParts, kitProg, product.id, n, manual);
      if (hit && "error" in hit) {
        beep(false);
        setFlash({ kind: "error", text: hit.error });
        return false;
      }
      if (hit) {
        setKitProg(hit.prog);
        beep(true);
        setFlash({ kind: "success", text: hit.text });
        if (!keepQty) setPerScan(1);
        return true;
      }
      // an approved ALTERNATIVE of a single part on this order was scanned: it counts toward that part
      const altHit = scanIntoSingleAlt(shipItems.filter((i) => !isKitItem(i)), singleAlts, altUse, qtyOf, product.id, n);
      if (altHit && "error" in altHit) {
        beep(false);
        setFlash({ kind: "error", text: altHit.error });
        return false;
      }
      if (altHit) {
        setAltUse(altHit.prog);
        beep(true);
        setFlash({ kind: "success", text: altHit.text });
        if (!keepQty) setPerScan(1);
        return true;
      }
    }
    if (strict && !receive) {
      if (shipItems.length === 0) {
        beep(false);
        setFlash({ kind: "error", text: "This order's parts are not loaded, so nothing can be added yet. Press Reload order." });
        return false;
      }
      if (!item) {
        beep(false);
        setFlash({ kind: "error", text: `${product.sku} is not on this order. Put it back.` });
        return false;
      }
      const have = lines.find((l) => l.product.id === product.id)?.qty ?? 0;
      if (have + altUnits(item.product_id) + n > item.units) {
        beep(false);
        setFlash({ kind: "error", text: `This order needs only ${item.units} of ${item.sku}, and ${have + altUnits(item.product_id)} ${have + altUnits(item.product_id) === 1 ? "is" : "are"} already scanned.` });
        return false;
      }
    }
    add(product, n, barcodeId);
    if (manual) setManualPids((m) => ({ ...m, [product.id]: true }));
    beep(true);
    setFlash({ kind: "success", text: `+${n}  ${product.sku} — ${product.title}${manual ? " (manual)" : ""}` });
    if (!keepQty) setPerScan(1);
    return true;
  }

  async function handleScan(code: string) {
    setFlash(null);
    setConfirming(false);
    try {
      const r = await lookupCode(code);
      if (!r.found || !r.product) {
        beep(false);
        setUnknown(code);
        return;
      }
      setUnknown(null);
      place(r.product, r.barcode?.id ?? null, false);
    } catch (e) {
      beep(false);
      setFlash({ kind: "error", text: errMsg(e) });
    }
    focus();
  }

  const badQty = lines.some((l) => !Number.isInteger(l.qty) || l.qty < 1);
  const needsRef = !receive && !reference.trim();

  // Strict (eBay open order): the order is complete only when every part is scanned in full and nothing else was added.
  const qtyOf = (pid: number) => lines.find((l) => l.product.id === pid)?.qty ?? 0;
  const isKitItem = (i: ShipItem) => (kitParts[i.product_id]?.length ?? 0) > 0;
  const itemDone = (i: ShipItem) =>
    isKitItem(i) ? kitDone(kitParts[i.product_id], i.units, kitProg[i.product_id] ?? {}) : qtyOf(i.product_id) + altUnits(i.product_id) === i.units;
  const doneCount = shipItems.filter(itemDone).length;
  const offOrder = lines.some((l) => !shipItems.some((i) => i.product_id === l.product.id));
  const orderComplete = shipItems.length > 0 && doneCount === shipItems.length && !offOrder;
  const blocked = strict && !receive && !orderComplete;

  // How far the pick is, in parts (a kit counts by its pieces): saved with the scans and shown on the order list.
  const progressTotals = (() => {
    let d = 0;
    let t = 0;
    for (const i of shipItems) {
      if (isKitItem(i)) {
        const prog = kitProg[i.product_id] ?? {};
        for (const p of kitParts[i.product_id]) {
          const need = pieceNeed(p, i.units);
          const st = prog[p.kit_part_id];
          t += need;
          d += Math.min(need, (st?.got ?? 0) + (st?.altGot ?? 0));
        }
      } else {
        t += i.units;
        d += Math.min(i.units, qtyOf(i.product_id) + altUnits(i.product_id));
      }
    }
    return { d, t };
  })();
  const saving = saveOn && reference.trim() === initialReference.trim();

  // Once the order's parts and kit pieces are loaded, put the saved scans back (and only then start saving, so nothing is overwritten).
  useEffect(() => {
    if (!saveOn || hydrated || savedScans === undefined || shipReadyFor !== initialReference.trim()) return;
    if (savedScans) {
      let dropped = false;
      const keptLines: SavedLine[] = [];
      for (const l of savedScans.data.lines ?? []) {
        const item = shipItems.find((i) => i.product_id === l.product?.id);
        if (!item || isKitItem(item)) {
          dropped = true;
          continue;
        }
        const q = Math.min(Number(l.qty) || 0, item.units);
        if (q < Number(l.qty)) dropped = true;
        if (q > 0) keptLines.push({ product: l.product, qty: q, barcodeId: l.barcodeId ?? null });
      }
      const keptKit: Record<number, KitProg> = {};
      for (const [k, prog] of Object.entries(savedScans.data.kitProg ?? {})) {
        const item = shipItems.find((i) => i.product_id === Number(k));
        const parts = kitParts[Number(k)];
        if (!item || !parts) {
          dropped = true;
          continue;
        }
        const next: KitProg = {};
        for (const part of parts) {
          const st = prog[part.kit_part_id];
          if (!st) continue;
          const need = pieceNeed(part, item.units);
          const got = Math.min(st.got, need);
          const altGot = Math.min(st.altGot, need - got);
          if (got < st.got || altGot < st.altGot) dropped = true;
          if (got + altGot > 0) next[part.kit_part_id] = { ...st, got, altGot, alt: altGot > 0 ? st.alt : null };
        }
        if (Object.keys(prog).some((pid) => !parts.some((p) => String(p.kit_part_id) === pid))) dropped = true;
        if (Object.keys(next).length > 0) keptKit[Number(k)] = next;
      }
      const keptAlt: SingleAltProg = {};
      for (const [k, v] of Object.entries(savedScans.data.altUse ?? {})) {
        const item = shipItems.find((i) => i.product_id === Number(k));
        if (!item || isKitItem(item) || !v?.alt) {
          dropped = true;
          continue;
        }
        const have = keptLines.find((l) => l.product.id === item.product_id)?.qty ?? 0;
        const u = Math.min(Number(v.units) || 0, item.units - have);
        if (u < Number(v.units)) dropped = true;
        if (u > 0) keptAlt[item.product_id] = { alt: v.alt, units: u };
      }
      const keptManual: Record<number, boolean> = {};
      for (const k of Object.keys(savedScans.data.manualPids ?? {})) if (keptLines.some((l) => l.product.id === Number(k))) keptManual[Number(k)] = true;
      setAll(keptLines);
      setKitProg(keptKit);
      setManualPids(keptManual);
      setAltUse(keptAlt);
      let d = 0;
      let t = 0;
      for (const i of shipItems) {
        const parts = kitParts[i.product_id];
        if (parts?.length) {
          for (const p of parts) {
            const need = pieceNeed(p, i.units);
            const st = keptKit[i.product_id]?.[p.kit_part_id];
            t += need;
            d += Math.min(need, (st?.got ?? 0) + (st?.altGot ?? 0));
          }
        } else {
          t += i.units;
          d += Math.min(i.units, (keptLines.find((l) => l.product.id === i.product_id)?.qty ?? 0) + (keptAlt[i.product_id]?.units ?? 0));
        }
      }
      // when something was dropped, the cleaned copy is saved again by the effect below
      lastSig.current = dropped ? "" : JSON.stringify({ channel: progressChannel, order_ref: initialReference.trim(), data: { lines: keptLines, kitProg: keptKit, manualPids: keptManual, altUse: keptAlt }, done: d, total: t });
      if (d > 0) {
        const when = new Date(savedScans.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        setFlash({
          kind: dropped ? "info" : "success",
          text:
            `Picking on where it was left: ${d} of ${t} parts picked (saved ${savedScans.mine ? "by you" : `by ${savedScans.by ?? "someone"}`}, ${when}). Press Clear everything to start over.` +
            (dropped ? " Some saved scans no longer match the order and were dropped." : ""),
        });
      }
    } else {
      lastSig.current = "none"; // nothing saved and nothing scanned yet: no need to save an empty order
    }
    setHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveOn, hydrated, savedScans, shipReadyFor, shipItems, kitParts]);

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
    if (!saving || !hydrated || shipItems.length === 0) return;
    const body = {
      channel: progressChannel as string,
      order_ref: initialReference.trim(),
      data: { lines, kitProg, manualPids, altUse },
      done: progressTotals.d,
      total: progressTotals.t,
    };
    const sig = JSON.stringify(body);
    if (sig === lastSig.current || (body.done === 0 && lastSig.current === "none")) return;
    pendingSave.current = { sig, body };
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushSave, 300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, kitProg, manualPids, altUse, saving, hydrated, shipItems, progressTotals.d, progressTotals.t]);

  // Leaving the screen (Back to all orders, another tab, a refresh): send whatever was not saved yet.
  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      const l = pendingSave.current;
      if (l) apiBeacon("/inventory/pick-progress", l.body);
    },
    []
  );

  /** Clear every scan on screen, and the saved copy too. */
  async function clearAll() {
    if (saving) {
      pendingSave.current = null;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      try {
        await api("/inventory/pick-progress/clear", { method: "POST", body: { channel: progressChannel, order_ref: initialReference.trim() } });
      } catch (e) {
        setFlash({ kind: "error", text: errMsg(e) });
        return;
      }
      lastSig.current = "none";
    }
    clear();
    setKitProg({});
    setManualPids({});
    setAltUse({});
    setFlash({ kind: "info", text: saving ? "Cleared. Nothing is scanned on this order." : "Cleared. Nothing was saved." });
    focus();
  }

  async function commit() {
    setBusy(true);
    setFlash(null);
    try {
      await api(receive ? "/inventory/receive" : "/inventory/ship", {
        method: "POST",
        body: {
          batch_id: batchId,
          reference: reference.trim() || null,
          note: note.trim() || null,
          ...(receive ? {} : { order_number: null }),
          lines: [
            // a part filled partly by scan and partly from its alternative is ONE line: both together, with how many came from the alternative
            ...lines.map((l) => ({ product_id: l.product.id, quantity: l.qty + altUnits(l.product.id), barcode_id: l.barcodeId, manual: !!manualPids[l.product.id], ...altLineFields(altUse, l.product.id) })),
            ...altList
              .filter(([pid]) => !lines.some((l) => l.product.id === Number(pid)))
              .map(([pid, u]) => ({ product_id: Number(pid), quantity: u.units, manual: false, ...altLineFields(altUse, Number(pid)) })),
            ...doneKits.map((i) => {
              const prog = kitProg[i.product_id] ?? {};
              return { product_id: i.product_id, quantity: i.units, manual: kitHasManual(kitParts[i.product_id], prog), substitutions: kitSubs(kitParts[i.product_id], prog) };
            }),
          ],
        },
      });
      setFlash({
        kind: "success",
        text: receive
          ? `Received ${units} unit${units === 1 ? "" : "s"}. Stock counts are updated.`
          : strict
            ? `Parts committed for ${reference.trim()}. Next: open the eBay label.`
            : `Committed ${units} unit${units === 1 ? "" : "s"} for ${reference.trim()}. NOT FINISHED: enter the tracking number below and press Mark shipped (or go back to cancel).`,
      });
      pendingSave.current = null; // the server drops the saved scans when the pick is committed
      if (saveTimer.current) clearTimeout(saveTimer.current);
      lastSig.current = "none";
      clear();
      setKitProg({});
      setManualPids({});
      setAltUse({});
      void loadShipLines(reference);
      setReference(initialReference);
      setNote("");
      setBatchId(newId());
      onCommitted?.();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.message.startsWith("Already saved")) {
        // The first try got through but the answer was lost; don't leave a stale list on screen.
        setFlash({ kind: "success", text: "That batch was already saved the first time. Nothing was added twice." });
        pendingSave.current = null;
        if (saveTimer.current) clearTimeout(saveTimer.current);
        lastSig.current = "none";
        clear();
        setKitProg({});
        setManualPids({});
        setAltUse({});
        void loadShipLines(reference);
        setBatchId(newId());
        onCommitted?.();
      } else {
        setFlash({ kind: "error", text: errMsg(e) });
      }
    } finally {
      setConfirming(false);
      setBusy(false);
      focus();
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        {receive
          ? "Scan the shelf label or the box label of each part that arrived. Scan the same part again to add one more, or type a quantity in the box on the right before you scan. Nothing changes in stock until you press Commit."
          : strict
            ? "Scan each part on this order, or enter it by hand if the barcode will not scan. When every part is checked off, press Commit." + (shippedAtEbay ? "" : " The eBay label comes next.")
            : "For an eBay (or other non-website) sale: scan each part you pack. This records what left the shelf. It does not subtract stock again, because the sale already did."}
      </p>

      <div className="grid items-start gap-3 md:grid-cols-[1fr_auto]">
        <ScanBox ref={scanRef} onScan={handleScan} />
        <div className="flex h-14 items-center gap-3">
          <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
            <span>Quantity for next scan</span>
            <input
              type="number"
              min={1}
              className="h-14 w-24 rounded-lg border-2 border-gray-400 bg-white px-3 text-center text-lg text-gray-900 focus:border-black focus:outline-none"
              value={perScan}
              onChange={(e) => setPerScan(Math.max(1, parseInt(e.target.value || "1", 10) || 1))}
            />
          </label>
          <label className="flex items-center gap-1.5 text-xs text-gray-600">
            <input type="checkbox" checked={keepQty} onChange={(e) => setKeepQty(e.target.checked)} />
            keep
          </label>
        </div>
      </div>

      {!receive && can("inventory.purchase") && <EbayDropShip
        initialOrder={reference}
        picked={Object.fromEntries([
          ...Object.entries(altUse).map(([pid, u]) => [`${pid}:0`, u.alt.product_id] as const),
          ...Object.entries(kitProg).flatMap(([kit, prog]) =>
            Object.entries(prog).flatMap(([part, s]) => (s.alt && s.altGot > 0 ? [[`${kit}:${part}`, s.alt.product_id] as const] : [])),
          ),
        ])}
      />}

      {strict && !receive && (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <div className="flex items-center justify-between border-b border-gray-100 bg-gray-50 px-3 py-2 text-xs font-semibold uppercase text-gray-500">
            <span>Parts on this order</span>
            <span>
              {doneCount} of {shipItems.length} done
            </span>
          </div>
          {shipItems.length === 0 ? (
            <div className="flex flex-wrap items-center gap-3 px-3 py-4 text-sm text-gray-600">
              <span>No parts to pick were found on this order. If you just committed, the next step appears in a moment.</span>
              <button type="button" className={btn2Cls} onClick={() => void loadShipLines(reference)}>
                Reload order
              </button>
            </div>
          ) : (
            <table className="w-full text-left text-sm">
              <tbody className="divide-y divide-gray-100">
                {shipItems.map((i) => {
                  const done = itemDone(i);
                  const altLeft = i.units - qtyOf(i.product_id) - altUnits(i.product_id);
                  const pickerOpen = !isKitItem(i) && openAlt === i.product_id && altLeft > 0;
                  return (
                    <Fragment key={i.product_id}>
                    <tr className={done ? "bg-green-50" : ""}>
                      <td className="w-20 px-3 py-2">
                        <ProductThumb src={i.thumb ?? null} />
                      </td>
                      <td className="px-3 py-2">
                        <div className="font-medium">{i.title}</div>
                        <div className="text-xs text-gray-500">{i.sku}</div>
                        {i.custom_label && <div className="break-all text-xs font-medium text-blue-700">{i.custom_label}</div>}
                        {!isKitItem(i) && (
                          <SingleAltNote
                            left={altLeft}
                            use={altUse[i.product_id]}
                            open={pickerOpen}
                            onToggle={() => setOpenAlt(openAlt === i.product_id ? null : i.product_id)}
                            onUndo={() =>
                              setAltUse((a) => {
                                const { [i.product_id]: _gone, ...rest } = a;
                                return rest;
                              })
                            }
                          />
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-gray-500">
                        {/* a kit has no Bin/Shelf of its own: its pieces show theirs below */}
                        {!isKitItem(i) && <WarehouseCount wh={i.wh} bin={i.bin_location ?? null} showBin />}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right font-semibold">
                        {isKitItem(i) ? (done ? "All pieces done" : `Kit × ${i.units}: scan its pieces below`) : `${qtyOf(i.product_id) + altUnits(i.product_id)} of ${i.units}`}
                      </td>
                      <td className="w-10 px-3 py-2 text-lg text-green-700">{done ? "✓" : ""}</td>
                    </tr>
                    {pickerOpen && (
                      // the picker opens as a darker gray row attached under the part, the full width of the card, so the part's own row does not grow
                      <tr className="!border-t-0">
                        <td colSpan={5} className="bg-gray-100 px-3 py-2">
                          <SingleAltBody
                            boxed={false}
                            productId={i.product_id}
                            sku={i.sku}
                            left={altLeft}
                            use={altUse[i.product_id]}
                            onUse={(u) => setAltUse((a) => ({ ...a, [i.product_id]: u }))}
                            onClose={() => setOpenAlt(null)}
                          />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {!receive && (
        <div className="space-y-2">
          {kitItems.map((i) => (
            <KitPieceList
              key={i.product_id}
              kitId={i.product_id}
              kitSku={i.sku}
              kitTitle={i.title}
              units={i.units}
              parts={kitParts[i.product_id]}
              prog={kitProg[i.product_id] ?? {}}
              onChange={(next) => setKitProg((k) => ({ ...k, [i.product_id]: next }))}
            />
          ))}
          <ManualPick
            key={initialReference || "no-order"} /* a new order starts with the search closed again */
            qty={perScan}
            {...likelyParts(
              kitItems.map((i) => ({ kitId: i.product_id, units: i.units })),
              kitParts,
              kitProg,
              shipItems.filter((i) => !isKitItem(i) && !itemDone(i)).map((i) => i.product_id),
              singleAlts,
            )}
            onConfirm={(p, n) => {
              place({ id: p.id, sku: p.sku, title: p.title, quantity_on_hand: p.quantity_on_hand, bin_location: p.bin_location, thumb: p.thumb }, null, true, n);
              focus();
            }}
          />
        </div>
      )}

      {flash && <Notice kind={flash.kind}>{flash.text}</Notice>}
      {unknown && (
        <UnknownCode
          code={unknown}
          canLink={can("inventory.barcodes")}
          onLinked={(p, b) => {
            if (strict && !receive) {
              // the barcode is linked now; the part still has to be on this order
              place(p, b.id, false);
              setUnknown(null);
              focus();
              return;
            }
            add(p, perScan, b.id);
            beep(true);
            setUnknown(null);
            setFlash({ kind: "success", text: `Linked, and +${perScan}  ${p.sku} — ${p.title}` });
            if (!keepQty) setPerScan(1);
            focus();
          }}
          onCancel={() => {
            setUnknown(null);
            focus();
          }}
        />
      )}

      <div className="grid gap-3 md:grid-cols-2">
        <Field label={receive ? "Packing slip / PO number (optional)" : "eBay order number (required)"}>
          <input className={inputCls} value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} disabled={strict && !receive} />
        </Field>
        <Field label="Note (optional)">
          <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </Field>
      </div>

      {lines.length === 0 ? (
        <p className="rounded border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
          Nothing scanned yet.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-50 text-xs uppercase text-gray-500">
              <tr>
                <th className="px-3 py-2">Part</th>
                <th className="px-3 py-2">Bin/Shelf</th>
                <th className="px-3 py-2">{receive ? "On hand now" : "On hand"}</th>
                <th className="px-3 py-2">{receive ? "Receiving" : "Shipping"}</th>
                {receive && <th className="px-3 py-2">After</th>}
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {lines.map((l) => (
                <tr key={l.product.id}>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-3">
                      {l.product.thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={l.product.thumb} alt="" className="h-12 w-12 rounded border border-gray-200 object-contain" />
                      ) : (
                        <div className="h-12 w-12 rounded border border-gray-200 bg-gray-50" />
                      )}
                      <div className="min-w-0">
                        <div className="font-medium">{l.product.title}</div>
                        <div className="text-xs text-gray-500">{l.product.sku}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-2 font-semibold">{l.product.bin_location ?? <span className="font-normal italic text-gray-400">Nothing saved</span>}</td>
                  <td className="px-3 py-2">{l.product.quantity_on_hand}</td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <button type="button" className={btn2Cls} onClick={() => setQty(l.product.id, Math.max(1, l.qty - 1))}>
                        −
                      </button>
                      <input
                        type="number"
                        min={1}
                        className={`${inputCls} w-20 text-center`}
                        value={Number.isFinite(l.qty) ? l.qty : ""}
                        onChange={(e) => setQty(l.product.id, parseInt(e.target.value || "0", 10) || 0)}
                      />
                      <button type="button" className={btn2Cls} onClick={() => setQty(l.product.id, l.qty + 1)}>
                        +
                      </button>
                    </div>
                  </td>
                  {receive && <td className="px-3 py-2 font-semibold">{l.product.quantity_on_hand + (l.qty || 0)}</td>}
                  <td className="px-3 py-2 text-right">
                    <button type="button" className="text-sm text-red-700 underline" onClick={() => remove(l.product.id)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {!confirming ? (
          <button
            className={btnCls}
            disabled={(lines.length === 0 && doneKits.length === 0 && altList.length === 0) || badQty || needsRef || blocked || busy}
            onClick={() => setConfirming(true)}
          >
            {receive
              ? `Commit: receive ${units} unit${units === 1 ? "" : "s"}`
              : strict
                ? `Commit parts: ${units} unit${units === 1 ? "" : "s"}`
                : `Commit: ${units} unit${units === 1 ? "" : "s"} shipped`}
          </button>
        ) : (
          <>
            <span className="text-sm font-medium">
              {receive
                ? `Add ${units} unit${units === 1 ? "" : "s"} across ${lines.length} part${lines.length === 1 ? "" : "s"} to stock?`
                : strict
                  ? `Commit ${units} unit${units === 1 ? "" : "s"} picked for ${reference.trim()}?${shippedAtEbay ? "" : " The eBay label comes next."}`
                  : `Record ${units} unit${units === 1 ? "" : "s"} shipped on ${reference.trim()}?`}
            </span>
            <button className={btnCls} disabled={busy} onClick={commit}>
              {busy ? "Saving…" : "Yes, commit"}
            </button>
            <button className={btn2Cls} disabled={busy} onClick={() => setConfirming(false)}>
              Go back
            </button>
          </>
        )}
        {(lines.length > 0 || Object.keys(kitProg).length > 0 || altList.length > 0) && !confirming && (
          <button
            className="text-sm underline"
            onClick={() => void clearAll()}
          >
            Clear everything
          </button>
        )}
        {needsRef && (lines.length > 0 || doneKits.length > 0 || altList.length > 0) && <span className="text-sm text-amber-700">Enter the order number to commit.</span>}
        {badQty && <span className="text-sm text-amber-700">Every quantity must be 1 or more.</span>}
        {blocked && shipItems.length > 0 && (
          <span className="text-sm text-amber-700">
            {offOrder
              ? "A part that is not on this order was added. Remove it to continue."
              : progressTotals.d < progressTotals.t
                ? `${progressTotals.d} of ${progressTotals.t} piece${progressTotals.t === 1 ? "" : "s"} done. Scan or enter the other ${progressTotals.t - progressTotals.d} to commit.`
                : "A quantity is higher than the order needs. Fix it to commit."}
          </span>
        )}
      </div>
    </div>
  );
}
