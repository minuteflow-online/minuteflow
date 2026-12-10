/**
 * Marks work done for a client company (organization_id set) so a VA who works
 * for the agency and clients can tell them apart at a glance. Agency work has
 * no badge. Client work's account is that client company's name.
 */
export default function ClientBadge({
  organizationId,
  clientName,
  compact = false,
}: {
  organizationId: string | null | undefined;
  clientName?: string | null;
  /** Just "Client" (name on hover) — for narrow columns that show the client elsewhere. */
  compact?: boolean;
}) {
  if (!organizationId) return null;
  return (
    <span
      className="shrink-0 whitespace-nowrap text-[10px] font-semibold px-2 py-[2px] rounded-full border bg-slate-blue-soft text-slate-blue border-slate-blue/20"
      title={clientName ? `Client work for ${clientName}` : "Client work"}
    >
      {clientName && !compact ? `Client · ${clientName}` : "Client"}
    </span>
  );
}
