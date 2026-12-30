// Ported from the Clock in src/components/TopNav.tsx: today's date and a
// live clock in the org's timezone, under the app name, same as the website's
// top bar ("Wednesday, December 30" / "4:51:59 AM EST").
import { useEffect, useState } from "react";

function timezoneAbbr(timeZone: string): string {
  const parts = new Date().toLocaleTimeString("en-US", { timeZone, timeZoneName: "short" });
  return parts.split(" ").pop() || "";
}

export default function HeaderClock({ timezone }: { timezone: string }) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");

  useEffect(() => {
    const abbr = timezoneAbbr(timezone);
    function update() {
      const now = new Date();
      setDate(
        now.toLocaleDateString("en-US", { timeZone: timezone, weekday: "long", month: "long", day: "numeric" })
      );
      setTime(
        now.toLocaleTimeString("en-US", {
          timeZone: timezone,
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          hour12: true,
        }) + " " + abbr
      );
    }
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [timezone]);

  if (!time) return null;

  return (
    <div className="flex flex-col leading-none">
      <span className="font-serif text-[10px] leading-tight text-stone">{date}</span>
      <span className="font-serif text-[11px] leading-none text-bark tabular-nums">{time}</span>
    </div>
  );
}
