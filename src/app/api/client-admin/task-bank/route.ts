import { requireClientOrgVaIds, serviceClient, isResponse } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";

/**
 * A client's own task bank: their projects and reusable tasks (org_projects,
 * org_task_library). No pay rates — pay stays agency-side. Pinned to the
 * caller's organization; the tables admit no browser login.
 *
 * GET                                                   → { projects, tasks }
 * POST   { kind: "project", name }
 * POST   { kind: "task", task_name, project_id?, details?, category?, planned_minutes? }
 * PATCH  same shapes + id                                → edit
 * DELETE { kind, id }                                    → remove (a project's tasks stay, unfiled)
 */

const CATEGORIES = new Set(["Task", "Communication", "Planning", "Collaboration"]);

type Body = Record<string, unknown> | null;

function projectFields(body: Body): { name: string } | Response {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) return Response.json({ error: "A project name (up to 100 characters) is required." }, { status: 400 });
  return { name };
}

async function taskFields(
  admin: ReturnType<typeof serviceClient>,
  organizationId: string,
  body: Body
): Promise<{ task_name: string; project_id: number | null; details: string | null; category: string; planned_minutes: number | null } | Response> {
  const task_name = typeof body?.task_name === "string" ? body.task_name.trim() : "";
  if (!task_name || task_name.length > 200) return Response.json({ error: "A task name (up to 200 characters) is required." }, { status: 400 });
  const details = typeof body?.details === "string" && body.details.trim() ? body.details.trim().slice(0, 10000) : null;
  const category = typeof body?.category === "string" && CATEGORIES.has(body.category) ? body.category : "Task";
  const mins = Number(body?.planned_minutes);
  const planned_minutes = Number.isFinite(mins) && mins >= 15 && mins <= 1440 ? Math.round(mins) : null;
  let project_id: number | null = null;
  if (body?.project_id != null && body.project_id !== "") {
    const pid = Number(body.project_id);
    const { data: p } = await admin.from("org_projects").select("id").eq("id", pid).eq("organization_id", organizationId).maybeSingle();
    if (!p) return Response.json({ error: "That project isn't in your task bank." }, { status: 400 });
    project_id = pid;
  }
  return { task_name, project_id, details, category, planned_minutes };
}

export async function GET() {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const admin = serviceClient();
  const [{ data: projects, error: pErr }, { data: tasks, error: tErr }] = await Promise.all([
    admin.from("org_projects").select("id, name, sort_order, is_active").eq("organization_id", auth.organizationId).order("sort_order").order("name"),
    admin
      .from("org_task_library")
      .select("id, project_id, task_name, details, category, planned_minutes, sort_order, is_active")
      .eq("organization_id", auth.organizationId)
      .order("sort_order")
      .order("task_name"),
  ]);
  if (pErr || tErr) return Response.json({ error: (pErr ?? tErr)!.message }, { status: 500 });
  return Response.json({ projects: projects ?? [], tasks: tasks ?? [] });
}

export async function POST(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const admin = serviceClient();
  const body = (await request.json().catch(() => null)) as Body;

  if (body?.kind === "project") {
    const f = projectFields(body);
    if (f instanceof Response) return f;
    const { error } = await admin.from("org_projects").insert({ organization_id: auth.organizationId, ...f });
    if (error) {
      return Response.json(
        { error: error.code === "23505" ? "You already have a project with that name." : error.message },
        { status: error.code === "23505" ? 409 : 500 }
      );
    }
    return Response.json({ success: true });
  }
  if (body?.kind === "task") {
    const f = await taskFields(admin, auth.organizationId, body);
    if (f instanceof Response) return f;
    const { error } = await admin.from("org_task_library").insert({ organization_id: auth.organizationId, ...f });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    return Response.json({ success: true });
  }
  return Response.json({ error: "kind must be project or task" }, { status: 400 });
}

export async function PATCH(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const admin = serviceClient();
  const body = (await request.json().catch(() => null)) as Body;
  const id = Number(body?.id);
  if (!Number.isFinite(id)) return Response.json({ error: "id is required" }, { status: 400 });

  const table = body?.kind === "project" ? "org_projects" : body?.kind === "task" ? "org_task_library" : null;
  if (!table) return Response.json({ error: "kind must be project or task" }, { status: 400 });
  const f = table === "org_projects" ? projectFields(body) : await taskFields(admin, auth.organizationId, body);
  if (f instanceof Response) return f;

  const { data, error } = await admin.from(table).update(f).eq("id", id).eq("organization_id", auth.organizationId).select("id");
  if (error) {
    return Response.json(
      { error: error.code === "23505" ? "You already have a project with that name." : error.message },
      { status: error.code === "23505" ? 409 : 500 }
    );
  }
  if (!data?.length) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ success: true });
}

export async function DELETE(request: Request) {
  const auth = await requireClientOrgVaIds();
  if (isResponse(auth)) return auth;
  const body = (await request.json().catch(() => null)) as Body;
  const id = Number(body?.id);
  const table = body?.kind === "project" ? "org_projects" : body?.kind === "task" ? "org_task_library" : null;
  if (!table || !Number.isFinite(id)) return Response.json({ error: "kind and id are required" }, { status: 400 });
  const { data, error } = await serviceClient().from(table).delete().eq("id", id).eq("organization_id", auth.organizationId).select("id");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!data?.length) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ success: true });
}
