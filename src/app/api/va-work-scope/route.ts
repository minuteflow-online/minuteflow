import { createClient } from "@/lib/supabase/server";
import { serviceClient, vaBoardScope } from "@/lib/clientAdminAccess";

export const dynamic = "force-dynamic";

/**
 * GET /api/va-work-scope — the signed-in VA's work scope for the place they're
 * working in now (client switcher): clientOnly is true while they work in a
 * client team (or always, for a VA who joined through a client's invite), and
 * orgIds is that one team. The dashboard and task forms use it to hide the
 * choices of every other place (agency Quick Pick actions, agency accounts,
 * other client teams). Only ever answers about the caller.
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const scope = await vaBoardScope(serviceClient(), user.id);
  return Response.json(scope);
}
