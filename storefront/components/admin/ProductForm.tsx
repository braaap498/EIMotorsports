"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import DescriptionEditor from "./DescriptionEditor";
import ApplicationNoteBox from "./ApplicationNoteBox";
import FitmentPanel from "./FitmentPanel";
import PartTypePicker from "./PartTypePicker";
import QuantitiesPanel from "./QuantitiesPanel";
import KitPartsPanel, { type Availability, type KitPart, type LabelBy } from "./KitPartsPanel";
import PhotosPanel, { type Photo } from "./PhotosPanel";
import { Field, Notice, btnCls, inputCls } from "./ui";
import { useAccess } from "./AdminAccess";
import ArrowBar from "./ArrowBar";
import { useShellBack } from "./ShellBack";
import { loadNav, saveNav, type NavState } from "../../lib/listNav";

type Cat = { id: number; parent_id: number | null; name: string; sort_order: number };
type SimilarMatch = {
  id: number;
  ebay_item_id: string | null;
  title: string;
  quantity_on_hand: number;
  listing_count: number;
  prior_merges: number | string;
  reason: string;
};

type FieldDef = {
  key: string;
  label: string;
  kind: "text" | "number" | "int";
  step?: string;
  notNull?: boolean; // blank means "leave to the database default", never null
  wide?: boolean;
};

const BASIC: FieldDef[] = [
  { key: "title", label: "Title", kind: "text", wide: true },
  { key: "manufacturer_part_number", label: "Manufacturer part #", kind: "text" },
  { key: "custom_label_sku", label: "Custom label", kind: "text" },
  { key: "part_type", label: "Part type", kind: "text" },
  { key: "condition", label: "Condition", kind: "text" },
];
// List price and cost always show two digits after the decimal (12.5 -> 12.50)
const MONEY_KEYS = ["list_price", "cost"];
const money2 = (v: string) => {
  const t = v.trim();
  if (t === "" || Number.isNaN(Number(t))) return v;
  return Number(t).toFixed(2);
};
const PRICING: FieldDef[] = [
  { key: "list_price", label: "List price", kind: "number", step: "0.01" },
  { key: "cost", label: "Cost", kind: "number", step: "0.01" },
  { key: "quantity_on_hand", label: "Quantity on hand", kind: "int", notNull: true },
  { key: "reorder_point", label: "Reorder point", kind: "int" },
];
const SHIPPING: FieldDef[] = [
  { key: "weight_oz", label: "Weight (oz)", kind: "number", step: "0.01" },
  { key: "length_in", label: "Length (in)", kind: "number", step: "0.01" },
  { key: "width_in", label: "Width (in)", kind: "number", step: "0.01" },
  { key: "height_in", label: "Height (in)", kind: "number", step: "0.01" },
];
const TECH: FieldDef[] = [
  { key: "bore_size_mm", label: "Bore size (mm)", kind: "number", step: "0.01" },
  { key: "shim_count", label: "Shim count", kind: "int" },
  { key: "shim_od_mm", label: "Shim OD (mm)", kind: "number", step: "0.01" },
  { key: "pressure_rating_bar", label: "Pressure rating (bar)", kind: "number", step: "0.01" },
  { key: "units_per_package", label: "Units per package", kind: "int", notNull: true },
  { key: "barcode", label: "Barcode", kind: "text" },
  { key: "barcode_type", label: "Barcode type", kind: "text" },
];
const ALL = [...BASIC, ...PRICING, ...SHIPPING, ...TECH];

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
    if (parent !== null) kids.sort((a, b) => a.name.localeCompare(b.name)); // nested ones A to Z
    kids.forEach((c) => {
      out.push({ cat: c, depth });
      walk(c.id, depth + 1);
    });
  };
  walk(null, 0);
  return out;
}

type Flags = {
  is_published: boolean;
  is_active: boolean;
  is_universal: boolean;
  universal_in_vehicle_search: boolean; // a universal product also shows in the vehicle search
  fitment_exempt: boolean; // no vehicle fitment needed (helmets, apparel)
  show_part_number: boolean;
};

// The parts of a kit as one comparable string (vendor, part number, quantity), in any order.
const partList = (parts: { distributor_id: number; part_number: string; quantity: number }[]) =>
  parts.map((p) => `${p.distributor_id}:${p.part_number}:${p.quantity}`).sort().join("|");

