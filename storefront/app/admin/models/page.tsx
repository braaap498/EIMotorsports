"use client";

import ClearableInput from "../../../components/admin/ClearableInput";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errMsg } from "../../../lib/adminApi";
import ArrowBar from "../../../components/admin/ArrowBar";
import ModelProductsModal from "../../../components/admin/ModelProductsModal";
import DuplicateModels from "../../../components/admin/DuplicateModels";
import { loadSaved, saveSaved } from "../../../lib/savedState";
import { Badge, Field, Modal, Notice, Pager, btnCls, btn2Cls, dangerCls, inputCls } from "../../../components/admin/ui";
import { yearRanges } from "../../../lib/site";

type Opt = { id: number; name: string };
type ModelRow = {
  id: number;
  name: string;
  slug: string;
  make_id: number;
  make: string;
  vehicle_type_id: number | null;
  vehicle_type: string | null;
  year_min: number | null;
  year_max: number | null;
  products: number;
  parent_model_id: number | null;
  parent_name: string | null;
  ebay_submodel: string | null;
  submodels: number;
  serials?: string | null;
  application_notes?: { product_id: number; sku: string; title: string; note: string; years: number[] }[];
};
type ModelsResp = { total: number; items: ModelRow[] };
type YearRow = { vehicle_id: number; year: number; submodel: string | null; serial_number: string | null; products: number };

const LIMIT = 50;

function yearSpan(m: { year_min: number | null; year_max: number | null }) {
  if (m.year_min == null) return "no years";
  return m.year_min === m.year_max ? String(m.year_min) : `${m.year_min}–${m.year_max}`;
}

