"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { getSupabase } from "../../../lib/supabase";
import ClearableInput from "../../../components/admin/ClearableInput";
import { Badge, Notice, btnCls, btn2Cls, inputCls } from "../../../components/admin/ui";

type Row = { id: number; product_id: number; origin: string; verdict: string | null; name: string; sku: string; items: number };
type Item = {
  id: number; make_text: string | null; model_text: string | null; make_id: number | null; model_id: number | null;
  year_from: number | null; year_to: number | null; years_note: string; source_kind: string; source_ref: string | null;
  evidence: string | null; confidence: "high" | "medium" | "low";
};
type Detail = { proposal: { id: number; verdict: string; notes: string } | null; items: Item[] };
type Pdf = { id: number; name: string; brand: string; status: string; pages: number; pages_done: number; error: string | null };

type Found = { id: number; title: string; sku: string; mpn: string | null; fitment_rows: number };
type VType = { id: number; name: string; slug: string };
type Similar = { id: number; name: string; years: number[]; serials: Record<string, string> };
type PModel = { model: string; years: number[]; model_exists: boolean; new_years: number; similar: Similar[]; type_id: number | null; serials: Record<string, string>; notes: Record<string, string[]>; serial_conflicts: { year: number; current: string; new: string }[] };
type PMake = { make: string; make_exists: boolean; models: PModel[] };
type Preview = {
  makes: PMake[]; warnings: string[];
  totals: { makes: number; new_makes: number; models: number; new_models: number; model_years: number };
};

const yearsText = (ys: number[]) => {
  const out: string[] = [];
  for (let i = 0; i < ys.length; ) {
    let j = i;
    while (j + 1 < ys.length && ys[j + 1] === ys[j] + 1) j++;
    out.push(j === i ? String(ys[i]) : `${ys[i]}–${ys[j]}`);
    i = j + 1;
  }
  return out.join(", ");
};

const tone = (c: string) => (c === "high" ? "green" : c === "medium" ? "amber" : "gray");

