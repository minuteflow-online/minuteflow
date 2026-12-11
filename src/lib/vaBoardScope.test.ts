import { describe, expect, it } from "vitest";
import { generalBoardScope, vaBoardScope } from "./clientAdminAccess";

// A tiny stand-in for the service client: each table answers with fixed rows,
// whatever filters are chained on.
function fakeAdmin(tables: Record<string, unknown>) {
  return {
    from(table: string) {
      const rows = tables[table] ?? null;
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "not", "is", "limit", "in", "order"]) q[m] = () => q;
      q.maybeSingle = async () => ({ data: Array.isArray(rows) ? rows[0] ?? null : rows });
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows });
      return q;
    },
  } as unknown as Parameters<typeof vaBoardScope>[0];
}

const A = "org-a";
const B = "org-b";
const va = (opts: { clientOnly?: boolean; orgs?: string[]; active?: string | null }) =>
  fakeAdmin({
    profiles: { role: "va" },
    invitations: opts.clientOnly ? { id: 1 } : null,
    organization_members: (opts.orgs ?? []).map((id) => ({ organization_id: id })),
    sessions: { active_org_id: opts.active ?? null },
    organizations: [
      { id: B, name: "Beta Co" },
      { id: A, name: "Alpha Co" },
    ],
  });

describe("vaBoardScope (client switcher)", () => {
  it("agency VA with no client teams: agency only", async () => {
    expect(await vaBoardScope(va({}), "u")).toEqual({ clientOnly: false, orgIds: [] });
  });

  it("agency VA on a client team, agency picked: agency only, no client work", async () => {
    expect(await vaBoardScope(va({ orgs: [A] }), "u")).toEqual({ clientOnly: false, orgIds: [] });
  });

  it("agency VA working in a client team: that team only, no agency", async () => {
    expect(await vaBoardScope(va({ orgs: [A, B], active: B }), "u")).toEqual({ clientOnly: true, orgIds: [B] });
  });

  it("a stale pick (no longer on that team) falls back to the agency", async () => {
    expect(await vaBoardScope(va({ orgs: [A], active: "gone" }), "u")).toEqual({ clientOnly: false, orgIds: [] });
  });

  it("client-only VA never gets the agency; nothing picked → first team by name", async () => {
    expect(await vaBoardScope(va({ clientOnly: true, orgs: [B, A] }), "u")).toEqual({ clientOnly: true, orgIds: [A] });
    expect(await vaBoardScope(va({ clientOnly: true, orgs: [A, B], active: B }), "u")).toEqual({ clientOnly: true, orgIds: [B] });
    expect(await vaBoardScope(va({ clientOnly: true, orgs: [] }), "u")).toEqual({ clientOnly: true, orgIds: [] });
  });

  it("General board follows the current place", async () => {
    expect(await generalBoardScope(va({ orgs: [A] }), "u", { role: "va" })).toEqual({ agency: true, orgIds: [] });
    expect(await generalBoardScope(va({ orgs: [A], active: A }), "u", { role: "va" })).toEqual({ agency: false, orgIds: [A] });
  });
});
