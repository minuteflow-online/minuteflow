"use client";

import { useState } from "react";

/** Admin-only: copies the external read-only Objectives & Operations link. */
export default function ShareWorkLinkButton() {
  const [state, setState] = useState<"idle" | "loading" | "copied" | "error">("idle");
  const [url, setUrl] = useState<string | null>(null);

  const copy = async () => {
    setState("loading");
    try {
      let link = url;
      if (!link) {
        const res = await fetch("/api/projects/share-link", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        link = ((await res.json()) as { url: string }).url;
        setUrl(link);
      }
      await navigator.clipboard.writeText(link);
      setState("copied");
      setTimeout(() => setState("idle"), 2000);
    } catch {
      setState("error");
    }
  };

  return (
    <span className="flex items-center gap-2">
      {url && (
        <a href={url} target="_blank" rel="noopener noreferrer" className="text-[11px] font-semibold text-slate-blue hover:underline">
          Open
        </a>
      )}
      <button
        type="button"
        onClick={() => void copy()}
        disabled={state === "loading"}
        className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors disabled:opacity-50"
      >
        {state === "copied" ? "Link copied!" : state === "error" ? "Couldn't get link" : "Copy external link"}
      </button>
    </span>
  );
}
