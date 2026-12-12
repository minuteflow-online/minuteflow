"use client";

import { useState } from "react";
import { DEPARTMENT_OPTIONS, VA_POSITION_OPTIONS } from "@/types/database";

/*
 * Client Team page: Invite VA and Add VA, copied from staff Team Management
 * (admin/page.tsx) so the two look and work the same (Neil, 2026-12-12).
 * Differences, on purpose:
 * - Invite VA has no "extension instructions" box — the desktop app is the
 *   capture app now (Toni).
 * - Add VA has no Role or Pay Rate (clients have neither), and the login only
 *   works once the VA confirms their email.
 */

// Staff departments a client's VA might sit in ("Founder" is the agency's own).
const CLIENT_DEPARTMENTS = DEPARTMENT_OPTIONS.filter((d) => d !== "Founder");

const FIELD = "w-full rounded-lg border border-sand px-3 py-2 text-[13px] text-espresso outline-none focus:border-terracotta";
const MODAL_FIELD =
  "w-full rounded-lg border border-sand bg-cream/50 px-3 py-2.5 text-sm text-ink placeholder:text-stone focus:border-terracotta focus:outline-none focus:ring-1 focus:ring-terracotta";

type Result = { success?: boolean; message?: string; warning?: string; error?: string; inviteUrl?: string };