// ---------------------------------------------------------------- add form
function AddModel({ makes, types, onDone }: { makes: Opt[]; types: Opt[]; onDone: () => void }) {
  const [makeId, setMakeId] = useState("");
  const [typeId, setTypeId] = useState("");
  const [name, setName] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!makeId || !typeId || !name.trim()) return setError("Make, type and name are required");
    if ((from && !to) || (!from && to)) return setError("Enter both years, or neither");
    setBusy(true);
    try {
      await api("/models", {
        method: "POST",
        body: {
          make_id: Number(makeId),
          vehicle_type_id: Number(typeId),
          name: name.trim(),
          year_from: from ? Number(from) : null,
          year_to: to ? Number(to) : null,
        },
      });
      setName("");
      setFrom("");
      setTo("");
      onDone();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
      <h2 className="font-semibold">Add a model</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Field label="Make">
          <select className={inputCls} value={makeId} onChange={(e) => setMakeId(e.target.value)}>
            <option value="">Select make</option>
            {makes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Field>
        <Field label="Machine type">
          <select className={inputCls} value={typeId} onChange={(e) => setTypeId(e.target.value)}>
            <option value="">Select type</option>
            {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label="Model name" className="lg:col-span-1">
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Years from (optional)">
          <input className={inputCls} type="number" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="Years to">
          <input className={inputCls} type="number" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      <button className={btnCls} disabled={busy}>Add model</button>
    </form>
  );
}

// -------------------------------------------------------------- edit modal
function EditModal({
  model,
  makes,
  types,
  onClose,
  onChanged,
  position,
  canUp,
  canDown,
  onStep,
}: {
  model: ModelRow;
  makes: Opt[];
  types: Opt[];
  onClose: () => void;
  onChanged: () => void;
  position?: string;
  canUp: boolean;
  canDown: boolean;
  onStep: (dir: -1 | 1) => void;
}) {
  const [name, setName] = useState(model.name);
  const [makeId, setMakeId] = useState(String(model.make_id));
  const [typeId, setTypeId] = useState(model.vehicle_type_id ? String(model.vehicle_type_id) : "");
  // What is saved right now. Starts as the row the window was opened with and moves forward every time Save details works,
  // so the window knows whether anything is really unsaved (the row passed in does not change after a save).
  const [saved, setSaved] = useState({
    name: model.name,
    makeId: String(model.make_id),
    typeId: model.vehicle_type_id ? String(model.vehicle_type_id) : "",
  });
  const [years, setYears] = useState<YearRow[]>([]);
  const [yearsLoaded, setYearsLoaded] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [mergeQ, setMergeQ] = useState("");
  const [mergeResults, setMergeResults] = useState<ModelRow[]>([]);
  const [msg, setMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // where it sits now; moves forward when changed here, like "saved" above
  const [nest, setNest] = useState({ id: model.parent_model_id, name: model.parent_name, sub: model.ebay_submodel });
  const [subText, setSubText] = useState(model.ebay_submodel ?? "");
  const [parentQ, setParentQ] = useState("");
  const [parentResults, setParentResults] = useState<ModelRow[] | null>(null);

  async function setParent(parentId: number | null, sub: string) {
    await run(async () => {
      const r = await api<{ parent_model_id: number | null; parent_name: string | null; ebay_submodel: string | null }>(
        `/models/${model.id}/parent`, { method: "PATCH", body: { parent_id: parentId, ebay_submodel: sub } });
      setNest({ id: r.parent_model_id, name: r.parent_name, sub: r.ebay_submodel });
      setSubText(r.ebay_submodel ?? "");
      setParentQ("");
      setParentResults(null);
      return r.parent_name ? `Saved: submodel of ${r.parent_name}` : "Saved: it is a model of its own";
    });
  }

  const loadYears = useCallback(() => {
    api<YearRow[]>(`/models/${model.id}/years`)
      .then((y) => {
        setYears(y);
        setYearsLoaded(true);
      })
      .catch((e) => setMsg({ kind: "error", text: errMsg(e) }));
  }, [model.id]);
  useEffect(loadYears, [loadYears]);

  async function run(fn: () => Promise<string | void>, refresh = true) {
    setBusy(true);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ kind: "success", text });
      if (refresh) onChanged();
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  async function removeYear(year: number) {
    await run(async () => {
      try {
        await api(`/models/${model.id}/years/${year}`, { method: "DELETE" });
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          if (!confirm(`${e.message}\n\nRemove ${year} and those product fits anyway?`)) return;
          await api(`/models/${model.id}/years/${year}?force=true`, { method: "DELETE" });
        } else throw e;
      }
      loadYears();
    });
  }

  const detailsDirty = name !== saved.name || makeId !== saved.makeId || typeId !== saved.typeId;
  const rangePending = from !== "" && to !== "";

  async function saveDetails() {
    const clean = name.trim();
    await api(`/models/${model.id}`, {
      method: "PATCH",
      body: { name: clean, make_id: Number(makeId), vehicle_type_id: Number(typeId) },
    });
    setName(clean);
    setSaved({ name: clean, makeId, typeId });
  }

  async function addRange() {
    const r = await api<{ years_added: number }>(`/models/${model.id}/years`, {
      method: "POST",
      body: { year_from: Number(from), year_to: Number(to) },
    });
    setFrom("");
    setTo("");
    loadYears();
    return r.years_added;
  }

  /* Stepping to another model: no warning. If something was changed but not saved, it is saved first, then the window moves on.
     If that save fails, the window stays so nothing is lost. */
  async function step(dir: -1 | 1) {
    if (detailsDirty || rangePending) {
      if (detailsDirty && (!name.trim() || !typeId)) {
        setMsg({ kind: "error", text: "Fill in the model name and machine type before moving to another model." });
        return;
      }
      setBusy(true);
      setMsg(null);
      try {
        if (detailsDirty) await saveDetails();
        if (rangePending) await addRange();
        onChanged();
      } catch (e) {
        setMsg({ kind: "error", text: errMsg(e) });
        setBusy(false);
        return;
      }
      setBusy(false);
    }
    onStep(dir);
  }

  const uniqueYears = Array.from(new Map(years.map((y) => [y.year, y])).values());

  return (
    <Modal title={`${model.make} ${model.name}`} onClose={onClose}>
      <div className="space-y-6">
        <ArrowBar
          upLabel="Previous model in the list"
          downLabel="Next model in the list"
          position={position}
          canUp={canUp}
          canDown={canDown}
          busy={busy}
          onUp={() => step(-1)}
          onDown={() => step(1)}
        />
        {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

        <section className="space-y-3">
          <h3 className="font-medium">Details</h3>
          <Field label="Model name"><input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Make">
              <select className={inputCls} value={makeId} onChange={(e) => setMakeId(e.target.value)}>
                {makes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </Field>
            <Field label="Machine type">
              <select className={inputCls} value={typeId} onChange={(e) => setTypeId(e.target.value)}>
                <option value="">(none)</option>
                {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={btnCls}
              disabled={busy || !detailsDirty || !name.trim() || !typeId}
              onClick={() =>
                run(async () => {
                  await saveDetails();
                  return "Saved";
                })
              }
            >
              Save details
            </button>
            {detailsDirty && (
              <button
                type="button"
                className={btn2Cls}
                disabled={busy}
                onClick={() => {
                  // Put the three fields back to what is saved.
                  setName(saved.name);
                  setMakeId(saved.makeId);
                  setTypeId(saved.typeId);
                  setMsg(null);
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="font-medium">Submodel</h3>
          {model.submodels > 0 && !nest.id ? (
            <p className="text-sm text-gray-500">
              This model has {model.submodels} submodel{model.submodels === 1 ? "" : "s"}, so it can&apos;t go under another one. Move them first.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>{nest.id ? <>Submodel of <b>{nest.name}</b></> : "A model of its own."}</span>
                {nest.id && <button type="button" className={btn2Cls} disabled={busy} onClick={() => setParent(null, "")}>Make it a model again</button>}
              </div>
              <Field label="eBay submodel text (blank = filled in from the model name)">
                <div className="flex gap-2">
                  <input className={inputCls} value={subText} onChange={(e) => setSubText(e.target.value)} />
                  {nest.id && subText !== (nest.sub ?? "") && (
                    <button type="button" className={btn2Cls} disabled={busy} onClick={() => setParent(nest.id, subText)}>Save</button>
                  )}
                </div>
              </Field>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  api<ModelsResp>(`/models?make_id=${saved.makeId}&q=${encodeURIComponent(parentQ)}&limit=200`)
                    .then((r) => setParentResults(r.items.filter((m) => m.id !== model.id && m.id !== nest.id && !m.parent_model_id)))
                    .catch((err) => setMsg({ kind: "error", text: errMsg(err) }));
                }}
              >
                <ClearableInput className={inputCls} placeholder={nest.id ? "Move under: search model name" : "Put under: search model name"} value={parentQ} onChange={(e) => setParentQ(e.target.value)} onClear={() => { setParentQ(""); setParentResults(null); }} />
                <button className={btn2Cls}>Search</button>
              </form>
              {parentResults && (
                <ul className="max-h-48 divide-y divide-gray-100 overflow-y-auto text-sm">
                  {parentResults.map((m) => (
                    <li key={m.id} className="flex items-center justify-between py-2">
                      <span>{m.make} {m.name} <span className="text-gray-400">({yearSpan(m)})</span></span>
                      <button type="button" className={btn2Cls} disabled={busy} onClick={() => setParent(m.id, subText)}>Put under this</button>
                    </li>
                  ))}
                  {parentResults.length === 0 && <li className="py-2 text-gray-500">No top-level model of this make matches.</li>}
                </ul>
              )}
              <p className="text-xs text-gray-500">On the website, a model and its submodels share parts.</p>
            </>
          )}
        </section>

        <section className="space-y-3">
          <h3 className="font-medium">Years</h3>
          {/* Fixed height, so the window does not grow and shrink while stepping between models. */}
          <div className="flex h-40 flex-wrap content-start gap-2 overflow-y-auto rounded border border-gray-100 bg-white p-2">
            {!yearsLoaded && <span className="text-sm text-gray-400">Loading years…</span>}
            {uniqueYears.map((y) => (
              <span key={y.year} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-gray-50 px-2 py-1 text-sm">
                {y.year}
                {y.products > 0 && <span className="text-xs text-gray-400">({y.products})</span>}
                <button type="button" className="text-gray-400 hover:text-red-600" onClick={() => removeYear(y.year)} disabled={busy} aria-label={`Remove ${y.year}`}>
                  ×
                </button>
              </span>
            ))}
            {yearsLoaded && uniqueYears.length === 0 && <span className="text-sm text-gray-500">No years yet.</span>}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Add years from"><input className={`${inputCls} w-28`} type="number" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
            <Field label="to"><input className={`${inputCls} w-28`} type="number" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
            <button
              className={btn2Cls}
              disabled={busy || !from || !to}
              onClick={() =>
                run(async () => `${await addRange()} year(s) added`)
              }
            >
              Add range
            </button>
          </div>
          <p className="text-xs text-gray-500">Number in brackets = products that fit that year.</p>
        </section>

        <section className="space-y-2">
          <h3 className="font-medium">Serial numbers</h3>
          <p className="text-xs text-gray-500">One per year. Saved when you leave the box.</p>
          <div className="max-h-48 space-y-1 overflow-y-auto">
            {uniqueYears.map((y) => (
              <label key={y.year} className="flex items-center gap-2 text-sm">
                <span className="w-12">{y.year}</span>
                <input
                  className={`${inputCls} uppercase`}
                  maxLength={40}
                  defaultValue={y.serial_number ?? ""}
                  onBlur={(e) => {
                    const value = e.target.value.trim().toUpperCase();
                    if (value === (y.serial_number ?? "")) return;
                    run(async () => {
                      await api(`/models/${model.id}/years/${y.year}`, { method: "PATCH", body: { serial_number: value } });
                      loadYears();
                      return `${y.year} serial number saved`;
                    });
                  }}
                />
              </label>
            ))}
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="font-medium">Merge into another model</h3>
          <p className="text-xs text-gray-500">
            Moves this model&apos;s years and product fitment into the model you pick, then deletes this one.
          </p>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              api<ModelsResp>(`/models?q=${encodeURIComponent(mergeQ)}&limit=10`)
                .then((r) => setMergeResults(r.items.filter((m) => m.id !== model.id)))
                .catch((err) => setMsg({ kind: "error", text: errMsg(err) }));
            }}
          >
            <ClearableInput className={inputCls} placeholder="Search target model name" value={mergeQ} onChange={(e) => setMergeQ(e.target.value)} onClear={() => { setMergeQ(""); setMergeResults([]); }} />
            <button className={btn2Cls}>Search</button>
          </form>
          <ul className="divide-y divide-gray-100 text-sm">
            {mergeResults.map((m) => (
              <li key={m.id} className="flex items-center justify-between py-2">
                <span>{m.make} {m.name} <span className="text-gray-400">({yearSpan(m)})</span></span>
                <button
                  className={dangerCls}
                  disabled={busy}
                  onClick={() => {
                    if (!confirm(`Merge "${model.make} ${model.name}" into "${m.make} ${m.name}"? This cannot be undone.`)) return;
                    run(async () => {
                      await api(`/models/${model.id}/merge`, { method: "POST", body: { into_id: m.id } });
                      onClose();
                    });
                  }}
                >
                  Merge into this
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="flex items-center justify-between border-t border-gray-200 pt-4">
          <button type="button" className={btn2Cls} onClick={onClose}>
            Close
          </button>
          <button
            className={dangerCls}
            disabled={busy}
            onClick={() => {
              if (!confirm(`Delete "${model.make} ${model.name}" and all its years?`)) return;
              run(async () => {
                await api(`/models/${model.id}`, { method: "DELETE" });
                onClose();
              });
            }}
          >
            Delete model
          </button>
        </section>
      </div>
    </Modal>
  );
}

// -------------------------------------------------------------------- page
export default function ModelsPage() {
  const [makes, setMakes] = useState<Opt[]>([]);
  const [types, setTypes] = useState<Opt[]>([]);
  const [makeId, setMakeId] = useState("");
  const [typeId, setTypeId] = useState("");
  const [untyped, setUntyped] = useState(false);
  const [modelId, setModelId] = useState("");
  const [modelOpts, setModelOpts] = useState<ModelRow[]>([]); // the Model dropdown: what the make, type and search leave
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<ModelsResp>({ total: 0, items: [] });
  const [editing, setEditing] = useState<ModelRow | null>(null);
  const [viewing, setViewing] = useState<ModelRow | null>(null); // the "Products" window
  const [showDupes, setShowDupes] = useState(false); // the duplicate finder
  const [dupRefresh, setDupRefresh] = useState(0); // goes up when Edit/Products changed something, so the finder reloads
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);

  // ?untyped=1 (from the dashboard) pre-ticks "Needs a type".
  useEffect(() => {
    const saved = loadSaved<{ makeId: string; typeId: string; modelId?: string; untyped: boolean; q: string; offset: number }>("models");
    if (saved) {
      setMakeId(saved.makeId);
      setTypeId(saved.typeId);
      setModelId(saved.modelId ?? "");
      setUntyped(saved.untyped);
      setQInput(saved.q);
      setQ(saved.q);
      setOffset(saved.offset);
    }
    if (new URLSearchParams(window.location.search).get("untyped") === "1") {
      setUntyped(true);
      setOffset(0);
    }
    setReady(true);
    api<Opt[]>("/makes").then(setMakes).catch((e) => setError(errMsg(e)));
    api<Opt[]>("/vehicle-types").then(setTypes).catch((e) => setError(errMsg(e)));
  }, []);

  useEffect(() => {
    if (ready) saveSaved("models", { makeId, typeId, modelId, untyped, q, offset });
  }, [ready, makeId, typeId, modelId, untyped, q, offset]);

  const load = useCallback(() => {
    if (!ready) return;
    const p = new URLSearchParams({ limit: String(LIMIT), offset: String(offset) });
    if (makeId) p.set("make_id", makeId);
    if (typeId) p.set("type_id", typeId);
    if (untyped) p.set("untyped", "true");
    if (q) p.set("q", q);
    if (modelId) p.set("model_id", modelId);
    api<ModelsResp>(`/models?${p}`)
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError(errMsg(e)));
  }, [ready, makeId, typeId, modelId, untyped, q, offset]);
  useEffect(load, [load]);

  // the search filters as you type, after a short pause
  useEffect(() => {
    if (!ready || qInput.trim() === q) return;
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setModelId("");
      setOffset(0);
    }, 300);
    return () => clearTimeout(t);
  }, [ready, qInput, q]);

  // every model for the Model dropdown (200 at a time); it needs a make so the list stays usable
  useEffect(() => {
    if (!ready || !makeId) {
      setModelOpts([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const all: ModelRow[] = [];
      for (;;) {
        const p = new URLSearchParams({ make_id: makeId, limit: "200", offset: String(all.length) });
        if (typeId) p.set("type_id", typeId);
        if (untyped) p.set("untyped", "true");
        if (q) p.set("q", q);
        const r = await api<ModelsResp>(`/models?${p}`);
        all.push(...r.items);
        if (cancelled || r.items.length === 0 || all.length >= r.total) break;
      }
      if (!cancelled) setModelOpts(all);
    })().catch((e) => setError(errMsg(e)));
    return () => {
      cancelled = true;
    };
  }, [ready, makeId, typeId, untyped, q]);

  function filterChange(fn: () => void) {
    fn();
    setOffset(0);
  }

  // ---- up / down arrows inside the edit window
  const pendingPick = useRef<"first" | "last" | null>(null);
  const editIdx = editing ? data.items.findIndex((i) => i.id === editing.id) : -1;
  const editPos = editIdx >= 0 ? offset + editIdx : -1; // 0-based place in the whole list
  const canUp = editPos > 0;
  const canDown = editPos >= 0 && editPos < data.total - 1;

  function stepModel(dir: -1 | 1) {
    if (editIdx < 0) return;
    const j = editIdx + dir;
    if (j >= 0 && j < data.items.length) {
      setEditing(data.items[j]);
    } else if (dir > 0 && offset + LIMIT < data.total) {
      pendingPick.current = "first";
      setOffset(offset + LIMIT);
    } else if (dir < 0 && offset > 0) {
      pendingPick.current = "last";
      setOffset(Math.max(0, offset - LIMIT));
    }
  }

  // After the neighbouring page has loaded, open its first (or last) model.
  useEffect(() => {
    if (!pendingPick.current || data.items.length === 0) return;
    const pick = pendingPick.current === "first" ? data.items[0] : data.items[data.items.length - 1];
    pendingPick.current = null;
    setEditing(pick);
  }, [data]);

  async function setType(m: ModelRow, value: string) {
    try {
      await api(`/models/${m.id}`, { method: "PATCH", body: { vehicle_type_id: Number(value) } });
      const t = types.find((x) => x.id === Number(value));
      setData((d) => ({
        ...d,
        items: d.items.map((i) =>
          i.id === m.id ? { ...i, vehicle_type_id: Number(value), vehicle_type: t?.name ?? null } : i
        ),
      }));
    } catch (e) {
      setError(errMsg(e));
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Models &amp; years</h1>
        <button type="button" className={btn2Cls} onClick={() => setShowDupes(true)}>Find duplicate models</button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}

      <AddModel makes={makes} types={types} onDone={load} />

      <div className="flex flex-wrap items-end gap-3">
        <Field label="Make" className="w-48 shrink-0">
          <select className={inputCls} value={makeId} onChange={(e) => filterChange(() => { setMakeId(e.target.value); setModelId(""); })}>
            <option value="">All makes</option>
            {makes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Field>
        <Field label="Type" className="w-44 shrink-0">
          <select className={inputCls} value={typeId} onChange={(e) => filterChange(() => { setTypeId(e.target.value); setModelId(""); })}>
            <option value="">All types</option>
            {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
        <Field label="Model" className="w-64 shrink-0">
          <select className={inputCls} value={modelId} disabled={!makeId} onChange={(e) => filterChange(() => setModelId(e.target.value))}>
            <option value="">{makeId ? "All models" : "Choose a make first"}</option>
            {modelOpts.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Field>
        <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); filterChange(() => { setQ(qInput.trim()); setModelId(""); }); }}>
          <Field label="Search" className="w-56 shrink-0"><ClearableInput className={inputCls} value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Model name" onClear={() => { setQInput(""); filterChange(() => setQ("")); }} /></Field>
          <button className={btn2Cls}>Search</button>
        </form>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" checked={untyped} onChange={(e) => filterChange(() => { setUntyped(e.target.checked); setModelId(""); })} />
          Needs a type
        </label>
      </div>

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              <th className="px-3 py-2">Make</th>
              <th className="px-3 py-2">Model</th>
              <th className="px-3 py-2">Type</th>
              <th className="px-3 py-2">Years</th>
              <th className="px-3 py-2">Serial number</th>
              <th className="px-3 py-2">Application note</th>
              <th className="px-3 py-2">Products</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {data.items.map((m) => (
              <tr key={m.id}>
                <td className="px-3 py-2">{m.make}</td>
                <td className={`px-3 py-2 font-medium ${m.parent_name ? "border-l-4 border-gray-200 pl-8" : ""}`}>
                  {m.parent_name && <span className="mr-1 text-gray-400">↳</span>}
                  {m.name}
                  {m.parent_name && <span className="block text-xs font-normal text-gray-500">submodel of {m.parent_name}</span>}
                  {m.submodels > 0 && <span className="block text-xs font-normal text-gray-500">{m.submodels} submodel{m.submodels === 1 ? "" : "s"}</span>}
                </td>
                <td className="px-3 py-2">
                  <select
                    className={`${inputCls} ${m.vehicle_type_id ? "" : "border-amber-400"}`}
                    value={m.vehicle_type_id ?? ""}
                    onChange={(e) => e.target.value && setType(m, e.target.value)}
                  >
                    {!m.vehicle_type_id && <option value="">Choose type…</option>}
                    {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </td>
                <td className="px-3 py-2">{m.year_min == null ? <Badge tone="amber">no years</Badge> : yearSpan(m)}</td>
                <td className="max-w-xs px-3 py-2">{m.serials}</td>
                <td className="max-w-xs px-3 py-2">
                  <div className="max-h-24 space-y-1 overflow-y-auto">
                    {(m.application_notes ?? []).map((n) => (
                      <div key={`${n.product_id}|${n.note}`} title={n.title}>
                        <span className="font-medium">{n.note}</span>{" "}
                        <span className="text-xs text-gray-500">{yearRanges(n.years)} · {n.sku}</span>
                      </div>
                    ))}
                  </div>
                </td>
                <td className="px-3 py-2">{m.products}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right">
                  <button className={btn2Cls} onClick={() => setEditing(m)}>Edit</button>
                  <button className={`${btn2Cls} ml-2`} onClick={() => setViewing(m)}>Products</button>
                </td>
              </tr>
            ))}
            {data.items.length === 0 && (
              <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-500">No models match.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Pager total={data.total} limit={LIMIT} offset={offset} onChange={setOffset} />

      {showDupes && (
        <DuplicateModels
          refreshKey={dupRefresh}
          onClose={() => setShowDupes(false)}
          onEdit={(m) => setEditing(m)}
          onProducts={(m) => setViewing(m)}
          onChanged={load}
        />
      )}

      {viewing && (
        <ModelProductsModal
          model={viewing}
          onClose={() => { setViewing(null); setDupRefresh((n) => n + 1); }}
          onChanged={() => { load(); setDupRefresh((n) => n + 1); }}
        />
      )}

      {editing && (
        <EditModal
          key={editing.id}
          model={editing}
          makes={makes}
          types={types}
          onClose={() => { setEditing(null); setDupRefresh((n) => n + 1); }}
          onChanged={() => { load(); setDupRefresh((n) => n + 1); }}
          position={editPos >= 0 ? `${editPos + 1} of ${data.total}` : undefined}
          canUp={canUp}
          canDown={canDown}
          onStep={stepModel}
        />
      )}
    </div>
  );
}
