import { generalBoardScope, mentionScopeForProject, orgPeopleIds } from "@/lib/clientAdminAccess";
import { createClient } from "@/lib/supabase/server";
import { canAccessProject, serviceClient } from "@/lib/projectAccess";
import { notifyMentions } from "@/lib/notifyMentions";
import { fetchAttachmentsByTargets } from "@/lib/messageAttachments";
import { richTextToPlain } from "@/lib/richText";

export const dynamic = "force-dynamic";

const authorSelect = "id, full_name, username, avatar_url";

// Bearer-token fallback for the desktop app (no browser cookies to present —
// see src/lib/supabase/server.ts's createClient() doc and PR #167). A web
// request never sends this header, so the cookie-based path is unaffected.
async function requireUser(request: Request) {
  const bearerToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || undefined;
  const supabase = await createClient(bearerToken);
  const { data: { user } } = await supabase.auth.getUser(bearerToken);
  if (!user) return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  // full_name/username are only for the @mention notification text below
  // (see POST) — canAccessProject/hasBroadAdminAccess elsewhere in this file
  // only ever look at .role, so adding these is additive and safe.
  const { data: profile } = await supabase.from("profiles").select("role, full_name, username, organization_id").eq("id", user.id).single();
  return { user, profile };
}

/**
 * GET /api/project-messages?projectId=<uuid>
 * List posts (newest first) for one Operation/Objective, each with its
 * comments and author profile. Access gated by canAccessProject — same rule
 * every project-scoped surface uses.
 */
