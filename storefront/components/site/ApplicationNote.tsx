"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { yearRanges } from "../../lib/site";

const API = process.env.NEXT_PUBLIC_API_URL ?? "";

type Data = { show: boolean; searched: boolean; notes: { vehicle: string; note: string; years: number[] }[] };

// The read-only "Application Note" under a product's description. The vehicle comes from the address
// (?model_id=&year=), which only the fitment tool's results put there. Needs a Suspense boundary around it.
export default function ApplicationNote({ slug }: { slug: string }) {
  const search = useSearchParams();
  const modelId = search.get("model_id") ?? "";
  const year = search.get("year") ?? "";
  const [data, setData] = useState<Data | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    const q = new URLSearchParams();
    if (/^\d+$/.test(modelId)) q.set("model_id", modelId);
    if (/^\d{4}$/.test(year)) q.set("year", year);
    fetch(`${API}/store/fitment/product/${encodeURIComponent(slug)}/application-note?${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch(() => {}); // the note could not be loaded: show nothing rather than "No Application Notes"
    return () => {
      cancelled = true;
    };
  }, [slug, modelId, year]);

  if (!data?.show) return null;

  return (
    <section className="mt-3 w-full rounded border border-gray-300 bg-gray-50 p-3 text-sm text-gray-900">
      <h2 className="font-semibold">Application Note:</h2>
      {!data.searched ? (
        <p className="mt-1">
          <Link href="/" className="underline">Search for your specific model</Link> to see if there&apos;s an application note.
        </p>
      ) : data.notes.length === 0 ? (
        <p className="mt-1">No Application Notes</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {data.notes.map((n) => (
            <li key={`${n.vehicle}|${n.note}`}>
              <span className="font-semibold">{n.note}</span>
              <span className="text-gray-600"> – {n.vehicle} ({yearRanges(n.years)})</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
