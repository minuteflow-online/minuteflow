import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Desktop data layer is a thin PostgREST client; stand in for it so nothing
// here reaches Supabase or minuteflow.click.
const query = vi.fn();
vi.mock("./db", () => ({
  query: (...args: unknown[]) => query(...args),
  ensureAuth: async () => ({ access_token: "tok", user: { id: "va-1" } }),
  PostgrestError: class extends Error {},
}));
vi.mock("./tasks", () => ({ setAssignedTaskStatus: vi.fn(async () => true) }));
vi.mock("./accounts", () => ({ fetchAccountClientMap: async () => ({}) }));

import { inPlace, switchWorkContext, fetchClientQuickPick } from "./workContext";
import { startQuickSwitch, startAdHocTask, endBreak, type Profile, type ActiveTask } from "./clock";
import { startAssignedTask } from "./startTask";
import type { VAAssignedTask } from "./tasks";

const profile = { username: "va", full_name: "VA One", department: null, position: "Full Time" } as unknown as Profile;
const CLIENT = "org-client";

/** The time_logs row the code under test inserted. */
function insertedLog(): Record<string, unknown> {
  const call = query.mock.calls.find(([table, opts]) => table === "time_logs" && opts?.method === "POST");
  expect(call, "a time_logs insert").toBeTruthy();
  return call![1].body as Record<string, unknown>;
}

beforeEach(() => {
  query.mockReset();
  query.mockImplementation(async (table: string, opts?: { method?: string; filters?: string }) => {
    if (table === "time_logs" && opts?.method === "POST") return [{ id: 99 }];
    if (table === "sessions") return [{ id: 1 }];
    if (table === "time_logs" && opts?.filters?.includes("select=organization_id")) return [{ organization_id: CLIENT }];
    return [];
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("inPlace — which assigned tasks show for the place picked", () => {
  it("agency shows agency tasks only", () => {
    expect(inPlace(null, { id: null, name: "Virtual Concierge" })).toBe(true);
    expect(inPlace(CLIENT, { id: null, name: "Virtual Concierge" })).toBe(false);
  });
  it("a client team shows that client's tasks only", () => {
    expect(inPlace(CLIENT, { id: CLIENT, name: "Client Co" })).toBe(true);
    expect(inPlace(null, { id: CLIENT, name: "Client Co" })).toBe(false);
    expect(inPlace("other-client", { id: CLIENT, name: "Client Co" })).toBe(false);
  });
  it("place not known yet: hides nothing", () => {
    expect(inPlace(CLIENT, null)).toBe(true);
    expect(inPlace(null, null)).toBe(true);
  });
});

describe("switchWorkContext", () => {
  it("sends the pick with the desktop's token and returns the new place", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ options: [], current: { id: CLIENT, name: "Client Co" }, canSwitch: true, taskRunning: false }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await switchWorkContext(CLIENT);
    expect(result.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/work-context$/);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(init.body as string)).toEqual({ organizationId: CLIENT });
  });

  it("passes on the server's refusal while a task is running", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "Finish or stop your current task first, then switch." }), { status: 409 })
    ));
    const result = await switchWorkContext(null);
    expect(result).toEqual({ ok: false, error: "Finish or stop your current task first, then switch." });
  });

  it("offline: says so instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network"); }));
    const result = await switchWorkContext(null);
    expect(result.ok).toBe(false);
  });
});

describe("fetchClientQuickPick", () => {
  it("reads the client's own Quick Pick switches", async () => {
    query.mockResolvedValueOnce([
      { organization_id: CLIENT, organizations: { name: "Client Co", quick_pick_message: true, quick_pick_planning: false } },
    ]);
    expect(await fetchClientQuickPick("va-1", CLIENT)).toEqual({
      organizationId: CLIENT,
      orgName: "Client Co",
      message: true,
      planning: false,
    });
  });
});

describe("new time logs carry the place they belong to", () => {
  it("Quick Pick: a client action tags the client; an agency one tags none", async () => {
    await startQuickSwitch("va-1", profile, null, "UTC", {
      category: "Communication", task_name: "Message Client Co", account: "Client Co",
      project: "Client Work", client_name: "Client Co", organization_id: CLIENT,
    });
    expect(insertedLog().organization_id).toBe(CLIENT);

    query.mockClear();
    await startQuickSwitch("va-1", profile, null, "UTC", {
      category: "Planning", task_name: "Planning/Sorting", account: "Virtual Concierge",
      project: "Set-up", client_name: "Toni Colina",
    });
    expect(insertedLog().organization_id).toBeNull();
  });

  it("Log an Activity tags the client picked", async () => {
    await startAdHocTask("va-1", profile, null, "UTC", {
      task_name: "Inbox", category: "Communication", account: "Client Co", project: "Client Work",
      client_name: "Client Co", client_memo: "", organization_id: CLIENT,
    });
    expect(insertedLog().organization_id).toBe(CLIENT);
  });

  it("an assigned task carries its own client", async () => {
    const task = {
      id: 1, va_id: "va-1", status: "on_queue",
      assigned_tasks: { id: 7, task_name: "Client job", account: "Client Co", project: "Client Work", task_detail: null, fixed_pay_task_id: null, organization_id: CLIENT, task_todos: [] },
    } as unknown as VAAssignedTask;
    await startAssignedTask(task, "va-1", profile, null, "UTC");
    expect(insertedLog().organization_id).toBe(CLIENT);
  });

  it("resuming after a break keeps the task's client", async () => {
    const resume = {
      task_name: "Client job", category: "Task", project: "Client Work", account: "Client Co", client_name: "Client Co",
      client_memo: "", internal_memo: "", start_time: new Date().toISOString(), end_time: null, duration_ms: 0,
      logId: "55", _startMs: Date.now(),
    } as ActiveTask;
    await endBreak("va-1", profile, resume, null, "UTC");
    expect(insertedLog().organization_id).toBe(CLIENT);
  });
});