// Turns what is on screen into what the API expects. Used for saving, and once
// at load time so that saving can send only what the person actually changed.
function buildPayload(vals: Record<string, string>, flags: Flags): { payload: Record<string, unknown> } | { error: string } {
  const payload: Record<string, unknown> = {};
  for (const f of ALL) {
    const raw = (vals[f.key] ?? "").trim();
    if (raw === "") {
      if (!f.notNull) payload[f.key] = null;
      continue;
    }
    if (f.kind === "text") payload[f.key] = raw;
    else {
      const n = Number(raw);
      if (Number.isNaN(n)) return { error: `${f.label} must be a number` };
      payload[f.key] = n;
    }
  }
  payload.description = (vals.description ?? "").trim() ? vals.description : null;
  payload.category_id = vals.category_id ? Number(vals.category_id) : null;
  payload.part_manufacturer_id = vals.part_manufacturer_id ? Number(vals.part_manufacturer_id) : null;
  if ((vals.slug ?? "").trim()) payload.slug = vals.slug.trim();
  if (vals.sku !== undefined) payload.sku = vals.sku.trim().toUpperCase(); // edit screen only; blank is refused by the server
  Object.assign(payload, flags);
  return { payload };
}

export default function ProductForm({ productId }: { productId?: number }) {
  const { can } = useAccess();
  const shellBack = useShellBack(); // the page already shows a "← Back to ..." link, so this page leaves its own out
  // What this person may change. New products: "create" covers the basic details.
  const mayDetails = productId ? can("products.edit_details") : can("products.create");
  const mayPrice = can("products.edit_price");
  const mayStock = can("inventory.adjust");
  const mayPublish = can("products.publish");
  const [dropship, setDropship] = useState(false); // website only: sold from the distributor's stock, paid website orders are ordered from them automatically
  const [dropshipOrig, setDropshipOrig] = useState(false);
  const maySave = productId
    ? can("products.edit_details", "products.edit_price", "inventory.adjust", "products.publish", "fitment.add")
    : can("products.create");
  const fieldAllowed = (key: string) =>
    key === "list_price" || key === "cost" ? mayPrice : key === "quantity_on_hand" || key === "reorder_point" ? mayStock : mayDetails;
  const [baseline, setBaseline] = useState<Record<string, unknown> | null>(null);
  // the fields as last loaded or saved, so "Cancel changes" can put them back
  const [original, setOriginal] = useState<{ vals: Record<string, string>; flags: Flags } | null>(null);
  const router = useRouter();
  const [vals, setVals] = useState<Record<string, string>>({});
  const [flags, setFlags] = useState<Flags>({ is_published: false, is_active: true, is_universal: false, universal_in_vehicle_search: true, fitment_exempt: false, show_part_number: false });
  const [cats, setCats] = useState<Cat[]>([]);
  const [mfrs, setMfrs] = useState<{ id: number; name: string }[]>([]); // manufacturers (the brand of the part); also the eBay Brand
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [photosDirty, setPhotosDirty] = useState(false); // unsaved main-photo / order changes in the photos panel
  const [similar, setSimilar] = useState<SimilarMatch[]>([]);
  const [labelBy, setLabelBy] = useState<LabelBy>("mfr"); // Autodist parts in a new label: manufacturer # or vendor SKU
  const [partsDirty, setPartsDirty] = useState(false); // distributor parts changed but not saved (their own button saves them)
  const [kitParts, setKitParts] = useState<KitPart[]>([]); // pieces bought from a vendor that make up this product
  // the Manufacturer part # comes from the pieces' own numbers (their list), so it is shown but edited on the pieces
  const [mpnLocked, setMpnLocked] = useState(false);
  // a product made of several distributor parts shows how many the distributor's stock can make, not an editable count
  const [kitAvail, setKitAvail] = useState<Availability | null>(null);
  const kitCount = productId && kitAvail?.is_kit ? (kitAvail.ours_available ?? 0) : null;
  const partMpns = Array.from(new Set(kitParts.map((p) => (p.mfr_number ?? "").trim()).filter(Boolean)));
  // the brands of the distributor parts, in the order of the parts, each once; when they are not all the same the Manufacturer
  // box shows them all (read only) instead of one pick
  const partMfrs = kitParts.reduce<string[]>((acc, p) => {
    const m = (p.manufacturer ?? "").trim();
    if (m && !acc.some((x) => x.toLowerCase() === m.toLowerCase())) acc.push(m);
    return acc;
  }, []);
  // Edit page: when the product has distributor parts, its cost is what those parts cost us (each part's distributor cost x its quantity),
  // shown read only. Never the list price. Parts with no cost on file count as 0 and are called out under the box.
  const partsCost =
    productId && kitParts.length > 0 ? kitParts.reduce((sum, p) => sum + (Number(p.unit_cost) || 0) * (p.quantity || 1), 0) : null;
  const partsMissingCost = kitParts.filter((p) => p.unit_cost == null).length;
  const mpnFromParts = productId ? mpnLocked : partMpns.length > 0;
  const mpnShown = !productId && partMpns.length > 0 ? partMpns.join(" / ") : null;
  const [loading, setLoading] = useState(!!productId);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const orderedCats = useMemo(() => orderCategories(cats), [cats]);
  const set = (key: string, value: string) => setVals((v) => ({ ...v, [key]: value }));

  useEffect(() => {
    api<Cat[]>("/categories").then(setCats).catch(() => {});
    api<{ items: { id: number; name: string }[] }>("/manufacturers").then((r) => setMfrs(r.items)).catch(() => {});
  }, []);

  async function addManufacturer() {
    const name = (window.prompt("Manufacturer name (the brand on the part, e.g. All Balls Racing):") ?? "").trim();
    if (!name) return;
    try {
      const m = await api<{ id: number; name: string }>("/manufacturers", { method: "POST", body: { name } });
      setMfrs((list) => (list.some((x) => x.id === m.id) ? list : [...list, m].sort((a, b) => a.name.localeCompare(b.name))));
      set("part_manufacturer_id", String(m.id));
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    }
  }

  // New products only: warn (never block) if a product like this already exists.
  useEffect(() => {
    if (productId) return;
    const title = (vals.title ?? "").trim();
    const ebayId = (vals.ebay_item_id ?? "").trim();
    const pn = (vals.manufacturer_part_number ?? "").trim();
    if (title.length < 8 && !ebayId && !pn) {
      setSimilar([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const p = new URLSearchParams();
      if (title) p.set("title", title);
      if (ebayId) p.set("ebay_item_id", ebayId);
      if (pn) p.set("part_number", pn);
      api<{ matches: SimilarMatch[] }>(`/cleanup/similar?${p}`)
        .then((r) => {
          if (!cancelled) setSimilar(r.matches);
        })
        .catch(() => {
          if (!cancelled) setSimilar([]);
        });
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [productId, vals.title, vals.ebay_item_id, vals.manufacturer_part_number]);

  useEffect(() => {
    if (!productId) return;
    api<Record<string, unknown> & { photos: Photo[] }>(`/products/${productId}`)
      .then((p) => {
        const next: Record<string, string> = {};
        [...ALL.map((f) => f.key), "description", "slug", "category_id", "part_manufacturer_id", "sku"].forEach((k) => {
          const v = p[k];
          next[k] = v == null ? "" : MONEY_KEYS.includes(k) ? money2(String(v)) : String(v);
        });
        const loadedFlags = {
          is_published: !!p.is_published,
          is_active: !!p.is_active,
          is_universal: !!p.is_universal,
          universal_in_vehicle_search: p.universal_in_vehicle_search !== false,
          fitment_exempt: !!p.fitment_exempt,
          show_part_number: !!p.show_part_number,
        };
        setVals(next);
        setDropship(!!p.web_dropship_ok);
        setDropshipOrig(!!p.web_dropship_ok);
        setFlags(loadedFlags);
        setOriginal({ vals: next, flags: loadedFlags });
        const base = buildPayload(next, loadedFlags);
        setBaseline("payload" in base ? base.payload : null);
        setPhotos(p.photos ?? []);
      })
      .catch((e) => setMsg({ kind: "error", text: errMsg(e) }))
      .finally(() => setLoading(false));
  }, [productId]);

  // "Copy product" (kits only): /admin/products/new?copy=<id> starts the New product form from that kit.
  // Not copied: SKU, custom label, eBay item ID, barcode, stock, photos, fitment, listings, history. Not published.
  const [copyOf, setCopyOf] = useState<{ sku: string; parts: string } | null>(null);
  const [copyId, setCopyId] = useState(0);
  const [kitQ, setKitQ] = useState("");
  const [kitHits, setKitHits] = useState<{ id: number; sku: string; title: string; label: string | null }[] | null>(null);
  useEffect(() => {
    if (!productId) setCopyId(Number(new URLSearchParams(window.location.search).get("copy")) || 0);
  }, [productId]);
  useEffect(() => {
    setKitHits(null);
    if (productId || !kitQ.trim()) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api<{ items: { id: number; sku: string; title: string; label: string | null }[] }>(`/kits/search?q=${encodeURIComponent(kitQ.trim())}`)
        .then((r) => !cancelled && setKitHits(r.items))
        .catch((e) => !cancelled && setMsg({ kind: "error", text: errMsg(e) }));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [productId, kitQ]);
  useEffect(() => {
    const id = copyId;
    if (productId || !id) return;
    setLoading(true);
    Promise.all([
      api<Record<string, unknown>>(`/products/${id}`),
      api<{ parts: (Omit<KitPart, "key"> & { id: number })[] }>(`/kits/${id}`),
    ])
      .then(([p, k]) => {
        const skip = ["custom_label_sku", "manufacturer_part_number", "quantity_on_hand", "reorder_point", "cost", "barcode", "barcode_type"];
        const next: Record<string, string> = {};
        [...ALL.map((f) => f.key).filter((key) => !skip.includes(key)), "description", "category_id", "part_manufacturer_id"].forEach((key) => {
          const v = p[key];
          if (v != null) next[key] = MONEY_KEYS.includes(key) ? money2(String(v)) : String(v);
        });
        setVals(next);
        setFlags((f) => ({
          ...f,
          is_universal: !!p.is_universal,
          universal_in_vehicle_search: p.universal_in_vehicle_search !== false,
          fitment_exempt: !!p.fitment_exempt,
          show_part_number: !!p.show_part_number,
        }));
        setKitParts(k.parts.map((x) => ({ ...x, key: `copy-${x.id}` })));
        setCopyOf({ sku: String(p.sku ?? ""), parts: partList(k.parts) });
      })
      .catch((e) => setMsg({ kind: "error", text: `The product could not be copied: ${errMsg(e)}` }))
      .finally(() => setLoading(false));
  }, [productId, copyId]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (!(vals.title ?? "").trim()) {
      return setMsg({ kind: "error", text: "A title is required" });
    }
    if (productId && !/^EI-\d{1,10}$/i.test((vals.sku ?? "").trim())) {
      return setMsg({ kind: "error", text: "The SKU has to start with EI- followed by digits only, like EI-0000123." });
    }
    if (productId && partsDirty) {
      return setMsg({ kind: "error", text: "The distributor parts have changes that are not saved (a ticked box counts). Click \"Save distributor parts\" under the parts list first; this Save does not save them." });
    }
    const built = buildPayload(vals, flags);
    if ("error" in built) return setMsg({ kind: "error", text: built.error });
    let payload = built.payload;
    if (copyOf) {
      if (new Set(kitParts.map((p) => `${p.distributor_id}:${p.part_number}`)).size < 2)
        return setMsg({ kind: "error", text: "A copied kit has to be a kit too: keep at least two different distributor parts." });
      if (partList(kitParts) === copyOf.parts)
        return setMsg({ kind: "error", text: `These are the same parts as ${copyOf.sku}. Change at least one part before saving.` });
      // cost = what the parts cost, when every part has a cost on file
      if (mayPrice && kitParts.every((p) => p.unit_cost != null))
        payload.cost = Number(kitParts.reduce((s, p) => s + Number(p.unit_cost) * (p.quantity || 1), 0).toFixed(2));
    }
    if (productId && baseline) {
      // Send only what changed, so a field the person can't see or edit (like cost) is never sent back.
      payload = Object.fromEntries(
        Object.entries(payload).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(baseline[k]))
      );
      if (Object.keys(payload).length === 0 && dropship === dropshipOrig) return setMsg({ kind: "success", text: "Nothing has changed." });
    }

    setBusy(true);
    try {
      if (productId) {
        const r = Object.keys(payload).length
          ? await api<{ cls_changed?: boolean; sku?: string; shelf_code?: string; barcode_changed?: boolean }>(`/products/${productId}`, { method: "PATCH", body: payload })
          : ({} as { cls_changed?: boolean; sku?: string; shelf_code?: string; barcode_changed?: boolean });
        if (baseline) setBaseline({ ...baseline, ...payload, ...(r.sku ? { sku: r.sku } : {}) });
        setOriginal({ vals: r.sku ? { ...vals, sku: r.sku } : vals, flags });
        let text = "Saved";
        if (r.sku) {
          set("sku", r.sku);
          text += `. SKU is now ${r.sku}${r.barcode_changed ? `; the shelf barcode is now ${r.shelf_code}, so reprint any label for this part` : ""}`;
        }
        if (r.cls_changed) {
          // Nothing is sent to eBay from here. The black "Send custom label to eBay" button under Distributor parts
          // appears while the label differs from the eBay listings or inventory records, and goes away once they match.
          text += ". The custom label was not sent to eBay yet: use the black Send custom label to eBay button under Distributor parts when you are ready";
        }
        let failed = false;
        if (dropship !== dropshipOrig) {
          try {
            await api(`/products/${productId}/web-dropship`, { method: "POST", body: { on: dropship } });
            setDropshipOrig(dropship);
            text += dropship ? ". Website drop ship is ON" : ". Website drop ship is OFF";
          } catch (err) {
            setDropship(dropshipOrig);
            failed = true;
            text += `. Website drop ship was NOT changed: ${errMsg(err)}`;
          }
        }
        setMsg({ kind: failed ? "error" : "success", text });
      } else {
        const body = kitParts.length
          ? {
              ...payload,
              kit_label_by: labelBy,
              kit_parts: kitParts.map((p) => ({
                distributor_id: p.distributor_id,
                supplier_item_id: p.supplier_item_id,
                part_number: p.part_number,
                mfr_number: (p.mfr_number ?? "").trim() || null,
                label_use_mfr: !!p.label_use_mfr,
                description: p.description || null,
                unit_cost: p.unit_cost,
                quantity: p.quantity,
                manual_item_id: p.manual_item_id ?? null,
                manufacturer: p.manufacturer ?? null,
              })),
            }
          : payload;
        const r = await api<{ id: number }>("/products", { method: "POST", body });
        router.push(`/admin/products/${r.id}`);
      }
    } catch (err) {
      setMsg({ kind: "error", text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  }

  // ---- up / down arrows: step to the product above or below in the list you came from
  const [nav, setNav] = useState<NavState | null>(null);
  const [navBusy, setNavBusy] = useState(false);
  useEffect(() => {
    if (productId) setNav(loadNav("products"));
  }, [productId]);
  const navIdx = nav && productId ? nav.ids.indexOf(productId) : -1;
  const navPos = nav && navIdx >= 0 ? nav.offset + navIdx : -1; // 0-based place in the whole list
  const canUp = navPos > 0;
  const canDown = !!nav && navPos >= 0 && navPos < nav.total - 1;

  // Did anything in the product's own fields change since it was loaded or last saved? (Photos and distributor parts save themselves.)
  function fieldsChanged(): boolean {
    if (!baseline) return false;
    const built = buildPayload(vals, flags);
    if (!("payload" in built)) return true;
    return Object.entries(built.payload).some(([k, v]) => JSON.stringify(v) !== JSON.stringify(baseline[k]));
  }

  function hasUnsavedChanges(): boolean {
    return photosDirty || fieldsChanged();
  }

  function cancelChanges() {
    if (!original) return;
    setVals(original.vals);
    setFlags(original.flags);
    setMsg(null);
  }

  async function step(dir: -1 | 1) {
    if (!nav || navIdx < 0) return;
    if (hasUnsavedChanges() && !window.confirm("You have unsaved changes on this product. Leave without saving?")) return;
    const j = navIdx + dir;
    if (j >= 0 && j < nav.ids.length) {
      router.push(`/admin/products/${nav.ids[j]}`);
      return;
    }
    // At the edge of this page of the list: load the neighbouring page.
    const offset = dir > 0 ? nav.offset + nav.limit : Math.max(0, nav.offset - nav.limit);
    setNavBusy(true);
    try {
      const r = await api<{ total: number; items: { id: number }[] }>(
        `/products?${nav.query ? `${nav.query}&` : ""}limit=${nav.limit}&offset=${offset}`
      );
      const ids = r.items.map((i) => i.id);
      if (ids.length === 0) return;
      saveNav({ ...nav, offset, total: r.total, ids });
      router.push(`/admin/products/${dir > 0 ? ids[0] : ids[ids.length - 1]}`);
    } catch (e) {
      setMsg({ kind: "error", text: errMsg(e) });
    } finally {
      setNavBusy(false);
    }
  }

  if (loading) return <p className="text-sm text-gray-500">Loading…</p>;

  const renderFields = (defs: FieldDef[]) =>
    defs
      .filter((f) => f.key !== "cost" || mayPrice) // what the shop paid is only shown to people who can change prices
      .map((f) =>
      f.key === "part_type" ? (
        <Field key={f.key} label={f.label}>
          <PartTypePicker
            value={vals.part_type ?? ""}
            onChange={(v) => set("part_type", v)}
            categoryId={vals.category_id ? Number(vals.category_id) : null}
            categoryName={cats.find((c) => String(c.id) === (vals.category_id ?? ""))?.name}
            disabled={!fieldAllowed("part_type")}
          />
        </Field>
      ) : f.key === "condition" ? (
        <Field key={f.key} label={f.label}>
          {(() => {
            const cur = (vals.condition ?? "").trim();
            const low = cur.toLowerCase();
            const shown = low === "new" ? "New" : low === "used" ? "Used" : cur; // "NEW" or "new" saved earlier shows as New
            return (
              <select className={inputCls} disabled={!fieldAllowed("condition")} value={shown} onChange={(e) => set("condition", e.target.value)}>
                <option value=""></option>
                <option value="New">New</option>
                <option value="Used">Used</option>
                {/* a value saved earlier that is neither (for example from an eBay import) stays selectable instead of being lost */}
                {shown && shown !== "New" && shown !== "Used" && <option value={shown}>{shown}</option>}
              </select>
            );
          })()}
        </Field>
      ) : (
      <Field key={f.key} label={f.key === "quantity_on_hand" && kitCount === null ? (productId ? "Available" : "E&I Warehouse Quantity") : f.label} className={f.wide ? "sm:col-span-2 lg:col-span-3" : ""}>
        <input
          className={inputCls}
          disabled={!fieldAllowed(f.key) || (f.key === "manufacturer_part_number" && mpnFromParts) || (f.key === "cost" && partsCost !== null) || (f.key === "quantity_on_hand" && (kitCount !== null || !!productId))}
          type={f.kind === "text" ? "text" : "number"}
          step={f.kind === "number" ? f.step : f.kind === "int" ? "1" : undefined}
          value={
            f.key === "manufacturer_part_number" && mpnShown
              ? mpnShown
              : f.key === "quantity_on_hand" && kitCount !== null
                ? String(kitCount)
                : f.key === "cost" && partsCost !== null
                  ? partsCost.toFixed(2)
                  : vals[f.key] ?? ""
          }
          onChange={(e) => set(f.key, e.target.value)}
          onBlur={MONEY_KEYS.includes(f.key) ? (e) => set(f.key, money2(e.target.value)) : undefined}
        />
        {f.key === "quantity_on_hand" && kitCount !== null && (
          <span className="mt-1 block text-xs font-normal text-gray-500">
            How many kits our own single-part products can make from the parts below (the part with the fewest decides). Not editable: change the E&amp;I warehouse quantity on those single-part products.
          </span>
        )}
        {f.key === "quantity_on_hand" && kitCount === null && !!productId && (
          <span className="mt-1 block text-xs font-normal text-gray-500">
            Calculated from the warehouse counts. Change the E&amp;I warehouse quantity in the Quantities box below.
          </span>
        )}
        {f.key === "manufacturer_part_number" && mpnFromParts && (
          <span className="mt-1 block text-xs font-normal text-gray-500">
            This shows the manufacturer numbers of the distributor parts below. To change one, change it on that part.
          </span>
        )}
        {f.key === "cost" && partsCost === null && (
          <span className="mt-1 block text-xs font-normal text-gray-500">
            What you pay for this part. Admin only: customers never see it anywhere on the website. It is the starting cost on purchase orders.
          </span>
        )}
        {f.key === "cost" && partsCost !== null && (
          <span className="mt-1 block text-xs font-normal text-gray-500">
            Calculated: the distributor cost of each part below times its quantity, added up. Not editable here: change a part&apos;s cost on that part. Admin only.
            {partsMissingCost > 0 && (
              <span className="block text-amber-700">
                {partsMissingCost} part{partsMissingCost === 1 ? " has" : "s have"} no cost on file and count as $0.00, so this total is too low.
              </span>
            )}
          </span>
        )}
        {f.key === "manufacturer_part_number" && (
          <label className="mt-1 flex items-center gap-2 text-xs font-normal text-gray-600">
            <input
              type="checkbox"
              disabled={!mayDetails}
              checked={flags.show_part_number}
              onChange={(e) => setFlags((fl) => ({ ...fl, show_part_number: e.target.checked }))}
            />
            Show this part number to customers
          </label>
        )}
      </Field>
    ));

  const arrows =
    productId && navIdx >= 0 ? (
      <ArrowBar
        upLabel="Previous product in the list"
        downLabel="Next product in the list"
        position={`${navPos + 1} of ${nav!.total}`}
        canUp={canUp}
        canDown={canDown}
        busy={navBusy}
        onUp={() => void step(-1)}
        onDown={() => void step(1)}
      />
    ) : null;
  const saveLabel = busy ? "Saving…" : productId ? "Save changes" : "Create product";
  // An existing product only offers Save / Cancel once something has changed. A new product always offers Create.
  const formDirty = !productId || fieldsChanged();
  const actionButtons =
    maySave && formDirty ? (
      <>
        <button type="submit" form="product-form" className={btnCls} disabled={busy}>
          {saveLabel}
        </button>
        {productId && (
          <button type="button" className={btnCls} disabled={busy} onClick={cancelChanges}>
            Cancel changes
          </button>
        )}
        {productId && <span className="text-xs text-amber-700">Unsaved changes</span>}
      </>
    ) : null;
  const card = "space-y-3 rounded-lg border border-gray-200 bg-white p-4";
  const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";

  return (
    <div className="space-y-6">
      <div>
        {/* Same spot and look as the shell's "← Back to ..." link; only one of the two is ever shown. */}
        {!shellBack && (
          <Link href="/admin/products" className="mb-3 inline-block text-sm font-medium text-gray-600 hover:text-black hover:underline">
            ← Back to Products
          </Link>
        )}
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">{productId ? "Edit product" : "New product"}</h1>
          {productId && can("products.create") && /xx/i.test(String(baseline?.custom_label_sku ?? "")) && (
            <Link href={`/admin/products/new?copy=${productId}`} className="rounded bg-black px-4 py-2 text-sm font-semibold text-white">
              Copy product
            </Link>
          )}
        </div>
        {copyOf && <p className="mt-1 text-sm text-gray-600">Copy of {copyOf.sku}. Change the part, then check the title, description and price. Add photos and fitment after saving.</p>}
        {!productId && !copyOf && can("products.create") && (
          <div className="mt-3 max-w-xl">
            <label className="block text-sm font-medium">
              Start from an existing kit (optional)
              <input
                type="search"
                className={`${inputCls} mt-1 w-full`}
                placeholder="EI number, title, custom label or part number"
                value={kitQ}
                onChange={(e) => setKitQ(e.target.value)}
              />
            </label>
            {kitHits && (
              <ul className="mt-1 max-h-72 overflow-y-auto rounded border text-sm">
                {kitHits.length === 0 && <li className="px-3 py-2 text-gray-500">No kits found.</li>}
                {kitHits.map((h) => (
                  <li key={h.id}>
                    <button type="button" className="block w-full px-3 py-2 text-left hover:bg-gray-100" onClick={() => { setKitQ(""); setCopyId(h.id); }}>
                      <span className="font-medium">{h.sku}</span> · {h.label} · {h.title}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {(maySave || arrows) && (
        <div className="flex min-h-[2.5rem] flex-wrap items-center gap-4">
          {actionButtons}
          {arrows}
        </div>
      )}
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}

      <form id="product-form" onSubmit={save} className="space-y-6">
        <section className={card}>
          <h2 className="text-lg font-semibold">Basics</h2>
          {renderFields(BASIC.filter((f) => f.key === "title"))}
          <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
            <Field label="SKU">
              <input
                className={`${inputCls} ${productId && mayDetails ? "" : "cursor-not-allowed bg-gray-100 text-gray-500"}`}
                readOnly={!productId || !mayDetails}
                value={productId ? vals.sku ?? "" : "Assigned when you save"}
                placeholder="EI-0000123"
                onChange={(e) => set("sku", e.target.value)}
              />
            </Field>
            <Field label="Manufacturer">
              {partMfrs.length >= 1 ? (
                <>
                  <input className={inputCls} disabled value={partMfrs.join(", ")} readOnly />
                  <span className="mt-1 block text-xs font-normal text-gray-500">
                    {partMfrs.length > 1
                      ? "The distributor parts below have different manufacturers. To change one, change it on that part."
                      : "This is the manufacturer of the distributor part below. To change it, change it on that part."}
                  </span>
                </>
              ) : (
                <>
              <select className={inputCls} disabled={!mayDetails} value={vals.part_manufacturer_id ?? ""} onChange={(e) => set("part_manufacturer_id", e.target.value)}>
                  <option value="">(none)</option>
                  {mfrs.map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
                {mayDetails && (
                  <button type="button" className="mt-1 block text-xs font-normal text-gray-500 underline" onClick={() => void addManufacturer()}>
                    Add a manufacturer
                  </button>
                )}
                </>
              )}
            </Field>
            {renderFields(BASIC.filter((f) => f.key !== "title"))}
            <Field label="Category">
              <select className={inputCls} disabled={!mayDetails} value={vals.category_id ?? ""} onChange={(e) => set("category_id", e.target.value)}>
                <option value="">(none)</option>
                {orderedCats.map(({ cat, depth }) => (
                  <option key={cat.id} value={cat.id}>{`${"\u00A0\u00A0".repeat(depth)}${cat.name}`}</option>
                ))}
              </select>
            </Field>
          </div>
          {!productId && similar.length > 0 && (
            <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              <p className="font-semibold">A product like this may already exist</p>
              <p className="mb-2 text-xs">
                If it is the same part, open the existing one instead of creating a new one. You can also create this one
                and merge them later under eBay → Merge existing products.
              </p>
              <ul className="space-y-1">
                {similar.map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center gap-x-2">
                    <Link href={`/admin/products/${m.id}`} target="_blank" className="font-medium underline">
                      {m.title}
                    </Link>
                    <span className="text-xs text-amber-800">
                      {m.ebay_item_id ?? "no eBay item ID"} · {m.listing_count} eBay · qty {m.quantity_on_hand}
                      {Number(m.prior_merges) > 0 ? " · MASTER" : ""}
                    </span>
                    <span className="text-xs italic">({m.reason})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <DescriptionEditor
            label="Description"
            disabled={!mayDetails}
            value={vals.description ?? ""}
            onChange={(html) => set("description", html)}
            footer={<ApplicationNoteBox productId={productId} />}
          />
        </section>

        <KitPartsPanel
          productId={productId}
          parts={kitParts}
          onChange={setKitParts}
          labelBy={labelBy}
          onLabelByChange={setLabelBy}
          disabled={!mayDetails}
          cardCls={card}
          currentCls={productId ? String(baseline?.custom_label_sku ?? "") : vals.custom_label_sku ?? ""}
          onSaved={async (c) => {
            if (c != null) {
              set("custom_label_sku", c);
              if (baseline) setBaseline({ ...baseline, custom_label_sku: c });
            }
            // saving the parts can give the product a new EI- number (kit range, or the catalog part's number): show it
            if (productId) {
              try {
                const p = await api<{ sku?: string }>(`/products/${productId}`);
                if (p.sku) {
                  set("sku", p.sku);
                  setBaseline((b) => (b ? { ...b, sku: p.sku } : b));
                  setOriginal((o) => (o ? { ...o, vals: { ...o.vals, sku: p.sku as string } } : o));
                }
              } catch {
                /* the number shows on the next load */
              }
            }
          }}
          onAvail={setKitAvail}
          onDirty={setPartsDirty}
          onMpn={(m, locked) => {
            setMpnLocked(locked);
            if (productId && locked) {
              // the server has just set the product's number from its pieces: show it, and do not count it as an unsaved change
              set("manufacturer_part_number", m ?? "");
              setBaseline((b) => (b ? { ...b, manufacturer_part_number: m ?? "" } : b));
            }
          }}
        />

        <section className={card}>
          <h2 className="text-lg font-semibold">Price &amp; stock</h2>
          <div className={grid}>{renderFields(productId ? PRICING.filter((f) => f.key !== "quantity_on_hand") : PRICING)}</div>
          {productId && (
            <QuantitiesPanel
              productId={productId}
              refreshKey={kitAvail}
              canEdit={kitCount === null && fieldAllowed("quantity_on_hand")}
              onSaved={(total) => {
                // the server has just changed the total on hand: show it, and do not count it as an unsaved change
                set("quantity_on_hand", String(total));
                setBaseline((b) => (b ? { ...b, quantity_on_hand: total } : b));
              }}
            />
          )}
        </section>

        <section className={card}>
          <h2 className="text-lg font-semibold">Visibility</h2>
          <div className="flex flex-wrap gap-6 text-sm">
            <label className="flex items-center gap-2" title="Shows the product on the website. eBay is controlled per listing under Sales channels, not by this box.">
              <input type="checkbox" disabled={!mayPublish} checked={flags.is_published} onChange={(e) => setFlags((f) => ({ ...f, is_published: e.target.checked }))} />
              Published (to website)
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" disabled={!mayPublish} checked={flags.is_active} onChange={(e) => setFlags((f) => ({ ...f, is_active: e.target.checked }))} />
              Active
            </label>
            {productId ? (
              <label className="flex items-center gap-2" title="Website only. Needs the part matched to the Automatic Distributors catalog. eBay drop shipping is not affected: it is set per listing in Sales channels.">
                <input type="checkbox" disabled={!mayPublish} checked={dropship} onChange={(e) => setDropship(e.target.checked)} />
                Drop ship on the website (paid website orders are ordered from the distributor automatically)
              </label>
            ) : null}
          </div>
        </section>

        <details className="rounded-lg border border-gray-200 bg-white p-4">
          <summary className="cursor-pointer text-lg font-semibold">Shipping size &amp; technical specs</summary>
          <div className="mt-3 space-y-3">
            <div className={grid}>{renderFields(SHIPPING)}</div>
            <div className={grid}>{renderFields(TECH)}</div>
          </div>
        </details>

        {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
        {maySave ? (
          <div className="flex min-h-[2.5rem] flex-wrap items-center gap-3">{actionButtons}</div>
        ) : (
          <p className="text-sm text-gray-500">You can look at this product but not change it.</p>
        )}
        {!productId && <p className="text-xs text-gray-500">Fitment and photos can be added after the product is created.</p>}
      </form>

      {productId && <FitmentPanel productId={productId} flags={flags} onFlagsChange={(v) => setFlags((f) => ({ ...f, ...v }))} kitPartCount={kitParts.length} kitPartsDirty={partsDirty} />}

      {productId && <PhotosPanel productId={productId} photos={photos} onChange={setPhotos} cardCls={card} onDirtyChange={setPhotosDirty} />}

      {(maySave || arrows) && (
        <div className="flex min-h-[2.5rem] flex-wrap items-center gap-4">
          {actionButtons}
          {arrows}
        </div>
      )}
    </div>
  );
}
