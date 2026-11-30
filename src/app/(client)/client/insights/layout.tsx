import ClientSubNav from "@/components/ClientSubNav";

// Same shape as the staff Insights area (Report / Progress / Time Log / Team switcher).
export default function ClientInsightsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <ClientSubNav
        tabs={[
          { label: "Report", href: "/client/insights", exact: true },
          { label: "Progress", href: "/client/insights/progress" },
          { label: "Time Log", href: "/client/insights/timelog" },
          { label: "Team", href: "/client/insights/team" },
        ]}
      />
      {children}
    </div>
  );
}
