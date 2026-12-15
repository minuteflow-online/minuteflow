"use client";

import { useEffect, useState } from "react";

type TeamVa = {
  id: string;
  fullName: string;
  status: "invited" | "active";
  isActive: boolean;
  addedByYou: boolean;
  email: string | null;
};

/**
 * Client Admin → Team → Reset VA Password. Emails the VA a link to choose a new
 * password; the client never sets or sees one. Only VAs this client added are
 * listed (the API enforces the same rule).
 */
export default function ClientResetVaPasswordPanel() {
  const [vas, setVas] = useState<TeamVa[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [vaId, setVaId] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/client-admin/team", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("load failed"))))
      .then((d: { vas: TeamVa[] }) => {
        if (cancelled) return;
        const active = d.vas.filter((v) => v.status === "active" && v.isActive);
        setVas(active);
        setVaId(active.find((v) => v.addedByYou)?.id ?? "");
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const send = async () => {
    setError("");
    setSuccess("");
    setSending(true);
    try {
      const res = await fetch("/api/client-admin/team/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vaId }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (res.ok) setSuccess(json.message ?? "Reset email sent.");
      else setError(json.error ?? "Couldn't send the reset email. Try again.");
    } catch {
      setError("Couldn't send the reset email. Try again.");
    } finally {
      setSending(false);
    }
  };

  if (loadError) return <p className="text-sm text-terracotta">Couldn&apos;t load your VAs. Refresh to try again.</p>;
  if (!vas) return <p className="text-sm text-stone">Loading…</p>;

  const mine = vas.filter((v) => v.addedByYou);
  const hasOthers = vas.length > mine.length;

  return (
    <div className="max-w-sm rounded-xl border border-sand bg-white p-6 shadow-sm">
      {success && (
        <div role="status" className="mb-4 rounded-lg border border-sage bg-sage-soft px-4 py-2.5 text-xs font-medium text-sage">{success}</div>
      )}
      {error && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-600">{error}</div>
      )}

      {mine.length === 0 ? (
        <p className="text-[13px] text-espresso">
          There&apos;s no one to reset yet. VAs you add or invite who are new to MinuteFlow will show up here.
        </p>
      ) : (
        <>
          <div className="mb-4">
            <label htmlFor="reset-va" className="mb-1.5 block text-[11px] font-semibold tracking-wide text-walnut">
              Select VA
            </label>
            <select
              id="reset-va"
              value={vaId}
              onChange={(e) => {
                setVaId(e.target.value);
                setError("");
                setSuccess("");
              }}
              className="w-full rounded-lg border border-sand bg-white px-3.5 py-2.5 text-[13px] text-espresso outline-none transition-all focus:border-terracotta focus:shadow-[0_0_0_3px_rgba(194,105,79,0.08)]"
            >
              {mine.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.fullName}
                  {v.email ? ` (${v.email})` : ""}
                </option>
              ))}
            </select>
          </div>
          <p className="mb-4 text-[12px] text-bark">
            We&apos;ll email them a link to choose a new password. Their current one keeps working until they do.
          </p>
          <button
            type="button"
            onClick={() => void send()}
            disabled={sending || !vaId}
            className="cursor-pointer rounded-lg bg-terracotta px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-terracotta/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {sending ? "Sending…" : "Send reset email"}
          </button>
        </>
      )}

      {hasOthers && (
        <p className="mt-4 border-t border-sand pt-4 text-[11px] text-stone">
          VAs who already had a MinuteFlow account aren&apos;t listed. They can use &ldquo;Forgot password?&rdquo; on the sign-in page.
        </p>
      )}
    </div>
  );
}
