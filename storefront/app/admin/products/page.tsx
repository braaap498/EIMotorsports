"use client";

import ClearableInput from "../../../components/admin/ClearableInput";
import ClickRow from "../../../components/admin/ClickRow";
import SkuAssignPanel from "../../../components/admin/SkuAssignPanel"; // one-time SKU renumber; remove when done
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Field, Notice, Pager, btnCls, inputCls } from "../../../components/admin/ui";
import { useAccess } from "../../../components/admin/AdminAccess";
import { MODE_OPTIONS, STATUS_LABEL, type FitmentMode, type FitmentStatus } from "../../../lib/fitmentMode";
import { saveNav } from "../../../lib/listNav";
import { clearSaved, loadSaved, saveSaved } from "../../../lib/savedState";

type DeletePreview = {
  requested: number;
  missing: number[];
  deletable: { id: number; sku: string; title: string; label: string | null; published: boolean; photos: number; fitment: number; kit_parts: number; supplier_links: number }[];
  blocked: { id: number; sku: string; title: string; reasons: Record<string, number> }[];
};

type Row = {
  id: number;
  sku: string;
  custom_label_sku: string | null;
  title: string;
  thumb?: string | null;
  slug: string;
  list_price: number | string | null;
  quantity_on_hand: number;
  total_qty: number; // our shelf plus the distributor, no safety margin
  is_published: boolean;
  is_active: boolean;
  is_universal: boolean;
  fitment_count: number;
  ebay_listings?: number; // linked eBay listings that have a label on the Active listings or Inventory data; only counted while the product has no custom label
  fitment_years?: number; // model-year rows; fitment_count is the machines (models) they belong to
  fitment_status: FitmentStatus;
};
type Resp = { total: number; items: Row[] };
type Summary = { total: number } & Record<FitmentStatus, number>;
type FilterOptions = { distributors: { id: number; name: string; count: number }[]; brands: { id: number; name: string; count: number }[] };
type Cat = { id: number; parent_id: number | null; name: string; sort_order: number };
type Saved = {
  q: string;
  exact?: boolean; // "Exact match" ticked
  published: string;
  fitment?: string;
  category?: string;
  distributor?: string; // a distributor id, or "none"
  brand?: string; // a manufacturer id
  stockChoice?: string; // available | shelf | no_shelf | distributor_only | "" (all)
  noFitment?: boolean; // older saved screens
  offset: number;
  sort?: SortKey | "";
  dir?: "asc" | "desc";
};

const LIMIT = 50;

// Column heading -> the field the server sorts by.
type SortKey = "sku" | "custom_label_sku" | "title" | "list_price" | "quantity_on_hand" | "fitment_count" | "is_published";
const COLUMNS: { key: SortKey; label: string; width: string }[] = [
  { key: "sku", label: "SKU", width: "w-40" },
  { key: "custom_label_sku", label: "Custom label", width: "w-[24rem]" },
  { key: "title", label: "Title", width: "" }, // takes the rest of the width
  { key: "list_price", label: "Price", width: "w-24" },
  { key: "quantity_on_hand", label: "Qty", width: "w-20" },
  { key: "fitment_count", label: "Fitment", width: "w-56" },
  { key: "is_published", label: "Status", width: "w-44" },
];

// The status buttons above the list, in the order they are worked through.
// w = a fixed width for the bubble (wide enough for its longest text plus a 5 digit count), so it never changes size when the counts load.
const STATUS_CHIPS: { key: FitmentStatus; tone: string; w: string }[] = [
  { key: "needs_fitment", tone: "border-amber-400 bg-amber-50 text-amber-900", w: "w-48" },
  { key: "has_fitment", tone: "border-green-400 bg-green-50 text-green-900", w: "w-48" },
  { key: "universal_search", tone: "border-blue-400 bg-blue-50 text-blue-900", w: "w-72" },
  { key: "universal_category", tone: "border-blue-300 bg-blue-50 text-blue-900", w: "w-72" },
  { key: "not_vehicle", tone: "border-gray-400 bg-gray-100 text-gray-800", w: "w-56" },
];

