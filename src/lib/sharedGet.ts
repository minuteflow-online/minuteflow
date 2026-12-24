/**
 * GET a URL, sharing the request with any identical GET that is still on its
 * way. Two parts of a page asking for the same data at the same moment (the
 * Dashboard's task widget and board view, the top-bar switcher and the page's
 * "Working for" lookup) now cost one round trip instead of two. Nothing is
 * cached: once the response has arrived, the next call fetches fresh data, so
 * a refresh after starting or submitting a task still sees the change.
 * Each caller gets its own copy of the response to read.
 */
const inFlight = new Map<string, Promise<Response>>();

export function sharedGet(url: string): Promise<Response> {
  let pending = inFlight.get(url);
  if (!pending) {
    pending = fetch(url, { cache: "no-store" });
    inFlight.set(url, pending);
    const forget = () => {
      if (inFlight.get(url) === pending) inFlight.delete(url);
    };
    pending.then(forget, forget);
  }
  return pending.then((res) => res.clone());
}
