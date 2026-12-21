import { describe, expect, it } from "vitest";
import { AGENCY_PLACE, filterToPlace, inPlace, peopleInPlace, placeFromBoardScope, sessionForPlace } from "./workPlace";

const TEAM = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

/** Records the filter calls a Supabase query builder would get. */
function fakeQuery() {
  const calls: Array<[string, string, string | null]> = [];
  const q = {
    calls,
    is(column: string, value: null) {
      calls.push(["is", column, value]);
      return q;
    },
    eq(column: string, value: string) {
      calls.push(["eq", column, value]);
      return q;
    },
  };
  return q;
}

describe("placeFromBoardScope", () => {
  it("is the agency when not working for a client", () => {
    expect(placeFromBoardScope({ clientOnly: false, orgIds: [] })).toEqual(AGENCY_PLACE);
  });
  it("is the client team that was picked", () => {
    expect(placeFromBoardScope({ clientOnly: true, orgIds: [TEAM] })).toEqual({ agency: false, orgId: TEAM });
  });
  it("is nowhere (not the agency) for a client-only VA with no team left", () => {
    expect(placeFromBoardScope({ clientOnly: true, orgIds: [] })).toEqual({ agency: false, orgId: null });
  });
});

describe("inPlace", () => {
  it("agency keeps only untagged rows", () => {
    expect(inPlace(AGENCY_PLACE, null)).toBe(true);
    expect(inPlace(AGENCY_PLACE, undefined)).toBe(true);
    expect(inPlace(AGENCY_PLACE, TEAM)).toBe(false);
  });
  it("a client team keeps only its own rows", () => {
    const place = { agency: false, orgId: TEAM };
    expect(inPlace(place, TEAM)).toBe(true);
    expect(inPlace(place, OTHER)).toBe(false);
    expect(inPlace(place, null)).toBe(false);
  });
  it("nowhere keeps nothing", () => {
    expect(inPlace({ agency: false, orgId: null }, null)).toBe(false);
  });
  it("no place (client login) keeps everything", () => {
    expect(inPlace(null, TEAM)).toBe(true);
    expect(inPlace(null, null)).toBe(true);
  });
});

describe("filterToPlace", () => {
  it("agency → organization_id is null", () => {
    const q = fakeQuery();
    filterToPlace(q, AGENCY_PLACE);
    expect(q.calls).toEqual([["is", "organization_id", null]]);
  });
  it("client team → organization_id = team", () => {
    const q = fakeQuery();
    filterToPlace(q, { agency: false, orgId: TEAM });
    expect(q.calls).toEqual([["eq", "organization_id", TEAM]]);
  });
  it("nowhere → a filter that matches no row", () => {
    const q = fakeQuery();
    filterToPlace(q, { agency: false, orgId: null });
    expect(q.calls).toEqual([["eq", "organization_id", "00000000-0000-0000-0000-000000000000"]]);
  });
  it("no place → untouched", () => {
    const q = fakeQuery();
    filterToPlace(q, null);
    expect(q.calls).toEqual([]);
  });
  it("can filter another column", () => {
    const q = fakeQuery();
    filterToPlace(q, { agency: false, orgId: TEAM }, "assigned_tasks.organization_id");
    expect(q.calls).toEqual([["eq", "assigned_tasks.organization_id", TEAM]]);
  });
});

describe("peopleInPlace", () => {
  const people = [{ id: "a" }, { id: "b" }, { id: "c" }];
  it("agency leaves the list to the screen's own rule", () => {
    expect(peopleInPlace(people, AGENCY_PLACE, null)).toEqual(people);
  });
  it("client team keeps only its members", () => {
    expect(peopleInPlace(people, { agency: false, orgId: TEAM }, new Set(["b"]))).toEqual([{ id: "b" }]);
  });
  it("client team with no member list shows no one", () => {
    expect(peopleInPlace(people, { agency: false, orgId: TEAM }, null)).toEqual([]);
  });
  it("no place leaves the list alone", () => {
    expect(peopleInPlace(people, null, null)).toEqual(people);
  });
});

describe("sessionForPlace", () => {
  const working = { clocked_in: true, active_task: { name: "x" }, active_org_id: TEAM as string | null };
  it("keeps a session working for this place", () => {
    expect(sessionForPlace(working, { agency: false, orgId: TEAM })).toBe(working);
  });
  it("shows someone working for another place as not clocked in", () => {
    expect(sessionForPlace(working, AGENCY_PLACE)).toEqual({ ...working, clocked_in: false, active_task: null });
  });
  it("agency sessions show at the agency, not on a client team", () => {
    const agency = { ...working, active_org_id: null };
    expect(sessionForPlace(agency, AGENCY_PLACE)).toBe(agency);
    expect(sessionForPlace(agency, { agency: false, orgId: TEAM }).clocked_in).toBe(false);
  });
});
