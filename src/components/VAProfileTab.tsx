"use client";

import { useState, useEffect, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Profile, PaymentAccountDetails } from "@/types/database";
import AvatarUpload from "@/components/AvatarUpload";
import CollapsibleCard from "@/components/CollapsibleCard";
import ScheduleCard from "@/components/ScheduleCard";
import BudgetWidget from "@/components/BudgetWidget";
import VaAccountAssignments from "@/components/VaAccountAssignments";
import AccountBudgetAllocation from "@/components/AccountBudgetAllocation";
import { vaBudgetType } from "@/lib/budget";
import { loadPaymentAccounts, savePaymentAccounts } from "@/lib/paymentAccounts";
import { loadPrivateInfo, savePrivateInfo } from "@/lib/profilePrivateInfo";
import { loadPayRate } from "@/lib/profilePayRate";
import { formatPayMoney } from "@/lib/payroll";
import { displayRole, formatTenure } from "@/lib/utils";
import { useToast } from "@/contexts/ToastProvider";

// ── Types ──────────────────────────────────────────────────────────────────

type ExtendedProfile = {
  id: string;
  phone: string | null;
  address: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  birthday: string | null;
  date_started: string | null;
};

type ProfileMilestone = {
  id: string;
  user_id: string;
  title: string;
  milestone_date: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
};

type ProfileNote = {
  id: string;
  user_id: string;
  author_id: string;
  author_name: string;
  content: string;
  visibility: "va_only" | "admin_only" | "everyone";
  created_at: string;
};

type ProfileLink = {
  id: string;
  user_id: string;
  label: string;
  url: string;
  sort_order: number;
  created_at: string;
};

type ProfileFile = {
  id: string;
  user_id: string;
  file_type: "resume" | "general";
  filename: string;
  drive_file_id: string;
  created_at: string;
};

// ── Helpers ────────────────────────────────────────────────────────────────

