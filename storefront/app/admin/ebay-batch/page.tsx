"use client";

import ClearableInput from "../../../components/admin/ClearableInput";
import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Notice, btnCls, btn2Cls, dangerCls, inputCls } from "../../../components/admin/ui";

/* ------------------------------------------------------------------ types */

type Product = { id: number; title: string; sku: string | null; custom_label: string | null; price: number | null; machines: number; listings: number; universal: boolean };
type MoldListing = { store: string; status: string | null; item_id: string; title: string };
type MoldDraft = { copy_id: number; store: string; title: string };
type Mold = { store: string; item_id?: string; copy_id?: number; title: string };
type Machine = { model_id: number; make: string; model: string; years: number[]; maybe_listed: boolean; draft_id: number | null };
type Plan = { id: number; title: string; mpn: string; universal: boolean; no_year: number; machines: Machine[] };
type TitleRow = { model_id: number; make: string; model: string; title: string; length: number; notes: string[] };
type Created = { copy_id: number; model: string; title: string; compat_rows: number; notes: string[] };
type CreateResp = {
  batch_id: string;
  created: Created[];
  skipped: { model: string; reason: string; copy_id: number }[];
  failed: { model: string; error: string }[];
  warnings: string[];
};
type BatchDraft = {
  id: number; status: string; store: string; new_item_id: string | null; product_id: number; product_title: string | null;
  title: string; price: string | null; compat_rows: number; notes: string[]; machine: { make: string; model: string; years: number[] } | null; reviewed: boolean;
  category_id: string; category_name: string;
};
type CatHit = { category_id: string; name: string; path: string; tree: string; motors: boolean };
type BatchRow = { batch_id: string; drafts: number; reviewed: number; listed: number; last: string | null };

const CHUNK = 25;
const CAT_CHUNK = 10;

// How the shipping prices are worked out, for the whole batch. The prices themselves are worked out PER PRODUCT (from its weight and box size).
type Ship = { on: boolean; zone: string; margin: string; percent: string };
const DEFAULT_SHIP: Ship = { on: true, zone: "8", margin: "1.00", percent: "0" };
type ShipPrices = { priority: string; priorityExtra: string; express: string; expressExtra: string };
type Quote = {
  ok: boolean; reason?: string; weight_oz?: number; dims?: number[]; billable_lb?: number; billed_by?: string; zone?: number;
  ground?: number; priority_cost?: number; express_cost?: number; item_price?: number | null; notes?: string[]; rates?: string;
  prices?: { priority: string; priority_extra: string; express: string; express_extra: string };
};
// What one product's settings carry to the products after it: how the title is made and which shipping choices were made (the prices are worked out again per product)
type Carry = { mode: "custom" | "product"; base: string; useMold: boolean; noPriority: boolean; noExpress: boolean; note?: string };
type RestRow = { title: string; created: number; skipped: number; failed: string[]; empty: number; notes: string[]; error?: string };
type RateStatus = { loaded: boolean; label: string; loaded_at: string | null };
const money = (n: number | null | undefined) => (n === null || n === undefined ? "" : `$${n.toFixed(2)}`);

function yearsText(ys: number[]): string {
  const s = [...new Set(ys)].sort((a, b) => a - b);
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(i === j ? `${s[i]}` : `${s[i]}-${s[j]}`);
    i = j + 1;
  }
  return out.join(", ");
}

