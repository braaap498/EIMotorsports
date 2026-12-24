"use client";

import ClearableInput from "../ClearableInput";
import { useEffect, useRef, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Notice, Pager, btn2Cls, inputCls } from "../ui";

export type PickRow = {
  id: number;
  sku: string;
  title: string;
  quantity_on_hand: number;
  bin_location: string | null;
  custom_label?: string | null;
  barcode_count: number;
  thumb?: string | null;
  distributor?: string | null; // who supplies the part (Automatic Distributors, Rocky Mountain ATV, ...)
};

type SortKey = "sku" | "label" | "title" | "bin" | "qty" | "barcodes";
// Column heading -> the field the server sorts by (same click-to-sort behaviour as the Products list).
const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "sku", label: "SKU" },
  { key: "label", label: "Custom label" },
  { key: "title", label: "Part" },
  { key: "bin", label: "Bin/Shelf" },
  { key: "qty", label: "On hand" },
  { key: "barcodes", label: "Barcodes" },
];

/**
 * Search by title, SKU, part number, distributor SKU, bin or any linked barcode, then click the product.
 * With `browse`, the parts are listed (A to Z) before anything is typed, and typing narrows the list.
 * With `paged` as well, the list is split into pages with a pager above and below, instead of a "Show more" button.
 */
