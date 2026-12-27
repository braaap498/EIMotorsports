"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { Badge, Field, Notice, btnCls, btn2Cls, dangerCls, inputCls } from "./ui";
import { useAccess } from "./AdminAccess";
import KitFitmentReview from "./KitFitmentReview";
import { MODE_FLAGS, MODE_OPTIONS, modeOf, type FitmentFlags } from "../../lib/fitmentMode";

type FitYear = { vehicle_id: number; year: number; submodel: string | null; application_note: string | null };
type PasteResult = { applied: boolean; notes: number; added: number; missing: string[]; warnings: string[] };
type FitModel = {
  model_id: number;
  make: string;
  model: string;
  vehicle_type: string | null;
  years: FitYear[];
};
type Opt = { id: number; name: string };
type ModelOpt = { id: number; name: string; make: string; year_min: number | null; year_max: number | null };
type YearRow = { vehicle_id: number; year: number };
type CatalogFit = { sku: string; machines: number } | null; // a Rocky Mountain part whose fitment can be copied on

export default function FitmentPanel({
  productId,
  flags,
  onFlagsChange,
  kitPartCount = 0,
  kitPartsDirty = false,
}: {
  productId: number;
  flags: FitmentFlags;
  onFlagsChange: (v: FitmentFlags) => void;
  kitPartCount?: number; // distributor parts on this product; the compare button only shows for 2 or more
  kitPartsDirty?: boolean; // distributor parts changed but not saved yet
}) {
  const { can } = useAccess();
  const mode = modeOf(flags);
  const mayAdd = can("fitment.add");
  const mayRemove = can("fitment.remove");
  const [sel, setSel] = useState<Set<number>>(new Set()); // machines (models) ticked for removal
  const [fits, setFits] = useState<FitModel[]>([]);
  const [msg, setMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [kitOpen, setKitOpen] = useState(false);
  const [catalogFit, setCatalogFit] = useState<CatalogFit>(null);
  const [unreadable, setUnreadable] = useState<{ sku: string; entries: string[] } | null>(null); // catalog entries to add by hand

  // pickers
  const [types, setTypes] = useState<Opt[]>([]);
  const [makes, setMakes] = useState<Opt[]>([]);
  const [typeId, setTypeId] = useState("");
  const [makeId, setMakeId] = useState("");
  const [models, setModels] = useState<ModelOpt[]>([]);
  const [modelId, setModelId] = useState("");
  const [years, setYears] = useState<number[]>([]);
  const [allYears, setAllYears] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [paste, setPaste] = useState("");
  const [checked, setChecked] = useState<PasteResult | null>(null); // what saving the pasted list would do
  const [rangeFrom, setRangeFrom] = useState("");
  const [rangeTo, setRangeTo] = useState("");

  const loadFits = useCallback(() => {
    api<{ models: FitModel[]; catalog_fitment?: CatalogFit }>(`/products/${productId}/fitment`)
      .then((r) => {
        setFits(r.models);
        setCatalogFit(r.catalog_fitment ?? null);
        setSel((prev) => new Set([...prev].filter((id) => r.models.some((m) => m.model_id === id))));
      })
      .catch((e) => setMsg({ kind: "error", text: errMsg(e) }));
  }, [productId]);
  useEffect(loadFits, [loadFits]);

  useEffect(() => {
    api<Opt[]>("/vehicle-types").then(setTypes).catch(() => {});
    api<Opt[]>("/makes").then(setMakes).catch(() => {});
  }, []);

  // models for the chosen make (and type, if one is chosen)
  useEffect(() => {
    setModelId("");
    setModels([]);
    if (!makeId) return;
    const p = new URLSearchParams({ make_id: makeId, limit: "200" });
    if (typeId) p.set("type_id", typeId);
    api<{ items: ModelOpt[] }>(`/models?${p}`)
      .then((r) => setModels(r.items))
      .catch((e) => setMsg({ kind: "error", text: errMsg(e) }));
  }, [makeId, typeId]);

  // years the chosen model has
  useEffect(() => {
    setYears([]);
    setPicked(new Set());
    setAllYears(false);
    setRangeFrom("");
    setRangeTo("");
    if (!modelId) return;
    api<YearRow[]>(`/models/${modelId}/years`)
      .then((rows) => setYears(Array.from(new Set(rows.map((r) => r.year))).sort((a, b) => a - b)))
      .catch((e) => setMsg({ kind: "error", text: errMsg(e) }));
  }, [modelId]);

  function toggle(year: number) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(year)) next.delete(year);
      else next.add(year);
      return next;
    });
  }

  function applyRange() {
    const a = Number(rangeFrom);
    const b = Number(rangeTo);
    if (!a || !b) return;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    setPicked((prev) => {
      const next = new Set(prev);
      years.forEach((y) => {
        if (y >= lo && y <= hi) next.add(y);
      });
      return next;
    });
  }

  async function add() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ added: number; already_present: number; skipped_years: number[] }>(
        `/products/${productId}/fitment`,
        {
          method: "POST",
          body: {
            model_id: Number(modelId),
            all_years: allYears,
            years: allYears ? undefined : Array.from(picked),
          },
        }
      );
      const parts = [`${r.added} added`];
      if (r.already_present) parts.push(`${r.already_present} already present`);
      if (r.skipped_years.length) parts.push(`skipped ${r.skipped_years.join(", ")} (model has no such year)`);
      setMsg({ kind: "success", text: parts.join(", ") });
      setPicked(new Set());
      setAllYears(false);
      loadFits();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function remove(body: { vehicle_ids?: number[]; model_id?: number }) {
    setBusy(true);
    setMsg(null);
    try {
      await api(`/products/${productId}/fitment/remove`, { method: "POST", body });
      loadFits();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function editNote(years: FitYear[], label: string) {
    const current = Array.from(new Set(years.map((y) => y.application_note ?? "")));
    const note = prompt(`Application note for ${label} (leave empty to clear)`, current.length === 1 ? current[0] : "");
    if (note === null) return;
    setBusy(true);
    setMsg(null);
    try {
      await api(`/products/${productId}/application-notes`, { method: "PUT", body: { vehicle_ids: years.map((y) => y.vehicle_id), note } });
      loadFits();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function sendPaste(apply: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<PasteResult>(`/products/${productId}/application-notes/paste`, { method: "POST", body: { text: paste, apply } });
      setChecked(r);
      if (apply) {
        setPaste("");
        loadFits();
      }
    } catch (e) {
      setChecked(null);
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  // products made from a Rocky Mountain part before making a product copied its fitment: copy it on now
  async function fromCatalog() {
    setBusy(true);
    setMsg(null);
    setUnreadable(null);
    try {
      const r = await api<{ sku: string; fitment_added: number; already_had: number; unreadable: number; unreadable_entries?: string[]; makes_created: number; models_created: number; years_created: number }>(
        `/products/${productId}/fitment/from-catalog`,
        { method: "POST" }
      );
      const parts = [`${r.fitment_added} model year${r.fitment_added === 1 ? "" : "s"} added from Rocky Mountain part ${r.sku}`];
      if (r.already_had) parts.push(`${r.already_had} already present`);
      const created = [
        r.makes_created && `${r.makes_created} make${r.makes_created === 1 ? "" : "s"}`,
        r.models_created && `${r.models_created} model${r.models_created === 1 ? "" : "s"}`,
        r.years_created && `${r.years_created} year${r.years_created === 1 ? "" : "s"}`,
      ].filter(Boolean);
      if (created.length) parts.push(`new to the fitment tool: ${created.join(", ")}`);
      if (r.unreadable) parts.push(`${r.unreadable} entr${r.unreadable === 1 ? "y" : "ies"} could not be read (listed below; add ${r.unreadable === 1 ? "it" : "them"} by hand)`);
      if (r.unreadable_entries?.length) setUnreadable({ sku: r.sku, entries: r.unreadable_entries });
      setMsg({ kind: "success", text: parts.join("; ") });
      loadFits();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }
  const showCatalogBtn = mayAdd && mode === "vehicle" && fits.length === 0 && !!catalogFit;

  const canAdd = !!modelId && (allYears || picked.size > 0);

  const toggleSel = (id: number) =>
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allSelected = fits.length > 0 && sel.size === fits.length;
  async function removeSelected() {
    const chosen = fits.filter((f) => sel.has(f.model_id));
    if (chosen.length < 2) return;
    const yearsCount = chosen.reduce((n, f) => n + f.years.length, 0);
    if (!confirm(`Remove ${chosen.length} machines (${yearsCount} model years) from this product?`)) return;
    await remove({ vehicle_ids: chosen.flatMap((f) => f.years.map((y) => y.vehicle_id)) });
    setSel(new Set());
  }

  const addForm = (pos: "top" | "bottom") => (
      <div className={`space-y-3 ${pos === "top" ? "border-b pb-4" : "border-t pt-4"} border-gray-200`}>
        <h3 className="text-sm font-medium text-gray-700">Add fitment</h3>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Machine type (narrows models)">
            <select className={inputCls} value={typeId} onChange={(e) => setTypeId(e.target.value)}>
              <option value="">All types</option>
              {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </Field>
          <Field label="Make">
            <select className={inputCls} value={makeId} onChange={(e) => setMakeId(e.target.value)}>
              <option value="">Select make</option>
              {makes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </Field>
          <Field label="Model">
            <select className={inputCls} value={modelId} onChange={(e) => setModelId(e.target.value)} disabled={!makeId}>
              <option value="">Select model</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}{m.year_min != null ? ` (${m.year_min === m.year_max ? m.year_min : `${m.year_min}–${m.year_max}`})` : ""}
                </option>
              ))}
            </select>
          </Field>
        </div>

        {modelId && (
          <div className="space-y-3 rounded border border-gray-200 bg-gray-50 p-3">
            {years.length === 0 ? (
              <p className="text-sm text-gray-500">This model has no years yet. Add them under Models &amp; years first.</p>
            ) : (
              <>
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="checkbox" checked={allYears} onChange={(e) => setAllYears(e.target.checked)} />
                  Fits all years ({years[0]}–{years[years.length - 1]})
                </label>

                <div className={allYears ? "pointer-events-none opacity-40" : ""}>
                  <div className="mb-3 flex flex-wrap items-end gap-2">
                    <Field label="Pick a range: from">
                      <select className={`${inputCls} w-28`} value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value)}>
                        <option value="">—</option>
                        {years.map((y) => <option key={y} value={y}>{y}</option>)}
                      </select>
                    </Field>
                    <Field label="to">
                      <select className={`${inputCls} w-28`} value={rangeTo} onChange={(e) => setRangeTo(e.target.value)}>
                        <option value="">—</option>
                        {years.map((y) => <option key={y} value={y}>{y}</option>)}
                      </select>
                    </Field>
                    <button type="button" className={btn2Cls} onClick={applyRange} disabled={!rangeFrom || !rangeTo}>
                      Select range
                    </button>
                    <button type="button" className={btn2Cls} onClick={() => setPicked(new Set())}>Clear</button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {years.map((y) => (
                      <label key={y} className={`cursor-pointer rounded border px-2 py-1 text-sm ${picked.has(y) ? "border-black bg-black text-white" : "border-gray-300 bg-white"}`}>
                        <input type="checkbox" className="sr-only" checked={picked.has(y)} onChange={() => toggle(y)} />
                        {y}
                      </label>
                    ))}
                  </div>
                </div>
              </>
            )}
            <button className={btnCls} disabled={busy || !canAdd} onClick={add}>
              {allYears ? "Add all years" : `Add ${picked.size} year${picked.size === 1 ? "" : "s"}`}
            </button>
          </div>
        )}
      </div>
  );

  return (
    <details className="rounded-lg border border-gray-200 bg-white p-4">
      <summary className="cursor-pointer text-lg font-semibold">
        Fitment <span className="text-sm font-normal text-gray-500">({fits.length} machine{fits.length === 1 ? "" : "s"}{mode === "vehicle" ? "" : `, ${MODE_OPTIONS.find((o) => o.value === mode)?.short.toLowerCase()}`})</span>
        {showCatalogBtn && catalogFit && (
          <button
            type="button"
            className={`${btn2Cls} float-right text-sm font-normal`}
            disabled={busy || kitPartsDirty}
            title={kitPartsDirty ? "Save the distributor parts first." : `Copy the ${catalogFit.machines} machine${catalogFit.machines === 1 ? "" : "s"} listed for Rocky Mountain part ${catalogFit.sku}`}
            onClick={(e) => {
              e.preventDefault(); // a click inside <summary> would otherwise open/close the panel
              e.stopPropagation();
              void fromCatalog();
            }}
          >
            {busy ? "Getting fitment…" : "Get fitment"}
          </button>
        )}
      </summary>

      <div className="mt-3 space-y-5">
      <fieldset className="space-y-2" disabled={!mayAdd}>
        <legend className="mb-1 text-sm font-medium text-gray-700">
          How this product matches vehicles <span className="text-xs font-normal text-gray-500">– saved with the Save button</span>
        </legend>
        {MODE_OPTIONS.map((o) => (
          <label key={o.value} className="flex cursor-pointer items-start gap-2 text-sm">
            <input type="radio" name="fitment-mode" className="mt-1" checked={mode === o.value} onChange={() => onFlagsChange(MODE_FLAGS[o.value])} />
            <span>
              <span className="font-medium">{o.label}</span>
              <span className="block text-xs text-gray-500">{o.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {mode === "universal_search" && (
        <Notice kind="info">This product fits every machine, so it shows in every vehicle search. You don&apos;t need to add fitment below.</Notice>
      )}
      {mode === "universal_category" && (
        <Notice kind="info">
          This product is universal but stays out of the vehicle search, except for the models you add below. Customers find it under its category.
        </Notice>
      )}
      {mode === "not_vehicle" && (
        <Notice kind="info">This product doesn&apos;t need vehicle fitment. It never appears in a vehicle search and is not on the needs-fitment list.</Notice>
      )}
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {unreadable && (
        <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <div className="mb-2 flex items-start justify-between gap-2">
            <span className="font-medium">
              Could not read {unreadable.entries.length === 1 ? "this entry" : `these ${unreadable.entries.length} entries`} in Rocky Mountain part {unreadable.sku}&apos;s fitment. Add {unreadable.entries.length === 1 ? "it" : "them"} with Add fitment below:
            </span>
            <button type="button" className="text-amber-700 hover:text-amber-950" onClick={() => setUnreadable(null)} aria-label="Dismiss">×</button>
          </div>
          <ul className="space-y-1">
            {unreadable.entries.map((e, i) => (
              <li key={i}><code className="rounded bg-white px-1.5 py-0.5 font-mono text-xs text-gray-800">{e}</code></li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-amber-800">Expected form: years:MAKE:MODEL, e.g. 2015-2020:HONDA:TRX420.</p>
        </div>
      )}

      {mayAdd && mode !== "not_vehicle" && kitPartCount > 1 && (
        <div className="space-y-2">
          {!kitOpen && (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={btn2Cls} disabled={kitPartsDirty} onClick={() => setKitOpen(true)}>
                Compare kit parts&apos; fitment
              </button>
              <span className="text-xs text-gray-500">
                {kitPartsDirty ? "Save the distributor parts first." : `Finds the machines and years that all ${kitPartCount} parts fit, then lets you accept or reject each.`}
              </span>
            </div>
          )}
          {kitOpen && <KitFitmentReview productId={productId} onClose={() => setKitOpen(false)} onDone={loadFits} />}
        </div>
      )}

      {mayAdd && mode !== "not_vehicle" && addForm("top")}

      {mayAdd && mode !== "not_vehicle" && (
        <details className="rounded border border-gray-200 p-3">
          <summary className="cursor-pointer text-sm font-medium text-gray-700">Paste application notes</summary>
          <div className="mt-2 space-y-2">
            <p className="text-xs text-gray-500">Make on its own line, then a year, then each model followed by its &ldquo;Application: …&rdquo; line.</p>
            <textarea
              className={`${inputCls} h-40 w-full font-mono text-xs`}
              value={paste}
              onChange={(e) => {
                setPaste(e.target.value);
                setChecked(null);
              }}
            />
            <div className="flex gap-2">
              <button type="button" className={btn2Cls} disabled={busy || !paste.trim()} onClick={() => void sendPaste(false)}>Check</button>
              <button type="button" className={btnCls} disabled={busy || !paste.trim() || !checked} onClick={() => void sendPaste(true)}>Save notes</button>
            </div>
            {checked && (
              <div className="space-y-1 text-sm">
                <p>
                  {checked.applied ? "Saved: " : "Ready to save: "}
                  {checked.notes} model year note(s), {checked.added} model year(s) {checked.applied ? "added" : "to add"} to this product&apos;s fitment.
                </p>
                {[...checked.warnings, ...checked.missing.map((m) => `Not in the fitment tool, skipped: ${m}`)].map((w, i) => (
                  <p key={i} className="text-amber-800">{w}</p>
                ))}
              </div>
            )}
          </div>
        </details>
      )}

      {(mode !== "not_vehicle" || fits.length > 0) && (
      <div>
        <h3 className="mb-2 text-sm font-medium text-gray-700">Fits these machines</h3>
        {fits.length === 0 ? (
          <p className="text-sm text-gray-500">No fitment added yet.</p>
        ) : (
          <>
          {mayRemove && (
            <div className="mb-3 flex flex-wrap items-center gap-3 rounded border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={(e) => setSel(e.target.checked ? new Set(fits.map((f) => f.model_id)) : new Set())}
                />
                Select all
              </label>
              <span className="text-gray-500">{sel.size} selected</span>
              {sel.size > 0 && (
                <button type="button" className={btn2Cls} onClick={() => setSel(new Set())}>Deselect all</button>
              )}
              {sel.size > 1 && (
                <button type="button" className={dangerCls} disabled={busy} onClick={() => void removeSelected()}>
                  Remove all selected ({sel.size})
                </button>
              )}
            </div>
          )}
          <ul className="space-y-3">
            {fits.map((f) => (
              <li key={f.model_id} className={`rounded border p-3 ${sel.has(f.model_id) ? "border-red-300 bg-red-50" : "border-gray-200"}`}>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {mayRemove && (
                      <input type="checkbox" checked={sel.has(f.model_id)} onChange={() => toggleSel(f.model_id)} aria-label={`Select ${f.make} ${f.model}`} />
                    )}
                    <span>
                    {f.make} {f.model} {f.vehicle_type && <Badge>{f.vehicle_type}</Badge>}
                    <span className="ml-2 text-xs font-normal text-gray-500">{f.years.length} year(s)</span>
                    </span>
                  </div>
                  <div className="flex gap-2">
                  {mayAdd && (
                    <button type="button" className={btn2Cls} disabled={busy} onClick={() => void editNote(f.years, `${f.make} ${f.model} (all years)`)}>
                      Note for all years
                    </button>
                  )}
                  {mayRemove && (
                    <button
                      className={dangerCls}
                      disabled={busy}
                      onClick={() => {
                        if (confirm(`Remove ${f.make} ${f.model} (all years)?`)) remove({ model_id: f.model_id });
                      }}
                    >
                      Remove model
                    </button>
                  )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {f.years.map((y) => (
                    <span key={y.vehicle_id} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-gray-50 px-2 py-1 text-sm">
                      {y.year}
                      {mayAdd ? (
                        <button type="button" className="text-xs text-blue-700 underline" disabled={busy} onClick={() => void editNote([y], `${y.year} ${f.make} ${f.model}`)}>
                          {y.application_note || "+ note"}
                        </button>
                      ) : (
                        y.application_note && <span className="text-xs text-gray-600">{y.application_note}</span>
                      )}
                      {mayRemove && (
                        <button type="button" className="text-gray-400 hover:text-red-600" disabled={busy} onClick={() => remove({ vehicle_ids: [y.vehicle_id] })} aria-label={`Remove ${y.year}`}>
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          </>
        )}
      </div>
      )}

      {/* a second Add form under the list, only once the list is long enough to need scrolling back up */}
      {mayAdd && mode !== "not_vehicle" && fits.length >= 10 && addForm("bottom")}
      </div>
    </details>
  );
}
