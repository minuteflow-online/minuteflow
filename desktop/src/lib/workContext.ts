// "Working for" — the client switcher (Toni, 2026-12-10), desktop side.
// A VA in the agency and one or more client teams works in one place at a
// time. The pick lives on the shared sessions row (sessions.active_org_id), so
// switching here also switches the web dashboard and the other way round.
//
// Reads and switches through minuteflow.click's /api/work-context, which
// works out the VA's places and refuses a switch while a task or break is
// running. The time_logs guard (trg_zz_guard_time_log_place) refuses any log
// for a different place, so every start path tags its log with the place.
import { API_BASE } from "./config";
import { ensureAuth, query } from "./db";

export type WorkPlace = { id: string | null; name: string };

export interface WorkContext {
  options: WorkPlace[];
  current: WorkPlace | null;
  canSwitch: boolean;
  taskRunning: boolean;
}

async function authHeaders(): Promise<Record<string, string> | null> {
  const session = await ensureAuth();
  if (!session) return null;
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${session.access_token}`,
  };
}

/** Where this person works now and where else they can switch to; null if it can't be read. */
export async function fetchWorkContext(): Promise<WorkContext | null> {
  const headers = await authHeaders();
  if (!headers) return null;
  try {
    const res = await fetch(`${API_BASE}/api/work-context`, { headers, cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as WorkContext;
  } catch {
    return null;
  }
}

/** Switch to another place (null = the agency). */
export async function switchWorkContext(
  organizationId: string | null
): Promise<{ ok: true; ctx: WorkContext } | { ok: false; error: string }> {
  const headers = await authHeaders();
  if (!headers) return { ok: false, error: "You're signed out. Sign in again." };
  try {
    const res = await fetch(`${API_BASE}/api/work-context`, {
      method: "POST",
      headers,
      body: JSON.stringify({ organizationId }),
    });
    const json = (await res.json().catch(() => ({}))) as WorkContext & { error?: string };
    if (!res.ok) return { ok: false, error: json.error ?? "Couldn't switch right now." };
    return { ok: true, ctx: json };
  } catch {
    return { ok: false, error: "Can't reach MinuteFlow right now. Try again in a moment." };
  }
}

/** Whether an assigned task (by its organization_id) belongs to the place picked now. */
export function inPlace(taskOrgId: string | null | undefined, place: WorkPlace | null): boolean {
  if (!place) return true; // not known yet: show everything rather than nothing
  return (taskOrgId ?? null) === place.id;
}

/** A client team's own Quick Pick actions, as the client turned them on. */
export interface ClientQuickPick {
  organizationId: string;
  orgName: string;
  message: boolean;
  planning: boolean;
}

/** Quick Pick settings of the client team picked now (same read the web dashboard makes). */
export async function fetchClientQuickPick(userId: string, organizationId: string): Promise<ClientQuickPick | null> {
  try {
    const rows = await query<
      { organization_id: string; organizations: { name: string; quick_pick_message: boolean; quick_pick_planning: boolean } | null }[]
    >("organization_members", {
      filters:
        `va_id=eq.${userId}&organization_id=eq.${organizationId}&status=eq.active` +
        `&select=organization_id,organizations(name,quick_pick_message,quick_pick_planning)`,
    });
    const org = rows[0]?.organizations;
    if (!org) return null;
    return {
      organizationId,
      orgName: org.name,
      message: org.quick_pick_message,
      planning: org.quick_pick_planning,
    };
  } catch {
    return null;
  }
}
