import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decideCaptureApp, isAppleDeviceUA, captureAppFor, captureBannerText } from "./captureApp";

const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const WIN_CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

/** A stand-in client returning a desktop heartbeat row (or not) and a desktop screenshot count. */
function fakeClient(heartbeat: boolean, shots: number, fail = false): SupabaseClient {
  const result = (data: unknown, count?: number) => ({ data, count, error: fail ? new Error("x") : null });
  const chain = (final: unknown) => {
    const c: Record<string, unknown> = {};
    for (const k of ["select", "eq", "like", "gte"]) c[k] = () => c;
    c.maybeSingle = async () => final;
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(final).then(res);
    return c;
  };
  return {
    from: (table: string) =>
      table === "desktop_heartbeats" ? chain(result(heartbeat ? { user_id: "u" } : null)) : chain(result(null, shots)),
  } as unknown as SupabaseClient;
}

describe("isAppleDeviceUA", () => {
  it("spots Mac and iPhone browsers, not Windows", () => {
    expect(isAppleDeviceUA(MAC_SAFARI)).toBe(true);
    expect(isAppleDeviceUA(IPHONE)).toBe(true);
    expect(isAppleDeviceUA(WIN_CHROME)).toBe(false);
    expect(isAppleDeviceUA(undefined)).toBe(false);
  });
});

describe("decideCaptureApp", () => {
  it("desktop heartbeat → desktop", () => {
    expect(decideCaptureApp({ hasDesktopHeartbeat: true, recentDesktopShots: 0 })).toBe("desktop");
  });
  it("desktop screenshots but no heartbeat (old desktop build, Shem) → desktop", () => {
    expect(decideCaptureApp({ hasDesktopHeartbeat: false, recentDesktopShots: 451 })).toBe("desktop");
  });
  it("never used the desktop app (Flordeliz) → extension", () => {
    expect(decideCaptureApp({ hasDesktopHeartbeat: false, recentDesktopShots: 0 })).toBe("extension");
  });
  it("Apple device → extension, whatever else is true", () => {
    expect(decideCaptureApp({ hasDesktopHeartbeat: true, recentDesktopShots: 9, appleDevice: true })).toBe("extension");
  });
});

describe("captureAppFor", () => {
  it("reads both signals", async () => {
    expect(await captureAppFor(fakeClient(false, 0), "u")).toBe("extension");
    expect(await captureAppFor(fakeClient(true, 0), "u")).toBe("desktop");
    expect(await captureAppFor(fakeClient(false, 3), "u")).toBe("desktop");
  });
  it("can't tell → desktop (the default), never a wrong 'extension' nag", async () => {
    expect(await captureAppFor(fakeClient(false, 0, true), "u")).toBe("desktop");
  });
});

describe("captureBannerText", () => {
  it("extension users hear about the extension, desktop users about the desktop app", () => {
    expect(captureBannerText("extension", "sce-login")).toMatch(/extension/);
    expect(captureBannerText("extension", "sce-login")).not.toMatch(/desktop/);
    expect(captureBannerText("desktop", "sce")).toMatch(/desktop app/);
    expect(captureBannerText("desktop", "sce")).not.toMatch(/extension/);
  });
});
