import { createClient } from "@/lib/supabase/server";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { canAccessProject, serviceClient } from "@/lib/projectAccess";

export const dynamic = "force-dynamic";

/**
 * Internal notes on an Objective/Operation, each optionally shared with the
 * client (CoVAP manual, Appendix B MF05).
 *
 * project_notes has RLS on and no browser grants — every read and write comes
 * through here, so the "client sees shared notes only" rule lives in one place:
 *   - staff who can open the objective see all its notes and can add one;
 *   - only the note's author or an admin can edit, share/unshare or delete it;
 *   - a client sees only notes marked shared, on their own org's objectives,
 *     and can't write any.
 * Deleting a note sets deleted_at rather than erasing it.
 */

const MAX_BODY = 5000;
const NOTE_SELECT = "id, project_id, author_id, body, shared_with_client, created_at, updated_at";

type NoteRow = {
  id: string;
  project_id: string;
  author_id: string | null;
  body: string;
  shared_with_client: boolean;
  created_at: string;
  updated_at: string;
};

async function loadViewer() {
  const authClient = await createClient();
  const { data: { user } } = await authClient.auth.getUser();
  if (!user) return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  const admin = serviceClient();
  const { data: profile } = await admin
    .from("profiles")
    .select("role, organization_id")
    .eq("id", user.id)
    .maybeSingle();
  return {
    user,
    admin,
    profile,
    isClient: profile?.role === "client",
    isAdmin: hasBroadAdminAccess(profile),
  };
}

async function withAuthors(admin: ReturnType<typeof serviceClient>, notes: NoteRow[], viewerId: string, isAdmin: boolean, isClient: boolean) {
  const ids = [...new Set(notes.map((n) => n.author_id).filter((id): id is string => Boolean(id)))];
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const { data } = await admin.from("profiles").select("id, full_name, username").in("id", ids);
    for (const p of data ?? []) names.set(p.id as string, (p.full_name as string) || (p.username as string) || "Someone");
  }
  return notes.map((n) => ({
    id: n.id,
    body: n.body,
    shared_with_client: n.shared_with_client,
    created_at: n.created_at,
    updated_at: n.updated_at,
    author: n.author_id ? names.get(n.author_id) ?? "Someone" : "Someone",
    canEdit: !isClient && (isAdmin || n.author_id === viewerId),
  }));
}

/** GET /api/projects/notes?projectId=X */
export async function GET(request: Request) {
  const v = await loadViewer();
  if ("error" in v) return v.error;
  const projectId = new URL(request.url).searchParams.get("projectId")?.trim();
  if (!projectId) return Response.json({ error: "projectId is required" }, { status: 400 });
  if (!(await canAccessProject(v.admin, v.profile, v.user.id, projectId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  let query = v.admin
    .from("project_notes")
    .select(NOTE_SELECT)
    .eq("project_id", projectId)
    .is("deleted_at", null)
    .order("created_at", { ascending: false });
  if (v.isClient) query = query.eq("shared_with_client", true);
  const { data, error } = await query;
  if (error) return Response.json({ error: error.message }, { status: 500 });

  return Response.json({ notes: await withAuthors(v.admin, (data ?? []) as NoteRow[], v.user.id, v.isAdmin, v.isClient) });
}

/** POST /api/projects/notes  { projectId, body, shared_with_client? } */
export async function POST(request: Request) {
  const v = await loadViewer();
  if ("error" in v) return v.error;
  if (v.isClient) return Response.json({ error: "Forbidden" }, { status: 403 });

  const input = (await request.json().catch(() => ({}))) as { projectId?: string; body?: string; shared_with_client?: boolean };
  const projectId = input.projectId?.trim();
  const body = input.body?.trim() ?? "";
  if (!projectId) return Response.json({ error: "projectId is required" }, { status: 400 });
  if (!body) return Response.json({ error: "Write something first." }, { status: 400 });
  if (body.length > MAX_BODY) return Response.json({ error: `Keep a note under ${MAX_BODY} characters.` }, { status: 400 });
  if (!(await canAccessProject(v.admin, v.profile, v.user.id, projectId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { data, error } = await v.admin
    .from("project_notes")
    .insert({ project_id: projectId, author_id: v.user.id, body, shared_with_client: input.shared_with_client === true })
    .select(NOTE_SELECT)
    .single();
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const [note] = await withAuthors(v.admin, [data as NoteRow], v.user.id, v.isAdmin, false);
  return Response.json({ note });
}

/** Loads a note the viewer may change (author or admin, and can still open its objective). */
async function loadEditableNote(v: Exclude<Awaited<ReturnType<typeof loadViewer>>, { error: Response }>, id: string | null) {
  if (v.isClient) return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  if (!id) return { error: Response.json({ error: "id is required" }, { status: 400 }) };
  const { data: note } = await v.admin
    .from("project_notes")
    .select("id, project_id, author_id, deleted_at")
    .eq("id", id)
    .maybeSingle();
  if (!note || note.deleted_at) return { error: Response.json({ error: "Note not found" }, { status: 404 }) };
  if (!v.isAdmin && note.author_id !== v.user.id) {
    return { error: Response.json({ error: "Only the person who wrote this note or an admin can change it." }, { status: 403 }) };
  }
  if (!(await canAccessProject(v.admin, v.profile, v.user.id, note.project_id as string))) {
    return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { note };
}

/** PATCH /api/projects/notes?id=X  { body?, shared_with_client? } */
export async function PATCH(request: Request) {
  const v = await loadViewer();
  if ("error" in v) return v.error;
  const found = await loadEditableNote(v, new URL(request.url).searchParams.get("id"));
  if ("error" in found) return found.error;

  const input = (await request.json().catch(() => ({}))) as { body?: string; shared_with_client?: boolean };
  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (input.body !== undefined) {
    const body = input.body.trim();
    if (!body) return Response.json({ error: "Write something first." }, { status: 400 });
    if (body.length > MAX_BODY) return Response.json({ error: `Keep a note under ${MAX_BODY} characters.` }, { status: 400 });
    updates.body = body;
  }
  if (input.shared_with_client !== undefined) updates.shared_with_client = input.shared_with_client === true;

  const { data, error } = await v.admin
    .from("project_notes")
    .update(updates)
    .eq("id", found.note.id)
    .select(NOTE_SELECT)
    .single();
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const [note] = await withAuthors(v.admin, [data as NoteRow], v.user.id, v.isAdmin, false);
  return Response.json({ note });
}

/** DELETE /api/projects/notes?id=X — moves the note to trash (deleted_at). */
export async function DELETE(request: Request) {
  const v = await loadViewer();
  if ("error" in v) return v.error;
  const found = await loadEditableNote(v, new URL(request.url).searchParams.get("id"));
  if ("error" in found) return found.error;

  const { error } = await v.admin
    .from("project_notes")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", found.note.id);
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ ok: true });
}