function formatDate(isoDate: string | null): string {
  if (!isoDate) return "—";
  const d = new Date(isoDate + "T12:00:00");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// ── Main Component ─────────────────────────────────────────────────────────

export default function VAProfileTab({
  profile,
  onSaved,
}: {
  profile: Profile;
  onSaved: (p: Profile) => void;
}) {
  const supabase = createClient();
  const userId = profile.id;

  const [extProfile, setExtProfile] = useState<ExtendedProfile | null>(null);
  const [milestones, setMilestones] = useState<ProfileMilestone[]>([]);
  const [notes, setNotes] = useState<ProfileNote[]>([]);
  const [links, setLinks] = useState<ProfileLink[]>([]);
  const [files, setFiles] = useState<ProfileFile[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const [profileRes, milestonesRes, notesRes, linksRes, filesRes] = await Promise.all([
      supabase
        .from("profiles")
        .select("id,date_started")
        .eq("id", userId)
        .single(),
      supabase.from("profile_milestones").select("*").eq("user_id", userId).order("milestone_date", { ascending: false }),
      supabase.from("profile_notes").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
      supabase.from("profile_links").select("*").eq("user_id", userId).order("sort_order"),
      supabase.from("profile_files").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    ]);

    // Contact details come from the private profile_private_info table.
    const privateInfo = await loadPrivateInfo(supabase, userId);
    setExtProfile(profileRes.data ? ({ ...(profileRes.data as ExtendedProfile), ...privateInfo } as ExtendedProfile) : null);
    setMilestones((milestonesRes.data || []) as ProfileMilestone[]);
    setNotes((notesRes.data || []) as ProfileNote[]);
    setLinks((linksRes.data || []) as ProfileLink[]);
    setFiles((filesRes.data || []) as ProfileFile[]);
    setLoading(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  useEffect(() => { load(); }, [load]);

  // ScheduleCard writes work_days straight to profiles; this pulls the row
  // back so the card's summary and the rest of the page agree with it.
  const reloadProfile = useCallback(async () => {
    const { data } = await supabase.from("profiles").select("*").eq("id", userId).single();
    if (data) onSaved(data as Profile);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  if (loading) {
    return <div className="px-6 py-8 text-[13px] text-stone">Loading profile…</div>;
  }

  return (
    <div className="max-w-2xl space-y-5">
      <BasicInfoSection profile={profile} onSaved={onSaved} dateStarted={extProfile?.date_started ?? null} onRefresh={load} />
      <ScheduleCard profile={profile} userId={userId} onSaved={reloadProfile} />
      <CollapsibleCard title="My Accounts">
        <VaAccountAssignments vaId={userId} />
      </CollapsibleCard>
      <BudgetAndRateSection profile={profile} />
      <ExtendedInfoSection extProfile={extProfile} userId={userId} onRefresh={load} />
      <PaymentInfoSection profile={profile} />
      <LinksSection links={links} userId={userId} onRefresh={load} />
      <FilesSection files={files} userId={userId} onRefresh={load} />
      <MilestonesSection milestones={milestones} userId={userId} onRefresh={load} />
      <VANotesSection
        notes={notes}
        userId={userId}
        currentUser={{ id: userId, name: profile.full_name }}
        onRefresh={load}
      />
    </div>
  );
}

// ── Budget and Rate Section ───────────────────────────────────────

// Deliberately NOT folded into BudgetWidget. That widget is also what an admin
// sees through Log In As, and a pay rate is not theirs to read there — the rate
// line lives here, in the portal, where the only possible viewer is the person
// it belongs to. Everywhere else the usual financial-access rules still hold.

function BudgetAndRateSection({ profile }: { profile: Profile }) {
  const isOutputBased = vaBudgetType(profile) === "output_based";

  const money = (v: number) => formatPayMoney(v, profile.pay_currency);

  // Own pay amount, from the private pay table (undefined while loading).
  const [payRate, setPayRate] = useState<number | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    loadPayRate(createClient(), profile.id).then((v) => {
      if (!cancelled) setPayRate(v);
    });
    return () => {
      cancelled = true;
    };
  }, [profile.id]);

  // Output Based work is priced per project, not per hour, so say that rather
  // than dividing a per-task price into an hourly figure that means nothing.
  const rateLabel = isOutputBased ? "Your Rate" : "Your Hourly Rate";
  const rateValue = (() => {
    if (payRate === undefined) return "…";
    if (isOutputBased) {
      return payRate
        ? `${money(payRate)} — fixed rate per project`
        : "Fixed rate per project — set on each task you take.";
    }
    if (!payRate) return "No rate set — ask your admin.";
    if (profile.pay_rate_type === "daily") return `${money(payRate)} / day`;
    if (profile.pay_rate_type === "monthly") return `${money(payRate)} / month`;
    return `${money(payRate)} / hour`;
  })();

  return (
    <CollapsibleCard title="Budget and Rate">
      <div className="space-y-3">
        <div>
          <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">{rateLabel}</p>
          <p className="text-[13px] text-espresso mt-0.5">{rateValue}</p>
          <p className="text-[10px] text-stone mt-0.5">Only you can see this here.</p>
        </div>

        <div className="border-t border-parchment pt-3">
          <BudgetWidget currentUserId={profile.id} bare alwaysAllowRequest />
        </div>

        <AccountBudgetAllocation
          vaId={profile.id}
          weeklyLimit={profile.weekly_budget_limit ?? null}
          monthlyLimit={profile.monthly_budget_limit ?? null}
        />
      </div>
    </CollapsibleCard>
  );
}

// ── Basic Info Section ─────────────────────────────────────────────────────

function BasicInfoSection({
  profile,
  onSaved,
  dateStarted,
  onRefresh,
}: {
  profile: Profile;
  onSaved: (p: Profile) => void;
  /** profiles.date_started — not on the Profile type, so it arrives separately. */
  dateStarted: string | null;
  onRefresh: () => void;
}) {
  const supabase = createClient();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [form, setForm] = useState({
    full_name: profile.full_name || "",
    username: profile.username || "",
  });
  const [startDate, setStartDate] = useState(dateStarted || "");

  useEffect(() => {
    setForm({
      full_name: profile.full_name || "",
      username: profile.username || "",
    });
  }, [profile]);

  useEffect(() => {
    setStartDate(dateStarted || "");
  }, [dateStarted]);

  const handleSave = async () => {
    setSaving(true);
    setSaveMsg(null);
    const { data, error } = await supabase
      .from("profiles")
      .update({
        full_name: form.full_name.trim(),
        username: form.username.trim(),
        date_started: startDate || null,
      })
      .eq("id", profile.id)
      .select()
      .single();
    setSaving(false);
    if (error) {
      setSaveMsg({ type: "err", text: error.message });
      return;
    }
    if (data) {
      onSaved(data as Profile);
      setSaveMsg({ type: "ok", text: "Saved!" });
      setTimeout(() => setSaveMsg(null), 3000);
    }
    // date_started rides on the same row but reaches this page through the
    // separate extProfile fetch, so that has to be re-read.
    onRefresh();
    setEditing(false);
  };

  // Full Name and Username are self-editable here. Department, Role and
  // Assignment are set in Team Management (admin-only) and shown read-only —
  // department grants access (IT reviews bug reports, Accounting reaches
  // financials), so a VA can't change their own any more than their role.
  const fields: { label: string; key: keyof typeof form }[] = [
    { label: "Full Name", key: "full_name" },
    { label: "Username", key: "username" },
  ];

  return (
    <div className="rounded-xl border border-sand bg-white p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-[10px] font-bold text-espresso uppercase tracking-wide">Basic Information</h3>
        {!editing && (
          <button
            onClick={() => setEditing(true)}
            className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
          >
            Edit
          </button>
        )}
      </div>

      <div className="flex items-start gap-6">
        <div className="shrink-0">
          <AvatarUpload
            avatarUrl={profile.avatar_url}
            fullName={profile.full_name}
            size={96}
            hint
            onUploaded={(url) => onSaved({ ...profile, avatar_url: url })}
          />
        </div>

        <div className="min-w-0 flex-1">
          {editing ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-x-4 gap-y-3 max-w-sm">
                {fields.map(({ label, key }) => (
                  <div key={key}>
                    <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">{label}</p>
                    <input
                      type="text"
                      value={form[key]}
                      onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                      className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                    />
                  </div>
                ))}
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Department</p>
                  <p className="text-[13px] text-espresso mt-1.5">{profile.department || "—"}</p>
                </div>
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Role</p>
                  <p className="text-[13px] text-espresso mt-1.5">{displayRole(profile.role, profile.department) || "—"}</p>
                </div>
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Team member since</p>
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                  />
                </div>
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Team member for</p>
                  <p className="text-[13px] text-espresso mt-1.5">{formatTenure(startDate || null)}</p>
                </div>
              </div>
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Assignment</p>
                <p className="text-[13px] text-espresso">{profile.assignments_label || "—"}</p>
              </div>
              <div className="flex items-center gap-3 pt-1">
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                >
                  {saving ? "Saving…" : "Save"}
                </button>
                <button
                  onClick={() => setEditing(false)}
                  className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                >
                  Cancel
                </button>
                {saveMsg && (
                  <p className={`text-xs font-medium ${saveMsg.type === "ok" ? "text-sage" : "text-terracotta"}`}>
                    {saveMsg.text}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-x-4 gap-y-3 max-w-sm">
                {fields.map(({ label, key }) => (
                  <div key={key}>
                    <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">{label}</p>
                    <p className="text-[13px] text-espresso mt-0.5">{form[key] || "—"}</p>
                  </div>
                ))}
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Department</p>
                  <p className="text-[13px] text-espresso mt-0.5">{profile.department || "—"}</p>
                </div>
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Role</p>
                  <p className="text-[13px] text-espresso mt-0.5">{displayRole(profile.role, profile.department) || "—"}</p>
                </div>
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Team member since</p>
                  <p className="text-[13px] text-espresso mt-0.5">{formatDate(dateStarted)}</p>
                </div>
                <div>
                  {/* Derived, never stored — moving the date above is what changes it. */}
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Team member for</p>
                  <p className="text-[13px] text-espresso mt-0.5">{formatTenure(dateStarted)}</p>
                </div>
              </div>
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">Assignment</p>
                <p className="text-[13px] text-espresso mt-0.5">{profile.assignments_label || "—"}</p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Extended Info Section ──────────────────────────────────────────────────

function ExtendedInfoSection({
  extProfile,
  userId,
  onRefresh,
}: {
  extProfile: ExtendedProfile | null;
  userId: string;
  onRefresh: () => void;
}) {
  const { showToast } = useToast();
  const supabase = createClient();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    phone: extProfile?.phone || "",
    address: extProfile?.address || "",
    emergency_contact_name: extProfile?.emergency_contact_name || "",
    emergency_contact_phone: extProfile?.emergency_contact_phone || "",
    birthday: extProfile?.birthday || "",
    date_started: extProfile?.date_started || "",
  });

  useEffect(() => {
    setForm({
      phone: extProfile?.phone || "",
      address: extProfile?.address || "",
      emergency_contact_name: extProfile?.emergency_contact_name || "",
      emergency_contact_phone: extProfile?.emergency_contact_phone || "",
      birthday: extProfile?.birthday || "",
      date_started: extProfile?.date_started || "",
    });
  }, [extProfile]);

  const handleSave = async () => {
    setSaving(true);
    // Contact details go to the private profile_private_info table; only
    // date_started stays on profiles.
    const [privateResult, profileResult] = await Promise.all([
      savePrivateInfo(supabase, userId, {
        phone: form.phone || null,
        address: form.address || null,
        emergency_contact_name: form.emergency_contact_name || null,
        emergency_contact_phone: form.emergency_contact_phone || null,
        birthday: form.birthday || null,
      }),
      supabase.from("profiles").update({ date_started: form.date_started || null }).eq("id", userId),
    ]);
    if (privateResult.error || profileResult.error) showToast("error", "Couldn't save: " + (privateResult.error || profileResult.error?.message));
    else showToast("success", "Personal info updated");
    setSaving(false);
    setEditing(false);
    onRefresh();
  };

  const fields: { label: string; key: keyof typeof form; type?: string }[] = [
    { label: "Phone", key: "phone" },
    { label: "Address", key: "address" },
    { label: "Emergency Contact", key: "emergency_contact_name" },
    { label: "Emergency Phone", key: "emergency_contact_phone" },
    { label: "Birthday", key: "birthday", type: "date" },
    // "Team member since" (date_started) is edited in Basic Information now.
  ];

  return (
    <CollapsibleCard title="Personal Info">
      {!editing && (
        <div className="flex justify-end mb-3">
          <button
            onClick={() => setEditing(true)}
            className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
          >
            Edit
          </button>
        </div>
      )}

      {editing ? (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {fields.map(({ label, key, type }) => (
              <div key={key}>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">{label}</p>
                <input
                  type={type || "text"}
                  value={form[key]}
                  onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                />

              </div>
            ))}
          </div>
          <div className="flex gap-2 pt-1">
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              onClick={() => setEditing(false)}
              className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {fields.map(({ label, key, type }) => (
            <div key={key}>
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase">{label}</p>
              <p className="text-[13px] text-espresso mt-0.5">
                {type === "date" ? formatDate(extProfile?.[key] || null) : (extProfile?.[key] || "—")}
              </p>
            </div>
          ))}

        </div>
      )}
    </CollapsibleCard>
  );
}

// ── Payment Info Section ───────────────────────────────────────────────────

function PaymentInfoSection({ profile }: { profile: Profile }) {
  const supabase = createClient();
  // Payment details live in the private profile_payment_accounts table.
  const [pa, setPa] = useState<PaymentAccountDetails>({});
  useEffect(() => {
    let cancelled = false;
    loadPaymentAccounts(supabase, profile.id).then((next) => { if (!cancelled) setPa(next); });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id]);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [gcashNumber, setGcashNumber] = useState(pa.gcash?.number || "");
  const [gcashName, setGcashName] = useState(pa.gcash?.name || "");
  const [bankName, setBankName] = useState(pa.bank_transfer?.bank || pa.bank_deposit?.bank || "");
  const [bankAccount, setBankAccount] = useState(pa.bank_transfer?.account || pa.bank_deposit?.account || "");
  const [bankHolder, setBankHolder] = useState(pa.bank_transfer?.name || pa.bank_deposit?.name || "");
  const [paypalEmail, setPaypalEmail] = useState(pa.paypal?.email || "");

  useEffect(() => {
    const p = pa;
    setGcashNumber(p.gcash?.number || "");
    setGcashName(p.gcash?.name || "");
    setBankName(p.bank_transfer?.bank || p.bank_deposit?.bank || "");
    setBankAccount(p.bank_transfer?.account || p.bank_deposit?.account || "");
    setBankHolder(p.bank_transfer?.name || p.bank_deposit?.name || "");
    setPaypalEmail(p.paypal?.email || "");
  }, [pa]);

  const handleSave = async () => {
    setSaving(true);
    setSaveMsg(null);
    const payment_accounts: PaymentAccountDetails = {};
    if (gcashNumber || gcashName) {
      payment_accounts.gcash = { number: gcashNumber || undefined, name: gcashName || undefined };
    }
    if (bankName || bankAccount || bankHolder) {
      payment_accounts.bank_transfer = {
        bank: bankName || undefined,
        account: bankAccount || undefined,
        name: bankHolder || undefined,
      };
    }
    if (paypalEmail) {
      payment_accounts.paypal = { email: paypalEmail };
    }
    const { error } = await savePaymentAccounts(supabase, profile.id, payment_accounts);
    setSaving(false);
    if (error) {
      setSaveMsg({ type: "err", text: error });
      return;
    }
    setPa(payment_accounts);
    setSaveMsg({ type: "ok", text: "Saved!" });
    setTimeout(() => setSaveMsg(null), 3000);
    setEditing(false);
  };

  const hasPayment = !!(pa.gcash?.number || pa.bank_transfer?.bank || pa.bank_deposit?.bank || pa.paypal?.email);

  return (
    <CollapsibleCard title="Payment Information">
      {!editing && (
        <div className="flex justify-end mb-3">
          <button
            onClick={() => setEditing(true)}
            className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
          >
            Edit
          </button>
        </div>
      )}

      {!editing && (
        <>
          {!hasPayment ? (
            <p className="text-[13px] text-stone">No payment info added yet.</p>
          ) : (
            <div className="space-y-3">
              {(pa.gcash?.number || pa.gcash?.name) && (
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">GCash</p>
                  <p className="text-[13px] text-espresso">{pa.gcash?.number}{pa.gcash?.name ? ` — ${pa.gcash.name}` : ""}</p>
                </div>
              )}
              {(pa.bank_transfer?.bank || pa.bank_deposit?.bank) && (
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Bank Transfer</p>
                  <p className="text-[13px] text-espresso">
                    {pa.bank_transfer?.bank || pa.bank_deposit?.bank}
                    {(pa.bank_transfer?.account || pa.bank_deposit?.account) ? ` · ${pa.bank_transfer?.account || pa.bank_deposit?.account}` : ""}
                    {(pa.bank_transfer?.name || pa.bank_deposit?.name) ? ` · ${pa.bank_transfer?.name || pa.bank_deposit?.name}` : ""}
                  </p>
                </div>
              )}
              {pa.paypal?.email && (
                <div>
                  <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">PayPal</p>
                  <p className="text-[13px] text-espresso">{pa.paypal.email}</p>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {editing && (
        <div className="space-y-4">
          <p className="text-[11px] text-stone">Fill in what applies to you.</p>

          {/* GCash */}
          <div className="pb-3 border-b border-parchment">
            <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-2">GCash</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Number</p>
                <input
                  type="text"
                  value={gcashNumber}
                  onChange={(e) => setGcashNumber(e.target.value)}
                  placeholder="09XX XXX XXXX"
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                />
              </div>
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Registered Name</p>
                <input
                  type="text"
                  value={gcashName}
                  onChange={(e) => setGcashName(e.target.value)}
                  placeholder="Name on GCash"
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                />
              </div>
            </div>
          </div>

          {/* Bank Transfer */}
          <div className="pb-3 border-b border-parchment">
            <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-2">Bank Transfer</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Bank</p>
                <input
                  type="text"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  placeholder="e.g. BDO, BPI"
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                />
              </div>
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Account Number</p>
                <input
                  type="text"
                  value={bankAccount}
                  onChange={(e) => setBankAccount(e.target.value)}
                  placeholder="Account number"
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                />
              </div>
              <div>
                <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Account Holder</p>
                <input
                  type="text"
                  value={bankHolder}
                  onChange={(e) => setBankHolder(e.target.value)}
                  placeholder="Name on account"
                  className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
                />
              </div>
            </div>
          </div>

          {/* PayPal */}
          <div>
            <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-2">PayPal</p>
            <div className="max-w-xs">
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Email</p>
              <input
                type="email"
                value={paypalEmail}
                onChange={(e) => setPaypalEmail(e.target.value)}
                placeholder="your@paypal.com"
                className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
              />
            </div>
          </div>

          <div className="flex items-center gap-3 pt-1">
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              onClick={() => setEditing(false)}
              className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
            >
              Cancel
            </button>
            {saveMsg && (
              <p className={`text-xs font-medium ${saveMsg.type === "ok" ? "text-sage" : "text-terracotta"}`}>
                {saveMsg.text}
              </p>
            )}
          </div>
        </div>
      )}
    </CollapsibleCard>
  );
}

// ── Links Section ──────────────────────────────────────────────────────────

function LinksSection({
  links,
  userId,
  onRefresh,
}: {
  links: ProfileLink[];
  userId: string;
  onRefresh: () => void;
}) {
  const { showToast } = useToast();
  const supabase = createClient();
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ label: "", url: "" });

  const handleAdd = async () => {
    if (!form.label.trim() || !form.url.trim()) return;
    setSaving(true);
    const url = form.url.startsWith("http") ? form.url.trim() : `https://${form.url.trim()}`;
    const { error } = await supabase.from("profile_links").insert({
      user_id: userId,
      label: form.label.trim(),
      url,
      sort_order: links.length,
    });
    if (error) showToast("error", "Couldn't add the link: " + error.message);
    else showToast("success", "Link added");
    setForm({ label: "", url: "" });
    setShowForm(false);
    setSaving(false);
    onRefresh();
  };

  const handleDelete = async (id: string) => {
    const { error } = await supabase.from("profile_links").delete().eq("id", id);
    if (error) showToast("error", "Couldn't delete that link: " + error.message);
    else showToast("success", "Link deleted");
    onRefresh();
  };

  return (
    <CollapsibleCard title="Links">
      {!showForm && (
        <div className="flex justify-end mb-3">
          <button
            onClick={() => setShowForm(true)}
            className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors"
          >
            + Add Link
          </button>
        </div>
      )}

      {showForm && (
        <div className="mb-3 rounded-lg border border-sand bg-parchment/30 p-3 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Label</p>
              <input
                type="text"
                value={form.label}
                onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                placeholder="e.g. LinkedIn"
                className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
              />
            </div>
            <div>
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">URL</p>
              <input
                type="text"
                value={form.url}
                onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
                placeholder="linkedin.com/in/..."
                className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
              />
            </div>
          </div>
          <div className="flex gap-2">
            <button
              onClick={handleAdd}
              disabled={saving || !form.label.trim() || !form.url.trim()}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {saving ? "Saving…" : "Add"}
            </button>
            <button
              onClick={() => { setShowForm(false); setForm({ label: "", url: "" }); }}
              className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {links.length === 0 && !showForm ? (
        <p className="text-[13px] text-stone py-1">No links added.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {links.map((link) => (
            <div key={link.id} className="flex items-center gap-1.5 rounded-lg border border-sand bg-parchment/30 px-3 py-1.5">
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[12px] font-semibold text-slate-blue hover:text-espresso transition-colors"
              >
                {link.label} ↗
              </a>
              <button
                onClick={() => handleDelete(link.id)}
                className="text-[10px] text-stone hover:text-terracotta cursor-pointer transition-colors ml-1"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </CollapsibleCard>
  );
}

// ── Files Section ──────────────────────────────────────────────────────────

function FilesSection({
  files,
  userId,
  onRefresh,
}: {
  files: ProfileFile[];
  userId: string;
  onRefresh: () => void;
}) {
  const { showToast } = useToast();
  const supabase = createClient();
  const [uploadingResume, setUploadingResume] = useState(false);
  const [uploadingGeneral, setUploadingGeneral] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const resumeFile = files.find((f) => f.file_type === "resume");
  const generalFiles = files.filter((f) => f.file_type === "general");

  const handleUpload = async (file: File, fileType: "resume" | "general") => {
    setUploadError(null);
    if (fileType === "resume") setUploadingResume(true);
    else setUploadingGeneral(true);

    try {
      const body = new FormData();
      body.append("file", file);
      body.append("userId", userId);
      body.append("fileType", fileType);
      body.append("filename", file.name);
      const res = await fetch("/api/profile-files", { method: "POST", body });
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(err?.error || "Upload failed");
      }
      showToast("success", "File uploaded");
      onRefresh();
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploadingResume(false);
      setUploadingGeneral(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm("Delete this file?")) return;
    const { error } = await supabase.from("profile_files").delete().eq("id", id);
    if (error) showToast("error", "Couldn't delete that file: " + error.message);
    else showToast("success", "File deleted");
    onRefresh();
  };

  return (
    <CollapsibleCard title="Files">

      {uploadError && (
        <div className="mb-3 rounded-lg bg-terracotta-soft border border-terracotta/20 px-3 py-2 text-[12px] text-terracotta">
          {uploadError}
        </div>
      )}

      {/* Resume */}
      <div className="mb-4">
        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-2">Resume</p>
        {resumeFile ? (
          <div className="flex items-center gap-3 rounded-lg border border-sand bg-parchment/30 px-3 py-2.5 mb-2">
            <span className="text-[12px] font-semibold text-espresso flex-1 truncate">{resumeFile.filename}</span>
            <a
              href={`https://drive.google.com/file/d/${resumeFile.drive_file_id}/view`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] font-semibold text-slate-blue hover:text-espresso transition-colors"
            >
              View ↗
            </a>
            <span className="text-[10px] text-stone">{formatDateTime(resumeFile.created_at)}</span>
            <button onClick={() => handleDelete(resumeFile.id)} className="text-[10px] text-stone hover:text-terracotta cursor-pointer">✕</button>
          </div>
        ) : (
          <p className="text-[12px] text-stone mb-2">No resume uploaded.</p>
        )}
        <label className="inline-flex items-center gap-1.5 cursor-pointer px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors">
          <input
            type="file"
            accept=".pdf"
            className="hidden"
            disabled={uploadingResume}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleUpload(f, "resume");
              e.target.value = "";
            }}
          />
          {uploadingResume ? "Uploading…" : resumeFile ? "Replace Resume" : "Upload Resume (PDF)"}
        </label>
      </div>

      {/* General Files */}
      <div>
        <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-2">General Files</p>
        {generalFiles.length === 0 ? (
          <p className="text-[12px] text-stone mb-2">No files uploaded.</p>
        ) : (
          <div className="space-y-1.5 mb-2">
            {generalFiles.map((f) => (
              <div key={f.id} className="flex items-center gap-3 rounded-lg border border-sand bg-parchment/30 px-3 py-2">
                <span className="text-[12px] font-semibold text-espresso flex-1 truncate">{f.filename}</span>
                <a
                  href={`https://drive.google.com/file/d/${f.drive_file_id}/view`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[11px] font-semibold text-slate-blue hover:text-espresso transition-colors"
                >
                  View ↗
                </a>
                <span className="text-[10px] text-stone">{formatDateTime(f.created_at)}</span>
                <button onClick={() => handleDelete(f.id)} className="text-[10px] text-stone hover:text-terracotta cursor-pointer">✕</button>
              </div>
            ))}
          </div>
        )}
        <label className="inline-flex items-center gap-1.5 cursor-pointer px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors">
          <input
            type="file"
            accept=".pdf"
            className="hidden"
            disabled={uploadingGeneral}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleUpload(f, "general");
              e.target.value = "";
            }}
          />
          {uploadingGeneral ? "Uploading…" : "Upload PDF"}
        </label>
      </div>
    </CollapsibleCard>
  );
}

// ── Milestones Section (full CRUD for VA) ─────────────────────────────────

function MilestonesSection({
  milestones,
  userId,
  onRefresh,
}: {
  milestones: ProfileMilestone[];
  userId: string;
  onRefresh: () => void;
}) {
  const { showToast } = useToast();
  const supabase = createClient();
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ title: "", milestone_date: "", note: "" });

  const resetForm = () => {
    setForm({ title: "", milestone_date: "", note: "" });
    setEditingId(null);
    setShowForm(false);
  };

  const handleEdit = (m: ProfileMilestone) => {
    setEditingId(m.id);
    setForm({ title: m.title, milestone_date: m.milestone_date || "", note: m.note || "" });
    setShowForm(true);
  };

  const handleDelete = async (id: string) => {
    if (!confirm("Delete this milestone?")) return;
    const { error } = await supabase.from("profile_milestones").delete().eq("id", id);
    if (error) showToast("error", "Couldn't delete that milestone: " + error.message);
    else showToast("success", "Milestone deleted");
    onRefresh();
  };

  const handleSave = async () => {
    if (!form.title.trim()) return;
    setSaving(true);
    let error: { message: string } | null = null;
    if (editingId) {
      ({ error } = await supabase.from("profile_milestones").update({
        title: form.title.trim(),
        milestone_date: form.milestone_date || null,
        note: form.note.trim() || null,
        updated_at: new Date().toISOString(),
      }).eq("id", editingId));
    } else {
      ({ error } = await supabase.from("profile_milestones").insert({
        user_id: userId,
        title: form.title.trim(),
        milestone_date: form.milestone_date || null,
        note: form.note.trim() || null,
      }));
    }
    if (error) showToast("error", "Couldn't save the milestone: " + error.message);
    else showToast("success", editingId ? "Milestone updated" : "Milestone added");
    setSaving(false);
    resetForm();
    onRefresh();
  };

  return (
    <CollapsibleCard title="Milestones">
      {!showForm && (
        <div className="flex justify-end mb-3">
          <button
            onClick={() => setShowForm(true)}
            className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors"
          >
            + Add Milestone
          </button>
        </div>
      )}

      {showForm && (
        <div className="mb-4 rounded-lg border border-sand bg-parchment/30 p-3 space-y-2">
          <div>
            <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Title *</p>
            <input
              type="text"
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              placeholder="e.g. Completed onboarding"
              className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Date</p>
              <input
                type="date"
                value={form.milestone_date}
                onChange={(e) => setForm((f) => ({ ...f, milestone_date: e.target.value }))}
                className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
              />
            </div>
            <div>
              <p className="text-[10px] font-semibold text-walnut tracking-wide uppercase mb-1">Note (optional)</p>
              <input
                type="text"
                value={form.note}
                onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                placeholder="Brief note"
                className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white"
              />
            </div>
          </div>
          <div className="flex gap-2 pt-1">
            <button
              onClick={handleSave}
              disabled={saving || !form.title.trim()}
              className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
            >
              {saving ? "Saving…" : editingId ? "Update" : "Add"}
            </button>
            <button onClick={resetForm} className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors">
              Cancel
            </button>
          </div>
        </div>
      )}

      {milestones.length === 0 && !showForm ? (
        <p className="text-[13px] text-stone py-2">No milestones yet.</p>
      ) : milestones.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-parchment">
                <th className="text-left py-2 pr-3 text-[10px] font-semibold text-walnut uppercase tracking-wide">Title</th>
                <th className="text-left py-2 pr-3 text-[10px] font-semibold text-walnut uppercase tracking-wide">Date</th>
                <th className="text-left py-2 pr-3 text-[10px] font-semibold text-walnut uppercase tracking-wide">Note</th>
                <th className="py-2 text-right text-[10px] font-semibold text-walnut uppercase tracking-wide">Actions</th>
              </tr>
            </thead>
            <tbody>
              {milestones.map((m) => (
                <tr key={m.id} className="border-b border-parchment/50 last:border-0">
                  <td className="py-2 pr-3 font-semibold text-espresso">{m.title}</td>
                  <td className="py-2 pr-3 text-bark">{formatDate(m.milestone_date)}</td>
                  <td className="py-2 pr-3 text-stone">{m.note || "—"}</td>
                  <td className="py-2 text-right">
                    <button onClick={() => handleEdit(m)} className="text-[11px] text-walnut hover:text-sage cursor-pointer font-semibold mr-2">Edit</button>
                    <button onClick={() => handleDelete(m.id)} className="text-[11px] text-walnut hover:text-terracotta cursor-pointer font-semibold">Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </CollapsibleCard>
  );
}

// ── VA Notes Section (va_only + everyone, no admin_only) ──────────────────

const VA_NOTE_GROUPS: {
  key: "va_only" | "everyone";
  label: string;
  description: string;
}[] = [
  {
    key: "va_only",
    label: "My Private Notes",
    description: "Only visible to you",
  },
  {
    key: "everyone",
    label: "General Notes",
    description: "Visible to everyone",
  },
];

function VANotesSection({
  notes,
  userId,
  currentUser,
  onRefresh,
}: {
  notes: ProfileNote[];
  userId: string;
  currentUser: { id: string; name: string };
  onRefresh: () => void;
}) {
  const { showToast } = useToast();
  const supabase = createClient();
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set(["everyone"]));
  const [addingTo, setAddingTo] = useState<string | null>(null);
  const [noteContent, setNoteContent] = useState("");
  const [saving, setSaving] = useState(false);

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleAdd = async (visibility: string) => {
    if (!noteContent.trim()) return;
    setSaving(true);
    const { error } = await supabase.from("profile_notes").insert({
      user_id: userId,
      author_id: currentUser.id,
      author_name: currentUser.name,
      content: noteContent.trim(),
      visibility,
    });
    if (error) showToast("error", "Couldn't add the note: " + error.message);
    else showToast("success", "Note added");
    setNoteContent("");
    setAddingTo(null);
    setSaving(false);
    onRefresh();
  };

  const handleDelete = async (id: string) => {
    if (!confirm("Delete this note?")) return;
    const { error } = await supabase.from("profile_notes").delete().eq("id", id);
    if (error) showToast("error", "Couldn't delete that note: " + error.message);
    else showToast("success", "Note deleted");
    onRefresh();
  };

  return (
    <CollapsibleCard title="Notes">
      <div className="space-y-3">
        {VA_NOTE_GROUPS.map((group) => {
          const groupNotes = notes.filter((n) => n.visibility === group.key);
          const isExpanded = expandedGroups.has(group.key);

          return (
            <div key={group.key} className="rounded-lg border border-sand overflow-hidden">
              <button
                onClick={() => toggleGroup(group.key)}
                className="w-full flex items-center justify-between px-3 py-2.5 bg-parchment/30 hover:bg-parchment/60 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <span className="text-[9px] text-bark">{isExpanded ? "▼" : "▶"}</span>
                  <span className="text-[12px] font-semibold text-espresso">{group.label}</span>
                  <span className="text-[10px] text-stone">({groupNotes.length})</span>
                </div>
                <span className="text-[10px] text-stone italic">{group.description}</span>
              </button>

              {isExpanded && (
                <div className="p-3 space-y-2">
                  {groupNotes.length === 0 ? (
                    <p className="text-[12px] text-stone py-1">No notes yet.</p>
                  ) : (
                    groupNotes.map((note) => (
                      <div key={note.id} className="flex gap-2 rounded-lg bg-parchment/30 px-3 py-2.5">
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] text-espresso leading-relaxed">{note.content}</p>
                          <p className="text-[10px] text-stone mt-1">
                            {note.author_name} &middot; {formatDateTime(note.created_at)}
                          </p>
                        </div>
                        {currentUser.id === note.author_id && (
                          <button
                            onClick={() => handleDelete(note.id)}
                            className="shrink-0 text-[10px] text-stone hover:text-terracotta cursor-pointer transition-colors"
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    ))
                  )}

                  <div>
                    {addingTo === group.key ? (
                      <div className="space-y-2 pt-1">
                        <textarea
                          value={noteContent}
                          onChange={(e) => setNoteContent(e.target.value)}
                          placeholder="Write a note…"
                          rows={2}
                          className="w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white resize-none"
                        />
                        <div className="flex gap-2">
                          <button
                            onClick={() => handleAdd(group.key)}
                            disabled={saving || !noteContent.trim()}
                            className="px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50"
                          >
                            {saving ? "Saving…" : "Add Note"}
                          </button>
                          <button
                            onClick={() => { setAddingTo(null); setNoteContent(""); }}
                            className="px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={() => { setAddingTo(group.key); setNoteContent(""); }}
                        className="mt-1 text-[11px] font-semibold text-sage hover:text-sage/70 cursor-pointer transition-colors"
                      >
                        + Add Note
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </CollapsibleCard>
  );
}
