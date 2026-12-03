import { createClient } from "@/lib/supabase/server";
import { hasBroadAdminAccess } from "@/lib/financialAccess";
import { workShareToken } from "@/lib/workShareLink";

export const dynamic = "force-dynamic";

/** GET /api/projects/share-link — admin-only: the external read-only link to
 *  the Objectives & Operations list (see src/app/shared/work/[token]). */
export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { data: profile } = await supabase.from("profiles").select("role, department").eq("id", user.id).single();
  if (!hasBroadAdminAccess(profile)) return Response.json({ error: "Forbidden" }, { status: 403 });

  const origin = new URL(request.url).origin;
  return Response.json({ url: `${origin}/shared/work/${workShareToken()}` });
}