// Categories in tree order, with a depth for indentation.
function orderCategories(cats: Cat[]): { cat: Cat; depth: number }[] {
  const byParent = new Map<number | null, Cat[]>();
  cats.forEach((c) => {
    const list = byParent.get(c.parent_id) ?? [];
    list.push(c);
    byParent.set(c.parent_id, list);
  });
  const out: { cat: Cat; depth: number }[] = [];
  const walk = (parent: number | null, depth: number) => {
    const kids = [...(byParent.get(parent) ?? [])];
    if (parent !== null) kids.sort((a, b) => a.name.localeCompare(b.name)); // nested ones A to Z; top level keeps its own order
    kids.forEach((c) => {
      out.push({ cat: c, depth });
      walk(c.id, depth + 1);
    });
  };
  walk(null, 0);
  return out;
}

function FitmentCell({ p }: { p: Row }) {
  switch (p.fitment_status) {
    case "universal_search":
      return <Badge tone="blue">Universal · vehicle search</Badge>;
    case "universal_category":
      return (
        <span className="flex flex-wrap items-center gap-1">
          <Badge tone="blue">Universal · category only</Badge>
          {p.fitment_count > 0 && <span className="text-xs text-gray-500">+{p.fitment_count} machine{p.fitment_count === 1 ? "" : "s"}</span>}
        </span>
      );
    case "not_vehicle":
      return <Badge tone="gray">Not vehicle-based</Badge>;
    case "has_fitment":
      return <Badge tone="green">{p.fitment_count} machine{p.fitment_count === 1 ? "" : "s"}{p.fitment_years != null && p.fitment_years !== p.fitment_count ? ` · ${p.fitment_years} years` : ""}</Badge>;
    default:
      return <Badge tone="amber">Needs fitment</Badge>;
  }
}

