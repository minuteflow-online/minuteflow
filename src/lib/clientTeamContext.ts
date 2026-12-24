/**
 * One shared request for /api/client-admin/team-context (the client team's
 * timezone + people). Many parts of a client page need it at once — the top
 * clock, the admin clock, the board, the activity log, the team sidebar … —
 * and each used to fetch it on its own (11 identical requests on the client
 * Home). Callers that ask at the same time share one request, and the answer
 * is reused for a short while so a page's widgets don't each refetch it.
 * Resolves to null when the request fails or is refused, like the old
 * `r.ok ? r.json() : null` calls did.
 */
export interface ClientTeamContext {
  timezone?: string;
  people?: unknown[];
}

const REUSE_MS = 30_000;
let cached: { at: number; promise: Promise<ClientTeamContext | null> } | null = null;

export function fetchClientTeamContext<T extends ClientTeamContext = ClientTeamContext>(): Promise<T | null> {
  const now = Date.now();
  if (cached && now - cached.at < REUSE_MS) return cached.promise as Promise<T | null>;
  const promise = fetch("/api/client-admin/team-context", { cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<ClientTeamContext>) : null))
    .catch(() => null)
    .then((d) => {
      // Don't keep a failure around: the next caller tries again.
      if (d === null && cached?.promise === promise) cached = null;
      return d;
    });
  cached = { at: now, promise };
  return promise as Promise<T | null>;
}

/** For tests: forget the shared answer. */
export function resetClientTeamContextCache(): void {
  cached = null;
}
