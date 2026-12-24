import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientTeamContext, resetClientTeamContextCache } from "./clientTeamContext";

function okResponse(body: unknown) {
  return { ok: true, json: () => Promise.resolve(body) } as unknown as Response;
}

afterEach(() => {
  resetClientTeamContextCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("fetchClientTeamContext", () => {
  it("shares one request between callers asking at the same time", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ timezone: "Asia/Manila", people: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const results = await Promise.all([fetchClientTeamContext(), fetchClientTeamContext(), fetchClientTeamContext()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r?.timezone === "Asia/Manila")).toBe(true);
  });

  it("asks again once the shared answer is old", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ timezone: "UTC" }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchClientTeamContext();
    vi.advanceTimersByTime(31_000);
    await fetchClientTeamContext();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives null on a refused request and does not keep the failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false } as Response)
      .mockResolvedValueOnce(okResponse({ timezone: "UTC" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchClientTeamContext()).toBeNull();
    expect((await fetchClientTeamContext())?.timezone).toBe("UTC");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives null when the network fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await fetchClientTeamContext()).toBeNull();
  });
});