export default function ProductsPage() {
  const { can, isAdmin } = useAccess();
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [exact, setExact] = useState(false); // search text must equal a whole title / item number / label / SKU / part #
  const [published, setPublished] = useState("");
  const [fitment, setFitment] = useState("");
  const [category, setCategory] = useState("");
  const [distributor, setDistributor] = useState("");
  const [brand, setBrand] = useState("");
  const [stock, setStock] = useState("available");
  const [options, setOptions] = useState<FilterOptions>({ distributors: [], brands: [] });
  const [sort, setSort] = useState<SortKey | "">("");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<Resp>({ total: 0, items: [] });
  const [summary, setSummary] = useState<Summary | null>(null);
  const [cats, setCats] = useState<Cat[]>([]);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [showSkuAssign, setShowSkuAssign] = useState(false); // Settings page toggle, off unless turned on
  useEffect(() => {
    if (!isAdmin) return;
    api<{ show_sku_assign: boolean }>("/settings")
      .then((s) => setShowSkuAssign(s.show_sku_assign))
      .catch(() => setShowSkuAssign(false));
  }, [isAdmin]);

  // bulk change
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [bulkMode, setBulkMode] = useState<FitmentMode>("not_vehicle");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  // temporary: one custom label for the ticked products
  const [lblOpen, setLblOpen] = useState(false);
  const [lblText, setLblText] = useState("");
  const [lblReplace, setLblReplace] = useState(false);
  const [lblBusy, setLblBusy] = useState(false);
  const [lblErr, setLblErr] = useState("");
  const [bulkMsg, setBulkMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  // delete the ticked products: preview first, then a typed confirmation
  const [delOpen, setDelOpen] = useState(false);
  const [delBusy, setDelBusy] = useState(false);
  const [delErr, setDelErr] = useState("");
  const [delPv, setDelPv] = useState<DeletePreview | null>(null);
  const [delTyped, setDelTyped] = useState("");

  const mayChangeFitment = can("fitment.add");
  const orderedCats = useMemo(() => orderCategories(cats), [cats]);

  // Come back to the same search, filters and page after visiting a product.
  // ?no_fitment=1 (from the dashboard) pre-selects the Needs fitment list.
  useEffect(() => {
    const saved = loadSaved<Saved>("products");
    if (saved) {
      setQInput(saved.q);
      setQ(saved.q);
      setExact(!!saved.exact);
      setPublished(saved.published);
      setFitment(saved.fitment ?? (saved.noFitment ? "needs_fitment" : ""));
      setCategory(saved.category ?? "");
      setDistributor(saved.distributor ?? "");
      setBrand(saved.brand ?? "");
      setStock(saved.stockChoice ?? "available"); // a new name, so filters saved before this default start on it
      setOffset(saved.offset);
      setSort(saved.sort ?? "");
      setDir(saved.dir ?? "asc");
    }
    const params = new URLSearchParams(window.location.search);
    if (params.get("no_fitment") === "1") {
      setFitment("needs_fitment");
      setOffset(0);
    }
    setReady(true);
  }, []);

  // Refreshing (or leaving the site from) this page forgets the saved filters.
  // Moving between admin pages does not fire "pagehide", so those still remember them.
  useEffect(() => {
    const forget = () => clearSaved("products");
    window.addEventListener("pagehide", forget);
    return () => window.removeEventListener("pagehide", forget);
  }, []);

  useEffect(() => {
    api<Cat[]>("/categories").then(setCats).catch(() => {});
  }, []);

  useEffect(() => {
    if (ready) saveSaved("products", { q, exact, published, fitment, category, distributor, brand, stockChoice: stock, offset, sort, dir });
  }, [ready, q, exact, published, fitment, category, distributor, brand, stock, offset, sort, dir]);

  // The Distributor and Brand choices. Brands follow the chosen distributor; a chosen brand that distributor does not carry is cleared.
  useEffect(() => {
    if (!ready) return;
    api<FilterOptions>(`/products/filter-options${distributor ? `?distributor_id=${encodeURIComponent(distributor)}` : ""}`)
      .then((o) => {
        setOptions(o);
        setBrand((b) => (b && !o.brands.some((x) => String(x.id) === b) ? "" : b));
      })
      .catch(() => {});
  }, [ready, distributor]);

  // The search, category and other filters shared by the list, the counts and the bulk change.
  const filterParams = useCallback(
    (withStatus: boolean) => {
      const f = new URLSearchParams();
      if (q) f.set("q", q);
      if (q && exact) f.set("exact", "true");
      if (published) f.set("published", published);
      if (category) f.set("category_id", category);
      if (distributor) f.set("distributor_id", distributor);
      if (brand) f.set("brand_id", brand);
      if (stock) f.set("stock", stock);
      if (withStatus && fitment) f.set("fitment", fitment);
      return f;
    },
    [q, exact, published, category, distributor, brand, stock, fitment]
  );

  const load = useCallback(() => {
    if (!ready) return;
    const p = filterParams(true);
    p.set("limit", String(LIMIT));
    p.set("offset", String(offset));
    if (sort) {
      p.set("sort", sort);
      p.set("dir", dir);
    }
    api<Resp>(`/products?${p}`)
      .then((d) => {
        setData(d);
        setError("");
        // Remember this page so the edit screen can step to the product above/below.
        const filters = filterParams(true);
        if (sort) {
          filters.set("sort", sort);
          filters.set("dir", dir);
        }
        saveNav({ kind: "products", query: filters.toString(), limit: LIMIT, offset, total: d.total, ids: d.items.map((i) => i.id) });
      })
      .catch((e) => setError(errMsg(e)));
    api<Summary>(`/products/fitment-summary?${filterParams(false)}`)
      .then(setSummary)
      .catch(() => setSummary(null));
  }, [ready, filterParams, offset, sort, dir]);
  useEffect(load, [load]);

  // A different list means the ticks no longer match what is on screen.
  useEffect(() => {
    setSel(new Set());
  }, [q, exact, published, fitment, category, distributor, brand, stock, offset, sort, dir]);

  // Click a heading: ascending, click again: descending, a third click goes back to the default order.
  function clickSort(key: SortKey) {
    if (sort !== key) {
      setSort(key);
      setDir("asc");
    } else if (dir === "asc") {
      setDir("desc");
    } else {
      setSort("");
      setDir("asc");
    }
    setOffset(0);
  }

  // The list follows the search box: a short pause after the last keystroke reads it again from the first page.
  useEffect(() => {
    if (!ready || qInput.trim() === q) return;
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setOffset(0);
    }, 350);
    return () => clearTimeout(t);
  }, [ready, qInput, q]);

  function filterChange(fn: () => void) {
    fn();
    setOffset(0);
  }

  const modeLabel = MODE_OPTIONS.find((o) => o.value === bulkMode)?.label ?? "";
  const anyFilter = Boolean(q || published || fitment || category || distributor || brand || (stock && stock !== "available")); // the default alone does not unlock "apply to all"
  const pageIds = data.items.map((i) => i.id);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => sel.has(id));

  async function applyLabel() {
    const label = lblText.trim();
    if (!label || sel.size === 0) return;
    if (sel.size > 1 && !window.confirm(`Give the label ${label} to ${lblReplace ? "all " : "the products without a label among "}the ${sel.size} ticked products?\n\nThey will all share this one label. Nothing is sent to eBay.`)) return;
    setLblBusy(true);
    setLblErr("");
    try {
      const r = await api<{ updated: number; skipped_with_label: number; label: string }>("/products/bulk-label", {
        method: "POST",
        body: { ids: Array.from(sel), label, replace: lblReplace, allow_shared: true },
      });
      setBulkMsg({ kind: "success", text: `Custom label ${r.label} set on ${r.updated} product${r.updated === 1 ? "" : "s"}${r.skipped_with_label ? `; ${r.skipped_with_label} already had a label and were left alone` : ""}. Nothing was sent to eBay.` });
      setLblOpen(false);
      // The label text is kept on purpose: the next batch can use the same label (the products are merged later).
      setSel(new Set());
      load();
    } catch (e) {
      setLblErr(errMsg(e));
    } finally {
      setLblBusy(false);
    }
  }

  async function openDelete() {
    if (sel.size === 0) return;
    setDelOpen(true);
    setDelPv(null);
    setDelTyped("");
    setDelErr("");
    setDelBusy(true);
    try {
      setDelPv(await api<DeletePreview>("/products/bulk-delete/preview", { method: "POST", body: { ids: [...sel] } }));
    } catch (e) {
      setDelErr(errMsg(e));
    } finally {
      setDelBusy(false);
    }
  }

  async function confirmDelete() {
    if (!delPv || delPv.deletable.length === 0 || delTyped.trim().toUpperCase() !== "DELETE") return;
    setDelBusy(true);
    setDelErr("");
    try {
      const r = await api<{ deleted: number; skipped: number }>("/products/bulk-delete", {
        method: "POST",
        body: { ids: [...sel], confirm: delPv.deletable.length },
      });
      setBulkMsg({ kind: "success", text: `Deleted ${r.deleted} product${r.deleted === 1 ? "" : "s"}${r.skipped ? `; ${r.skipped} could not be deleted and were left alone` : ""}.` });
      setDelOpen(false);
      setSel(new Set());
      load();
    } catch (e) {
      setDelErr(errMsg(e));
    } finally {
      setDelBusy(false);
    }
  }

  async function applyBulk(scope: "selected" | "list") {
    const count = scope === "selected" ? sel.size : data.total;
    if (count === 0) return;
    const what = scope === "selected" ? `the ${count} selected product${count === 1 ? "" : "s"}` : `all ${count} products in this list`;
    if (scope === "list") {
      const typed = window.prompt(`This will change ${count.toLocaleString()} products to "${modeLabel}".\n\nType ${count} to confirm.`);
      if (typed === null || typed.trim() !== String(count)) return;
    } else if (!window.confirm(`Set ${what} to "${modeLabel}"?\n\nThis changes how they match vehicle searches. You can change them back the same way.`)) return;
    setBulkBusy(true);
    setBulkMsg(null);
    try {
      const body: Record<string, unknown> = { mode: bulkMode };
      if (scope === "selected") body.ids = [...sel];
      else {
        if (q) body.q = q;
        if (q && exact) body.exact = true;
        if (published) body.published = published === "true";
        if (category) body.category_id = Number(category);
        if (fitment) body.fitment = fitment;
        if (distributor) body.distributor_id = distributor;
        if (brand) body.brand_id = Number(brand);
        if (stock) body.stock = stock;
        body.expected_count = data.total;
      }
      const r = await api<{ updated: number }>("/products/fitment-mode", { method: "POST", body });
      setBulkMsg({ kind: "success", text: `${r.updated} product${r.updated === 1 ? "" : "s"} set to "${modeLabel}".` });
      setSel(new Set());
      load();
    } catch (e) {
      setBulkMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setBulkBusy(false);
    }
  }

  // "Get label from eBay": copies the custom label of the product's first linked eBay listing that has one onto the product.
  const [labelBusy, setLabelBusy] = useState<number | null>(null);
  const [labelMsg, setLabelMsg] = useState<{ id: number; kind: "success" | "error"; text: string } | null>(null);
  async function getLabelFromEbay(p: Row) {
    setLabelBusy(p.id);
    setLabelMsg(null);
    try {
      const r = await api<{ custom_label_sku: string; source: string; from_item: string; listing_copies_filled: number }>(
        `/products/${p.id}/label-from-ebay`,
        { method: "POST" },
      );
      setData((cur) => (cur ? { ...cur, items: cur.items.map((x) => (x.id === p.id ? { ...x, custom_label_sku: r.custom_label_sku, ebay_listings: 0 } : x)) } : cur));
      setLabelMsg({
        id: p.id,
        kind: "success",
        text: `${p.sku}: custom label ${r.custom_label_sku} taken from eBay item ${r.from_item} (${r.source}).${r.listing_copies_filled ? ` Also filled in on ${r.listing_copies_filled} eBay listing record${r.listing_copies_filled === 1 ? "" : "s"} that had none.` : ""}`,
      });
    } catch (e) {
      setLabelMsg({ id: p.id, kind: "error", text: `${p.sku}: ${errMsg(e)}` });
    } finally {
      setLabelBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Products</h1>
        <Link href="/admin/products/stock-display" className="ml-auto mr-3 text-sm underline">
          Website stock display
        </Link>
        {can("products.create") && (
          <Link href="/admin/products/new" className="rounded bg-black px-4 py-2 text-sm font-semibold text-white">
            Add product
          </Link>
        )}
      </div>
      {showSkuAssign && <SkuAssignPanel />} {/* one-time SKU renumber; turned on in Settings */}
      {error && <Notice kind="error">{error}</Notice>}
      {labelMsg && <Notice kind={labelMsg.kind}>{labelMsg.text}</Notice>}

      <div className="flex flex-wrap items-end gap-3">
        <Field label="Search">
          <ClearableInput className="w-[36rem] max-w-full rounded border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Search title, item number, custom label or SKU" onClear={() => { setQInput(""); filterChange(() => setQ("")); }} />
        </Field>
        <label
          className="flex items-center gap-1.5 pb-2 text-sm text-gray-700"
          title="Only products where a whole title, item number, custom label, SKU or manufacturer part # is exactly what you typed. Longer ones that merely contain it are left out."
        >
          <input type="checkbox" checked={exact} onChange={(e) => filterChange(() => setExact(e.target.checked))} />
          Exact match
        </label>
        <Field label="Category">
          <select className={`${inputCls} max-w-[16rem]`} value={category} onChange={(e) => filterChange(() => setCategory(e.target.value))}>
            <option value="">All categories</option>
            {orderedCats.map(({ cat, depth }) => (
              <option key={cat.id} value={cat.id}>
                {"\u00A0\u00A0".repeat(depth)}
                {cat.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Status">
          <select className={inputCls} value={published} onChange={(e) => filterChange(() => setPublished(e.target.value))}>
            <option value="">All</option>
            <option value="true">Published</option>
            <option value="false">Not published</option>
          </select>
        </Field>
        <Field label="Distributor" className="w-56 shrink-0">
          <select
            className={inputCls}
            value={distributor}
            onChange={(e) => filterChange(() => setDistributor(e.target.value))}
          >
            <option value="">All distributors</option>
            {options.distributors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({d.count.toLocaleString()})
              </option>
            ))}
            <option value="none">No distributor</option>
          </select>
        </Field>
        <Field label="Brand" className="w-56 shrink-0">
          <select className={inputCls} value={brand} onChange={(e) => filterChange(() => setBrand(e.target.value))}>
            <option value="">{distributor ? "All brands of this distributor" : "All brands"}</option>
            {options.brands.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.count.toLocaleString()})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Stock" className="w-56 shrink-0">
          <select className={inputCls} value={stock} onChange={(e) => filterChange(() => setStock(e.target.value))}>
            <option value="available">On our shelf or at distributor</option>
            <option value="">All products</option>
            <option value="dist_out">Out of stock at distributor</option>
            <option value="shelf">On our shelf</option>
            <option value="no_shelf">None on our shelf</option>
            <option value="distributor_only">Distributor only (none on shelf)</option>
          </select>
        </Field>
      </div>

      {/* Fitment work list: click a status to show only those products; click again to clear. */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium uppercase text-gray-500">Fitment</span>
        <button
          type="button"
          className={`w-28 shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-center text-sm ${fitment === "" ? "border-black bg-black text-white" : "border-gray-300 bg-white hover:bg-gray-50"}`}
          onClick={() => filterChange(() => setFitment(""))}
        >
          All{summary ? ` (${summary.total.toLocaleString()})` : ""}
        </button>
        {STATUS_CHIPS.map((c) => (
          <button
            key={c.key}
            type="button"
            className={`${c.w} shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-center text-sm ${c.tone} ${fitment === c.key ? "ring-2 ring-black" : "opacity-90 hover:opacity-100"}`}
            onClick={() => filterChange(() => setFitment(fitment === c.key ? "" : c.key))}
          >
            {STATUS_LABEL[c.key]}
            {summary ? ` (${summary[c.key].toLocaleString()})` : ""}
          </button>
        ))}
      </div>

      {mayChangeFitment && data.total > 0 && !bulkOpen && (
        <div>
          <button type="button" className="text-sm text-blue-700 underline" onClick={() => setBulkOpen(true)}>
            Bulk change or delete products&hellip;
          </button>
        </div>
      )}
      {mayChangeFitment && data.total > 0 && bulkOpen && (
        <div>
          <button type="button" className="text-sm text-blue-700 underline" onClick={() => setBulkOpen(false)}>Hide</button>
        </div>
      )}
      {mayChangeFitment && data.total > 0 && bulkOpen && (
        <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Set how these products match vehicles">
              <select className={`${inputCls} min-w-[18rem]`} value={bulkMode} onChange={(e) => setBulkMode(e.target.value as FitmentMode)} disabled={bulkBusy}>
                {MODE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </Field>
            <button type="button" className={btnCls} disabled={bulkBusy || sel.size === 0} onClick={() => void applyBulk("selected")}>
              Apply to {sel.size} selected
            </button>
            <button type="button" className="rounded border border-red-300 bg-white px-3 py-2 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50" disabled={bulkBusy || !anyFilter} onClick={() => void applyBulk("list")} title={anyFilter ? "" : "Pick a category, search or status first"}>
              Apply to all {data.total.toLocaleString()} in this list
            </button>
            <button type="button" className={btnCls} disabled={bulkBusy || sel.size === 0} title="Temporary: give the ticked products a custom label (the popup shows how many are ticked)" onClick={() => { setLblErr(""); setLblOpen(true); }}>
              Set custom label&hellip;
            </button>
            {isAdmin && (
              <button type="button" className="rounded border border-red-300 bg-white px-3 py-2 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50" disabled={bulkBusy || sel.size === 0} title="Shows what would be deleted first; nothing is deleted until you confirm" onClick={() => void openDelete()}>
                Delete {sel.size} ticked&hellip;
              </button>
            )}
            {sel.size > 0 && (
              <button type="button" className="text-xs text-blue-700 underline" onClick={() => setSel(new Set())}>
                Clear ticks
              </button>
            )}
          </div>
          <p className="text-xs text-gray-500">
            {MODE_OPTIONS.find((o) => o.value === bulkMode)?.help} To mark everything in a category at once, pick the category above, then use &ldquo;Apply to all&rdquo;. Nothing changes until you confirm.
          </p>
          {bulkMsg && <Notice kind={bulkMsg.kind}>{bulkMsg.text}</Notice>}
        </div>
      )}

      {delOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col space-y-3 overflow-hidden rounded-lg bg-white p-4 shadow-xl">
            <h2 className="text-lg font-semibold text-red-700">Delete products</h2>
            {!delPv && delBusy && <p className="text-sm text-gray-600">Checking what would be deleted&hellip;</p>}
            {delPv && (
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto text-sm">
                {delPv.deletable.length > 0 ? (
                  <div>
                    <p className="font-medium">These {delPv.deletable.length} product{delPv.deletable.length === 1 ? "" : "s"} will be permanently deleted:</p>
                    <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto rounded border border-gray-200 bg-gray-50 p-2">
                      {delPv.deletable.map((d) => (
                        <li key={d.id}>
                          <span className="font-mono text-xs text-gray-500">#{d.id} {d.sku}</span> {d.title}
                          <span className="text-xs text-gray-500">
                            {d.label ? ` · label ${d.label}` : ""}{d.published ? " · published" : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 text-xs text-gray-600">
                      Deleted with them: {delPv.deletable.reduce((a, d) => a + d.photos, 0)} photo record(s), {delPv.deletable.reduce((a, d) => a + d.fitment, 0)} fitment row(s),
                      {" "}{delPv.deletable.reduce((a, d) => a + d.kit_parts, 0)} distributor/kit part row(s) and {delPv.deletable.reduce((a, d) => a + d.supplier_links, 0)} catalog link(s)
                      (a catalog part can then be made into a product again). This cannot be undone.
                    </p>
                  </div>
                ) : (
                  <Notice kind="error">None of the ticked products can be deleted.</Notice>
                )}
                {delPv.blocked.length > 0 && (
                  <div>
                    <p className="font-medium text-amber-800">{delPv.blocked.length} will NOT be deleted (they have history or are still live):</p>
                    <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded border border-amber-200 bg-amber-50 p-2">
                      {delPv.blocked.map((b) => (
                        <li key={b.id}>
                          <span className="font-mono text-xs text-gray-500">#{b.id} {b.sku}</span> {b.title}
                          <span className="text-xs text-amber-800"> · {Object.entries(b.reasons).map(([k, v]) => `${v} ${k}`).join(", ")}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 text-xs text-gray-600">For these, unpublish or deactivate the product instead.</p>
                  </div>
                )}
                {delPv.missing.length > 0 && <p className="text-xs text-gray-500">{delPv.missing.length} ticked product(s) no longer exist.</p>}
                {delPv.deletable.length > 0 && (
                  <Field label="Type DELETE to confirm">
                    <input className={`${inputCls} w-48`} value={delTyped} autoFocus placeholder="DELETE" onChange={(e) => setDelTyped(e.target.value)} disabled={delBusy} />
                  </Field>
                )}
              </div>
            )}
            {delErr && <Notice kind="error">{delErr}</Notice>}
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded border border-gray-300 px-3 py-2 text-sm" disabled={delBusy} onClick={() => setDelOpen(false)}>Cancel</button>
              {delPv && delPv.deletable.length > 0 && (
                <button
                  type="button"
                  className="rounded bg-red-700 px-3 py-2 text-sm font-semibold text-white hover:bg-red-800 disabled:opacity-50"
                  disabled={delBusy || delTyped.trim().toUpperCase() !== "DELETE"}
                  onClick={() => void confirmDelete()}
                >
                  {delBusy ? "Deleting…" : `Delete ${delPv.deletable.length} product${delPv.deletable.length === 1 ? "" : "s"}`}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {lblOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md space-y-3 rounded-lg bg-white p-4 shadow-xl">
            <h2 className="text-lg font-semibold">Set custom label</h2>
            <p className="text-sm text-gray-600">Applies to the {sel.size} ticked product{sel.size === 1 ? "" : "s"}. Nothing is sent to eBay.</p>
            <Field label="Custom label">
              <input className={`${inputCls} w-full`} value={lblText} autoFocus maxLength={50} placeholder="e.g. 9612PSxx125728xx62-09020" onChange={(e) => setLblText(e.target.value)} disabled={lblBusy} />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={lblReplace} onChange={(e) => setLblReplace(e.target.checked)} disabled={lblBusy} />
              Also replace labels that products already have
            </label>
            <p className="text-xs text-gray-500">Off: ticked products that already have a custom label are left alone. On: their label is overwritten too.</p>
            {lblErr && <Notice kind="error">{lblErr}</Notice>}
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded border border-gray-300 px-3 py-2 text-sm" disabled={lblBusy} onClick={() => setLblOpen(false)}>Cancel</button>
              <button type="button" className={btnCls} disabled={lblBusy || !lblText.trim() || sel.size === 0} onClick={() => void applyLabel()}>
                {lblBusy ? "Saving…" : "Apply"}
              </button>
            </div>
          </div>
        </div>
      )}

      <Pager total={data.total} limit={LIMIT} offset={offset} onChange={setOffset} />

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full min-w-[86rem] table-fixed text-left text-sm">
          <colgroup>
            {mayChangeFitment && <col className="w-10" />}
            {COLUMNS.map((c) => (
              <col key={c.key} className={c.width} />
            ))}
          </colgroup>
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              {mayChangeFitment && (
                <th className="px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label="Tick every product on this page"
                    checked={allOnPage}
                    onChange={(e) => setSel(e.target.checked ? new Set(pageIds) : new Set())}
                  />
                </th>
              )}
              {COLUMNS.map((c) => (
                <th key={c.key} className="px-3 py-2" aria-sort={sort === c.key ? (dir === "asc" ? "ascending" : "descending") : "none"}>
                  <button
                    type="button"
                    className={`inline-flex max-w-full items-center gap-1 text-left uppercase hover:text-gray-900 ${sort === c.key ? "text-gray-900" : ""}`}
                    onClick={() => clickSort(c.key)}
                    title={`Sort by ${c.label.toLowerCase()}`}
                  >
                    <span className="truncate">{c.label}</span>
                    <span className={`shrink-0 text-[10px] ${sort === c.key ? "" : "text-gray-300"}`}>{sort === c.key ? (dir === "asc" ? "▲" : "▼") : "▲▼"}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {data.items.map((p) => (
              <ClickRow key={p.id} href={`/admin/products/${p.id}`}>
                {mayChangeFitment && (
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label={`Tick ${p.title}`}
                      checked={sel.has(p.id)}
                      onChange={(e) =>
                        setSel((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(p.id);
                          else next.delete(p.id);
                          return next;
                        })
                      }
                    />
                  </td>
                )}
                <td className="truncate px-3 py-2 text-gray-600" title={p.sku}>{p.sku}</td>
                <td className="break-all px-3 py-2 text-gray-600" title={p.custom_label_sku ?? ""}>
                  {p.custom_label_sku ?? "—"}
                  {!p.custom_label_sku && (p.ebay_listings ?? 0) > 0 && can("products.edit_details") && (
                    <button
                      type="button"
                      className="ml-2 rounded border border-blue-300 bg-blue-50 px-2 py-0.5 text-xs text-blue-800 hover:bg-blue-100 disabled:opacity-50"
                      disabled={labelBusy === p.id}
                      title="Take the custom label from this product's first linked eBay listing that has one (Active listings or Inventory) and put it on the product"
                      onClick={() => void getLabelFromEbay(p)}
                    >
                      {labelBusy === p.id ? "Getting…" : "Get label from eBay"}
                    </button>
                  )}
                  {labelMsg?.kind === "error" && labelMsg.id === p.id && (
                    <div role="alert" className="mt-1 max-w-xs text-xs text-red-700">{labelMsg.text}</div>
                  )}
                </td>
                <td className="px-3 py-2 font-medium">
                  <div className="flex items-center gap-2">
                    {p.thumb ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={p.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-10 w-10 shrink-0 rounded border border-gray-100 bg-white object-contain" onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = "hidden"; }} />
                    ) : (
                      <div className="h-10 w-10 shrink-0 rounded border border-dashed border-gray-200" />
                    )}
                    <Link href={`/admin/products/${p.id}`} className="hover:underline">{p.title}</Link>
                  </div>
                </td>
                <td className="px-3 py-2">{p.list_price != null ? Number(p.list_price).toFixed(2) : "—"}</td>
                <td className="px-3 py-2" title={`Our shelf: ${p.quantity_on_hand}`}>{p.total_qty}</td>
                <td className="px-3 py-2">
                  <FitmentCell p={p} />
                </td>
                <td className="px-3 py-2">
                  <span className="flex gap-1">
                    <Badge tone={p.is_published ? "green" : "gray"}>{p.is_published ? "Published" : "Draft"}</Badge>
                    {!p.is_active && <Badge tone="amber">Inactive</Badge>}
                  </span>
                </td>
              </ClickRow>
            ))}
            {data.items.length === 0 && (
              <tr><td colSpan={mayChangeFitment ? 8 : 7} className="px-3 py-6 text-center text-gray-500">No products match.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Pager total={data.total} limit={LIMIT} offset={offset} onChange={setOffset} />
    </div>
  );
}
