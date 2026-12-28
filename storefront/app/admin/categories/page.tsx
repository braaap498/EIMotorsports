"use client";

import { useCallback, useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Notice, btnCls, btn2Cls, dangerCls, inputCls } from "../../../components/admin/ui";

type Cat = { id: number; parent_id: number | null; name: string; sort_order: number; products: number; children: number };
type PType = { id: number; name: string; products: number; category_ids: number[] };
type AddResult = { matched: boolean; item?: { name: string }; similar?: { name: string }[] };
type Run = (job: () => Promise<string>) => Promise<boolean>;
type Opt = { id: number; label: string };

const s = (n: number, word = "product") => `${n} ${word}${n === 1 ? "" : "s"}`;
const box = "space-y-3 rounded-lg border border-gray-200 bg-white p-4";

function Pick({ label, options, onPick, disabled }: { label: string; options: Opt[]; onPick: (id: number) => void; disabled: boolean }) {
  return (
    <select className={`${inputCls} !w-auto max-w-full text-xs`} value="" disabled={disabled} aria-label={label} onChange={(e) => e.target.value && onPick(Number(e.target.value))}>
      <option value="">{label}</option>
      {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  );
}

// A name box with an Add button. The box empties when the add works.
function AddBox({ placeholder, button, busy, onAdd }: { placeholder: string; button: string; busy: boolean; onAdd: (name: string) => Promise<boolean> }) {
  const [name, setName] = useState("");
  return (
    <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (name.trim() && (await onAdd(name.trim()))) setName(""); }}>
      <input className={inputCls + " min-w-0 flex-1"} placeholder={placeholder} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      <button className={btnCls + " shrink-0"} disabled={busy || !name.trim()}>{button}</button>
    </form>
  );
}

function AddType({ catId, busy, run }: { catId: number | null; busy: boolean; run: Run }) {
  const [similar, setSimilar] = useState<{ name: string; wanted: string } | null>(null);
  async function add(name: string, force = false) {
    let added = false;
    await run(async () => {
      const r = await api<AddResult>("/part-types", { method: "POST", body: { name, category_id: catId, force } });
      added = !!r.item;
      setSimilar(r.item ? null : { name: (r.similar ?? []).map((x) => x.name).join(", "), wanted: name });
      if (!r.item) return "";
      return r.matched ? `"${r.item.name}" was already on the list, so nothing new was added.` : `"${r.item.name}" added.`;
    });
    return added;
  }
  return (
    <div className="space-y-1">
      <AddBox placeholder="New part type name" button="Add part type" busy={busy} onAdd={(n) => add(n)} />
      {similar && (
        <p className="text-xs">
          Similar already listed: {similar.name}.{" "}
          <button type="button" className="font-semibold underline" disabled={busy} onClick={() => void add(similar.wanted, true)}>Add “{similar.wanted}” anyway</button>
        </p>
      )}
    </div>
  );
}

