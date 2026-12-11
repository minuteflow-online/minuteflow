import { describe, it, expect } from "vitest";
import { formatAgenda, formatRecap, type QueueTask, type TackledTask } from "@/lib/shiftAgenda";

// Shem's real queue is four rows called "System Setup" and two called
// "WebUpdate Revision". The memo is the only thing telling them apart, which
// is why these lists lead with it.

function task(over: Partial<QueueTask> = {}): QueueTask {
  return {
    id: 1,
    task_detail: "Do Bug Investigation for AAO",
    task_name: "System Setup",
    account: "Virtual Concierge",
    project: "Systems and Operations",
    status: "on_queue",
    planned_minutes: 240,
    todos: 0,
    todosDone: 0,
    ...over,
  };
}

function tackled(over: Partial<TackledTask> = {}): TackledTask {
  return { ...task(), workedMs: 60 * 60_000, submitted: false, ...over };
}

describe("formatAgenda", () => {
  it("leads with the memo, not the task label", () => {
    const out = formatAgenda([task()])!;
    expect(out).toContain("Do Bug Investigation for AAO");
    expect(out).not.toContain("System Setup");
  });

  it("puts account, project, budget and to-dos on their own line", () => {
    const out = formatAgenda([task({ todos: 3 })])!;
    expect(out).toContain("Virtual Concierge / Systems and Operations · 4h · 3 to-dos");
  });

  it("totals the projected time across the queue", () => {
    const out = formatAgenda([task({ planned_minutes: 240 }), task({ id: 2, planned_minutes: 90 })])!;
    expect(out).toContain("2 tasks · 5h 30m projected");
  });

  it("says nothing about projected time when no task carries a budget", () => {
    // Most of Neil's and Rhealin's queues have none; "0m projected" would be
    // a statement about the data, not the day.
    const out = formatAgenda([task({ planned_minutes: null })])!;
    expect(out).toContain("1 task");
    expect(out).not.toContain("projected");
  });

  it("separates in progress from not started", () => {
    const out = formatAgenda([
      task({ id: 1, status: "in_progress", task_detail: "Already going" }),
      task({ id: 2, status: "on_queue", task_detail: "Not begun" }),
    ])!;
    expect(out.indexOf("In progress")).toBeLessThan(out.indexOf("Already going"));
    expect(out.indexOf("Not started")).toBeLessThan(out.indexOf("Not begun"));
    expect(out.indexOf("Already going")).toBeLessThan(out.indexOf("Not started"));
  });

  it("caps a long queue rather than printing all of it", () => {
    // Rhealin has 24 open. A 24-item message is one nobody reads.
    const many = Array.from({ length: 24 }, (_, i) => task({ id: i, task_detail: `Task ${i}` }));
    const out = formatAgenda(many)!;
    expect(out).toContain("24 tasks");
    expect(out).toContain("…and 12 more");
  });

  it("says nothing at all when the queue is empty", () => {
    expect(formatAgenda([])).toBeNull();
  });

  it("omits account and project when the task has neither", () => {
    const out = formatAgenda([task({ account: null, project: null, planned_minutes: null })])!;
    expect(out).not.toContain(" / ");
  });
});

describe("formatRecap", () => {
  it("shows both halves of the status", () => {
    const out = formatRecap([
      tackled({ status: "in_progress", submitted: true, task_detail: "Half done" }),
      tackled({ id: 2, status: "on_queue", submitted: false, task_detail: "Untouched since" }),
    ])!;
    expect(out).toContain("In progress/Submitted");
    expect(out).toContain("Complete/Not submitted");
  });

  it("counts tasks tackled and how many were submitted", () => {
    const out = formatRecap([
      tackled({ submitted: true }),
      tackled({ id: 2, submitted: true }),
      tackled({ id: 3, submitted: false }),
    ])!;
    expect(out).toContain("Tasks tackled</b> — 3 · 2 submitted");
  });

  it("splits time between submitted and still to submit", () => {
    const out = formatRecap([
      tackled({ submitted: true, workedMs: 2 * 3_600_000 }),
      tackled({ id: 2, submitted: false, workedMs: 45 * 60_000 }),
    ])!;
    expect(out).toContain("Submitted <b>2h</b>");
    expect(out).toContain("To submit <b>45m</b>");
  });

  it("shows to-dos completed out of the total", () => {
    const out = formatRecap([tackled({ todos: 4, todosDone: 1 })])!;
    expect(out).toContain("1/4 to-dos");
  });

  it("says nothing when no task was touched", () => {
    expect(formatRecap([])).toBeNull();
  });
});
