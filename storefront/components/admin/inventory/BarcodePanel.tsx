"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, errMsg } from "../../../lib/adminApi";
import { Badge, Field, Notice, btnCls, btn2Cls, inputCls } from "../ui";
import ProductPicker from "./ProductPicker";
import LinkConfirm from "./LinkConfirm";
import ScanBox from "./ScanBox";
import { beep, lookupCode, type Prod } from "./shared";
import {
  SIZES,
  metrics,
  buildPrintHtml,
  buildZpl,
  download,
  renderBarcodePng,
  type LabelSpec,
  type Paper,
  type Rotate,
  type Symbology,
} from "./labels";

type BarcodeRow = { id: number; code: string; kind: string; label: string | null; is_auto: boolean; created_by_email: string | null };
type Loaded = { product: Prod; barcodes: BarcodeRow[] };
type Flash = { kind: "success" | "error" | "info"; text: string };

const KIND_LABEL: Record<string, string> = {
  shelf: "Shelf label",
  box: "Box / package",
  part: "Part itself",
  upc: "Manufacturer UPC",
  other: "Other",
};

/** Where the local print helper (print_helper.py) listens on the PC the Zebra is plugged into. */
const PRINT_HELPER_URL = "http://127.0.0.1:9123";

/** Link barcodes to a product, set its bin location, and print its shelf label. */
export default function BarcodePanel({ canEdit, active }: { canEdit: boolean; active: boolean }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [bin, setBin] = useState("");
  const [kind, setKind] = useState("box");
  const [pendingCode, setPendingCode] = useState<string | null>(null);
  const [sizeId, setSizeId] = useState("225x125");
  const [sym, setSym] = useState<Symbology>("datamatrix");
  const [copies, setCopies] = useState(1);
  const [paper, setPaper] = useState<Paper>("label");
  const [rotate, setRotate] = useState<Rotate>(0);
  const [label, setLabel] = useState<{ spec: LabelSpec; png: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const scanRef = useRef<HTMLInputElement>(null);
  const topScanRef = useRef<HTMLInputElement>(null);
  const [looseCode, setLooseCode] = useState<string | null>(null); // a scanned code that is not linked to any part yet

  useEffect(() => {
    if (active && data) scanRef.current?.focus();
    if (active && !data) topScanRef.current?.focus();
  }, [active, data]);

  /** Scan at the top: a code that is already linked brings up its part. */
  async function findByScan(code: string) {
    setFlash(null);
    try {
      const r = await lookupCode(code);
      if (r.found && r.product) {
        beep(true);
        setLooseCode(null);
        await load(r.product.id);
        return;
      }
      beep(false);
      setLooseCode(code);
      setFlash({
        kind: "info",
        text: canEdit ? `${code} isn’t linked to any part yet. Pick the part below and you’ll be offered to link it.` : `${code} isn’t linked to any part yet.`,
      });
    } catch (e) {
      beep(false);
      setFlash({ kind: "error", text: errMsg(e) });
    }
    setTimeout(() => topScanRef.current?.focus(), 0);
  }

  async function pickPart(id: number) {
    setFlash(null);
    await load(id);
    if (looseCode && canEdit) setPendingCode(looseCode); // the code scanned at the top is waiting to be linked to this part
    setLooseCode(null);
  }

  async function load(id: number, keepLabel = false) {
    try {
      const d = await api<Loaded>(`/inventory/products/${id}/barcodes`);
      setData(d);
      setBin(d.product.bin_location ?? "");
      if (!keepLabel) setLabel(null);
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    }
  }

  async function link(code: string) {
    if (!data) return;
    setFlash(null);
    setPendingCode(null);
    try {
      const r = await api<{ already?: boolean }>(`/inventory/products/${data.product.id}/barcodes`, {
        method: "POST",
        body: { code, kind },
      });
      beep(true);
      setFlash({
        kind: "success",
        text: r.already ? `${code} was already linked to this part.` : `Linked ${code} to ${data.product.sku}.`,
      });
      await load(data.product.id);
    } catch (e) {
      beep(false);
      setFlash({ kind: "error", text: errMsg(e) });
    }
    setTimeout(() => scanRef.current?.focus(), 0);
  }

  async function unlink(b: BarcodeRow) {
    if (!data) return;
    if (!window.confirm(`Unlink ${b.code}? Scanning it will stop finding this part.`)) return;
    try {
      await api(`/inventory/barcodes/${b.id}`, { method: "DELETE" });
      setFlash({ kind: "success", text: `Unlinked ${b.code}.` });
      await load(data.product.id);
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    }
  }

  async function saveBin() {
    if (!data) return;
    try {
      const r = await api<{ bin_location: string | null }>(`/inventory/products/${data.product.id}/bin`, {
        method: "PUT",
        body: { bin_location: bin.trim() || null },
      });
      setData({ ...data, product: { ...data.product, bin_location: r.bin_location } });
      setLabel(null);
      setFlash({ kind: "success", text: r.bin_location ? `Bin location saved: ${r.bin_location}` : "Bin location cleared." });
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    }
  }

  async function makeLabel() {
    if (!data) return;
    setBusy(true);
    setFlash(null);
    try {
      const r = await api<{ code: string; created: boolean }>(`/inventory/products/${data.product.id}/shelf-barcode`, {
        method: "POST",
      });
      const spec: LabelSpec = { code: r.code, sku: data.product.sku, title: data.product.title, bin: data.product.bin_location };
      const png = await renderBarcodePng(r.code, sym);
      setLabel({ spec, png });
      if (r.created) await load(data.product.id, true);
    } catch (e) {
      setFlash({
        kind: "error",
        text:
          errMsg(e).toLowerCase().includes("bwip")
            ? "The barcode drawing library isn’t installed yet (npm install bwip-js). You can still download the ZPL file."
            : errMsg(e),
      });
    } finally {
      setBusy(false);
    }
  }

  const size = SIZES.find((s) => s.id === sizeId) ?? SIZES[0];
  const M = metrics(size);

  function printLabel() {
    if (!label) return;
    const w = window.open("", "_blank", "width=700,height=500");
    if (!w) {
      setFlash({ kind: "error", text: "The print window was blocked. Allow pop-ups for this site and try again." });
      return;
    }
    w.document.open();
    w.document.write(buildPrintHtml(label.png, label.spec, size, sym, copies, paper, rotate));
    w.document.close();
  }

  /** The ZPL for the current part and settings (creates the shelf barcode if the part doesn't have one yet). */
  async function currentZpl(): Promise<string> {
    if (!data) throw new Error("Pick a part first.");
    let spec: LabelSpec | undefined = label?.spec;
    if (!spec) {
      const r = await api<{ code: string }>(`/inventory/products/${data.product.id}/shelf-barcode`, { method: "POST" });
      spec = { code: r.code, sku: data.product.sku, title: data.product.title, bin: data.product.bin_location };
    }
    return buildZpl(spec, size, sym, copies);
  }

  async function zpl() {
    if (!data) return;
    setBusy(true);
    try {
      download(`label-${data.product.sku}.zpl`, await currentZpl());
      await load(data.product.id, true);
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  /** Sends the label straight to the Zebra through the small print helper running on this PC (print_helper.py). */
  async function printZebra() {
    if (!data) return;
    setBusy(true);
    setFlash(null);
    try {
      const text = await currentZpl();
      let res: Response;
      try {
        res = await fetch(`${PRINT_HELPER_URL}/print`, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: text,
        });
      } catch {
        throw new Error(
          "Can’t reach the label printer helper on this PC. Start print_helper.py and try again, or use “Download ZPL file”.",
        );
      }
      const out = (await res.json().catch(() => ({}))) as { printer?: string; error?: string };
      if (!res.ok) throw new Error(out.error || `The printer helper answered with an error (${res.status}).`);
      setFlash({
        kind: "success",
        text: `Sent ${copies} label${copies === 1 ? "" : "s"} to ${out.printer ?? "the printer"}.`,
      });
      await load(data.product.id, true);
    } catch (e) {
      setFlash({ kind: "error", text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-gray-600">
        Search for a part, then link every barcode that should scan as that part, such as the box label, the manufacturer’s UPC
        or a label on the part itself. A barcode can be linked to only one part. You can also print the part’s shelf label from here.
      </p>

      {!data ? (
        <div className="space-y-4">
          <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-4">
            <div className="text-sm font-medium">Scan a barcode to bring up its part</div>
            <ScanBox ref={topScanRef} onScan={(c) => void findByScan(c)} placeholder="Scan the box / part / shelf label…" hint="A barcode that is already linked opens its part. Or search the list below." />
          </div>
          {flash && <Notice kind={flash.kind}>{flash.text}</Notice>}
          <ProductPicker browse paged rich onPick={(p) => void pickPart(p.id)} />
        </div>
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4">
            <div className="flex items-center gap-3">
              {data.product.thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={data.product.thumb} alt="" className="h-16 w-16 rounded border border-gray-200 object-contain" />
              ) : (
                <div className="h-16 w-16 rounded border border-gray-200 bg-gray-50" />
              )}
              <div className="text-sm">
                <div className="font-semibold">{data.product.title}</div>
                <div className="text-gray-500">
                  {data.product.sku} · on hand {data.product.quantity_on_hand}
                </div>
                {data.product.custom_label && <div className="break-all text-gray-500">{data.product.custom_label}</div>}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link href={`/admin/products/${data.product.id}`} className={btn2Cls}>
                Go to product
              </Link>
              <button
                className={btn2Cls}
                onClick={() => {
                  setData(null);
                  setFlash(null);
                  setPendingCode(null);
                }}
              >
                Pick a different part
              </button>
            </div>
          </div>

          {flash && <Notice kind={flash.kind}>{flash.text}</Notice>}

          <section className="space-y-2">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-500">Bin / shelf location</h3>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Printed large on the shelf label (e.g. A-12-3)">
                <input
                  className={inputCls}
                  value={bin}
                  maxLength={40}
                  disabled={!canEdit}
                  onChange={(e) => setBin(e.target.value)}
                />
              </Field>
              {canEdit && (
                <button className={btn2Cls} onClick={saveBin}>
                  Save location
                </button>
              )}
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-500">
              Linked barcodes ({data.barcodes.length})
            </h3>
            {data.barcodes.length === 0 ? (
              <p className="text-sm text-gray-500">None yet.</p>
            ) : (
              <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
                {data.barcodes.map((b) => (
                  <li key={b.id} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                    <span className="min-w-0">
                      <span
                        className="select-all font-mono"
                        // select exactly the code on a double-click, whatever the browser would otherwise treat as the "word"
                        onDoubleClick={(e) => {
                          const sel = window.getSelection();
                          if (!sel) return;
                          const range = document.createRange();
                          range.selectNodeContents(e.currentTarget);
                          sel.removeAllRanges();
                          sel.addRange(range);
                        }}
                      >
                        {b.code}
                      </span>
                      <span className="ml-2 select-none">
                        <Badge tone={b.kind === "shelf" ? "blue" : "gray"}>{KIND_LABEL[b.kind] ?? b.kind}</Badge>
                      </span>
                    </span>
                    {canEdit && (
                      <button className="text-red-700 underline" onClick={() => unlink(b)}>
                        Unlink
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canEdit && (
              <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-sm font-medium">Link another barcode: scan it here</div>
                {pendingCode ? (
                  <LinkConfirm
                    code={pendingCode}
                    sku={data.product.sku}
                    kind={kind}
                    onKind={setKind}
                    onLink={() => link(pendingCode)}
                    onCancel={() => {
                      setPendingCode(null);
                      setTimeout(() => scanRef.current?.focus(), 0);
                    }}
                  />
                ) : (
                  <ScanBox ref={scanRef} onScan={setPendingCode} placeholder="Scan the box / part / UPC label…" />
                )}
              </div>
            )}
          </section>

          {canEdit && (
            <section className="space-y-3">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-500">Shelf label</h3>
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Label size">
                  <select className={inputCls} value={sizeId} onChange={(e) => setSizeId(e.target.value)}>
                    {SIZES.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Barcode type">
                  <select
                    className={inputCls}
                    value={sym}
                    onChange={(e) => {
                      setSym(e.target.value as Symbology);
                      setLabel(null);
                    }}
                  >
                    <option value="datamatrix">Data Matrix (2D, small)</option>
                    <option value="qrcode">QR code (2D)</option>
                    <option value="code128">Code 128 (1D lines)</option>
                  </select>
                </Field>
                <Field label="Copies">
                  <input
                    type="number"
                    min={1}
                    max={100}
                    className={`${inputCls} w-24`}
                    value={copies}
                    onChange={(e) => setCopies(Math.min(100, Math.max(1, parseInt(e.target.value || "1", 10) || 1)))}
                  />
                </Field>
                <Field label="Print on">
                  <select className={inputCls} value={paper} onChange={(e) => setPaper(e.target.value as Paper)}>
                    <option value="label">Label printer (one label per page)</option>
                    <option value="letter">Regular paper, 8.5 × 11 in (labels at actual size)</option>
                  </select>
                </Field>
                <Field label="Rotate label">
                  <select className={inputCls} value={rotate} onChange={(e) => setRotate(parseInt(e.target.value, 10) as Rotate)}>
                    <option value={0}>None</option>
                    <option value={90}>90° clockwise</option>
                    <option value={270}>90° counter-clockwise</option>
                  </select>
                </Field>
                <button className={btnCls} disabled={busy} onClick={makeLabel}>
                  {busy ? "Working…" : "Make / show shelf label"}
                </button>
              </div>

              {label && (
                <div className="space-y-3">
                  <div
                    className={`flex gap-2 overflow-hidden border-2 border-dashed border-gray-400 bg-white p-2 ${
                      sym === "code128" ? "flex-col" : "items-center"
                    }`}
                    style={{ width: `${size.wIn * 96}px`, height: `${size.hIn * 96}px` }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={label.png}
                      alt="barcode"
                      style={
                        sym === "code128"
                          ? { width: "100%", height: `${size.hIn * 96 * 0.34}px`, objectFit: "fill", flex: "none" }
                          : { height: `${size.hIn * 96 * M.img}px`, width: `${size.hIn * 96 * M.img}px`, imageRendering: "pixelated", flex: "none" }
                      }
                    />
                    <div className="min-w-0 text-black">
                      <div className="font-extrabold leading-none" style={{ fontSize: `${size.hIn * 96 * M.bin}px` }}>
                        {label.spec.bin ?? ""}
                      </div>
                      <div className="mt-1 leading-tight" style={{ fontSize: `${size.hIn * 96 * M.title}px` }}>
                        {label.spec.title}
                      </div>
                      <div style={{ fontSize: `${size.hIn * 96 * M.small}px` }}>
                        {label.spec.sku} · {label.spec.code}
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-gray-500">
                    Rough preview. The printed label uses the exact label size
                    {sym === "code128" ? " with the barcode across the top" : ""}.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button className={btnCls} disabled={busy} onClick={printZebra}>
                      {busy ? "Working…" : "Print to Zebra"}
                    </button>
                    <button className={btn2Cls} onClick={printLabel}>
                      Print label (browser)
                    </button>
                    <button className={btn2Cls} disabled={busy} onClick={zpl}>
                      Download ZPL file
                    </button>
                  </div>
                </div>
              )}
              {!label && (
                <div className="flex flex-wrap items-center gap-4">
                  <button className={btnCls} disabled={busy} onClick={printZebra}>
                    {busy ? "Working…" : "Print to Zebra"}
                  </button>
                  <button className="text-sm underline" disabled={busy} onClick={zpl}>
                    Skip the preview and download the ZPL file
                  </button>
                </div>
              )}
              <p className="text-xs text-gray-500">
                “Print to Zebra” sends the label straight to the Zebra plugged into this PC (the print helper, print_helper.py, must be running).
                “Print label” opens a page sized to the label: choose your Zebra printer and make sure its paper size matches. With “Regular paper” it lays the labels out at their real size on an 8.5 × 11 in sheet instead (dashed lines show the edges), so you can test the design on any printer before the Zebra arrives; print it at 100% / actual size.
                A ZPL file prints straight to a Zebra printer, for example from PowerShell:{" "}
                <span className="font-mono">copy /b label-SKU.zpl \\localhost\ZebraShareName</span> (the printer must be shared
                under that name).
              </p>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
