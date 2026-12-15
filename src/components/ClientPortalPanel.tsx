"use client";

import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import AvatarUpload from "@/components/AvatarUpload";
import ClientBroadcastsPanel from "@/components/ClientBroadcastsPanel";
import ClientResourcesPanel from "@/components/ClientResourcesPanel";
import ClientVaRequestsPanel from "@/components/ClientVaRequestsPanel";
import ClientVaFeedbackPanel from "@/components/ClientVaFeedbackPanel";
import ClientBugReportsPanel from "@/components/ClientBugReportsPanel";
import { useUrlTab } from "@/hooks/useUrlTab";
import { PhoneDrawerBackdrop, PhoneMenuButton, phoneDrawerClass } from "@/components/PhoneSideMenu";

// The client's Portal, in the same shell as the staff Portal
// (src/app/(app)/portal/page.tsx): left sidebar of tabs, page title +
// subtitle, and the profile page's card chrome. Classes are lifted from there.
// Start Here / SOPs / Memos… hold the client's own posts for their VAs (the
// same screens as Admin → Team), never the agency's. Paystubs is left out on
// purpose: pay stays with the agency.

type ClientPortalTab =
  | "profile"
  | "organization"
  | "onboarding"
  | "sops"
  | "jobs"
  | "requests"
  | "feedback"
  | "trainings"
  | "memos"
  | "coaching_notes"
  | "change_password"
  | "bug_reports";

const TABS: { id: ClientPortalTab; label: string; subtitle: string; icon: React.ReactNode }[] = [
  {
    id: "profile",
    label: "My Profile",
    subtitle: "Your name, photo and sign-in email",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    ),
  },
  {
    id: "organization",
    label: "Organization",
    subtitle: "Your company's name and settings",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="4" y="2" width="16" height="20" rx="2" />
        <path d="M9 22v-4h6v4M8 6h.01M16 6h.01M12 6h.01M12 10h.01M12 14h.01M16 10h.01M16 14h.01M8 10h.01M8 14h.01" />
      </svg>
    ),
  },
  {
    id: "onboarding",
    label: "Start Here",
    subtitle: "What new VAs see first when they join your team",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 2L2 7l10 5 10-5-10-5z" />
        <path d="M2 17l10 5 10-5" />
        <path d="M2 12l10 5 10-5" />
      </svg>
    ),
  },
  {
    id: "sops",
    label: "SOPs",
    subtitle: "Your SOPs, guides and links for your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
        <polyline points="10 9 9 9 8 9" />
      </svg>
    ),
  },
  {
    id: "jobs",
    label: "Job Postings",
    subtitle: "Openings you share with your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="2" y="7" width="20" height="14" rx="2" />
        <path d="M16 7V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v2" />
        <line x1="12" y1="12" x2="12" y2="16" />
        <line x1="10" y1="14" x2="14" y2="14" />
      </svg>
    ),
  },
  {
    id: "requests",
    label: "Requests",
    subtitle: "Time off and other requests from your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M9 11l3 3L22 4" />
        <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" />
      </svg>
    ),
  },
  {
    id: "feedback",
    label: "Feedback",
    subtitle: "Feedback your VAs send you",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
      </svg>
    ),
  },
  {
    id: "trainings",
    label: "Trainings",
    subtitle: "Trainings for your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" />
        <path d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" />
      </svg>
    ),
  },
  {
    id: "memos",
    label: "Memos",
    subtitle: "Memos and announcements to your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
      </svg>
    ),
  },
  {
    id: "coaching_notes",
    label: "Communication & Coaching",
    subtitle: "Notes and coaching for your VAs",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M17 8h2a2 2 0 012 2v6a2 2 0 01-2 2h-2v4l-4-4H9a1.994 1.994 0 01-1.414-.586m0 0L11 14h4a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2v4l.586-.586z" />
      </svg>
    ),
  },
  {
    id: "change_password",
    label: "Change Password",
    subtitle: "Update your account password",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
        <path d="M7 11V7a5 5 0 0110 0v4" />
      </svg>
    ),
  },
  {
    id: "bug_reports",
    label: "Bugs & Requests",
    subtitle: "Report a bug or request a feature for MinuteFlow",
    icon: (
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 2a4 4 0 014 4v1H8V6a4 4 0 014-4z" />
        <path d="M5 10h14M12 7v12M6 10v4a6 6 0 0012 0v-4" />
      </svg>
    ),
  },
];

const TAB_IDS = TABS.map((t) => t.id);

