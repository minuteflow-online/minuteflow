import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/sendEmail", () => ({ sendResendEmailAlways: vi.fn() }));
vi.mock("@/lib/notifyOne", () => ({ notifyOne: vi.fn() }));

import { canBeCoadmin, canJoinClientTeam, readAddVaInput, readInviteExtras } from "./orgInvites";

describe("readInviteExtras", () => {
  it("accepts the staff pop-up's employment types and a trimmed note", () => {
    expect(readInviteExtras({ employment_type: "part_time", message: "  Welcome aboard!  " })).toEqual({
      employmentType: "part_time",
      message: "Welcome aboard!",
    });
  });
  it("blank fields become null", () => {
    expect(readInviteExtras({ employment_type: "", message: "   " })).toEqual({ employmentType: null, message: null });
    expect(readInviteExtras({})).toEqual({ employmentType: null, message: null });
  });
  it("refuses a made-up employment type and an over-long note", () => {
    expect(readInviteExtras({ employment_type: "boss" })).toHaveProperty("error");
    expect(readInviteExtras({ message: "x".repeat(1001) })).toHaveProperty("error");
  });
});

describe("readAddVaInput", () => {
  const ok = { email: " Ana@Example.com ", password: "secret1", username: "ana_v", full_name: " Ana Reyes ", department: "Marketing", position: "" };
  it("tidies a good form: lower-case email, trimmed name, blank position → null", () => {
    expect(readAddVaInput(ok)).toEqual({
      email: "ana@example.com",
      password: "secret1",
      username: "ana_v",
      fullName: "Ana Reyes",
      department: "Marketing",
      position: null,
    });
  });
  it("needs every required field, like staff Add VA", () => {
    for (const key of ["email", "password", "username", "full_name"]) {
      expect(readAddVaInput({ ...ok, [key]: "" })).toHaveProperty("error");
    }
  });
  it("refuses a bad email, a short password and a username with spaces or symbols", () => {
    expect(readAddVaInput({ ...ok, email: "not-an-email" })).toHaveProperty("error");
    expect(readAddVaInput({ ...ok, password: "12345" })).toHaveProperty("error");
    expect(readAddVaInput({ ...ok, username: "ana reyes" })).toHaveProperty("error");
    expect(readAddVaInput({ ...ok, username: "ana%" })).toHaveProperty("error");
  });
});

describe("canBeCoadmin", () => {
  it("lets any active founder, staff or VA account co-admin a client's team", () => {
    for (const role of ["founder", "va", "admin", "manager", "coordinator", "specialist"]) {
      expect(canBeCoadmin({ role, is_active: true })).toBe(true);
    }
  });

  it("refuses client logins, switched-off accounts and missing profiles", () => {
    expect(canBeCoadmin({ role: "client", is_active: true })).toBe(false);
    expect(canBeCoadmin({ role: "va", is_active: false })).toBe(false);
    expect(canBeCoadmin(null)).toBe(false);
    expect(canBeCoadmin({ role: null })).toBe(false);
  });
});

describe("canJoinClientTeam", () => {
  it("lets VAs and staff be invited", () => {
    for (const role of ["va", "admin", "manager", "coordinator", "specialist"]) {
      expect(canJoinClientTeam({ role, is_active: true })).toBe(true);
    }
  });
  it("never invites clients, the Founder, or turned-off accounts", () => {
    expect(canJoinClientTeam({ role: "client" })).toBe(false);
    expect(canJoinClientTeam({ role: "founder" })).toBe(false);
    expect(canJoinClientTeam({ role: "ceo" })).toBe(false);
    expect(canJoinClientTeam({ role: "va", is_active: false })).toBe(false);
    expect(canJoinClientTeam(null)).toBe(false);
  });
});
