"use client";

import { useEffect, useState } from "react";
import { REQUEST_TYPE_LABEL, REQUEST_STATUS_BADGE, whenLine } from "@/components/ClientVaRequestsPanel";
import { FEEDBACK_CATEGORY_LABEL, FEEDBACK_STATUS_BADGE } from "@/components/ClientVaFeedbackPanel";

// A VA's requests / feedback to the client teams they work for — a send form
// plus what they've sent and the client's answer. Shown at the top of the VA
// Portal's Requests and Feedback tabs; renders nothing for VAs on no client
// team (/api/my-client-requests returns no orgs), so the agency-only portal is
// unchanged. Requests to the agency still go through the form below it.

type Org = { id: string; name: string };
type SentRequest = {
  id: number;
  org_name: string;
  type: string;
  subject: string;
  message: string;
  start_date: string | null;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
  status: string;
  client_notes: string | null;
  created_at: string;
};
type SentFeedback = {
  id: number;
  org_name: string;
  category: string;
  subject: string;
  message: string;
  status: string;
  client_notes: string | null;
  created_at: string;
};

// Pay questions stay with the agency, so they're not offered here.
const CHOICES: { key: string; label: string; type: "time_off" | "schedule_change" | "general"; partial?: boolean }[] = [
  { key: "time_off", label: "Time Off", type: "time_off" },
  { key: "short_day", label: "Short Day", type: "time_off", partial: true },
  { key: "change_shift", label: "Change Shift", type: "schedule_change" },
  { key: "general", label: "General Request", type: "general" },
];

const BADGE = "text-[10px] font-semibold px-2 py-[2px] rounded-full border";
const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";
const LABEL = "block text-[11px] font-semibold text-walnut mb-1 tracking-wide";