type Msg = { type: "ok" | "err"; text: string } | null;

const LABEL = "text-[10px] font-semibold text-walnut tracking-wide uppercase";
const VALUE = "text-[13px] text-espresso mt-0.5";
const INPUT = "w-full rounded-lg border border-sand px-2 py-1.5 text-xs text-espresso outline-none bg-white";
const BTN_PRIMARY = "px-3 py-1 rounded-lg bg-sage text-white text-[11px] font-semibold hover:bg-sage/90 transition-colors disabled:opacity-50";
const BTN_SECONDARY = "px-3 py-1 rounded-lg text-[10px] font-semibold bg-stone/10 text-stone hover:bg-stone/20 transition-colors";

function SaveMsg({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return <p className={`text-xs font-medium ${msg.type === "ok" ? "text-sage" : "text-terracotta"}`}>{msg.text}</p>;
}

export default function ClientPortalPanel() {
  const supabase = createClient();
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useUrlTab<ClientPortalTab>("tab", "profile", TAB_IDS);
  // Phones: the side menu is a drawer (PhoneSideMenu); picking a tab closes it.
  const [menuOpen, setMenuOpen] = useState(false);
  const pickTab = (t: ClientPortalTab) => {
    setActiveTab(t);
    setMenuOpen(false);
  };

  const [profileId, setProfileId] = useState<string | null>(null);
  const [fullName, setFullName] = useState("");
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [isOwner, setIsOwner] = useState(false);

  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgName, setOrgName] = useState("");
  const [orgCreatedAt, setOrgCreatedAt] = useState<string | null>(null);
  const [trackMessagingTime, setTrackMessagingTime] = useState(false);

  useEffect(() => {
    (async () => {
      const { data: userResult } = await supabase.auth.getUser();
      const user = userResult.user;
      if (!user) {
        setLoading(false);
        return;
      }
      setEmail(user.email ?? "");
      const { data: profile } = await supabase
        .from("profiles")
        .select("id, full_name, avatar_url, organization_id")
        .eq("id", user.id)
        .single();
      if (profile) {
        setProfileId(profile.id);
        setFullName(profile.full_name ?? "");
        setAvatarUrl(profile.avatar_url ?? null);
        if (profile.organization_id) {
          setOrgId(profile.organization_id);
          const { data: org } = await supabase
            .from("organizations")
            .select("name, created_at, owner_profile_id, track_messaging_time")
            .eq("id", profile.organization_id)
            .single();
          if (org) {
            setOrgName(org.name ?? "");
            setOrgCreatedAt(org.created_at ?? null);
            setIsOwner(org.owner_profile_id === user.id);
            setTrackMessagingTime(Boolean(org.track_messaging_time));
          }
        }
      }
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="h-6 w-6 rounded-full border-2 border-sand border-t-terracotta animate-spin" />
      </div>
    );
  }

  const tab = TABS.find((t) => t.id === activeTab) ?? TABS[0];

  return (
    <div className="flex min-h-[calc(100vh-56px)]">
      {/* ─── Left Sidebar ───────────────────────────────────── */}
      <PhoneDrawerBackdrop open={menuOpen} onClose={() => setMenuOpen(false)} />
      <aside className={`w-56 shrink-0 flex-col border-r border-sand bg-parchment ${phoneDrawerClass(menuOpen)}`}>
        <div className="sticky top-14 pt-4 pb-6">
          <div className="px-4 pb-3 border-b border-sand mb-3">
            <p className="text-[11px] font-bold text-stone tracking-widest uppercase">Portal</p>
            <p className="text-xs font-medium text-espresso mt-0.5 truncate">{fullName || email}</p>
          </div>
          <nav className="space-y-0.5 px-2">
            {TABS.map((t) => {
              const isActive = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => pickTab(t.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-[13px] font-medium transition-colors cursor-pointer ${
                    isActive ? "bg-terracotta text-white" : "text-walnut hover:bg-sand hover:text-espresso"
                  }`}
                >
                  {t.icon}
                  {t.label}
                </button>
              );
            })}
          </nav>
        </div>
      </aside>

      {/* ─── Main Content ───────────────────────────────────── */}
      <main className="flex-1 min-w-0 p-4 md:p-8">
        <PhoneMenuButton label={tab.label} onClick={() => setMenuOpen(true)} />
        <div className="mb-6">
          <h1 className="text-xl font-bold text-espresso">{tab.label}</h1>
          <p className="text-sm text-stone mt-0.5">{tab.subtitle}</p>
        </div>

        {activeTab === "profile" && profileId && (
          <div className="max-w-2xl space-y-5">
            <ProfileCard
              profileId={profileId}
              fullName={fullName}
              avatarUrl={avatarUrl}
              email={email}
              roleLabel={isOwner ? "Team owner" : "Co-admin"}
              orgName={orgName}
              onNameSaved={setFullName}
              onAvatar={setAvatarUrl}
            />
          </div>
        )}
        {activeTab === "organization" && orgId && (
          <div className="max-w-2xl space-y-5">
            <OrganizationCard orgId={orgId} orgName={orgName} createdAt={orgCreatedAt} onSaved={setOrgName} />
            <MessagingTimeCard orgId={orgId} enabled={trackMessagingTime} onChange={setTrackMessagingTime} />
          </div>
        )}
        {activeTab === "onboarding" && <ClientBroadcastsPanel key="onboarding" categories={["onboarding"]} />}
        {activeTab === "sops" && <ClientResourcesPanel />}
        {activeTab === "jobs" && <ClientBroadcastsPanel key="jobs" categories={["job_posting"]} />}
        {activeTab === "requests" && <ClientVaRequestsPanel />}
        {activeTab === "feedback" && <ClientVaFeedbackPanel />}
        {activeTab === "trainings" && <ClientBroadcastsPanel key="trainings" categories={["training"]} />}
        {activeTab === "memos" && <ClientBroadcastsPanel key="memos" categories={["memo", "announcement"]} />}
        {activeTab === "coaching_notes" && <ClientBroadcastsPanel key="coaching" categories={["coaching_notes"]} />}
        {activeTab === "change_password" && <ChangePasswordCard />}
        {activeTab === "bug_reports" && <ClientBugReportsPanel />}
      </main>
    </div>
  );
}

// ── My Profile ─────────────────────────────────────────────────────────────

function ProfileCard({
  profileId,
  fullName,
  avatarUrl,
  email,
  roleLabel,
  orgName,
  onNameSaved,
  onAvatar,
}: {
  profileId: string;
  fullName: string;
  avatarUrl: string | null;
  email: string;
  roleLabel: string;
  orgName: string;
  onNameSaved: (name: string) => void;
  onAvatar: (url: string) => void;
}) {
  const supabase = createClient();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(fullName);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);

  const save = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setMsg(null);
    const { error } = await supabase.from("profiles").update({ full_name: name.trim() }).eq("id", profileId);
    setSaving(false);
    if (error) {
      setMsg({ type: "err", text: error.message });
      return;
    }
    onNameSaved(name.trim());
    setEditing(false);
    setMsg({ type: "ok", text: "Saved!" });
    setTimeout(() => setMsg(null), 3000);
  };

  return (
    <div className="rounded-xl border border-sand bg-white p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-[10px] font-bold text-espresso uppercase tracking-wide">Basic Information</h3>
        {!editing && (
          <button onClick={() => { setName(fullName); setEditing(true); }} className={BTN_SECONDARY}>
            Edit
          </button>
        )}
      </div>

      <div className="flex items-start gap-6">
        <div className="shrink-0">
          <AvatarUpload avatarUrl={avatarUrl} fullName={fullName} size={96} hint onUploaded={onAvatar} />
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <div className="grid grid-cols-2 gap-x-4 gap-y-3 max-w-sm">
            <div>
              <p className={LABEL}>Full Name</p>
              {editing ? (
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} className={`${INPUT} mt-1`} />
              ) : (
                <p className={VALUE}>{fullName || "—"}</p>
              )}
            </div>
            <div>
              <p className={LABEL}>Role</p>
              <p className={VALUE}>{roleLabel}</p>
            </div>
            <div>
              <p className={LABEL}>Email</p>
              <p className={`${VALUE} break-all`}>{email || "—"}</p>
            </div>
            <div>
              <p className={LABEL}>Organization</p>
              <p className={VALUE}>{orgName || "—"}</p>
            </div>
          </div>
          {editing && (
            <div className="flex items-center gap-3 pt-1">
              <button onClick={save} disabled={saving} className={BTN_PRIMARY}>
                {saving ? "Saving…" : "Save"}
              </button>
              <button onClick={() => setEditing(false)} className={BTN_SECONDARY}>
                Cancel
              </button>
            </div>
          )}
          <SaveMsg msg={msg} />
        </div>
      </div>
    </div>
  );
}

// ── Organization ───────────────────────────────────────────────────────────

function OrganizationCard({
  orgId,
  orgName,
  createdAt,
  onSaved,
}: {
  orgId: string;
  orgName: string;
  createdAt: string | null;
  onSaved: (name: string) => void;
}) {
  const supabase = createClient();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(orgName);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);

  const save = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setMsg(null);
    const { error } = await supabase.from("organizations").update({ name: name.trim() }).eq("id", orgId);
    setSaving(false);
    if (error) {
      setMsg({ type: "err", text: error.message });
      return;
    }
    onSaved(name.trim());
    setEditing(false);
    setMsg({ type: "ok", text: "Saved!" });
    setTimeout(() => setMsg(null), 3000);
  };

  const since = createdAt
    ? new Date(createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "—";

  return (
    <div className="rounded-xl border border-sand bg-white p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-[10px] font-bold text-espresso uppercase tracking-wide">Organization</h3>
        {!editing && (
          <button onClick={() => { setName(orgName); setEditing(true); }} className={BTN_SECONDARY}>
            Edit
          </button>
        )}
      </div>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 max-w-sm">
          <div>
            <p className={LABEL}>Organization Name</p>
            {editing ? (
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} className={`${INPUT} mt-1`} />
            ) : (
              <p className={VALUE}>{orgName || "—"}</p>
            )}
          </div>
          <div>
            <p className={LABEL}>On MinuteFlow since</p>
            <p className={VALUE}>{since}</p>
          </div>
        </div>
        {editing && (
          <div className="flex items-center gap-3 pt-1">
            <button onClick={save} disabled={saving} className={BTN_PRIMARY}>
              {saving ? "Saving…" : "Save"}
            </button>
            <button onClick={() => setEditing(false)} className={BTN_SECONDARY}>
              Cancel
            </button>
          </div>
        )}
        <SaveMsg msg={msg} />
      </div>
    </div>
  );
}

function MessagingTimeCard({
  orgId,
  enabled,
  onChange,
}: {
  orgId: string;
  enabled: boolean;
  onChange: (next: boolean) => void;
}) {
  const supabase = createClient();
  const toggle = useCallback(async () => {
    const next = !enabled;
    onChange(next);
    const { error } = await supabase.from("organizations").update({ track_messaging_time: next }).eq("id", orgId);
    if (error) onChange(!next);
  }, [supabase, orgId, enabled, onChange]);

  return (
    <div className="rounded-xl border border-sand bg-white p-4">
      <h3 className="text-[10px] font-bold text-espresso uppercase tracking-wide mb-3">Billable Time</h3>
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-[13px] font-semibold text-espresso">Track messaging time as billable</p>
          <p className="text-[11px] text-stone">Counts time your VA spends replying to you toward billable hours.</p>
        </div>
        <button
          type="button"
          onClick={toggle}
          aria-pressed={enabled}
          className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${enabled ? "bg-sage" : "bg-stone/30"}`}
        >
          <span className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${enabled ? "translate-x-3.5" : "translate-x-0.5"}`} />
        </button>
      </div>
    </div>
  );
}

// ── Change Password ────────────────────────────────────────────────────────

function ChangePasswordCard() {
  const supabase = createClient();
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);

  const save = async () => {
    if (!newPassword || newPassword.length < 6) {
      setMsg({ type: "err", text: "Password must be at least 6 characters." });
      return;
    }
    if (newPassword !== confirmPassword) {
      setMsg({ type: "err", text: "Passwords don't match." });
      return;
    }
    setSaving(true);
    setMsg(null);
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    setSaving(false);
    if (error) {
      setMsg({ type: "err", text: error.message });
      return;
    }
    setNewPassword("");
    setConfirmPassword("");
    setMsg({ type: "ok", text: "Password updated!" });
    setTimeout(() => setMsg(null), 3000);
  };

  return (
    <div className="max-w-lg rounded-xl border border-sand bg-white p-4 space-y-3">
      <h3 className="text-[10px] font-bold text-espresso uppercase tracking-wide">Change Password</h3>
      <div>
        <p className={`${LABEL} mb-1`}>New Password</p>
        <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className={INPUT} />
      </div>
      <div>
        <p className={`${LABEL} mb-1`}>Confirm Password</p>
        <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} className={INPUT} />
      </div>
      <div className="flex items-center gap-3">
        <button onClick={save} disabled={saving} className={BTN_PRIMARY}>
          {saving ? "Updating…" : "Update Password"}
        </button>
        <SaveMsg msg={msg} />
      </div>
    </div>
  );
}
