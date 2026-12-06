"use client";

import { useEffect, useState } from "react";
import { api, errMsg } from "../../lib/adminApi";
import { btn2Cls, inputCls } from "./ui";

/* Pieces per sale for ONE eBay listing: how many units of the product one sale of this listing uses (a 3-pack of a one-part
   product = 3). It applies to every order of the listing, drop shipped or not: the listing shows units available / this number,
   and each order sets aside (and later picks) quantity x this number. A Save button lights up in its own reserved slot as soon as the number is changed (nothing shifts). */
export default function PiecesBox({
  listingId,
  value,
  onSaved,
  onError,
  disabled = false,
}: {
  listingId: number;
  value: number;
  onSaved: (pieces: number, queued: number) => void;
  onError?: (message: string) => void;
  disabled?: boolean;
}) {
  const [text, setText] = useState(String(value));
  const [saving, setSaving] = useState(false);
  useEffect(() => setText(String(value)), [value]);

  const n = Math.floor(Number(text));
  const valid = text.trim() !== "" && Number.isFinite(n) && n >= 1 && n <= 999;
  const changed = valid && n !== value;

  async function save() {
    if (!valid) {
      onError?.("Pieces per sale must be a whole number from 1 to 999.");
      return;
    }
    if (!changed) return;
    setSaving(true);
    try {
      const r = await api<{ pieces: number; queued?: number }>(`/availability/listings/${listingId}/pieces`, { method: "POST", body: { pieces: n } });
      onSaved(r.pieces, r.queued ?? 0);
    } catch (e) {
      onError?.(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <span className="inline-flex h-[38px] items-center gap-1">
      <input
        type="number"
        min={1}
        max={999}
        step={1}
        value={text}
        disabled={disabled}
        readOnly={saving}
        aria-label="Pieces per sale"
        className={`${inputCls} !h-[38px] !w-16 shrink-0 ${text.trim() !== "" && !valid ? "border-red-500" : ""}`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); void save(); }
          if (e.key === "Escape") setText(String(value));
        }}
      />
      {/* The Save slot is always there (hidden until the number changes), so showing it never moves the input or makes the row taller. */}
      <button
        type="button"
        tabIndex={changed || saving ? 0 : -1}
        aria-hidden={!(changed || saving)}
        className={`${btn2Cls} !h-[38px] !w-[4.5rem] shrink-0 !px-1 !py-0 !text-xs ${changed || saving ? "" : "invisible"}`}
        disabled={saving || !valid}
        onClick={() => void save()}
      >
        {saving ? "Saving…" : "Save"}
      </button>
    </span>
  );
}