function TypeRow({ t, types, cats, here, path, busy, run }: { t: PType; types: PType[]; cats: Opt[]; here: number | null; path: (id: number) => string; busy: boolean; run: Run }) {
  const [edit, setEdit] = useState<string | null>(null);

  async function rename() {
    const name = (edit ?? "").trim();
    if (!name || name === t.name) return setEdit(null);
    if (t.products > 0 && !confirm(`Rename "${t.name}" to "${name}"?\n\n${s(t.products)} will show the new name.`)) return;
    const ok = await run(async () => {
      const r = await api<{ products_changed: number }>(`/part-types/${t.id}`, { method: "PATCH", body: { name } });
      return `Renamed to "${name}". ${s(r.products_changed)} updated.`;
    });
    if (ok) setEdit(null);
  }
  function merge(id: number) {
    const into = types.find((x) => x.id === id);
    if (!into || !confirm(`Merge "${t.name}" into "${into.name}"?\n\n${s(t.products)} will change to "${into.name}", its categories are added to "${into.name}", and "${t.name}" is removed. This cannot be undone.`)) return;
    void run(async () => {
      const r = await api<{ products_moved: number }>(`/part-types/${t.id}/merge`, { method: "POST", body: { into_id: id } });
      return `Merged "${t.name}" into "${into.name}". ${s(r.products_moved)} updated.`;
    });
  }
  function unlink(catId: number) {
    const last = t.category_ids.length === 1 ? "\n\nThis is its only category, so it will then show under every category." : "";
    if (!confirm(`Stop listing "${t.name}" under "${path(catId)}"?\n\nProducts keep their part type.${last}`)) return;
    void run(async () => {
      await api(`/part-types/${t.id}/link/${catId}`, { method: "DELETE" });
      return `"${t.name}" is no longer listed under "${path(catId)}".`;
    });
  }
  function remove() {
    if (!confirm(`Delete the part type "${t.name}"? This cannot be undone.`)) return;
    void run(async () => { await api(`/part-types/${t.id}`, { method: "DELETE" }); return `Deleted "${t.name}".`; });
  }

  return (
    <li className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-2">
        {edit === null ? (
          <>
            <span className="mr-auto text-sm font-medium">{t.name} <span className="font-normal text-gray-400">{s(t.products)}</span></span>
            <button type="button" className={btn2Cls} disabled={busy} onClick={() => setEdit(t.name)}>Rename</button>
          </>
        ) : (
          <>
            <input className={inputCls + " mr-auto"} autoFocus value={edit} maxLength={80} onChange={(e) => setEdit(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void rename(); if (e.key === "Escape") setEdit(null); }} />
            <button type="button" className={btnCls} disabled={busy} onClick={() => void rename()}>Save</button>
            <button type="button" className="text-xs underline" onClick={() => setEdit(null)}>Cancel</button>
          </>
        )}
        <Pick label="Merge into…" disabled={busy} onPick={merge} options={types.filter((x) => x.id !== t.id).map((x) => ({ id: x.id, label: x.name }))} />
        {here !== null && <button type="button" className={btn2Cls} disabled={busy} onClick={() => unlink(here)}>Remove from this category</button>}
        {t.products === 0 && <button type="button" className={dangerCls} disabled={busy} onClick={remove}>Delete</button>}
      </div>
      {here === null && (
        <div className="flex flex-wrap items-center gap-2">
          {t.category_ids.length === 0 && <Badge tone="amber">shows under every category</Badge>}
          {t.category_ids.map((id) => (
            <span key={id} className="inline-flex items-center">
              <Badge>{path(id)}</Badge>
              <button type="button" className="px-1 text-xs text-gray-500" disabled={busy} aria-label={`Stop listing under ${path(id)}`} onClick={() => unlink(id)}>✕</button>
            </span>
          ))}
          <Pick label="List under another category…" disabled={busy} options={cats.filter((c) => !t.category_ids.includes(c.id))}
            onPick={(id) => void run(async () => { await api(`/part-types/${t.id}/link`, { method: "POST", body: { category_id: id } }); return `"${t.name}" listed under "${path(id)}".`; })} />
        </div>
      )}
    </li>
  );
}