export default function MyClientRequests({ kind }: { kind: "requests" | "feedback" }) {
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [requests, setRequests] = useState<SentRequest[]>([]);
  const [feedback, setFeedback] = useState<SentFeedback[]>([]);
  const [reloadKey, setReloadKey] = useState(0);

  const [showForm, setShowForm] = useState(false);
  const [orgId, setOrgId] = useState("");
  const [choice, setChoice] = useState("time_off");
  const [category, setCategory] = useState("general");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [startTime, setStartTime] = useState("13:00");
  const [endTime, setEndTime] = useState("17:00");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/my-client-requests", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { orgs: [], requests: [], feedback: [] }))
      .then((d: { orgs?: Org[]; requests?: SentRequest[]; feedback?: SentFeedback[] }) => {
        if (cancelled) return;
        setOrgs(d.orgs ?? []);
        setRequests(d.requests ?? []);
        setFeedback(d.feedback ?? []);
        setOrgId((cur) => cur || d.orgs?.[0]?.id || "");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  if (orgs.length === 0) return null;

  const picked = CHOICES.find((c) => c.key === choice) ?? CHOICES[0];
  const needsDates = kind === "requests" && picked.type !== "general";

  const reset = () => {
    setSubject("");
    setMessage("");
    setStartDate("");
    setEndDate("");
  };

  const send = async () => {
    setSaving(true);
    setMsg(null);
    const body =
      kind === "requests"
        ? {
            kind: "request",
            organizationId: orgId,
            type: picked.type,
            subject,
            message,
            start_date: needsDates ? startDate || undefined : undefined,
            end_date: needsDates && !picked.partial ? endDate || undefined : undefined,
            start_time: picked.partial || picked.type === "schedule_change" ? startTime : undefined,
            end_time: picked.partial || picked.type === "schedule_change" ? endTime : undefined,
          }
        : { kind: "feedback", organizationId: orgId, category, subject, message };
    const res = await fetch("/api/my-client-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) {
      setMsg({ ok: false, text: d.error || "Could not send." });
      return;
    }
    reset();
    setShowForm(false);
    setMsg({ ok: true, text: "Sent to your client." });
    setTimeout(() => setMsg(null), 3000);
    setReloadKey((k) => k + 1);
  };

  const sent = kind === "requests" ? requests : feedback;
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? "your client";

  return (
    <div className="mb-8 rounded-xl border border-sand bg-white p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-xs font-bold text-espresso uppercase tracking-wide">
            {kind === "requests" ? "Requests to your clients" : "Feedback to your clients"}
          </h3>
          <p className="mt-0.5 text-[11px] text-stone">
            {kind === "requests"
              ? "For a client you work for directly. Pay questions and agency matters go in the form below."
              : "Goes to the client, not the agency. Feedback for the agency goes in the form below."}
          </p>
        </div>
        {!showForm && (
          <button
            onClick={() => setShowForm(true)}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-terracotta text-white text-[11px] font-semibold hover:bg-terracotta/90 transition-colors"
          >
            {kind === "requests" ? "+ Request to client" : "+ Feedback to client"}
          </button>
        )}
      </div>
      {msg && <p className={`text-xs font-medium ${msg.ok ? "text-sage" : "text-terracotta"}`}>{msg.text}</p>}

      {showForm && (
        <div className="rounded-lg border border-sand bg-cream/40 p-4 space-y-3">
          <div>
            <label className={LABEL}>Send to</label>
            <select value={orgId} onChange={(e) => setOrgId(e.target.value)} className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white">
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </div>

          {kind === "requests" ? (
            <div>
              <label className={LABEL}>Request Type</label>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {CHOICES.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => setChoice(c.key)}
                    className={`py-1.5 px-2 rounded-lg text-[11px] font-medium border transition-all cursor-pointer ${
                      choice === c.key ? "bg-terracotta text-white border-terracotta" : "bg-white text-walnut border-sand hover:border-terracotta"
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div>
              <label className={LABEL}>Category</label>
              <select value={category} onChange={(e) => setCategory(e.target.value)} className="rounded-lg border border-sand px-2 py-1 text-[11px] text-espresso outline-none bg-white">
                {Object.entries(FEEDBACK_CATEGORY_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </select>
            </div>
          )}

          {needsDates && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={LABEL}>{picked.partial ? "Date" : "From"}</label>
                <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className={INPUT} />
              </div>
              {!picked.partial && (
                <div>
                  <label className={LABEL}>To</label>
                  <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={INPUT} />
                </div>
              )}
              {(picked.partial || picked.type === "schedule_change") && (
                <>
                  <div>
                    <label className={LABEL}>{picked.partial ? "Off from" : "New shift start"}</label>
                    <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} className={INPUT} />
                  </div>
                  <div>
                    <label className={LABEL}>{picked.partial ? "Off until" : "New shift end"}</label>
                    <input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} className={INPUT} />
                  </div>
                </>
              )}
            </div>
          )}

          <div>
            <label className={LABEL}>Subject</label>
            <input value={subject} onChange={(e) => setSubject(e.target.value)} className={INPUT} />
          </div>
          <div>
            <label className={LABEL}>Message</label>
            <textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} className={INPUT} />
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={send}
              disabled={saving || !subject.trim() || !message.trim() || !orgId}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {saving ? "Sending…" : `Send to ${orgName}`}
            </button>
            <button
              onClick={() => { reset(); setShowForm(false); }}
              className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {sent.length > 0 && (
        <div className="space-y-2">
          {kind === "requests"
            ? requests.map((r) => (
                <div key={r.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{r.subject}</span>
                    <span className={`${BADGE} shrink-0 ${REQUEST_STATUS_BADGE[r.status]?.cls ?? ""}`}>{REQUEST_STATUS_BADGE[r.status]?.label ?? r.status}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-stone/80">
                    <span className={`${BADGE} bg-clay-rose-soft text-clay-rose border-clay-rose/20`}>{r.org_name}</span>
                    <span className={`${BADGE} bg-stone/10 text-stone border-stone/20`}>{REQUEST_TYPE_LABEL[r.type] ?? r.type}</span>
                    {whenLine(r) && <span>{whenLine(r)}</span>}
                  </div>
                  {r.client_notes && (
                    <div className="rounded-lg bg-parchment px-3 py-2">
                      <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Reply from {r.org_name}</p>
                      <p className="mt-0.5 text-[12px] text-espresso whitespace-pre-wrap">{r.client_notes}</p>
                    </div>
                  )}
                </div>
              ))
            : feedback.map((f) => (
                <div key={f.id} className="flex flex-col gap-1.5 py-2.5 px-3 rounded-lg border border-sand bg-white">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] font-semibold text-espresso leading-tight">{f.subject}</span>
                    <span className={`${BADGE} shrink-0 ${FEEDBACK_STATUS_BADGE[f.status]?.cls ?? ""}`}>{FEEDBACK_STATUS_BADGE[f.status]?.label ?? f.status}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-stone/80">
                    <span className={`${BADGE} bg-clay-rose-soft text-clay-rose border-clay-rose/20`}>{f.org_name}</span>
                    <span className={`${BADGE} bg-stone/10 text-stone border-stone/20`}>{FEEDBACK_CATEGORY_LABEL[f.category] ?? f.category}</span>
                  </div>
                  {f.client_notes && (
                    <div className="rounded-lg bg-parchment px-3 py-2">
                      <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Reply from {f.org_name}</p>
                      <p className="mt-0.5 text-[12px] text-espresso whitespace-pre-wrap">{f.client_notes}</p>
                    </div>
                  )}
                </div>
              ))}
        </div>
      )}
    </div>
  );
}
