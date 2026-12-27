"use client";

import { useEffect, useState } from "react";
import { api } from "../../lib/adminApi";
import { yearRanges } from "../../lib/site";

type Note = { vehicle: string; note: string; years: number[] };

// The read-only "Application Note" strip at the bottom of the description box. Filled by the Fitment research paste.
export default function ApplicationNoteBox({ productId }: { productId?: number }) {
  const [notes, setNotes] = useState<Note[] | null>(productId ? null : []);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!productId) return;
    api<{ notes: Note[] }>(`/products/${productId}/application-notes`)
      .then((r) => setNotes(r.notes))
      .catch(() => setFailed(true));
  }, [productId]);

  return (
    <div className="w-full rounded-b border border-t-0 border-gray-300 bg-gray-50 px-3 py-2 font-normal text-gray-900">
      <span className="font-semibold">Application Note:</span>{" "}
      {failed ? (
        "could not be loaded"
      ) : notes === null ? (
        "Loading…"
      ) : notes.length === 0 ? (
        "No Application Notes"
      ) : (
        <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto">
          {notes.map((n) => (
            <li key={`${n.vehicle}|${n.note}`}>
              <span className="font-semibold">{n.note}</span>
              <span className="text-gray-600"> – {n.vehicle} ({yearRanges(n.years)})</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