// Rename, move, merge and delete for the chosen category.
function CatEditor({ c, options, path, busy, run }: { c: Cat; options: Opt[]; path: (id: number) => string; busy: boolean; run: Run }) {
  const [name, setName] = useState(c.name);
  const [parent, setParent] = useState(c.parent_id ? String(c.parent_id) : "");
  const [order, setOrder] = useState(String(c.sort_order));

  function save() {
    const to = parent ? Number(parent) : null;
    const move = to !== c.parent_id;
    if (move && c.products > 0 && !confirm(`Move "${c.name}" ${to ? `under "${path(to)}"` : "to the top level"}?\n\nIts ${s(c.products)} move with it, and the store menu changes.`)) return;
    const sort_order = Number.isFinite(Number(order)) ? Math.trunc(Number(order)) : c.sort_order;
    void run(async () => {
      await api(`/category-manage/${c.id}`, { method: "PATCH", body: { name: name.trim(), move, parent_id: move ? to : null, sort_order } });
      return `Saved "${name.trim()}".`;
    });
  }
  function merge(id: number) {
    if (!confirm(`Merge "${path(c.id)}" into "${path(id)}"?\n\nIts ${s(c.products)}, ${c.children} sub-categories and part types move there, and "${c.name}" is deleted. Its store address will stop working. This cannot be undone.`)) return;
    void run(async () => {
      const r = await api<{ products_moved: number; subcategories_moved: number }>(`/category-manage/${c.id}/merge`, { method: "POST", body: { into_id: id } });
      return `Merged "${c.name}": ${s(r.products_moved)} and ${r.subcategories_moved} sub-categories moved.`;
    });
  }
  function remove() {
    if (!confirm(`Delete the category "${path(c.id)}"? This cannot be undone.`)) return;
    void run(async () => { await api(`/category-manage/${c.id}`, { method: "DELETE" }); return `Deleted "${c.name}".`; });
  }

  return (
    <div className={box}>
      <h2 className="text-lg font-semibold">{path(c.id)}</h2>
      <p className="text-xs text-gray-500">{s(c.products)}, {c.children} sub-categories</p>
      <div className="flex flex-wrap items-end gap-3 text-xs">
        <label>Name<input className={inputCls + " block"} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
        <label>Sits under
          <select className={inputCls + " block max-w-full"} value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">Top level</option>
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        {c.parent_id === null && <label>Menu position<input type="number" className={inputCls + " block !w-24"} value={order} onChange={(e) => setOrder(e.target.value)} /></label>}
        <button type="button" className={btnCls} disabled={busy || !name.trim()} onClick={save}>Save changes</button>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t pt-3 text-xs">
        <Pick label="Merge this category into…" disabled={busy} options={options} onPick={merge} />
        {c.products === 0 && c.children === 0
          ? <button type="button" className={dangerCls} disabled={busy} onClick={remove}>Delete category</button>
          : <span className="text-gray-500">To delete it, merge it first (it still has products or sub-categories).</span>}
      </div>
    </div>
  );
}