// one side of "Copy fitment": search for a product, then pick it
function ProductSearch({ label, value, onPick }: { label: string; value: Found | null; onPick: (p: Found | null) => void }) {
  const [q, setQ] = useState("");
  const [list, setList] = useState<Found[] | null>(null);
  const [error, setError] = useState("");
  const search = async () => {
    if (!q.trim()) return;
    setError("");
    try {
      const r = await api<Found[]>(`/fitment-research/paste/products?q=${encodeURIComponent(q.trim())}`);
      setList(r);
      if (r.length === 1) onPick(r[0]);
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <div className="min-w-0 space-y-2">
      <div className="text-sm font-medium">{label}</div>
      <div className="flex gap-2">
        <ClearableInput className={inputCls + " w-full"} placeholder="Product id, SKU or part #" value={q}
          onClear={() => { setQ(""); setList(null); setError(""); onPick(null); }}
          onChange={(e) => { setQ(e.target.value); setList(null); onPick(null); }} onKeyDown={(e) => e.key === "Enter" && search()} />
        <button type="button" className={btn2Cls + " shrink-0"} disabled={!q.trim()} onClick={search}>Find</button>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {value ? (
        <p className="text-sm"><b>{value.title}</b> <span className="text-gray-400">{value.sku} {value.mpn ?? ""}</span> <Badge>{value.fitment_rows} vehicles</Badge></p>
      ) : list && (
        <ul className="max-h-60 divide-y overflow-y-auto rounded border border-gray-200 text-sm">
          {list.map((f) => (
            <li key={f.id}>
              <button type="button" className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-gray-50" onClick={() => onPick(f)}>
                <span className="truncate">{f.title} <span className="text-gray-400">{f.sku} {f.mpn ?? ""}</span></span>
                <Badge>{f.fitment_rows} vehicles</Badge>
              </button>
            </li>
          ))}
          {list.length === 0 && <li className="px-3 py-2 text-gray-500">No product matches that.</li>}
        </ul>
      )}
    </div>
  );
}

function CopyFitment() {
  const [from, setFrom] = useState<Found | null>(null);
  const [to, setTo] = useState<Found | null>(null);
  const [toRound, setToRound] = useState(0); // a new number empties the "Copy to" box
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const copy = async () => {
    if (!from || !to) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await api<{ added: number; already_had: number }>(`/fitment-research/products/${to.id}/copy-from/${from.id}`, { method: "POST" });
      setTo(null); // cleared, ready for the next destination; the source stays
      setToRound((n) => n + 1);
      setResult({ kind: "success", text: `${r.added} vehicles added to ${to.sku}${r.already_had ? `; it already had ${r.already_had}` : ""}.` });
    } catch (e) {
      setResult({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-3 rounded border border-gray-200 p-4">
      <h2 className="font-semibold">Copy fitment</h2>
      <p className="text-xs text-gray-500">Adds the source product&apos;s vehicles to the destination. Nothing the destination already has is removed.</p>
      <div className="grid gap-4 md:grid-cols-2">
        <ProductSearch label="Copy from" value={from} onPick={(p) => { setFrom(p); setResult(null); }} />
        <ProductSearch key={toRound} label="Copy to" value={to} onPick={(p) => { setTo(p); setResult(null); }} />
      </div>
      {from && from.fitment_rows === 0 && <p className="text-sm text-amber-700">The source product has no vehicles to copy.</p>}
      {from && to && from.id === to.id && <p className="text-sm text-amber-700">Choose two different products.</p>}
      <button type="button" className={btnCls} disabled={busy || !from || !to || from.id === to.id || from.fitment_rows === 0} onClick={copy}>
        {busy ? "Copying…" : "Copy fitment"}
      </button>
      {result && <Notice kind={result.kind}>{result.text}</Notice>}
    </section>
  );
}

export default function FitmentResearchPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [pdfs, setPdfs] = useState<Pdf[]>([]);
  const [open, setOpen] = useState<Row | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [picked, setPicked] = useState<Record<number, boolean>>({});
  const [years, setYears] = useState<Record<number, [string, string]>>({});
  const [pid, setPid] = useState("");
  // area: which heading the message is shown beside ("page" = floating at the top right)
  const [msg, setMsg] = useState<{ kind: "info" | "error" | "success"; text: string; area?: "suggest" | "paste" | "page" } | null>(null);
  const [busy, setBusy] = useState(false);
  // paste copied catalog fitment onto one product
  const [pq, setPq] = useState("");
  const [found, setFound] = useState<Found[]>([]);
  const [target, setTarget] = useState<Found | null>(null);
  const [vtypes, setVtypes] = useState<VType[]>([]);
  const [vtype, setVtype] = useState("");
  const [pasted, setPasted] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [skipMakes, setSkipMakes] = useState<Record<string, boolean>>({});
  const [skipModels, setSkipModels] = useState<Record<string, boolean>>({});
  const [useModel, setUseModel] = useState<Record<string, number>>({}); // "make|model" -> similar model picked
  const [overwrite, setOverwrite] = useState<Record<string, boolean>>({}); // serial numbers to replace; default is keep

  useEffect(() => {
    if (!msg || msg.kind === "error") return;
    const t = setTimeout(() => setMsg(null), 6000);
    return () => clearTimeout(t);
  }, [msg]);

  const load = useCallback(() => {
    api<Row[]>("/fitment-research/queue").then(setRows).catch((e) => setMsg({ kind: "error", text: errMsg(e) }));
    api<Pdf[]>("/fitment-research/pdfs").then(setPdfs).catch(() => {});
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    api<VType[]>("/vehicle-types").then(setVtypes).catch(() => {});
  }, []);
  // keep PDF progress fresh while one is being read
  useEffect(() => {
    if (!pdfs.some((p) => p.status === "indexing")) return;
    const t = setInterval(() => api<Pdf[]>("/fitment-research/pdfs").then(setPdfs).catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [pdfs]);

  const run = async (fn: () => Promise<string>, area: "suggest" | "paste" | "page" = "page") => {
    setBusy(true); setMsg(null);
    try { setMsg({ kind: "success", text: await fn(), area }); load(); } catch (e) { setMsg({ kind: "error", text: errMsg(e), area }); }
    setBusy(false);
  };
  const runIn = (area: "suggest" | "paste", fn: () => Promise<string>) => run(fn, area);
  // The message for one section, shown to the right of that section's heading, styled like the old banner. It sits in the
  // heading line (no extra row), so nothing below it moves. Messages with no section of their own (approve, dismiss, PDFs)
  // show beside the "Paste fitment" heading too, so nothing appears at the top of the page any more.
  const inlineMsg = (area: "suggest" | "paste") =>
    msg && (msg.area === area || (area === "paste" && (msg.area ?? "page") === "page")) ? (
      <span
        className={`min-w-0 cursor-pointer truncate rounded border px-3 py-1 text-sm font-normal ${
          msg.kind === "error" ? "border-red-200 bg-red-50 text-red-800" : msg.kind === "success" ? "border-green-200 bg-green-50 text-green-800" : "border-blue-200 bg-blue-50 text-blue-800"
        }`}
        title={`${msg.text} (click to close)`} onClick={() => setMsg(null)}
      >
        {msg.text}
      </span>
    ) : null;

  const review = async (r: Row) => {
    setOpen(r); setDetail(null);
    const d = await api<Detail>(`/fitment-research/products/${r.product_id}/proposal`);
    setDetail(d);
    setPicked(Object.fromEntries(d.items.map((i) => [i.id, i.confidence !== "low" && !!i.model_id])));
    setYears({});
  };

  const apply = (markUniversal = false) => open && detail?.proposal && run(async () => {
    const items = detail.items.filter((i) => picked[i.id]).map((i) => {
      const y = years[i.id];
      return { item_id: i.id, year_from: y?.[0] ? Number(y[0]) : undefined, year_to: y?.[1] ? Number(y[1]) : undefined };
    });
    const r = await api<{ added: number; skipped: number }>(`/fitment-research/proposals/${detail.proposal!.id}/apply`, { method: "POST", body: { items, mark_universal: markUniversal } });
    setOpen(null);
    return `Added ${r.added} machine-years${r.skipped ? `; ${r.skipped} skipped (no model or years)` : ""}.`;
  });

  const findProduct = () => runIn("paste", async () => {
    const r = await api<Found[]>(`/fitment-research/paste/products?q=${encodeURIComponent(pq.trim())}`);
    setFound(r);
    if (r.length === 1) setTarget(r[0]);
    return r.length ? `${r.length} product${r.length === 1 ? "" : "s"} found.` : "No product matches that.";
  });

  const previewPaste = () => runIn("paste", async () => {
    const r = await api<Preview>("/fitment-research/paste/preview", { method: "POST", body: { text: pasted } });
    setPreview(r); setSkipMakes({}); setSkipModels({}); setUseModel({}); setOverwrite({});
    const t = r.totals;
    return `Read ${t.makes} makes, ${t.models} models, ${t.model_years} model-years. ${t.new_makes} new makes and ${t.new_models} new models would be created. Nothing is saved yet.`;
  });

  const applyPaste = () => {
    if (!vtype) { setMsg({ kind: "error", text: "Choose the type for new models first. Nothing was added.", area: "paste" }); return; }
    return applyPasteNow();
  };
  const applyPasteNow = () => target && runIn("paste", async () => {
    const r = await api<Record<string, number>>(`/fitment-research/products/${target.id}/paste/apply`, {
      method: "POST",
      body: {
        text: pasted, vehicle_type_id: Number(vtype),
        skip_makes: Object.keys(skipMakes).filter((k) => skipMakes[k]),
        skip_models: Object.keys(skipModels).filter((k) => skipModels[k]),
        use_models: useModel,
        overwrite_serials: Object.keys(overwrite).filter((k) => overwrite[k]),
      },
    });
    setPreview(null); setPasted("");
    return `Fitment added to ${target.title}: ${r.fitment_added} vehicles (${r.already_had} already had). Created ${r.makes_created} makes, ${r.models_created} models and ${r.years_created} years.` +
      (r.serials_added || r.serials_replaced || r.serials_kept ? ` Serial numbers: ${r.serials_added} added, ${r.serials_replaced} overwritten, ${r.serials_kept} kept.` : "") +
      (r.application_notes ? ` Application notes: ${r.application_notes} model-years.` : "");
  });

  const uploadPdf = (f: File) => run(async () => {
    const { data } = await getSupabase().auth.getSession();
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL ?? ""}/admin/fitment-research/pdfs?name=${encodeURIComponent(f.name)}`, {
      method: "POST", headers: { Authorization: `Bearer ${data.session?.access_token}`, "Content-Type": "application/pdf" }, body: f,
    });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.detail ?? `Upload failed (${res.status})`);
    return `${f.name} is being read. It can be used once it says ready.`;
  });

  return (
    <div className="space-y-6">
      <section className="space-y-3 rounded border border-gray-200 p-4">
        <h2 className="flex h-8 items-center gap-3 font-semibold">Find suggestions{inlineMsg("suggest")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button className={btnCls} disabled={busy} onClick={() => runIn("suggest", async () => {
            const r = await api<{ looked_at: number; suggestions_made: number }>("/fitment-research/names/run", { method: "POST", body: { limit: 500 } });
            return `Read ${r.looked_at} product names; ${r.suggestions_made} suggestions made.`;
          })}>Read machines from product names</button>
          <span className="text-sm text-gray-500">or research one product with AI:</span>
          <input className={inputCls + " w-28"} placeholder="Product id" value={pid} onChange={(e) => setPid(e.target.value)} />
          <button className={btn2Cls} disabled={busy || !pid} onClick={() => runIn("suggest", async () => {
            const r = await api<{ machines: number; verdict: string; used_catalog_pages: number }>(`/fitment-research/products/${pid}/ai`, { method: "POST" });
            return `AI found ${r.machines} machines (${r.verdict}); ${r.used_catalog_pages} catalog pages used.`;
          })}>{busy ? "Working…" : "Research"}</button>
        </div>
        <p className="text-xs text-gray-500">Nothing changes on a product until you approve a suggestion below.</p>
      </section>

      <section className="space-y-3 rounded border border-gray-200 p-4">
        <h2 className="flex h-8 items-center gap-3 font-semibold">Paste fitment from the catalog{inlineMsg("paste")}</h2>
        <p className="text-xs text-gray-500">
          On the distributor catalog page open the Fitment tab, click Expand All, copy everything and paste it here. Missing makes and models are
          added, years are added, and the part is linked to every pasted model-year (this also feeds its eBay compatible vehicles).
        </p>
        {/* The search box and the button are laid out exactly as before; the product that was found sits right beside the button. */}
        <div className="flex flex-wrap items-center gap-2">
          <input className={inputCls + " w-64"} placeholder="Product id, SKU or part # (e.g. 56-132)" value={pq}
            onChange={(e) => { setPq(e.target.value); setTarget(null); }} onKeyDown={(e) => e.key === "Enter" && pq.trim() && findProduct()} />
          <div className="flex w-full items-center gap-2">
            <button className={btn2Cls + " shrink-0"} disabled={busy || !pq.trim()} onClick={findProduct}>Find product</button>
            <div className="relative min-w-0 flex-1">
              {target && (
                <div className="flex items-center gap-2 text-sm">
                  <b className="truncate">{target.title}</b>
                  <span className="shrink-0 text-gray-400">{target.sku} {target.mpn ?? ""}</span>
                  <span className="shrink-0"><Badge tone={target.fitment_rows ? "amber" : "gray"}>{target.fitment_rows} vehicles already</Badge></span>
                </div>
              )}
              {!target && found.length > 1 && (
                <ul className="absolute left-0 top-0 z-10 w-full divide-y rounded border border-gray-200 bg-white text-sm shadow-lg">
                  {found.map((f) => (
                    <li key={f.id} className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 hover:bg-gray-50" onClick={() => setTarget(f)}>
                      <span className="truncate">{f.title} <span className="text-gray-400">{f.sku} {f.mpn ?? ""}</span></span>
                      <Badge>{f.fitment_rows} vehicles</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
        <textarea className={inputCls + " h-96 w-full font-mono text-xs"} placeholder={"BMW\n2019\nF750GS\nApplication Note: Front\n2009\nG650GS\n\nOR\n\nHONDA Rancher 420 2x4 2009 - 2026\nApplication Note: Front\nHONDA Rancher 420 4x4 EPS 2020 - 2024\nHONDA Rancher 420 AT 4x4 IRS 2009 - 2014\n\nOR\n\nYear\tMake\tModel\n2006\tYamaha\tBlaster 200\nApplication Note: Front\n2006\tYamaha\tBlaster 200 Special Edition\n2005\tYamaha\tBlaster 200\n\nOR\n\nArtic Cat\n2010 CF8 GREEN (S2010CFH1EUSG) - Piston And Crankshaft\nApplication Note: Front\n2010 CF8 LE BLACK (S2010CFHLEUSB) - Piston And Crankshaft\n2010 CF8 SNO PRO WHITE (S2010CFHSPUSW) - Piston And Crankshaft"}
          value={pasted} onChange={(e) => { setPasted(e.target.value); setPreview(null); }} />
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm text-gray-600">New models go under type</label>
          <select className={inputCls + " w-44" + (vtype ? "" : " border-amber-500")} value={vtype} onChange={(e) => setVtype(e.target.value)}>
            <option value="">Choose…</option>
            {vtypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <button className={btnCls} disabled={busy || !pasted.trim()} onClick={previewPaste}>Preview</button>
        </div>
        {preview && (
          <div className="space-y-2">
            {preview.warnings.length > 0 && <Notice kind="info">{preview.warnings.join(" ")}</Notice>}
            {(() => {
              const seen: Record<string, Set<string>> = {};
              const names: Record<string, string> = {};
              for (const mk of preview.makes) for (const m of mk.models) {
                const key = `${mk.make}|${m.model}`;
                const x = (m.similar ?? []).find((s) => s.id === useModel[key]);
                if (!x || skipMakes[mk.make] || skipModels[key]) continue;
                for (const [y, v] of Object.entries(m.serials ?? {})) {
                  (seen[`${x.id}|${y}`] ??= new Set()).add(v);
                  names[`${x.id}|${y}`] = `${y} ${x.name}`;
                }
              }
              const clash = Object.keys(seen).filter((k) => seen[k].size > 1);
              return clash.length > 0 && (
                <Notice kind="info">
                  {clash.map((k) => `${names[k]} is getting ${seen[k].size} serial numbers (${[...seen[k]].join(", ")}).`).join(" ")} Only one can be saved for each.
                </Notice>
              );
            })()}
            {preview.makes.map((mk) => (
              <details key={mk.make} open className="rounded border border-gray-200">
                <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
                  <input type="checkbox" checked={!skipMakes[mk.make]} onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setSkipMakes({ ...skipMakes, [mk.make]: !e.target.checked })} />
                  <b>{mk.make}</b>
                  <Badge tone={mk.make_exists ? "gray" : "green"}>{mk.make_exists ? "make exists" : "new make"}</Badge>
                  <Badge>{mk.models.length} models</Badge>
                  <Badge tone="amber">{mk.models.filter((m) => !m.model_exists).length} new</Badge>
                  <Badge>{mk.models.reduce((a, m) => a + m.years.length, 0)} model-years to link</Badge>
                  <Badge tone="green">{mk.models.reduce((a, m) => a + m.new_years, 0)} new years</Badge>
                </summary>
                <ul className="divide-y border-t text-sm">
                  {mk.models.map((m) => {
                    const key = `${mk.make}|${m.model}`;
                    const picked = (m.similar ?? []).find((x) => x.id === useModel[key]);
                    const conflicts = !picked ? (m.serial_conflicts ?? []) : Object.entries(m.serials ?? {})
                      .filter(([y, v]) => picked.serials[y] && picked.serials[y].toUpperCase() !== v)
                      .map(([y, v]) => ({ year: Number(y), current: picked.serials[y], new: v }));
                    const newYears = picked ? m.years.filter((y) => !picked.years.includes(y)).length : m.new_years;
                    // picking a model clears any keep / overwrite answers, which belonged to the old choice
                    const pick = (id: number) => {
                      setUseModel(({ [key]: was, ...rest }) => (was === id ? rest : { ...rest, [key]: id }));
                      setOverwrite((o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith(`${key}|`))));
                    };
                    return (
                      <li key={key} className="flex items-start gap-2 px-3 py-1.5">
                        <input type="checkbox" className="mt-1" checked={!skipModels[key]} onChange={(e) => setSkipModels({ ...skipModels, [key]: !e.target.checked })} />
                        <div className="flex-1">
                          <span className="font-medium">{m.model}</span>{" "}
                          <Badge tone={picked ? "blue" : m.model_exists ? "gray" : "green"}>{picked ? `goes on ${picked.name}` : m.model_exists ? "exists" : "new"}</Badge>
                          {newYears > 0 && <span className="ml-1 text-xs text-gray-500">{newYears} new years</span>}
                          {m.similar.length > 0 && (
                            <span className="ml-1 inline-flex flex-wrap items-center gap-1 text-xs text-amber-700">
                              use similar:
                              {m.similar.map((x) => (
                                <button key={x.id} type="button" aria-pressed={picked?.id === x.id} onClick={() => pick(x.id)}
                                  className={`rounded border px-2 py-0.5 ${picked?.id === x.id ? "border-blue-600 bg-blue-600 text-white" : "border-gray-300 bg-white text-gray-800 hover:bg-gray-50"}`}>
                                  {x.name}
                                </button>
                              ))}
                            </span>
                          )}
                          <div className="text-xs text-gray-500">{yearsText(m.years)}</div>
                          {Object.entries(m.notes ?? {}).map(([y, n]) => (
                            <div key={y} className="text-xs text-gray-700">{y} Application Note: {n.join(" / ")}</div>
                          ))}
                          {Object.keys(m.serials ?? {}).length > 0 && (
                            <div className="text-xs text-gray-500">{Object.values(m.serials).join(", ")}</div>
                          )}
                          {conflicts.map((c) => {
                            const ck = `${key}|${c.year}`;
                            return (
                              <div key={ck} className="mt-1 flex flex-wrap items-center gap-3 rounded bg-amber-50 px-2 py-1 text-xs text-amber-900">
                                <span>{c.year} already has <b>{c.current}</b>. Pasted: <b>{c.new}</b></span>
                                <label className="flex items-center gap-1"><input type="radio" name={ck} checked={!overwrite[ck]} onChange={() => setOverwrite({ ...overwrite, [ck]: false })} />Keep existing</label>
                                <label className="flex items-center gap-1"><input type="radio" name={ck} checked={!!overwrite[ck]} onChange={() => setOverwrite({ ...overwrite, [ck]: true })} />Overwrite</label>
                              </div>
                            );
                          })}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </details>
            ))}
            <button className={btnCls} disabled={busy || !target || !vtype} onClick={applyPaste}>
              {target ? `Add this fitment to ${target.sku || target.title}` : "Find the product first"}
            </button>
            {!vtype && <span className="text-sm text-amber-700">Choose a type above to enable this.</span>}
          </div>
        )}
      </section>

      <CopyFitment />

      <section className="space-y-2 rounded border border-gray-200 p-4">
        <h2 className="font-semibold">Catalog PDFs</h2>
        <input type="file" accept="application/pdf" onChange={(e) => e.target.files?.[0] && uploadPdf(e.target.files[0])} />
        <ul className="divide-y text-sm">
          {pdfs.map((p) => (
            <li key={p.id} className="flex items-center justify-between py-1.5">
              <span>{p.name}</span>
              <span className="flex items-center gap-2">
                <Badge tone={p.status === "ready" ? "green" : p.status === "failed" ? "gray" : "amber"}>
                  {p.status === "indexing" ? `reading ${p.pages_done}/${p.pages || "?"}` : p.status}
                </Badge>
                <button className="text-red-600" onClick={() => run(async () => { await api(`/fitment-research/pdfs/${p.id}`, { method: "DELETE" }); return "Removed."; })}>Remove</button>
              </span>
            </li>
          ))}
          {pdfs.length === 0 && <li className="py-2 text-gray-500">No catalogs yet.</li>}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Waiting for review ({rows.length})</h2>
        <ul className="divide-y rounded border border-gray-200 text-sm">
          {rows.map((r) => (
            <li key={r.id} className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 hover:bg-gray-50" onClick={() => review(r)}>
              <span className="truncate">{r.name} <span className="text-gray-400">{r.sku}</span></span>
              <span className="flex shrink-0 gap-2"><Badge tone="blue">{r.origin}</Badge><Badge>{r.items} machines</Badge></span>
            </li>
          ))}
          {rows.length === 0 && <li className="px-3 py-3 text-gray-500">Nothing waiting.</li>}
        </ul>
      </section>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setOpen(null)}>
          <div className="max-h-[85vh] w-full max-w-3xl space-y-3 overflow-y-auto rounded bg-white p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold">{open.name}</h3>
            {!detail ? <p className="text-sm text-gray-500">Loading…</p> : (
              <>
                {detail.proposal?.notes && <Notice>{detail.proposal.notes}</Notice>}
                {detail.items.length === 0 && <p className="text-sm text-gray-600">No machines found (verdict: {detail.proposal?.verdict}).</p>}
                {detail.items.map((i) => (
                  <label key={i.id} className="flex items-start gap-3 rounded border border-gray-200 p-2 text-sm">
                    <input type="checkbox" className="mt-1" checked={!!picked[i.id]} disabled={!i.model_id} onChange={(e) => setPicked({ ...picked, [i.id]: e.target.checked })} />
                    <div className="flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <b>{i.make_text} {i.model_text}</b>
                        <Badge tone={tone(i.confidence)}>{i.confidence}</Badge><Badge>{i.source_kind}</Badge>
                        {!i.model_id && <Badge tone="amber">model not in lists</Badge>}
                      </div>
                      <div className="flex items-center gap-1">
                        <input className={inputCls + " w-20"} placeholder={String(i.year_from ?? "from")} onChange={(e) => setYears({ ...years, [i.id]: [e.target.value, years[i.id]?.[1] ?? ""] })} />
                        –
                        <input className={inputCls + " w-20"} placeholder={i.year_to === 9999 ? "newest" : String(i.year_to ?? "to")} onChange={(e) => setYears({ ...years, [i.id]: [years[i.id]?.[0] ?? "", e.target.value] })} />
                        {i.years_note && <span className="text-xs text-amber-700">{i.years_note}</span>}
                      </div>
                      {i.evidence && <p className="text-xs text-gray-500">{i.evidence} {i.source_ref && <>({i.source_ref})</>}</p>}
                    </div>
                  </label>
                ))}
                <div className="flex flex-wrap gap-2">
                  <button className={btnCls} disabled={busy} onClick={() => apply(false)}>Add checked fitment</button>
                  {detail.proposal?.verdict === "universal" && <button className={btn2Cls} disabled={busy} onClick={() => apply(true)}>Mark universal</button>}
                  <button className={btn2Cls} disabled={busy} onClick={() => detail.proposal && run(async () => { await api(`/fitment-research/proposals/${detail.proposal!.id}/dismiss`, { method: "POST" }); setOpen(null); return "Dismissed."; })}>Dismiss</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