export function InviteVaModal({ onClose, onSent }: { onClose: () => void; onSent: () => void }) {
  const [email, setEmail] = useState("");
  const [employmentType, setEmploymentType] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const send = async () => {
    if (!email.trim() || sending) return;
    setSending(true);
    setResult(null);
    try {
      const res = await fetch("/api/organization-invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), employment_type: employmentType || undefined, message: message.trim() || undefined }),
      });
      const json = (await res.json().catch(() => ({}))) as Result & { inviteUrl?: string };
      if (!res.ok) {
        setResult({ error: json.error ?? "Couldn't send the invite." });
        return;
      }
      // The invite exists but its email didn't go: say so plainly and hand
      // over the link, rather than a green tick.
      if (json.warning) setResult({ success: true, warning: json.warning, inviteUrl: json.inviteUrl });
      else setResult({ success: true, message: json.message ?? `Invite sent to ${email.trim()}` });
      onSent();
    } catch {
      setResult({ error: "Couldn't send the invite." });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
      <div className="w-full max-w-sm rounded-xl border border-sand bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-serif text-lg font-bold text-espresso">Invite VA</h2>
          <button onClick={onClose} className="rounded-lg px-2 py-1 text-[13px] text-bark hover:text-espresso cursor-pointer">
            ✕
          </button>
        </div>

        {result?.success ? (
          <div className="text-center py-4">
            {result.warning ? (
              <div className="rounded-md bg-amber-soft px-3 py-2 text-left text-[13px] text-amber">
                <p className="font-semibold">{result.warning}</p>
                {result.inviteUrl && (
                  <input
                    readOnly
                    value={result.inviteUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    className="mt-2 w-full rounded-lg border border-sand bg-white px-2 py-1.5 text-xs text-espresso outline-none"
                  />
                )}
              </div>
            ) : (
              <>
                <div className="text-4xl mb-3">✅</div>
                <p className="text-sm font-semibold text-sage">{result.message}</p>
              </>
            )}
            <p className="mt-2 text-[12px] text-bark">The invite link expires in 72 hours.</p>
            <button
              onClick={() => {
                setResult(null);
                setEmail("");
                setMessage("");
                setEmploymentType("");
              }}
              className="mt-4 w-full rounded-lg bg-parchment border border-sand px-4 py-2 text-[13px] font-semibold text-walnut hover:bg-sand cursor-pointer"
            >
              Invite Another
            </button>
          </div>
        ) : (
          <>
            <p className="mb-4 text-[13px] text-bark">
              Enter the VA&apos;s email address. They&apos;ll receive a link to create their account. The link expires in 72 hours.
              Someone already on MinuteFlow gets the invite on their dashboard instead.
            </p>

            {result?.error && <div className="mb-3 rounded-md bg-terracotta-soft px-3 py-2 text-sm text-terracotta">{result.error}</div>}

            <div className="space-y-3 mb-4">
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void send()}
                placeholder="va@example.com"
                className={MODAL_FIELD}
                autoFocus
              />

              <div>
                <label className="mb-1 block text-[12px] font-semibold text-walnut">Employment Type</label>
                <select value={employmentType} onChange={(e) => setEmploymentType(e.target.value)} className={`${MODAL_FIELD} cursor-pointer`}>
                  <option value="">— Select type —</option>
                  <option value="full_time">Full Time</option>
                  <option value="part_time">Part Time</option>
                  <option value="hourly">Hourly</option>
                  <option value="per_task">Per Task</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-[12px] font-semibold text-walnut">
                  Personal Message <span className="font-normal text-stone">(optional)</span>
                </label>
                <textarea
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="Add a short note to include in the invite email…"
                  rows={3}
                  maxLength={1000}
                  className={`${MODAL_FIELD} resize-none`}
                />
              </div>
            </div>

            <div className="flex gap-3">
              <button
                onClick={onClose}
                className="flex-1 rounded-lg border border-sand bg-parchment px-4 py-2 text-[13px] font-semibold text-walnut hover:bg-sand cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => void send()}
                disabled={sending || !email.trim()}
                className="flex-1 rounded-lg bg-terracotta px-4 py-2 text-[13px] font-semibold text-white hover:bg-terracotta/90 disabled:opacity-50 cursor-pointer transition-colors"
              >
                {sending ? "Sending…" : "Send Invite"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function AddVaForm({ onAdded }: { onAdded: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [username, setUsername] = useState("");
  const [fullName, setFullName] = useState("");
  const [department, setDepartment] = useState("");
  const [departmentIsCustom, setDepartmentIsCustom] = useState(false);
  const [position, setPosition] = useState("");
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setLoading(true);
    setSuccess(null);
    setError(null);
    try {
      const res = await fetch("/api/client-admin/team/add-va", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, username, full_name: fullName, department, position }),
      });
      const json = (await res.json().catch(() => ({}))) as Result;
      if (!res.ok) {
        setError(json.error ?? "Couldn't add that VA.");
        return;
      }
      if (json.warning) setError(json.warning);
      else setSuccess(json.message ?? "VA added.");
      setEmail("");
      setPassword("");
      setUsername("");
      setFullName("");
      setDepartment("");
      setDepartmentIsCustom(false);
      setPosition("");
      onAdded();
    } catch {
      setError("Couldn't add that VA.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-xl border border-sand bg-white p-5">
      <h3 className="mb-1 text-sm font-bold text-espresso">Add New Team Member</h3>
      <p className="mb-4 text-[11px] text-stone">
        Their login switches on once they confirm their email — we send them a link, and they choose their own password when they click it.
      </p>

      {success && <div className="mb-4 rounded-lg bg-sage-soft border border-sage px-4 py-2.5 text-xs text-sage font-medium">{success}</div>}
      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-2.5 text-xs text-red-600">{error}</div>}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Email *</label>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={FIELD} placeholder="va@example.com" />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Password *</label>
          <input type="text" value={password} onChange={(e) => setPassword(e.target.value)} className={FIELD} placeholder="Min 6 characters" />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Username *</label>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} className={FIELD} placeholder="username" />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Full Name *</label>
          <input type="text" value={fullName} onChange={(e) => setFullName(e.target.value)} className={FIELD} placeholder="First Last" />
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Department</label>
          {departmentIsCustom ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full rounded-lg border border-terracotta px-3 py-2 text-[13px] text-espresso outline-none"
                placeholder="New department name"
                autoFocus
              />
              <button
                type="button"
                onClick={() => {
                  setDepartmentIsCustom(false);
                  setDepartment("");
                }}
                className="text-bark hover:text-terracotta text-sm px-1"
              >
                &times;
              </button>
            </div>
          ) : (
            <select
              value={department}
              onChange={(e) => {
                if (e.target.value === "__new__") {
                  setDepartmentIsCustom(true);
                  setDepartment("");
                } else setDepartment(e.target.value);
              }}
              className={FIELD}
            >
              <option value="">Optional — none</option>
              {CLIENT_DEPARTMENTS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
              <option value="__new__">+ Add new department...</option>
            </select>
          )}
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-walnut mb-1">Position</label>
          <select value={position} onChange={(e) => setPosition(e.target.value)} className={FIELD}>
            <option value="">Select position...</option>
            {VA_POSITION_OPTIONS.filter((p) => p !== "Admin").map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mt-4 flex justify-end">
        <button
          onClick={() => void create()}
          disabled={loading || !email.trim() || !password || !username.trim() || !fullName.trim()}
          className="rounded-lg bg-terracotta px-5 py-2 text-[13px] font-semibold text-white transition-all hover:bg-terracotta/90 disabled:opacity-50"
        >
          {loading ? "Creating..." : "Create User"}
        </button>
      </div>
    </div>
  );
}