export default function CategoriesPage() {
  const [cats, setCats] = useState<Cat[]>([]);
  const [types, setTypes] = useState<PType[]>([]);
  const [sel, setSel] = useState<number | null>(null); // null: the all part types view
  const [q, setQ] = useState("");
  const [tq, setTq] = useState("");
  const [closed, setClosed] = useState<number[]>([]); // collapsed top-level categories
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const load = useCallback(async () => {
    const [c, t] = await Promise.all([api<{ items: Cat[] }>("/category-manage"), api<{ items: PType[] }>("/part-types/manage")]);
    setCats(c.items);
    setTypes(t.items);
  }, []);
  useEffect(() => { load().catch((e) => setMsg({ kind: "error", text: errMsg(e) })); }, [load]);

  const run: Run = async (job) => {
    setBusy(true);
    setMsg(null);
    try {
      const text = await job();
      await load();
      if (text) setMsg({ kind: "success", text });
      return true;
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const byId = new Map(cats.map((c) => [c.id, c]));
  const path = (id: number) => {
    const out: string[] = [];
    for (let c = byId.get(id); c && out.length < 10; c = c.parent_id ? byId.get(c.parent_id) : undefined) out.unshift(c.name);
    return out.join(" > ") || `#${id}`;
  };
  // Top level by menu position, everything under it A to Z.
  const tree: { c: Cat; depth: number }[] = [];
  const walk = (p: number | null, depth: number) =>
    cats.filter((c) => c.parent_id === p)
      .sort((a, b) => (p === null ? a.sort_order - b.sort_order : 0) || a.name.localeCompare(b.name))
      .forEach((c) => { tree.push({ c, depth }); walk(c.id, depth + 1); });
  walk(null, 0);

  const all: Opt[] = cats.map((c) => ({ id: c.id, label: path(c.id) })).sort((a, b) => a.label.localeCompare(b.label));
  const cur = sel === null ? undefined : byId.get(sel);
  // A category cannot move or merge into itself or anything under it.
  const under = (id: number, top: number) => {
    for (let c = byId.get(id), n = 0; c && n < 10; c = c.parent_id ? byId.get(c.parent_id) : undefined, n++) if (c.id === top) return true;
    return false;
  };
  const find = q.trim().toLowerCase();
  // A search looks everywhere, collapsed or not.
  const shown = tree.filter(({ c }) => (find ? path(c.id).toLowerCase().includes(find) : !closed.some((id) => id !== c.id && under(c.id, id))));
  const list = cur ? types.filter((t) => t.category_ids.includes(cur.id)) : types.filter((t) => t.name.toLowerCase().includes(tq.trim().toLowerCase()));
  const row = (on: boolean) => `block w-full rounded px-2 py-1 text-left text-sm ${on ? "bg-gray-900 text-white" : "hover:bg-gray-100"}`;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Categories and part types</h1>
      <p className="text-sm text-gray-600">Pick a category on the left to change it or its part types. Categories build the store menu; part types fill the Part type dropdown on a product.</p>
      {msg && <div className="sticky top-2 z-10"><Notice kind={msg.kind}>{msg.text}</Notice></div>}
      <div className="grid items-start gap-4 lg:grid-cols-[20rem_1fr]">
        <div className={box}>
          <AddBox placeholder="New top-level category" button="Add" busy={busy}
            onAdd={(name) => run(async () => { await api("/category-manage", { method: "POST", body: { name, parent_id: null } }); return `"${name}" added.`; })} />
          <button type="button" className={row(sel === null) + " font-semibold"} onClick={() => setSel(null)}>All part types ({types.length})</button>
          <input className={inputCls + " w-full"} placeholder="Find a category" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="max-h-[70vh] overflow-y-auto">
            {shown.map(({ c, depth }) => (
              <div key={c.id} className="flex items-center">
                {!find && depth === 0 && c.children > 0 ? (
                  <button type="button" className="w-6 shrink-0 text-xs text-gray-500" aria-expanded={!closed.includes(c.id)} aria-label={`Show or hide ${c.name}`}
                    onClick={() => setClosed((x) => (x.includes(c.id) ? x.filter((id) => id !== c.id) : [...x, c.id]))}>
                    {closed.includes(c.id) ? "▶" : "▼"}
                  </button>
                ) : <span className="w-6 shrink-0" />}
                <button type="button" className={row(sel === c.id) + (depth === 0 ? " font-semibold" : "")}
                  style={{ paddingLeft: `${0.5 + (find ? 0 : depth)}rem` }} onClick={() => setSel(c.id)}>
                  {find ? path(c.id) : c.name} <span className="text-xs opacity-60">{c.products}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
        <div className="min-w-0 space-y-4">
          {cur && (
            <>
              <CatEditor key={`${cur.id}-${cur.name}-${cur.parent_id}-${cur.sort_order}`} c={cur} options={all.filter((o) => !under(o.id, cur.id))} path={path} busy={busy} run={run} />
              <div className={box}>
                <h3 className="font-semibold">Add a sub-category under {cur.name}</h3>
                <AddBox key={cur.id} placeholder="Sub-category name" button="Add sub-category" busy={busy}
                  onAdd={(name) => run(async () => { await api("/category-manage", { method: "POST", body: { name, parent_id: cur.id } }); return `"${name}" added under "${cur.name}".`; })} />
              </div>
            </>
          )}
          <div className={box}>
            <h3 className="font-semibold">{cur ? `Part types in ${cur.name}` : "All part types"}</h3>
            <AddType key={sel ?? "all"} catId={cur?.id ?? null} busy={busy} run={run} />
            {cur ? (
              <>
                <Pick label="Or list an existing part type here…" disabled={busy} options={types.filter((t) => !t.category_ids.includes(cur.id)).map((t) => ({ id: t.id, label: t.name }))}
                  onPick={(id) => void run(async () => { await api(`/part-types/${id}/link`, { method: "POST", body: { category_id: cur.id } }); return `Part type listed under "${cur.name}".`; })} />
                <p className="text-xs text-gray-500">{types.filter((t) => !t.category_ids.length).length} part types have no category, so they also show here. See All part types.</p>
              </>
            ) : (
              <>
                <p className="text-xs text-gray-500">To add a type to one category, pick the category on the left first.</p>
                <input className={inputCls + " w-full"} placeholder="Find a part type" value={tq} onChange={(e) => setTq(e.target.value)} />
              </>
            )}
            <ul className="divide-y divide-gray-100">
              {list.map((t) => <TypeRow key={t.id} t={t} types={types} cats={all} here={cur?.id ?? null} path={path} busy={busy} run={run} />)}
            </ul>
            {!list.length && <p className="text-sm text-gray-500">No part types here yet.</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
