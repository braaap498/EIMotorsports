"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { loadSaved, saveSaved } from "../../lib/savedState";
import ClearableInput from "./ClearableInput";
import { Badge, Notice, btnCls, btn2Cls, inputCls } from "./ui";

/** Same fields as a row of the Models list, so a model from here can open the normal Edit window. */
export type DupModel = {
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
};
type Group = { key: string; reason: "same" | "similar"; note: string; make: string; keep_id: number; models: DupModel[] };
type Resp = { total: number; groups: Group[] };
type MergeResult = { merged: number; products: number; years_combined: number; years_moved: number };

function span(m: { year_min: number | null; year_max: number | null }) {
  if (m.year_min == null) return "no years";
  return m.year_min === m.year_max ? String(m.year_min) : `${m.year_min}–${m.year_max}`;
}

export default function DuplicateModels({
  onClose,
  onEdit,
  onProducts,
  onChanged,
  refreshKey,
}: {
  onClose: () => void;
  onEdit: (m: DupModel) => void;
  onProducts: (m: DupModel) => void;
  onChanged: () => void;
  /** Goes up by one when the Edit or Products window was used, so this list reloads. */
  refreshKey: number;
}) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [tab, setTab] = useState<"all" | "same" | "similar">("all");
  const [filter, setFilter] = useState("");
  const [keep, setKeep] = useState<Record<string, number>>({}); // group key -> the model to keep
  const [leave, setLeave] = useState<Record<string, number[]>>({}); // group key -> models ticked OFF (not merged)
  const [hidden, setHidden] = useState<string[]>([]);
  const [showHidden, setShowHidden] = useState(false);
  const [remember, setRemember] = useState(true);
  const [busyKey, setBusyKey] = useState("");

  useEffect(() => {
    setHidden(loadSaved<string[]>("model-dup-hidden") ?? []);
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    api<Resp>("/models/duplicates")
      .then((r) => {
        setGroups(r.groups);
        setError("");
      })
      .catch((e) => setError(errMsg(e)))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load, refreshKey]);

  function saveHidden(next: string[]) {
    setHidden(next);
    saveSaved("model-dup-hidden", next);
  }

  const keepOf = (g: Group) => (g.models.some((m) => m.id === keep[g.key]) ? keep[g.key] : g.keep_id);
  const toMerge = (g: Group) => g.models.filter((m) => m.id !== keepOf(g) && !(leave[g.key] ?? []).includes(m.id));

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return groups.filter((g) => {
      if (tab !== "all" && g.reason !== tab) return false;
      if (hidden.includes(g.key) !== showHidden) return false;
      if (!f) return true;
      return g.make.toLowerCase().includes(f) || g.models.some((m) => m.name.toLowerCase().includes(f));
    });
  }, [groups, tab, filter, hidden, showHidden]);

  const hiddenCount = groups.filter((g) => hidden.includes(g.key)).length;

  async function merge(g: Group) {
    const keeper = g.models.find((m) => m.id === keepOf(g));
    const from = toMerge(g);
    if (!keeper || from.length === 0) return;
    const prods = from.reduce((a, m) => a + m.products, 0);
    const ok = confirm(
      `Merge ${from.map((m) => `"${m.name}"`).join(", ")} into "${g.make} ${keeper.name}"?\n\n` +
        `Their years move to "${keeper.name}" and the ${prods} product link(s) on them go under it. ` +
        `Then the merged model${from.length === 1 ? " is" : "s are"} deleted. This cannot be undone.`
    );
    if (!ok) return;
    setBusyKey(g.key);
    setError("");
    setMsg("");
    try {
      const r = await api<MergeResult>("/models/merge-many", {
        method: "POST",
        body: { into_id: keeper.id, from_ids: from.map((m) => m.id), remember_names: remember },
      });
      setMsg(
        `Merged ${r.merged} model${r.merged === 1 ? "" : "s"} into ${g.make} ${keeper.name}. ` +
          `${r.products} product${r.products === 1 ? "" : "s"} now fit it (${r.years_moved} year row${r.years_moved === 1 ? "" : "s"} moved, ${r.years_combined} combined).`
      );
      load();
      onChanged();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusyKey("");
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
      {/* The window is never taller than the screen: the title and Close stay put and only the list scrolls (scrollbar always shown). */}
      <div className="flex max-h-full w-full max-w-5xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex shrink-0 items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-lg font-semibold">Duplicate models</h2>
          <div className="flex items-center gap-3">
            <button type="button" className={btn2Cls} onClick={onClose}>Close</button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-scroll p-5">
        <p className="mb-4 text-sm text-gray-600">
          Models of the same make whose names look like the same machine. Pick the one to <b>keep</b>, tick the ones to fold into it, and
          merge. Years and every product&apos;s fitment move under the kept model. Use Edit to rename or fix a model first.
        </p>

        <div className="mb-4 flex flex-wrap items-end gap-3">
          <div className="flex gap-1 text-sm">
            {([
              ["all", "All"],
              ["same", "Same name"],
              ["similar", "Similar names"],
            ] as const).map(([k, label]) => (
              <button key={k} type="button" className={tab === k ? btnCls : btn2Cls} onClick={() => setTab(k)}>
                {label}
              </button>
            ))}
          </div>
          <ClearableInput className={`${inputCls} w-56`} placeholder="Filter by make or name" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button type="button" className={btn2Cls} onClick={load} disabled={loading}>
            {loading ? "Checking…" : "Check again"}
          </button>
          {hiddenCount > 0 && (
            <button type="button" className={btn2Cls} onClick={() => setShowHidden((v) => !v)}>
              {showHidden ? "Back to the list" : `Hidden (${hiddenCount})`}
            </button>
          )}
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            Remember the old names (eBay imports using them land on the kept model)
          </label>
        </div>

        {error && <div className="mb-3"><Notice kind="error">{error}</Notice></div>}
        {msg && <div className="mb-3"><Notice kind="success">{msg}</Notice></div>}

        <div className="space-y-4">
          {shown.map((g) => {
            const keeperId = keepOf(g);
            const from = toMerge(g);
            const busy = busyKey === g.key;
            return (
              <section key={g.key} className="rounded-lg border border-gray-200">
                <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 bg-gray-50 px-3 py-2">
                  <span className="font-medium">{g.make}</span>
                  <Badge tone={g.reason === "same" ? "green" : "amber"}>{g.reason === "same" ? "same name" : "similar names"}</Badge>
                  <span className="text-xs text-gray-500">{g.note}</span>
                </div>
                <table className="w-full text-left text-sm">
                  <thead className="text-xs uppercase text-gray-500">
                    <tr>
                      <th className="px-3 py-2">Keep</th>
                      <th className="px-3 py-2">Merge</th>
                      <th className="px-3 py-2">Model</th>
                      <th className="px-3 py-2">Type</th>
                      <th className="px-3 py-2">Years</th>
                      <th className="px-3 py-2">Products</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {g.models.map((m) => {
                      const isKeep = m.id === keeperId;
                      const off = (leave[g.key] ?? []).includes(m.id);
                      return (
                        <tr key={m.id} className={isKeep ? "bg-green-50" : off ? "opacity-60" : ""}>
                          <td className="px-3 py-2">
                            <input
                              type="radio"
                              name={`keep-${g.key}`}
                              checked={isKeep}
                              onChange={() => setKeep((k) => ({ ...k, [g.key]: m.id }))}
                              aria-label={`Keep ${m.name}`}
                            />
                          </td>
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              disabled={isKeep}
                              checked={!isKeep && !off}
                              onChange={(e) =>
                                setLeave((l) => {
                                  const cur = l[g.key] ?? [];
                                  return { ...l, [g.key]: e.target.checked ? cur.filter((x) => x !== m.id) : [...cur, m.id] };
                                })
                              }
                              aria-label={`Merge ${m.name} into the kept model`}
                            />
                          </td>
                          <td className="px-3 py-2 font-medium">
                            {m.name}
                            {m.parent_name && <span className="block text-xs font-normal text-gray-500">submodel of {m.parent_name}</span>}
                            {m.submodels > 0 && <span className="block text-xs font-normal text-gray-500">{m.submodels} submodel{m.submodels === 1 ? "" : "s"} (move with it)</span>}
                          </td>
                          <td className="px-3 py-2">{m.vehicle_type ?? <Badge tone="amber">no type</Badge>}</td>
                          <td className="px-3 py-2">{m.year_min == null ? <Badge tone="amber">no years</Badge> : span(m)}</td>
                          <td className="px-3 py-2">{m.products}</td>
                          <td className="whitespace-nowrap px-3 py-2 text-right">
                            <button type="button" className={btn2Cls} onClick={() => onEdit(m)}>Edit</button>
                            <button type="button" className={`${btn2Cls} ml-2`} onClick={() => onProducts(m)}>Products</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 px-3 py-2">
                  {showHidden ? (
                    <button type="button" className={btn2Cls} onClick={() => saveHidden(hidden.filter((k) => k !== g.key))}>
                      Show this group again
                    </button>
                  ) : (
                    <>
                      <button type="button" className={btnCls} disabled={busy || from.length === 0} onClick={() => merge(g)}>
                        {busy ? "Merging…" : from.length === 0 ? "Nothing ticked to merge" : `Merge ${from.length} into the kept model`}
                      </button>
                      <button type="button" className={btn2Cls} disabled={busy} onClick={() => saveHidden([...hidden, g.key])}>
                        Not duplicates, hide
                      </button>
                    </>
                  )}
                  {g.reason === "similar" && !showHidden && (
                    <span className="text-xs text-amber-700">Check these really are the same machine (for example 120 and 120R are different).</span>
                  )}
                </div>
              </section>
            );
          })}
          {!loading && shown.length === 0 && (
            <p className="rounded border border-gray-200 px-3 py-6 text-center text-sm text-gray-500">
              {groups.length === 0 ? "No duplicate models found." : showHidden ? "Nothing hidden here." : "No groups match this filter."}
            </p>
          )}
          {loading && shown.length === 0 && <p className="py-6 text-center text-sm text-gray-400">Checking the models…</p>}
        </div>

        </div>
      </div>
    </div>
  );
}
