import { beforeEach, describe, expect, it, vi } from "vitest";

// What each table answers in the current test, whatever filters are chained on.
let tables: Record<string, unknown> = {};

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from(table: string) {
      const rows = tables[table] ?? null;
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "not", "gte", "order", "update", "in", "limit"]) q[m] = () => q;
      q.single = async () => ({ data: Array.isArray(rows) ? rows[0] ?? null : rows, error: null });
      q.maybeSingle = q.single;
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null });
      return q;
    },
  }),
}));

const vaMessages: { topic: string; message: string }[] = [];
const opsMessages: string[] = [];
vi.mock("./vaNotify", () => ({
  notifyVaPrivately: async (o: { topic: string; message: string }) => {
    vaMessages.push({ topic: o.topic, message: o.message });
  },
}));
vi.mock("./telegram", () => ({
  sendTelegram: async (_channel: string, text: string) => {
    opsMessages.push(text);
  },
  esc: (s: string) => s,
}));

import { checkStaticScreens } from "./staticScreen";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const candidate = {
  user_id: "neil",
  category: "Task",
  isBreak: false,
  log_id: 1,
  logStartTime: minutesAgo(30),
};
const profile = { full_name: "Neil Pascual", username: "neil", telegram_chat_id: 1, screen_static_warned_at: null };

beforeEach(() => {
  vaMessages.length = 0;
  opsMessages.length = 0;
});

describe("screen activity alert", () => {
  it("no screenshots and the desktop app is NOT checking in → the VA is told to check the desktop app", async () => {
    tables = { task_screenshots: [], profiles: profile, desktop_heartbeats: { last_seen: minutesAgo(40) }, extension_heartbeats: null };
    await checkStaticScreens([candidate], []);
    expect(vaMessages).toHaveLength(1);
    expect(vaMessages[0].message).toContain("Your screenshots have stopped");
    expect(vaMessages[0].message).toContain("open the MinuteFlow desktop app");
    expect(vaMessages[0].message).not.toMatch(/extension/i);
  });

  it("no screenshots but the desktop app IS checking in → the VA is not bothered; ops is told", async () => {
    tables = { task_screenshots: [], profiles: profile, desktop_heartbeats: { last_seen: minutesAgo(1) }, extension_heartbeats: null };
    await checkStaticScreens([candidate], []);
    expect(vaMessages).toHaveLength(0);
    expect(opsMessages[0]).toContain("desktop app is still checking in");
  });

  it("someone not moved over yet: a live extension still counts as connected", async () => {
    tables = { task_screenshots: [], profiles: profile, desktop_heartbeats: null, extension_heartbeats: { last_seen: minutesAgo(1) } };
    await checkStaticScreens([candidate], []);
    expect(vaMessages).toHaveLength(0);
  });

  it("identical screenshots → the 'quick check' message names the desktop app, not the extension", async () => {
    const same = "hash";
    tables = {
      task_screenshots: [
        { image_hash: same, created_at: minutesAgo(14) },
        { image_hash: same, created_at: minutesAgo(9) },
        { image_hash: same, created_at: minutesAgo(1) },
      ],
      profiles: profile,
    };
    await checkStaticScreens([candidate], []);
    expect(vaMessages).toHaveLength(1);
    expect(vaMessages[0].message).toContain("Quick check on your screenshots");
    expect(vaMessages[0].message).toContain("MinuteFlow desktop app is open");
    expect(vaMessages[0].message).not.toMatch(/extension/i);
  });
});