export async function GET(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return auth.error;
  const { user, profile } = auth;

  const { searchParams } = new URL(request.url);
  const projectId = searchParams.get("projectId");
  const general = searchParams.get("general") === "1";
  const archived = searchParams.get("archived") === "1";
  if (!projectId && !general) {
    return Response.json({ error: "projectId is required" }, { status: 400 });
  }

  const supabase = serviceClient();
  // General is one board per team: the agency's (organization_id NULL) and
  // one per client team. Everyone sees only the board(s) they belong to.
  const board = !projectId ? await generalBoardScope(supabase, user.id, profile) : null;
  if (board && !board.agency && board.orgIds.length === 0) {
    return Response.json({ messages: [] });
  }
  // A general topic hangs off no project, so there is no project membership to
  // check — the board is the whole team by definition.
  if (projectId && !(await canAccessProject(supabase, profile, user.id, projectId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  let listQuery = supabase
    .from("project_messages")
    .select(
      `id, project_id, organization_id, author_id, title, body, category, pinned, created_at, updated_at, edited_at,
       author:profiles!project_messages_author_id_fkey(${authorSelect}),
       project_message_comments(id, body, author_id, created_at, edited_at,
         author:profiles!project_message_comments_author_id_fkey(${authorSelect}))`
    )
    [general ? "is" : "eq"]("project_id", general ? null : projectId)
    .is("deleted_at", null)
    .filter("archived_at", archived ? "not.is" : "is", null)
    .order("pinned", { ascending: false })
    .order("created_at", { ascending: false });
  if (board) {
    const orgList = board.orgIds.join(",");
    listQuery = board.agency && board.orgIds.length > 0
      ? listQuery.or(`organization_id.is.null,organization_id.in.(${orgList})`)
      : board.agency
      ? listQuery.is("organization_id", null)
      : listQuery.in("organization_id", board.orgIds);
  }
  const { data, error } = await listQuery;

  if (error) return Response.json({ error: error.message }, { status: 500 });

  // Drop soft-deleted comments and sort each post's thread oldest-first,
  // without a second round trip.
  const withSortedComments = (data ?? []).map((m) => ({
    ...m,
    project_message_comments: (m.project_message_comments ?? [])
      .slice()
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()),
  }));

  // Attachments, batched in two queries (one per target type) rather than
  // one per topic/comment — a board with fifty threads would otherwise be
  // fifty extra round trips.
  const messageIds = withSortedComments.map((m) => m.id);
  const commentIds = withSortedComments.flatMap((m) => m.project_message_comments.map((c) => c.id));
  const [attachmentsByMessage, attachmentsByComment] = await Promise.all([
    fetchAttachmentsByTargets(supabase, "project_message", messageIds),
    fetchAttachmentsByTargets(supabase, "project_message_comment", commentIds),
  ]);

  const messages = withSortedComments.map((m) => ({
    ...m,
    attachments: attachmentsByMessage.get(String(m.id)) ?? [],
    project_message_comments: m.project_message_comments.map((c) => ({
      ...c,
      attachments: attachmentsByComment.get(String(c.id)) ?? [],
    })),
  }));

  // The boards this person can post a General topic to — the composer shows
  // a picker when there's more than one (an agency VA on a client team).
  let boards: Array<{ id: string | null; name: string }> | undefined;
  if (board) {
    const { data: orgs } = board.orgIds.length
      ? await supabase.from("organizations").select("id, name").in("id", board.orgIds)
      : { data: [] as Array<{ id: string; name: string }> };
    boards = [
      ...(board.agency ? [{ id: null, name: "Agency General" }] : []),
      ...(orgs ?? []).map((o) => ({ id: o.id as string, name: o.name as string })),
    ];
  }

  return Response.json({ messages, boards });
}

/**
 * POST /api/project-messages
 * body: { project_id, title, body, category? }
 * Posting is limited to the same canAccessProject rule as reading — the
 * project's assigned VAs, its creator, and admins.
 */
export async function POST(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return auth.error;
  const { user, profile } = auth;

  const body = (await request.json()) as {
    project_id?: string;
    title?: string;
    body?: string;
    category?: string | null;
    /** General topics only: which board — null = the agency's, an org id = that client team's. Omitted = the poster's own default. */
    organization_id?: string | null;
  };
  // No project_id is a general topic: it belongs to the team board rather than
  // to an objective or operation, and anyone signed in can start one.
  const projectId = body.project_id ?? null;
  const title = body.title?.trim();
  const content = body.body?.trim();
  if (!title) return Response.json({ error: "title is required" }, { status: 400 });
  if (!content) return Response.json({ error: "body is required" }, { status: 400 });

  const supabase = serviceClient();
  // A General topic goes on the poster's own board: the agency's for agency
  // staff, their team's for a client or a client-only VA.
  let boardOrgId: string | null = null;
  if (!projectId) {
    const board = await generalBoardScope(supabase, user.id, profile);
    if (body.organization_id !== undefined) {
      // An explicit pick — must be a board this person is actually on.
      const wanted = body.organization_id;
      if (wanted === null ? !board.agency : !board.orgIds.includes(wanted)) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      boardOrgId = wanted;
    } else if (!board.agency) {
      if (board.orgIds.length === 0) return Response.json({ error: "Forbidden" }, { status: 403 });
      boardOrgId = board.orgIds[0];
    }
  }
  if (projectId && !(await canAccessProject(supabase, profile, user.id, projectId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { data, error } = await supabase
    .from("project_messages")
    .insert({
      project_id: projectId,
      organization_id: boardOrgId,
      author_id: user.id,
      title,
      body: content,
      category: body.category?.trim() || null,
    })
    .select(`id, project_id, author_id, title, body, category, pinned, created_at, updated_at, author:profiles!project_messages_author_id_fkey(${authorSelect})`)
    .single();

  if (error) return Response.json({ error: error.message }, { status: 400 });

  const p = profile as { full_name?: string | null; username?: string | null } | null;
  await notifyMentions({
    // A page Objective can be formatted (HTML); mention the visible text only.
    text: richTextToPlain(content),
    senderId: user.id,
    senderName: p?.full_name || p?.username || "Someone",
    context: `“${title}”`,
    // A client team's board or objective only ever pings that team.
    restrictToIds: boardOrgId ? await orgPeopleIds(supabase, boardOrgId) : await mentionScopeForProject(supabase, projectId),
  });

  return Response.json({ message: { ...data, project_message_comments: [] } }, { status: 201 });
}

/**
 * PATCH /api/project-messages?id=<uuid>
 * body: { title?, body?, category?, pinned? }
 * Author may edit their own post; admins may edit or pin any post. Pinning
 * specifically is admin-only — a VA can't pin their own post to the top.
 */
export async function PATCH(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return auth.error;
  const { user, profile } = auth;
  const { hasBroadAdminAccess } = await import("@/lib/financialAccess");
  const isAdmin = hasBroadAdminAccess(profile);

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  const supabase = serviceClient();
  const { data: existing } = await supabase
    .from("project_messages")
    .select("author_id")
    .eq("id", id)
    .maybeSingle();
  if (!existing) return Response.json({ error: "Message not found" }, { status: 404 });
  if (!isAdmin && existing.author_id !== user.id) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = (await request.json()) as {
    title?: string;
    body?: string;
    category?: string | null;
    pinned?: boolean;
    archived?: boolean;
  };

  // Archiving files a topic out of the way. Unlike trashing it stays readable
  // to everyone, in the Archived view, and anyone who could archive it can put
  // it back.
  if (body.archived !== undefined) {
    const { data, error } = await supabase
      .from("project_messages")
      .update({ archived_at: body.archived ? new Date().toISOString() : null })
      .eq("id", id)
      .select("id, archived_at")
      .single();
    if (error) return Response.json({ error: error.message }, { status: 400 });
    return Response.json({ message: data });
  }
  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
  // Only a change to the words counts as an edit — pinning or recategorising
  // does not make the post say something different.
  if (body.title !== undefined || body.body !== undefined) {
    updates.edited_at = new Date().toISOString();
  }
  if (body.title !== undefined) updates.title = body.title.trim();
  if (body.body !== undefined) updates.body = body.body.trim();
  if (body.category !== undefined) updates.category = body.category?.trim() || null;
  if (body.pinned !== undefined) {
    if (!isAdmin) return Response.json({ error: "Only admins can pin a post" }, { status: 403 });
    updates.pinned = Boolean(body.pinned);
  }

  const { data, error } = await supabase
    .from("project_messages")
    .update(updates)
    .eq("id", id)
    .select(`id, project_id, author_id, title, body, category, pinned, created_at, updated_at, author:profiles!project_messages_author_id_fkey(${authorSelect})`)
    .single();

  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ message: data });
}

/**
 * DELETE /api/project-messages?id=<uuid>
 * Soft delete (deleted_at), same author-or-admin rule as PATCH. Comments
 * stay in place — only the parent post disappears from GET's is("deleted_at",
 * null) filter.
 */
export async function DELETE(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return auth.error;
  const { user, profile } = auth;
  const { hasBroadAdminAccess } = await import("@/lib/financialAccess");
  const isAdmin = hasBroadAdminAccess(profile);

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  const supabase = serviceClient();
  const { data: existing } = await supabase
    .from("project_messages")
    .select("author_id")
    .eq("id", id)
    .maybeSingle();
  if (!existing) return Response.json({ error: "Message not found" }, { status: 404 });
  if (!isAdmin && existing.author_id !== user.id) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { error } = await supabase
    .from("project_messages")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);
  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ ok: true });
}
