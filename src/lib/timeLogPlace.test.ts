import { describe, expect, it } from "vitest";
import { timeLogPlaceScope } from "./timeLogPlace";
import { AGENCY_PLACE } from "./workPlace";

const ME = "me-0000";
const VA = "va-1111";
const TEAM_PLACE = { agency: false, orgId: "11111111-1111-1111-1111-111111111111" };

describe("timeLogPlaceScope", () => {
  it("a VA sees their own logs from every place, with the picker", () => {
    expect(timeLogPlaceScope({ isAdminOrManager: false, selectedVA: "", currentUserId: ME, place: AGENCY_PLACE })).toEqual({
      logsPlace: null,
      pickerAllowed: true,
      personView: false,
    });
  });

  it("an admin on their own log sees every place", () => {
    const s = timeLogPlaceScope({ isAdminOrManager: true, selectedVA: ME, currentUserId: ME, place: AGENCY_PLACE });
    expect(s.logsPlace).toBeNull();
    expect(s.pickerAllowed).toBe(true);
  });

  it("an admin at the agency looking at one person sees that person's every place", () => {
    expect(timeLogPlaceScope({ isAdminOrManager: true, selectedVA: VA, currentUserId: ME, place: AGENCY_PLACE })).toEqual({
      logsPlace: null,
      pickerAllowed: true,
      personView: true,
    });
  });

  it("the team view (everyone) still follows Working for", () => {
    expect(timeLogPlaceScope({ isAdminOrManager: true, selectedVA: "", currentUserId: ME, place: AGENCY_PLACE })).toEqual({
      logsPlace: AGENCY_PLACE,
      pickerAllowed: false,
      personView: false,
    });
  });

  it("an admin working for a client team stays on that team, even for one person", () => {
    expect(timeLogPlaceScope({ isAdminOrManager: true, selectedVA: VA, currentUserId: ME, place: TEAM_PLACE })).toEqual({
      logsPlace: TEAM_PLACE,
      pickerAllowed: false,
      personView: false,
    });
  });

  it("nothing widens while the place is still loading", () => {
    const s = timeLogPlaceScope({ isAdminOrManager: true, selectedVA: VA, currentUserId: ME, place: null });
    expect(s.personView).toBe(false);
    expect(s.pickerAllowed).toBe(false);
  });
});
