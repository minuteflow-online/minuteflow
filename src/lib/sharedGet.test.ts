import { afterEach, describe, expect, it, vi } from "vitest";
import { sharedGet } from "./sharedGet";

afterEach(() => vi.unstubAllGlobals());

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("sharedGet", () => {
  it("shares one request between identical GETs on their way at the same time", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ tasks: [1, 2] })));
    vi.stubGlobal("fetch", fetchMock);
    const [a, b] = await Promise.all([sharedGet("/api/x"), sharedGet("/api/x")]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // each caller can read its own copy
    expect(await a.json()).toEqual({ tasks: [1, 2] });
    expect(await b.json()).toEqual({ tasks: [1, 2] });
  });

  it("fetches fresh data once the earlier response has arrived", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({})));
    vi.stubGlobal("fetch", fetchMock);
    await sharedGet("/api/x");
    await sharedGet("/api/x");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not share between different URLs", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({})));
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([sharedGet("/api/x"), sharedGet("/api/y")]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("passes a network failure to every waiting caller and then tries again", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(() => Promise.resolve(jsonResponse({ ok: 1 })));
    vi.stubGlobal("fetch", fetchMock);
    const results = await Promise.allSettled([sharedGet("/api/x"), sharedGet("/api/x")]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    const again = await sharedGet("/api/x");
    expect(await again.json()).toEqual({ ok: 1 });
  });
});
