"use client";

import { useRef, useState } from "react";

/* A piece of text (an EI SKU, a custom label) shown as a coloured chip. Right-click it to copy the text; a small "Copied" shows
   for a moment. Left-click does nothing special, so the text can still be selected by hand, and it never opens or closes the
   row it sits in. */

const TONES = {
  blue: "bg-blue-50 text-blue-800 ring-blue-200",
  violet: "bg-violet-50 text-violet-800 ring-violet-200",
} as const;

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      // older browsers, or a page that is not https
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export default function CopyChip({ text, tone = "blue", className = "" }: { text: string; tone?: keyof typeof TONES; className?: string }) {
  const [state, setState] = useState<"" | "ok" | "fail">("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  return (
    <span className="relative inline-block align-baseline">
      <span
        title="Right-click to copy"
        className={`cursor-copy select-text break-all rounded px-1.5 py-0.5 font-mono text-xs font-medium ring-1 ring-inset ${TONES[tone]} ${className}`}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const ok = await copy(text);
          setState(ok ? "ok" : "fail");
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setState(""), 1200);
        }}
      >
        {text}
      </span>
      {state && (
        <span className={`pointer-events-none absolute -top-5 left-0 z-10 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-white shadow ${state === "ok" ? "bg-gray-800" : "bg-red-600"}`}>
          {state === "ok" ? "Copied" : "Could not copy"}
        </span>
      )}
    </span>
  );
}