function RatesPanel() {
  const [st, setSt] = useState<RateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try { setSt(await api<RateStatus>("/ebay-batch/ship-rates")); } catch { setSt(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function upload(f: File | undefined) {
    if (!f) return;
    setBusy(true);
    setMsg(null);
    try {
      let body: { pdf_b64?: string; text?: string };
      if (/\.pdf$/i.test(f.name)) {
        const data = await new Promise<string>((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result).split(",")[1] ?? "");
          r.onerror = () => rej(new Error("The file could not be read."));
          r.readAsDataURL(f);
        });
        body = { pdf_b64: data };
      } else {
        body = { text: await f.text() };
      }
      const r = await api<RateStatus & { prices: number }>("/ebay-batch/ship-rates/import", { method: "POST", body });
      setSt(r);
      setMsg({ ok: true, text: `Loaded ${r.prices} prices.` });
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">
      <span>
        USPS rates: {st === null ? "could not be read" : st.loaded ? `${st.label} (loaded ${st.loaded_at})` : "none loaded yet. Load USPS's price list (Notice 123, the PDF from pe.usps.com) before making drafts."}
      </span>
      <button type="button" className={btn2Cls} disabled={busy} onClick={() => fileRef.current?.click()}>
        {busy ? "Reading…" : st?.loaded ? "Load a newer price list (PDF)" : "Load the USPS price list (PDF)"}
      </button>
      <input ref={fileRef} type="file" accept=".pdf,.txt" className="hidden" onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
      {msg && <span className={msg.ok ? "text-green-700" : "text-red-600"}>{msg.text}</span>}
    </div>
  );
}

/* ------------------------------------------------------------ 1. choose */

function Choose({ onStart, batches, onDeleteBatch }: { onStart: (plans: Plan[], mold: Mold, showMpn: boolean, ship: Ship) => void; batches: BatchRow[]; onDeleteBatch: (b: BatchRow) => void | Promise<void> }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Product[] | null>(null);
  const [picked, setPicked] = useState<Map<number, Product>>(new Map());
  const [mq, setMq] = useState("");
  const [molds, setMolds] = useState<{ listings: MoldListing[]; drafts: MoldDraft[] } | null>(null);
  const [mold, setMold] = useState<Mold | null>(null);
  const [showMpn, setShowMpn] = useState(false);
  const [ship, setShip] = useState<Ship>(DEFAULT_SHIP);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function search() {
    if (!q.trim()) return;
    setError("");
    try {
      setFound((await api<{ products: Product[] }>(`/ebay-batch/products?q=${encodeURIComponent(q.trim())}`)).products);
    } catch (e) {
      setError(errMsg(e));
    }
  }
  async function searchMold() {
    if (!mq.trim()) return;
    setError("");
    try {
      setMolds(await api(`/ebay-batch/molds?q=${encodeURIComponent(mq.trim())}`));
    } catch (e) {
      setError(errMsg(e));
    }
  }
  function toggle(p: Product) {
    const m = new Map(picked);
    if (m.has(p.id)) m.delete(p.id);
    else m.set(p.id, p);
    setPicked(m);
  }
  function selectAll() {
    const m = new Map(picked);
    for (const p of found ?? []) if (!p.universal && p.machines > 0) m.set(p.id, p);
    setPicked(m);
  }
  async function start() {
    if (!mold) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ products: Plan[] }>("/ebay-batch/plan", { method: "POST", body: { product_ids: [...picked.keys()] } });
      onStart(r.products, mold, showMpn, ship);
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  }

  const totalMachines = [...picked.values()].reduce((n, p) => n + p.machines, 0);

  return (
    <div className="flex min-h-[calc(100dvh-5rem)] flex-col gap-3">
      {batches.length > 0 && (
        <section>
          <h2 className="mb-1 text-sm font-semibold">Batches in progress</h2>
          <ul className="max-h-[10vh] divide-y divide-gray-200 overflow-auto rounded border border-gray-200 text-sm">
            {batches.map((b) => (
              <li key={b.batch_id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span>
                  <span className="font-mono text-xs text-gray-500">{b.batch_id}</span> {b.drafts} drafts, {b.reviewed} reviewed
                  {b.listed > 0 && `, ${b.listed} listed`}
                </span>
                <span className="flex gap-2">
                  <a className={btn2Cls} href={`/admin/ebay-batch?batch=${b.batch_id}`}>Review</a>
                  {b.drafts > b.listed && <button type="button" className={dangerCls} onClick={() => void onDeleteBatch(b)}>Delete</button>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {error && <Notice kind="error">{error}</Notice>}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">1. Products that share a theme</h2>
        <div className="flex gap-2">
          <ClearableInput className={inputCls} value={q} onChange={(e) => setQ(e.target.value)} onClear={() => { setQ(""); setFound(null); }}
            placeholder="Words from the title, SKU or custom label, e.g. snowmobile cover" onKeyDown={(e) => { if (e.key === "Enter") void search(); }} />
          <button type="button" className={btn2Cls} onClick={() => void search()}>Search</button>
        </div>
        {found && (
          <>
            <div className="flex items-center gap-3 text-sm">
              <span>{found.length} product{found.length === 1 ? "" : "s"}</span>
              <button type="button" className={btn2Cls} onClick={selectAll}>Select all</button>
              <button type="button" className={btn2Cls} onClick={() => setPicked(new Map())}>Clear</button>
            </div>
            <ul className="max-h-[17vh] divide-y divide-gray-200 overflow-auto rounded border border-gray-200 text-sm">
              {found.map((p) => {
                const no = p.universal || p.machines === 0;
                return (
                  <li key={p.id} className={`flex items-start gap-3 px-3 py-2 ${no ? "opacity-50" : ""}`}>
                    <input type="checkbox" className="mt-1" disabled={no} checked={picked.has(p.id)} onChange={() => toggle(p)} />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{p.title}</div>
                      <div className="text-xs text-gray-500">{p.sku ?? "—"} · label {p.custom_label ?? "—"} · {p.listings} eBay listing{p.listings === 1 ? "" : "s"}</div>
                    </div>
                    <Badge tone={no ? "gray" : "blue"}>{p.universal ? "universal" : `${p.machines} machine${p.machines === 1 ? "" : "s"}`}</Badge>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {picked.size > 0 && <p className="text-sm text-gray-700">{picked.size} selected, about {totalMachines} drafts in all (before skipping any that look listed).</p>}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">2. The listing to use as the mold</h2>
        <p className="text-xs text-gray-500">
          Its category, shipping, return rules and policies are copied onto every draft. The store is the mold's store. An active, ended or draft listing works.
        </p>
        <div className="flex gap-2">
          <ClearableInput className={inputCls} value={mq} onChange={(e) => setMq(e.target.value)} onClear={() => { setMq(""); setMolds(null); }}
            placeholder="Words from a listing title" onKeyDown={(e) => { if (e.key === "Enter") void searchMold(); }} />
          <button type="button" className={btn2Cls} onClick={() => void searchMold()}>Search</button>
        </div>
        {mold && (
          <Notice kind="success">Mold: {mold.title} ({mold.store}{mold.item_id ? `, item ${mold.item_id}` : ", draft"})</Notice>
        )}
        {molds && (
          <ul className="max-h-[15vh] divide-y divide-gray-200 overflow-auto rounded border border-gray-200 text-sm">
            {molds.listings.map((m) => (
              <li key={m.item_id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="min-w-0">{m.title}<span className="ml-2 text-xs text-gray-500">{m.store} · {m.status ?? "?"} · {m.item_id}</span></span>
                <button type="button" className={btn2Cls} onClick={() => setMold({ store: m.store, item_id: m.item_id, title: m.title })}>Use</button>
              </li>
            ))}
            {molds.drafts.map((m) => (
              <li key={`d${m.copy_id}`} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="min-w-0">{m.title}<span className="ml-2 text-xs text-gray-500">{m.store} · draft</span></span>
                <button type="button" className={btn2Cls} onClick={() => setMold({ store: m.store, copy_id: m.copy_id, title: m.title })}>Use</button>
              </li>
            ))}
            {molds.listings.length + molds.drafts.length === 0 && <li className="px-3 py-2 text-gray-500">Nothing matches. Try fewer words.</li>}
          </ul>
        )}
      </section>

      <section className="space-y-1">
        <h2 className="text-sm font-semibold">3. Manufacturer part number</h2>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={showMpn} onChange={(e) => setShowMpn(e.target.checked)} />
          <span>Include the manufacturer part number in these listings (usually leave this off).</span>
        </label>
      </section>

      <section className="space-y-1">
        <h2 className="text-sm font-semibold">4. Shipping prices</h2>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={ship.on} onChange={(e) => setShip({ ...ship, on: e.target.checked })} />
          <span>Set the shipping prices on every draft: first service free, Priority and Express worked out for each product from its weight and box size (you can change them on each product's page). Unticked, the model listing's prices are copied as they are.</span>
        </label>
        {ship.on && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>Zone</span>
            <select className={`${inputCls} !w-auto`} value={ship.zone} onChange={(e) => setShip({ ...ship, zone: e.target.value })}>
              {[2, 3, 4, 5, 6, 7, 8, 9].map((z) => <option key={z} value={z}>{z}{z === 4 ? " (mid-range)" : z === 8 ? " (coast to coast, recommended)" : z === 9 ? " (Alaska, Hawaii, territories)" : ""}</option>)}
            </select>
            <span className="ml-3">Margin per upgrade ($)</span>
            <input className={`${inputCls} !w-24`} inputMode="decimal" value={ship.margin} onChange={(e) => setShip({ ...ship, margin: e.target.value })} />
            <span className="ml-3" title="Added to Priority and Express (every service above the free one): the upgrade cost, plus this percentage, plus the margin, rounded up to .99">Add (%) to each upgrade</span>
            <input className={`${inputCls} !w-20`} inputMode="decimal" value={ship.percent} onChange={(e) => setShip({ ...ship, percent: e.target.value })} />
          </div>
        )}
        {ship.on && <RatesPanel />}
      </section>

      <div className="sticky bottom-0 z-10 mt-auto border-t border-gray-200 bg-white py-3">
        <button type="button" className={btnCls} disabled={busy || picked.size === 0 || !mold} onClick={() => void start()}>
          {busy ? "Reading the machines…" : "Start with the first product"}
        </button>
      </div>
    </div>
  );
}

/* ---------------------------------------------------- 2. one product */

function BuildProduct({
  plan, index, total, mold, showMpn, ship, batchId, onBatch, onNext, onFinish, onCancel, carry, onRunRest,
}: {
  plan: Plan; index: number; total: number; mold: Mold; showMpn: boolean; ship: Ship; batchId: string | null;
  onBatch: (id: string) => void; onNext: () => void; onFinish: () => void; onCancel: () => void;
  carry: Carry | null; onRunRest: (from: number, c: Carry) => void;
}) {
  const open = plan.machines.filter((m) => m.draft_id === null);
  const [mode, setMode] = useState<"custom" | "product">(carry?.mode ?? "custom");
  const [base, setBase] = useState(carry?.base ?? "");
  const [compatNote, setCompatNote] = useState(carry?.note ?? "");   // the Notes column of every compatibility row, e.g. "Extends to rear seat."
  const [carried, setCarried] = useState(false);
  const [sel, setSel] = useState<Set<number>>(() => new Set(open.filter((m) => !m.maybe_listed).map((m) => m.model_id)));
  const [titles, setTitles] = useState<TitleRow[]>([]);
  const [tErr, setTErr] = useState("");
  const [working, setWorking] = useState(false);
  const [done, setDone] = useState<number | null>(null);
  const [res, setRes] = useState<{ created: Created[]; skipped: CreateResp["skipped"]; failed: CreateResp["failed"]; warnings: string[] } | null>(null);
  const [error, setError] = useState("");
  const bid = useRef<string | null>(batchId);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [sp, setSp] = useState<ShipPrices>({ priority: "", priorityExtra: "", express: "", expressExtra: "" });
  const [useMold, setUseMold] = useState(carry?.useMold ?? false);

  // this product's own shipping numbers, from its weight and box size
  useEffect(() => {
    if (!ship.on) return;
    let live = true;
    const margin = Number(ship.margin.replace(",", "."));
    const percent = Number((ship.percent || "0").replace(",", "."));
    api<Quote>("/ebay-batch/ship-quote", { method: "POST", body: { product_id: plan.id, zone: Number(ship.zone) || 8, margin: Number.isFinite(margin) && margin >= 0 ? margin : 1, percent: Number.isFinite(percent) && percent >= 0 ? percent : 0 } })
      .then((q) => {
        if (!live) return;
        setQuote(q);
        if (q.ok && q.prices) {
          setSp({
            priority: carry?.noPriority ? "" : q.prices.priority, priorityExtra: carry?.noPriority ? "" : q.prices.priority_extra,
            express: carry?.noExpress ? "" : q.prices.express, expressExtra: carry?.noExpress ? "" : q.prices.express_extra,
          });
        }
      })
      .catch((e) => { if (live) setQuote({ ok: false, reason: errMsg(e) }); });
    return () => { live = false; };
  }, [plan.id, ship.on, ship.zone, ship.margin, ship.percent]);

  const ids = useMemo(() => [...sel].sort((a, b) => a - b), [sel]);

  useEffect(() => {
    if (ids.length === 0 || (mode === "custom" && !base.trim())) { setTitles([]); setTErr(""); return; }
    let live = true;
    const t = setTimeout(async () => {
      try {
        const r = await api<{ titles: TitleRow[] }>("/ebay-batch/titles", { method: "POST", body: { product_id: plan.id, mode, base, show_mpn: showMpn, model_ids: ids } });
        if (live) { setTitles(r.titles); setTErr(""); }
      } catch (e) {
        if (live) setTErr(errMsg(e));
      }
    }, 400);
    return () => { live = false; clearTimeout(t); };
  }, [plan.id, mode, base, showMpn, ids]);

  async function make(): Promise<boolean> {
    let ok = true;
    setWorking(true);
    setError("");
    const all: NonNullable<typeof res> = { created: [], skipped: [], failed: [], warnings: [] };
    try {
      for (let i = 0; i < ids.length; i += CHUNK) {
        setDone(i);
        const r = await api<CreateResp>("/ebay-batch/create", {
          method: "POST",
          body: {
            product_id: plan.id, store: mold.store, mold: { item_id: mold.item_id ?? null, copy_id: mold.copy_id ?? null },
            mode, base, show_mpn: showMpn, compat_note: compatNote, model_ids: ids.slice(i, i + CHUNK), selected: ids, batch_id: bid.current,
            ship_prices: ship.on && !useMold ? { priority: sp.priority, priority_extra: sp.priorityExtra, express: sp.express, express_extra: sp.expressExtra } : null,
          },
        });
        bid.current = r.batch_id;
        onBatch(r.batch_id);
        all.created.push(...r.created); all.skipped.push(...r.skipped); all.failed.push(...r.failed);
        for (const w of r.warnings) if (!all.warnings.includes(w)) all.warnings.push(w);
        setRes({ ...all });
      }
    } catch (e) {
      setError(errMsg(e));
      ok = false;
    } finally {
      setWorking(false);
      setDone(null);
      setRes({ ...all });
    }
    return ok;
  }

  function toggle(id: number) {
    const s = new Set(sel);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    setSel(s);
  }

  const finished = res !== null && !working;
  // with shipping on, the product needs its own prices: worked out from its size, typed by hand, or the model listing's kept as they are
  const shipReady = !ship.on || useMold || (quote !== null && (quote.ok || sp.priority.trim() !== "" || sp.express.trim() !== ""));
  const canMake = !working && !finished && ids.length > 0 && (mode === "product" || base.trim().length > 0) && shipReady;

  return (
    <div className="flex min-h-[calc(100dvh-5rem)] flex-col gap-3">
      <div>
        <p className="text-xs text-gray-500">Product {index + 1} of {total}</p>
        <h2 className="text-lg font-semibold">{plan.title}</h2>
        {showMpn === false && plan.mpn && <p className="text-xs text-gray-500">The part number {plan.mpn} is left out of the listings.</p>}
      </div>

      {plan.no_year > 0 && <Notice>{plan.no_year} fitment entr{plan.no_year === 1 ? "y has" : "ies have"} no year and will be left out.</Notice>}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Title</h3>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" checked={mode === "custom"} onChange={() => setMode("custom")} /> Use my own words
        </label>
        {mode === "custom" && (
          <div className="ml-6 space-y-1">
            <input className={inputCls} value={base} onChange={(e) => setBase(e.target.value)} disabled={working || finished}
              placeholder="Recoil Rewind Starter Pull Start Full Assembly | Recoil Rewind Starter Pull Start Assembly | ... Assy" />
            <p className="text-xs text-gray-500">
              Each title becomes: your words, a | bar, make, model, years. Separate alternatives with | (longest first): the years are kept and a shorter
              wording is used when it won't fit 80 characters. Before any wording is shortened, trim words in the model are abbreviated in the title (Limited to Ltd, Sport to Spt, Adrenaline to Adr, Blizzard to Blz, Highmark to HM) and stay in full in the description. Then your words are shortened in this order: "Snowmobile" first, then "Easy-Load", then other words from the end. The first two words, "Cover" and "Economy" / "Premium" are never dropped. To control the order yourself use {"{make} {model} {compact} {years}"} (compact is the model without spaces, ZR580).
            </p>
          </div>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" checked={mode === "product"} onChange={() => setMode("product")} /> Use the product title: {plan.title}
        </label>
        {tErr && <Notice kind="error">{tErr}</Notice>}
        {titles.length > 0 && (
          <ul className="max-h-[17vh] overflow-auto rounded border border-gray-200 bg-gray-50 p-2 text-sm">
            {titles.map((t) => (
              <li key={t.model_id} className="py-0.5">
                {t.title} <span className={`text-xs ${t.length > 80 ? "text-red-600" : "text-gray-400"}`}>{t.length}</span>
                {t.notes.map((n) => <span key={n} className="ml-2 text-xs text-amber-700">{n}</span>)}
              </li>
            ))}
            {sel.size > titles.length && <li className="pt-1 text-xs text-gray-500">{sel.size} machines share these {titles.length} titles: track lengths and lug heights are not in the title and never make a draft of their own.</li>}
          </ul>
        )}
      </section>

      <section className="space-y-1">
        <h3 className="text-sm font-semibold">Compatibility note (optional)</h3>
        <input className={inputCls} value={compatNote} maxLength={500} onChange={(e) => setCompatNote(e.target.value)} disabled={working || finished}
          placeholder="Extends to rear seat." />
        <p className="text-xs text-gray-500">Goes in the Notes column of every compatibility row of this product's drafts, as other sellers' tables do. Leave empty for no note.</p>
      </section>

      <section className="space-y-2">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-semibold">Machines ({sel.size} of {open.length} selected)</h3>
          <button type="button" className={btn2Cls} disabled={working || finished} onClick={() => setSel(new Set(open.map((m) => m.model_id)))}>All</button>
          <button type="button" className={btn2Cls} disabled={working || finished} onClick={() => setSel(new Set())}>None</button>
        </div>
        <ul className="max-h-[17vh] divide-y divide-gray-200 overflow-auto rounded border border-gray-200 text-sm">
          {plan.machines.map((m) => (
            <li key={m.model_id} className="flex items-center gap-3 px-3 py-1.5">
              <input type="checkbox" disabled={m.draft_id !== null || working || finished} checked={sel.has(m.model_id)} onChange={() => toggle(m.model_id)} />
              <span className="min-w-0 flex-1">{m.make} {m.model} <span className="text-xs text-gray-500">{yearsText(m.years)}</span></span>
              {m.draft_id !== null && <Badge tone="gray">already drafted</Badge>}
              {m.maybe_listed && m.draft_id === null && <Badge tone="amber">may already be listed</Badge>}
            </li>
          ))}
        </ul>
      </section>

      {ship.on && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Shipping for this product</h3>
          {quote === null && <p className="text-sm text-gray-500">Working out the shipping…</p>}
          {quote && quote.ok && (
            <p className="text-xs text-gray-600">
              Box {quote.dims?.map((d) => d.toFixed(1)).join(" × ")} in, {quote.weight_oz?.toFixed(1)} oz, billed as {quote.billable_lb} lb ({quote.billed_by}).
              To zone {quote.zone} it costs you about {money(quote.ground)} by Ground Advantage, {money(quote.priority_cost)} by Priority and {money(quote.express_cost)} by Express
              ({quote.rates}). Free shipping means the item price needs to carry about {money(quote.ground)}
              {quote.item_price !== null && quote.item_price !== undefined ? ` (the product's price is ${money(quote.item_price)})` : ""}; the price is not changed here.
              {(quote.notes ?? []).map((n) => ` ${n}`).join("")}
            </p>
          )}
          {quote && !quote.ok && (
            <div className="space-y-2">
              <Notice kind="error">{quote.reason}</Notice>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={useMold} disabled={working || finished} onChange={(e) => setUseMold(e.target.checked)} />
                Copy the model listing's shipping prices as they are for this product instead
              </label>
              {!useMold && <p className="text-xs text-gray-500">Or type the prices below (at least one).</p>}
            </div>
          )}
          {quote && !useMold && (
            <div className="grid max-w-xl grid-cols-[8rem_1fr_1fr] items-center gap-2 text-sm">
              <span />
              <span className="text-xs text-gray-500">Price</span>
              <span className="text-xs text-gray-500">Each extra item</span>
              <span>Priority Mail</span>
              <input className={inputCls} inputMode="decimal" value={sp.priority} disabled={working || finished} onChange={(e) => setSp({ ...sp, priority: e.target.value })} />
              <input className={inputCls} inputMode="decimal" value={sp.priorityExtra} disabled={working || finished} onChange={(e) => setSp({ ...sp, priorityExtra: e.target.value })} />
              <span>Express</span>
              <input className={inputCls} inputMode="decimal" value={sp.express} disabled={working || finished} onChange={(e) => setSp({ ...sp, express: e.target.value })} />
              <input className={inputCls} inputMode="decimal" value={sp.expressExtra} disabled={working || finished} onChange={(e) => setSp({ ...sp, expressExtra: e.target.value })} />
            </div>
          )}
          {quote && !useMold && <p className="text-xs text-gray-500">The first service stays free. Leave a price blank to not offer that service.</p>}
        </section>
      )}

      {error && <Notice kind="error">{error}</Notice>}
      {working && <Notice>Making drafts… {done ?? 0} of {ids.length} so far. Keep this page open.</Notice>}

      {res && (
        <div className="space-y-2">
          <Notice kind={res.failed.length ? "error" : "success"}>
            {res.created.length} draft{res.created.length === 1 ? "" : "s"} made{res.skipped.length ? `, ${res.skipped.length} skipped` : ""}
            {res.failed.length ? `, ${res.failed.length} failed` : ""}.
          </Notice>
          {res.warnings.map((w) => <Notice key={w}>{w}</Notice>)}
          {res.failed.map((f) => <Notice key={f.model} kind="error">{f.model}: {f.error}</Notice>)}
          {res.created.filter((c) => c.compat_rows === 0).length > 0 && (
            <Notice>{res.created.filter((c) => c.compat_rows === 0).length} draft(s) have no compatibility rows. They are flagged in the review.</Notice>
          )}
        </div>
      )}

      <div className="sticky bottom-0 z-10 mt-auto flex flex-wrap gap-2 border-t border-gray-200 bg-white py-3">
        {!finished && <button type="button" className={btnCls} disabled={!canMake} onClick={() => void make()}>{working ? "Making…" : `Make drafts for ${ids.length} machine${ids.length === 1 ? "" : "s"}`}</button>}
        <button type="button" className={finished ? btnCls : btn2Cls} disabled={working} onClick={onNext}>
          {index + 1 < total ? (finished ? "Next product" : "Skip this product") : finished ? "Review the drafts" : "Skip and finish"}
        </button>
        {index + 1 < total && (
          <button type="button" className={btn2Cls} disabled={working} onClick={onFinish}>
            {finished ? "Finish here" : "Skip the rest and finish"}
          </button>
        )}
        {index + 1 < total && (
          <button type="button" className={btn2Cls} disabled={working || carried || (!finished && !canMake)}
            onClick={async () => {
              const c: Carry = { mode, base, note: compatNote, useMold, noPriority: quote?.ok === true && !useMold && sp.priority.trim() === "", noExpress: quote?.ok === true && !useMold && sp.express.trim() === "" };
              setCarried(true);
              if (!finished && !(await make())) { setCarried(false); return; }     // this product first, if its drafts are not made yet
              onRunRest(index + 1, c);
            }}>
            {finished ? `Make drafts for the remaining ${total - index - 1} product${total - index - 1 === 1 ? "" : "s"} with these settings` : `Make this product and the remaining ${total - index - 1} with these settings`}
          </button>
        )}
        <button type="button" className={btn2Cls} disabled={working} onClick={onCancel}>Cancel all</button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------- 3. review */

function Review({ batchId }: { batchId: string }) {
  const [rows, setRows] = useState<BatchDraft[] | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [edit, setEdit] = useState<{ id: number; title: string } | null>(null);
  const [catOpen, setCatOpen] = useState(false);
  const [catQ, setCatQ] = useState("");
  const [catHits, setCatHits] = useState<CatHit[] | null>(null);
  const [catBusy, setCatBusy] = useState("");
  const [catMsg, setCatMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await api<{ drafts: BatchDraft[] }>(`/ebay-batch/batch/${batchId}`)).drafts);
    } catch (e) {
      setError(errMsg(e));
    }
  }, [batchId]);
  useEffect(() => { void load(); }, [load]);

  async function mark(ids: number[], reviewed: boolean) {
    if (!ids.length) return;
    try {
      await api(`/ebay-batch/batch/${batchId}/reviewed`, { method: "POST", body: { copy_ids: ids, reviewed } });
      await load();
    } catch (e) { setError(errMsg(e)); }
  }
  async function del() {
    if (!sel.size || !window.confirm(`Delete ${sel.size} draft${sel.size === 1 ? "" : "s"}? Nothing on eBay changes.`)) return;
    try {
      const r = await api<{ deleted: number; remaining: number }>(`/ebay-batch/batch/${batchId}/delete`, { method: "POST", body: { copy_ids: [...sel] } });
      setSel(new Set());
      if (r.remaining === 0) { window.location.href = "/admin/ebay-batch"; return; }
      await load();
    } catch (e) { setError(errMsg(e)); }
  }
  async function delAll() {
    const n = rows ? rows.filter((r) => r.status === "draft").length : 0;
    if (!window.confirm(`Delete this whole batch (${n} draft${n === 1 ? "" : "s"})? Nothing on eBay changes. Drafts already listed are kept.`)) return;
    try {
      const r = await api<{ deleted: number; remaining: number }>(`/ebay-batch/batch/${batchId}/delete-all`, { method: "POST" });
      if (r.remaining === 0) { window.location.href = "/admin/ebay-batch"; return; }
      await load();
    } catch (e) { setError(errMsg(e)); }
  }
  async function searchCats() {
    const q = catQ.trim();
    if (q.length < 2) return;
    setCatBusy("search");
    setCatMsg(null);
    try {
      setCatHits((await api<{ categories: CatHit[] }>(`/ebay-draft/categories?q=${encodeURIComponent(q)}`)).categories);
    } catch (e) {
      setCatHits(null);
      setCatMsg({ ok: false, text: errMsg(e) });
    } finally {
      setCatBusy("");
    }
  }
  // One category for every selected draft. Each draft's compatibility table is made again for it (from that draft's own machine), so this goes a few drafts at a time.
  async function applyCat(h: CatHit) {
    const ids = [...sel];
    if (!ids.length) return;
    if (!window.confirm(`Set the category of ${ids.length} draft${ids.length === 1 ? "" : "s"} to ${h.path} (${h.category_id})? Their compatibility tables are made again for it. Nothing on eBay changes.`)) return;
    setCatMsg(null);
    let changed = 0;
    const failed: string[] = [];
    try {
      for (let i = 0; i < ids.length; i += CAT_CHUNK) {
        setCatBusy(`${Math.min(i, ids.length)} of ${ids.length}`);
        const r = await api<{ changed: number; failed: { id: number; error: string }[] }>(`/ebay-batch/batch/${batchId}/category`, {
          method: "POST", body: { copy_ids: ids.slice(i, i + CAT_CHUNK), category_id: h.category_id, category_name: h.name, tree: h.tree },
        });
        changed += r.changed;
        for (const f of r.failed) failed.push(`${rows?.find((x) => x.id === f.id)?.title ?? f.id}: ${f.error}`);
      }
      setCatHits(null);
      setCatQ("");
    } catch (e) {
      failed.push(errMsg(e));
    } finally {
      setCatBusy("");
      await load();
    }
    setCatMsg({ ok: failed.length === 0, text: `Category set to ${h.path} on ${changed} draft${changed === 1 ? "" : "s"}.${failed.length ? ` ${failed.length} failed: ${failed.slice(0, 3).join("; ")}${failed.length > 3 ? "…" : ""}` : ""}` });
  }
  async function saveTitle() {
    if (!edit) return;
    try {
      await api(`/ebay-copy/${edit.id}`, { method: "PUT", body: { title: edit.title } });
      setEdit(null);
      await load();
    } catch (e) { setError(errMsg(e)); }
  }

  if (!rows) return error ? <Notice kind="error">{error}</Notice> : <p className="text-sm text-gray-500">Loading…</p>;
  const drafts = rows.filter((r) => r.status === "draft");
  const reviewed = drafts.filter((r) => r.reviewed).length;
  const toggle = (id: number) => { const s = new Set(sel); if (s.has(id)) s.delete(id); else s.add(id); setSel(s); };
  let lastProduct = -1;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">Review batch <span className="font-mono text-sm text-gray-500">{batchId}</span></h2>
        <span className="text-sm text-gray-600">{reviewed} of {drafts.length} drafts reviewed</span>
      </div>
      <p className="text-xs text-gray-500">Nothing here is on eBay. Open a draft to check its details and use Preview and List there, one at a time.</p>
      {error && <Notice kind="error">{error}</Notice>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={btn2Cls} onClick={() => setSel(new Set(drafts.map((r) => r.id)))}>Select all</button>
        <button type="button" className={btn2Cls} onClick={() => setSel(new Set())}>Clear</button>
        <button type="button" className={btn2Cls} disabled={!sel.size} onClick={() => void mark([...sel], true)}>Mark selected reviewed</button>
        <button type="button" className={btn2Cls} disabled={!sel.size} onClick={() => void mark([...sel], false)}>Mark not reviewed</button>
        <button type="button" className={btn2Cls} disabled={!sel.size} onClick={() => { setCatOpen((o) => !o); setCatMsg(null); }}>Change category of selected</button>
        <button type="button" className={dangerCls} disabled={!sel.size} onClick={() => void del()}>Delete selected</button>
        <button type="button" className={dangerCls} disabled={!drafts.length} onClick={() => void delAll()}>Delete entire batch</button>
      </div>
      {sel.size > 0 && <p className="text-xs text-gray-600">{sel.size} draft{sel.size === 1 ? "" : "s"} selected.</p>}
      {catMsg && <Notice kind={catMsg.ok ? "success" : "error"}>{catMsg.text}</Notice>}
      {catOpen && sel.size > 0 && (
        <div className="space-y-2 rounded border border-gray-200 bg-gray-50 p-3 text-sm">
          <p className="font-semibold">Search eBay for the category to put on the {sel.size} selected draft{sel.size === 1 ? "" : "s"}</p>
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${inputCls} max-w-sm`} value={catQ} disabled={!!catBusy} placeholder="e.g. snowmobile covers" onChange={(e) => setCatQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void searchCats(); } }} />
            <button type="button" className={btn2Cls} disabled={!!catBusy || catQ.trim().length < 2} onClick={() => void searchCats()}>
              {catBusy === "search" ? "Searching…" : "Search categories"}
            </button>
            <button type="button" className={btn2Cls} disabled={!!catBusy} onClick={() => { setCatOpen(false); setCatHits(null); }}>Close</button>
          </div>
          {catBusy && catBusy !== "search" && <Notice>Changing the category… {catBusy} so far. Keep this page open.</Notice>}
          {catHits && catHits.length === 0 && <p className="text-xs text-gray-600">eBay suggested no categories for that. Try other words.</p>}
          {catHits && catHits.length > 0 && (
            <ul className="max-h-64 divide-y divide-gray-100 overflow-auto rounded border border-gray-200 bg-white">
              {catHits.map((h) => (
                <li key={`${h.tree}-${h.category_id}`}>
                  <button type="button" className="w-full px-3 py-2 text-left text-xs hover:bg-gray-50 disabled:opacity-50" disabled={!!catBusy} onClick={() => void applyCat(h)}>
                    <span className="font-medium">{h.path}</span>
                    <span className="ml-2 text-gray-500">{h.category_id} · {h.motors ? "eBay Motors" : "eBay US"}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-gray-500">Shipping and return settings stay as they are. The eBay site follows the category, and each draft's compatible-vehicles table is made again from its own machine.</p>
        </div>
      )}
      <div className="overflow-x-auto rounded border border-gray-200">
        <table className="w-full text-left text-sm">
          <thead className="bg-gray-50 text-xs text-gray-600">
            <tr><th className="w-8 p-2"></th><th className="p-2">Title</th><th className="p-2">Machine</th><th className="p-2">Category</th><th className="p-2">Compat rows</th><th className="p-2">State</th><th className="p-2"></th></tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const head = r.product_id !== lastProduct;
              lastProduct = r.product_id;
              return (
                <Fragment key={r.id}>
                  {head && (
                    <tr className="bg-gray-100">
                      <td className="p-2">
                        <input type="checkbox" title="Select this product's drafts" disabled={!rows.some((x) => x.product_id === r.product_id && x.status === "draft")}
                          checked={rows.filter((x) => x.product_id === r.product_id && x.status === "draft").every((x) => sel.has(x.id)) && rows.some((x) => x.product_id === r.product_id && x.status === "draft")}
                          onChange={(e) => {
                            const s = new Set(sel);
                            for (const x of rows) if (x.product_id === r.product_id && x.status === "draft") { if (e.target.checked) s.add(x.id); else s.delete(x.id); }
                            setSel(s);
                          }} />
                      </td>
                      <td colSpan={6} className="px-2 py-1 text-xs font-semibold">{r.product_title ?? `Product ${r.product_id}`}</td>
                    </tr>
                  )}
                  <tr className="border-t border-gray-100 align-top">
                    <td className="p-2"><input type="checkbox" disabled={r.status !== "draft"} checked={sel.has(r.id)} onChange={() => toggle(r.id)} /></td>
                    <td className="min-w-72 p-2">
                      {edit?.id === r.id ? (
                        <div className="flex gap-2">
                          <input className={inputCls} value={edit.title} onChange={(e) => setEdit({ id: r.id, title: e.target.value })} />
                          <button type="button" className={btn2Cls} onClick={() => void saveTitle()}>Save</button>
                          <button type="button" className={btn2Cls} onClick={() => setEdit(null)}>Cancel</button>
                        </div>
                      ) : (
                        <button type="button" className="text-left hover:underline" disabled={r.status !== "draft"} onClick={() => setEdit({ id: r.id, title: r.title })}>
                          {r.title} <span className={`text-xs ${r.title.length > 80 ? "text-red-600" : "text-gray-400"}`}>{r.title.length}</span>
                        </button>
                      )}
                      {r.notes.length > 0 && <div className="text-xs text-amber-700">{r.notes[0]}{r.notes.length > 1 ? ` (+${r.notes.length - 1})` : ""}</div>}
                    </td>
                    <td className="p-2 text-xs text-gray-600">{r.machine ? `${r.machine.make} ${r.machine.model}, ${yearsText(r.machine.years)}` : ""}</td>
                    <td className="p-2 text-xs text-gray-600">{r.category_name || r.category_id || "—"}</td>
                    <td className="p-2">{r.compat_rows === 0 ? <Badge tone="amber">none</Badge> : r.compat_rows}</td>
                    <td className="p-2">
                      {r.status !== "draft" ? <Badge tone="green">listed {r.new_item_id ?? ""}</Badge> : r.reviewed ? <Badge tone="green">reviewed</Badge> : <Badge>to review</Badge>}
                    </td>
                    <td className="p-2"><a className={btn2Cls} href={`/admin/ebay-copy?id=${r.id}`}>Open</a></td>
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- page */

function skippedText(titles: string[]): string {
  return `Skipped ${titles.length} product${titles.length === 1 ? "" : "s"} that already ${titles.length === 1 ? "has" : "have"} drafts for every machine: ${titles.join("; ")}. Delete those drafts to make them again.`;
}

function Inner() {
  const params = useSearchParams();
  const reviewId = params.get("batch");
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [mold, setMold] = useState<Mold | null>(null);
  const [showMpn, setShowMpn] = useState(false);
  const [ship, setShip] = useState<Ship>(DEFAULT_SHIP);
  const [idx, setIdx] = useState(0);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [batches, setBatches] = useState<BatchRow[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [carry, setCarry] = useState<Carry | null>(null);
  const [rest, setRest] = useState<{ running: boolean; at: number; total: number; rows: RestRow[] } | null>(null);
  const batchRef = useRef<string | null>(null);
  const stopRef = useRef(false);

  // Make the drafts for every product from `from` on, one after another, with the settings carried from the product before. A product that
  // fails is listed at the end and the run goes on with the next one.
  async function runRest(from: number, c: Carry) {
    if (!plans || !mold) return;
    stopRef.current = false;
    const todo = plans.slice(from);
    const rows: RestRow[] = [];
    setCarry(c);
    setRest({ running: true, at: 0, total: todo.length, rows: [] });
    const margin = Number(ship.margin.replace(",", "."));
    const percent = Number((ship.percent || "0").replace(",", "."));
    for (let n = 0; n < todo.length; n++) {
      if (stopRef.current) break;
      const p = todo[n];
      setRest({ running: true, at: n, total: todo.length, rows: [...rows] });
      const row: RestRow = { title: p.title, created: 0, skipped: 0, failed: [], empty: 0, notes: [] };
      try {
        const open = p.machines.filter((m) => m.draft_id === null && !m.maybe_listed).map((m) => m.model_id);
        if (open.length === 0) {
          row.notes.push("No machines to draft (they already have drafts or may already be listed).");
        } else {
          let shipPrices: { priority: string; priority_extra: string; express: string; express_extra: string } | null = null;
          if (ship.on && !c.useMold) {
            const q = await api<Quote>("/ebay-batch/ship-quote", { method: "POST", body: { product_id: p.id, zone: Number(ship.zone) || 8, margin: Number.isFinite(margin) && margin >= 0 ? margin : 1, percent: Number.isFinite(percent) && percent >= 0 ? percent : 0 } });
            if (!q.ok || !q.prices) throw new Error(`Shipping could not be worked out: ${q.reason ?? "unknown reason"}. Make this product by hand.`);
            shipPrices = {
              priority: c.noPriority ? "" : q.prices.priority, priority_extra: c.noPriority ? "" : q.prices.priority_extra,
              express: c.noExpress ? "" : q.prices.express, express_extra: c.noExpress ? "" : q.prices.express_extra,
            };
          }
          for (let i = 0; i < open.length; i += CHUNK) {
            const r = await api<CreateResp>("/ebay-batch/create", {
              method: "POST",
              body: {
                product_id: p.id, store: mold.store, mold: { item_id: mold.item_id ?? null, copy_id: mold.copy_id ?? null },
                mode: c.mode, base: c.base, show_mpn: showMpn, compat_note: c.note ?? "", model_ids: open.slice(i, i + CHUNK), selected: open, batch_id: batchRef.current,
                ship_prices: shipPrices,
              },
            });
            batchRef.current = r.batch_id;
            setBatchId(r.batch_id);
            row.created += r.created.length;
            row.skipped += r.skipped.length;
            row.empty += r.created.filter((x) => x.compat_rows === 0).length;
            row.failed.push(...r.failed.map((f) => `${f.model}: ${f.error}`));
            for (const w of r.warnings) if (!row.notes.includes(w)) row.notes.push(w);
          }
        }
      } catch (e) {
        row.error = errMsg(e);
      }
      rows.push(row);
    }
    setRest({ running: false, at: todo.length, total: todo.length, rows });
  }

  useEffect(() => {
    if (reviewId || plans) return;
    api<{ batches: BatchRow[] }>("/ebay-batch/batches").then((r) => setBatches(r.batches)).catch(() => setBatches([]));
  }, [reviewId, plans]);

  async function deleteBatch(b: BatchRow) {
    if (!window.confirm(`Delete batch ${b.batch_id} (${b.drafts - b.listed} draft${b.drafts - b.listed === 1 ? "" : "s"})? Nothing on eBay changes. Drafts already listed are kept.`)) return;
    try {
      await api(`/ebay-batch/batch/${b.batch_id}/delete-all`, { method: "POST" });
      const r = await api<{ batches: BatchRow[] }>("/ebay-batch/batches");
      setBatches(r.batches);
    } catch { /* leave the list as it is */ }
  }

  if (reviewId) return <Review batchId={reviewId} />;
  if (plans && mold && rest) {
    const made = rest.rows.reduce((a, r) => a + r.created, 0);
    const bad = rest.rows.filter((r) => r.error || r.failed.length > 0);
    const empty = rest.rows.reduce((a, r) => a + r.empty, 0);
    return (
      <div className="space-y-3">
        {rest.running ? (
          <Notice>Making drafts for product {Math.min(rest.at + 1, rest.total)} of {rest.total}: {plans[plans.length - rest.total + rest.at]?.title}. {made} draft{made === 1 ? "" : "s"} made so far. Keep this page open.</Notice>
        ) : (
          <Notice kind={bad.length ? "error" : "success"}>
            Done: {made} draft{made === 1 ? "" : "s"} made for {rest.rows.length} product{rest.rows.length === 1 ? "" : "s"}{bad.length ? `, ${bad.length} with problems` : ""}.
            {empty > 0 ? ` ${empty} draft${empty === 1 ? " has" : "s have"} no compatibility rows. They are flagged in the review.` : ""}
          </Notice>
        )}
        {rest.running && <button type="button" className={btn2Cls} onClick={() => { stopRef.current = true; }}>Stop after this product</button>}
        <ul className="divide-y divide-gray-200 rounded border border-gray-200 text-sm">
          {rest.rows.map((r) => (
            <li key={r.title} className="space-y-0.5 px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1">{r.title}</span>
                {r.error || r.failed.length > 0 ? <Badge tone="amber">needs a look</Badge> : <Badge tone="green">{r.created} made</Badge>}
              </div>
              {r.error && <p className="text-xs text-red-600">{r.error}</p>}
              {r.failed.map((f) => <p key={f} className="text-xs text-red-600">{f}</p>)}
              {r.skipped > 0 && <p className="text-xs text-gray-500">{r.skipped} skipped (already have a draft).</p>}
              {r.notes.map((nn) => <p key={nn} className="text-xs text-amber-700">{nn}</p>)}
            </li>
          ))}
        </ul>
        {!rest.running && (
          <div className="flex gap-2">
            <button type="button" className={btnCls} onClick={() => { setRest(null); setIdx(plans.length); }}>Review the drafts</button>
          </div>
        )}
      </div>
    );
  }
  if (plans && mold) {
    if (idx >= plans.length) {
      return batchId ? <Review batchId={batchId} /> : (
        <div className="space-y-3">
          {skipped.length > 0 && <Notice>{skippedText(skipped)}</Notice>}
          <Notice>No drafts were made.</Notice>
          <button type="button" className={btn2Cls} onClick={() => { setPlans(null); setIdx(0); setSkipped([]); }}>Start over</button>
        </div>
      );
    }
    return (
      <div className="space-y-3">
        {skipped.length > 0 && <Notice>{skippedText(skipped)}</Notice>}
        <BuildProduct key={plans[idx].id} plan={plans[idx]} index={idx} total={plans.length} mold={mold} showMpn={showMpn} ship={ship}
          batchId={batchId} onBatch={(id) => { batchRef.current = id; setBatchId(id); }} onNext={() => setIdx(idx + 1)} onFinish={() => setIdx(plans.length)} carry={carry} onRunRest={(from, c) => void runRest(from, c)}
          onCancel={() => {
            if (batchId && !window.confirm("Stop here and go back to the start? Drafts already made are kept. You can delete them from the batch list on the first page.")) return;
            setPlans(null); setIdx(0); setBatchId(null); batchRef.current = null; setSkipped([]); setCarry(null); setRest(null);
          }} />
      </div>
    );
  }
  return <Choose batches={batches} onDeleteBatch={deleteBatch} onStart={(p, m, mpn, sh) => {
    // a product whose machines all have drafts already is skipped; delete those drafts and select it again to make them again
    const done = (x: Plan) => x.machines.length > 0 && x.machines.every((mm) => mm.draft_id !== null);
    setSkipped(p.filter(done).map((x) => x.title));
    setPlans(p.filter((x) => !done(x))); setMold(m); setShowMpn(mpn); setShip(sh); setIdx(0); setBatchId(null); batchRef.current = null; setCarry(null); setRest(null);
  }} />;
}

export default function EbayBatchPage() {
  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">Batch listings</h2>
      <Suspense fallback={<p className="text-sm text-gray-500">Loading…</p>}>
        <Inner />
      </Suspense>
    </div>
  );
}