export default function ProductPicker({
  onPick,
  browse = false,
  paged = false,
  rich = false,
  actionLabel,
  noKits = false,
  preferred = [],
  alternates = [],
}: {
  onPick: (p: PickRow) => void;
  browse?: boolean;
  paged?: boolean;
  rich?: boolean; // a table like the Products page, with each part's picture
  noKits?: boolean; // leave kits out of the results (only a single part can be chosen here)
  preferred?: number[]; // product ids still wanted on the order: listed first and highlighted
  alternates?: number[]; // approved alternatives of those: listed next
  actionLabel?: string; // when set, every result shows a button with this text on its right (the whole row still works as the click)
}) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<PickRow[] | null>(null);
  const [error, setError] = useState("");
  const MAX_RESULTS = 50; // the most the server will return for one request
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const seq = useRef(0); // so a slow, older answer can't replace a newer one
  const [offset, setOffset] = useState(0); // paged mode: where the current page starts
  const [total, setTotal] = useState(0);
  const [exact, setExact] = useState(false); // only parts where the whole text equals a SKU, part number, distributor SKU, bin or barcode
  const [sort, setSort] = useState<SortKey>("title");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const topRef = useRef<HTMLDivElement>(null);
  const firstOffset = useRef(true);

  async function fetchRows(term: string, offset: number) {
    const id = ++seq.current;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ items: PickRow[]; total?: number }>(
        `/inventory/products/search?q=${encodeURIComponent(term)}&limit=${MAX_RESULTS}&offset=${offset}${exact ? "&exact=true" : ""}${noKits ? "&no_kits=true" : ""}&sort=${sort}&dir=${dir}`,
      );
      if (id !== seq.current) return;
      setTotal(r.total ?? r.items.length);
      setRows((prev) => (!paged && offset > 0 && prev ? [...prev, ...r.items] : r.items));
      setMore(r.items.length >= MAX_RESULTS);
    } catch (err) {
      if (id === seq.current) setError(errMsg(err));
    } finally {
      if (id === seq.current) setBusy(false);
    }
  }

  // Results come up as the person types (Enter and the Search button still work). Browse mode also lists everything at first.
  useEffect(() => {
    const t = q.trim();
    if (!browse && t.length < 2) {
      seq.current++; // drop any answer still on its way
      setRows(null);
      setError("");
      setBusy(false);
      return;
    }
    if (t.length === 1) return; // wait for a second character
    const start = paged ? offset : 0;
    const h = setTimeout(() => fetchRows(t, start), t && start === 0 ? 300 : 0); // wait while typing, but not when turning a page
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, browse, paged, offset, exact, sort, dir]);

  function clickSort(key: SortKey) {
    if (sort === key) setDir(dir === "asc" ? "desc" : "asc");
    else {
      setSort(key);
      setDir("asc");
    }
    setOffset(0);
  }

  // after turning a page, bring the top of the list back into view
  useEffect(() => {
    if (firstOffset.current) {
      firstOffset.current = false;
      return;
    }
    topRef.current?.scrollIntoView({ block: "nearest" });
  }, [offset]);

  function search(e: React.FormEvent) {
    e.preventDefault();
    const t = q.trim();
    if (browse ? t.length === 1 : t.length < 2) return;
    setOffset(0);
    fetchRows(t, 0);
  }

  const typed = q.trim().length > 0;
  const rank = (r: PickRow) => (preferred.includes(r.id) ? 0 : alternates.includes(r.id) ? 1 : 2);
  const ranked = [...(rows ?? [])].sort((a, b) => rank(a) - rank(b)); // the rest keep the server's order

  return (
    <div ref={topRef} className="space-y-2">
      <form onSubmit={search} className="flex gap-2">
        <ClearableInput
          className={inputCls}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOffset(0);
          }}
          placeholder="Search by title, SKU, part number, distributor SKU, bin or barcode (e.g. Tusk 1.8 bar)"
        />
        <button className={btn2Cls} disabled={busy}>
          {busy ? "…" : "Search"}
        </button>
        <label className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-gray-600">
          <input
            type="checkbox"
            checked={exact}
            onChange={(e) => {
              setExact(e.target.checked);
              setOffset(0);
            }}
          />
          Exact match
        </label>
      </form>
      {error && <Notice kind="error">{error}</Notice>}
      {browse && rows && rows.length > 0 && (
        <p className="text-xs text-gray-500">
          {typed ? "Parts matching your search." : "All parts, A to Z. Type above to narrow the list."} Click a part to work on it.
        </p>
      )}
      {browse && !rows && !error && <p className="text-sm text-gray-500">Loading parts…</p>}
      {rows && rows.length === 0 && (
        <p className="text-sm text-gray-500">{typed ? "Nothing found. Try fewer words." : "There are no parts yet."}</p>
      )}
      {paged && rows && rows.length > 0 && <Pager total={total} limit={MAX_RESULTS} offset={offset} onChange={setOffset} />}
      {rich && rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="w-full min-w-[72rem] table-fixed text-left text-sm">
            {/* Fixed column widths: they never change when the list is sorted or the page changes. Part takes the rest. */}
            <colgroup>
              <col className="w-40" /> {/* SKU: same width as the Products page */}
              <col className="w-[24rem]" /> {/* Custom label: same as the Products page */}
              <col /> {/* Part: takes the rest, like Title on the Products page */}
              <col className="w-32" /> {/* Bin/Shelf */}
              <col className="w-28" /> {/* On hand */}
              <col className="w-32" /> {/* Barcodes */}
            </colgroup>
            <thead className="bg-gray-50 text-xs uppercase text-gray-500">
              <tr>
                {COLUMNS.map((c) => (
                  <th key={c.key} className="px-3 py-2" aria-sort={sort === c.key ? (dir === "asc" ? "ascending" : "descending") : "none"}>
                    <button
                      type="button"
                      className={`inline-flex items-center gap-1 whitespace-nowrap text-left uppercase hover:text-gray-900 ${sort === c.key ? "text-gray-900" : ""}`}
                      onClick={() => clickSort(c.key)}
                      title={`Sort by ${c.label.toLowerCase()}`}
                    >
                      <span>{c.label}</span>
                      <span className={`shrink-0 text-[10px] ${sort === c.key ? "" : "text-gray-300"}`}>{sort === c.key ? (dir === "asc" ? "▲" : "▼") : "▲▼"}</span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => (
                <tr key={r.id} className="cursor-pointer hover:bg-gray-50" onClick={() => onPick(r)}>
                  <td className="truncate px-3 py-2 text-gray-600" title={r.sku}>{r.sku}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-gray-600">{r.custom_label || "—"}</td>
                  <td className="px-3 py-2 font-medium">
                    <div className="flex items-center gap-2">
                      {r.thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={r.thumb}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-10 w-10 shrink-0 rounded border border-gray-100 bg-white object-contain"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
                          }}
                        />
                      ) : (
                        <div className="h-10 w-10 shrink-0 rounded border border-dashed border-gray-200" />
                      )}
                      <span className="min-w-0 break-words">{r.title}</span>
                    </div>
                  </td>
                  <td className="truncate px-3 py-2 text-gray-600" title={r.bin_location ?? ""}>{r.bin_location || "—"}</td>
                  <td className="px-3 py-2">{r.quantity_on_hand ?? 0}</td>
                  <td className="px-3 py-2">{r.barcode_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!rich && rows && rows.length > 0 && (
        <ul
          className={`divide-y divide-gray-100 rounded border border-gray-200 bg-white ${paged ? "" : "overflow-y-auto"}`}
          style={paged ? undefined : { maxHeight: "60vh" }}
        >
          {ranked.map((r) => (
            <li key={r.id} className={rank(r) === 0 ? "bg-blue-50" : ""}>
              <button type="button" onClick={() => onPick(r)} className={`flex w-full items-center gap-3 px-3 py-2 text-left text-sm ${rank(r) === 0 ? "hover:bg-blue-100" : "hover:bg-gray-50"}`}>
                <span className="min-w-0 flex-1">
                  {rank(r) < 2 && (
                    <span className="block text-xs font-semibold text-blue-800">{rank(r) === 0 ? "Needed on this order" : "Approved alternative for this order"}</span>
                  )}
                  <span className="block font-medium">{r.title}</span>
                  <span className="block text-xs text-gray-500">
                    {r.sku}{r.distributor ? ` · ${r.distributor}` : ""} · on hand {r.quantity_on_hand ?? 0}
                    {r.bin_location ? ` · bin ${r.bin_location}` : ""} · {r.barcode_count} barcode
                    {r.barcode_count === 1 ? "" : "s"}
                  </span>
                </span>
                {actionLabel && <span className="shrink-0 whitespace-nowrap rounded bg-black px-3 py-1.5 text-sm font-semibold text-white">{actionLabel}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {paged && rows && rows.length > 0 && <Pager total={total} limit={MAX_RESULTS} offset={offset} onChange={setOffset} />}
      {browse && !paged && rows && more && (
        <button type="button" className={btn2Cls} disabled={busy} onClick={() => fetchRows(q.trim(), rows.length)}>
          {busy ? "Loading…" : "Show more"}
        </button>
      )}
      {!browse && rows && rows.length >= MAX_RESULTS && (
        <p className="text-xs text-gray-500">Showing the first {MAX_RESULTS} matches. Add more words to narrow it down.</p>
      )}
    </div>
  );
}
