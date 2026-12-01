"use client";
// Inventory > Alternatives. Alternatives are set per PART, not per kit: open a kit, pick the piece, add an approved alternative for it.
// The pair is saved between the two single-part products, so it applies to EVERY kit that uses that part.
import { useEffect, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { btn2Cls, inputCls } from "../ui";
import ProductPicker, { PickRow } from "./ProductPicker";

type Alt = { id: number; product_id: number; sku: string; title: string; quantity_on_hand: number; qty_ratio: number };
type Stock = { id: number; sku: string; title: string; quantity_on_hand: number; alternatives: Alt[] };
type Part = { kit_part_id: number; part_number: string; quantity: number; stock: Stock[] };
type KitRow = { id: number; sku: string; title: string; label: string | null; pieces_saved: number; thumb?: string | null };
// Column heading -> the field the server sorts by (same click-to-sort behaviour as the Products list).
type SortKey = "sku" | "label" | "title" | "pieces";
const COLUMNS: { key: SortKey; label: string; width: string }[] = [
  { key: "sku", label: "SKU", width: "w-40" },
  { key: "label", label: "Custom label", width: "w-[24rem]" },
  { key: "title", label: "Title", width: "" }, // takes the rest of the width
  { key: "pieces", label: "Pieces saved", width: "w-36" },
];
type KitInfo = { is_kit: boolean; parts: Part[]; label?: string | null; label_parts?: string[]; pieces_saved?: number };

export default function AlternativesSetup() {
  const [q, setQ] = useState("");
  const [kits, setKits] = useState<KitRow[]>([]);
  const [sort, setSort] = useState<SortKey>("title");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [kit, setKit] = useState<KitRow | null>(null);
  const [info, setInfo] = useState<KitInfo | null>(null);
  const [adding, setAdding] = useState<number | null>(null); // the single-part product an alternative is being added for
  const [err, setErr] = useState("");

  useEffect(() => {
    if (kit) return;
    const t = setTimeout(() => {
      api<{ items: KitRow[] }>(`/inventory/alternatives/kits?q=${encodeURIComponent(q.trim())}&sort=${sort}&dir=${dir}`)
        .then((r) => setKits(r.items))
        .catch((e) => setErr(errMsg(e)));
    }, 250);
    return () => clearTimeout(t);
  }, [q, kit, sort, dir]);

  function clickSort(key: SortKey) {
    if (sort === key) setDir(dir === "asc" ? "desc" : "asc");
    else {
      setSort(key);
      setDir("asc");
    }
  }
  function openKit(k: KitRow) {
    setKit(k);
    setInfo(null);
    setAdding(null);
    void load(k);
  }

  async function load(k: KitRow) {
    try {
      setInfo(await api<KitInfo>(`/inventory/alternatives/by-kit/${k.id}`));
      setErr("");
    } catch (e) {
      setErr(errMsg(e));
    }
  }
  async function add(original: Stock, alt: PickRow) {
    try {
      await api("/inventory/alternatives", { method: "POST", body: { product_a: original.id, product_b: alt.id, qty_ratio: 1 } });
      setAdding(null);
      if (kit) await load(kit);
    } catch (e) {
      setErr(errMsg(e));
    }
  }
  async function remove(id: number) {
    try {
      await api(`/inventory/alternatives/${id}`, { method: "DELETE" });
      if (kit) await load(kit);
    } catch (e) {
      setErr(errMsg(e));
    }
  }

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">Part alternatives</h2>
      <p className="text-sm text-gray-600">
        Alternatives belong to a <b>part</b>, not to a whole kit. Open a kit, find the piece, and add an approved alternative for just that piece.
        It then applies to every kit that uses that part. Only kits are listed here (a custom label with two or more parts joined by xx).
      </p>
      {err && <div className="text-red-600">{err}</div>}

      {!kit && (
        <div className="space-y-2">
          <input className={`${inputCls} w-full`} placeholder="Search kits by title, SKU or custom label" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="overflow-x-auto rounded border border-gray-200 bg-white">
            <table className="w-full table-fixed text-left text-sm">
              <colgroup>
                {COLUMNS.map((c) => (
                  <col key={c.key} className={c.width} />
                ))}
              </colgroup>
              <thead className="bg-gray-50 text-xs uppercase text-gray-500">
                <tr>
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
                {kits.map((k) => (
                  <tr key={k.id} className="cursor-pointer hover:bg-gray-50" onClick={() => openKit(k)}>
                    <td className="truncate px-3 py-2 text-gray-600" title={k.sku}>{k.sku}</td>
                    <td className="break-all px-3 py-2 text-gray-600" title={k.label ?? ""}>{k.label ?? "—"}</td>
                    <td className="px-3 py-2 font-medium">
                      <div className="flex items-center gap-2">
                        {k.thumb ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={k.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-10 w-10 shrink-0 rounded border border-gray-100 bg-white object-contain" onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = "hidden"; }} />
                        ) : (
                          <div className="h-10 w-10 shrink-0 rounded border border-dashed border-gray-200" />
                        )}
                        <span>{k.title}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-gray-600">{k.pieces_saved > 0 ? k.pieces_saved : <span className="text-amber-700">not saved</span>}</td>
                  </tr>
                ))}
                {kits.length === 0 && (
                  <tr><td colSpan={COLUMNS.length} className="px-3 py-6 text-center text-gray-500">No kits found.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {kit && (
        <>
          <div className="flex items-center gap-3">
            <b>{kit.sku}</b> {kit.title}
            <button type="button" className={btn2Cls} onClick={() => { setKit(null); setInfo(null); setAdding(null); }}>Change kit</button>
          </div>

          {info && !info.is_kit && (
            <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm">
              This kit's custom label lists {info.label_parts?.length ?? 0} parts ({info.label ?? "no label"}), but {info.pieces_saved ?? 0} pieces are saved on
              it, so the system can't tell which single-part products make it up. Save the kit's pieces first (the kit builder), then come back. Until the
              pieces are saved, picking this kit also doesn't take its parts off the shelf.
            </div>
          )}

          {info?.parts.map((p) => (
            <div key={p.kit_part_id} className="space-y-2 rounded border p-3">
              <div>
                <b>{p.part_number}</b> × {p.quantity} <span className="text-xs text-gray-500">(one piece of this kit)</span>
              </div>
              {p.stock.length === 0 && (
                <div className="text-sm text-amber-700">
                  No single-part product matches this part, so there is nothing to attach an alternative to. Make or link the single-part product first.
                </div>
              )}
              {p.stock.map((s) => (
                <div key={s.id} className="space-y-1 pl-3">
                  <div>
                    {s.sku} {s.title} — free stock <b>{s.quantity_on_hand}</b>
                  </div>
                  {s.alternatives.length === 0 && <div className="pl-4 text-sm text-gray-500">No alternatives yet.</div>}
                  {s.alternatives.map((a) => (
                    <div key={a.id} className="flex gap-3 pl-4">
                      Alternative: {a.sku} {a.title} — free stock {a.quantity_on_hand}
                      <button className="text-red-600" onClick={() => remove(a.id)}>Remove</button>
                    </div>
                  ))}
                  <button className="rounded border px-2 py-1 text-sm" onClick={() => setAdding(adding === s.id ? null : s.id)}>
                    Add alternative for {p.part_number}
                  </button>
                  {adding === s.id && (
                    <div className="rounded border border-gray-200 p-2">
                      <p className="mb-1 text-xs text-gray-600">Pick the single-part product that can stand in for {p.part_number}. It will apply to every kit that uses this part. If the kit needs 3 of this piece, the system takes 3 of the alternative (or 1 of a set of 3).</p>
                      <ProductPicker onPick={(alt: PickRow) => add(s, alt)} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
