import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Automation } from "@opencode/schema/automation"
import { ProjectID } from "@opencode/schema/project-id"
import { AutomationLifecycle } from "@opencode/core/automation/lifecycle"

const MINUTE = 60_000
const start = Date.parse("2026-10-26T12:00:00Z")
const at = (minutes: number) => start + minutes * MINUTE
const every = (value: string) => ({ type: "every" as const, every: value })
const watchTrigger = { type: "event" as const, server: "ci", event: "build.changed" }
const agent = Agent.ID.make("build")

const timerPlan = (trigger: AutomationLifecycle.TimerTrigger, firstDue?: number) =>
  AutomationLifecycle.TimerPlan.make({ trigger, ...(firstDue !== undefined && { firstDue }) })
const watchPlan = AutomationLifecycle.WatchPlan.make({ trigger: watchTrigger, agent })

const created = (plan: AutomationLifecycle.Plan, extra?: { readonly expiresAt?: number; readonly state?: null }) =>
  AutomationLifecycle.create(
    {
      id: Automation.ID.make("aut_test"),
      projectID: ProjectID.make("prj_test"),
      directory: "/project",
      name: "test",
      tz: "UTC",
      action: { type: "code", code: "return" },
      ...(extra?.expiresAt !== undefined && { expiresAt: extra.expiresAt }),
      plan,
      state: null,
    },
    start,
  )

const change = (
  plan: AutomationLifecycle.Plan,
  extra?: Partial<Pick<AutomationLifecycle.Change, "expires" | "expiresAt" | "state">>,
): AutomationLifecycle.Change => ({
  name: "test",
  tz: "UTC",
  action: { type: "code", code: "return" },
  plan,
  ...extra,
})

const scheduled = (record: AutomationLifecycle.Record, now: number) =>
  AutomationLifecycle.claim(record, AutomationLifecycle.ScheduledRun.make({ now }))
const delivered = (record: AutomationLifecycle.Record, cursor: string | null) =>
  AutomationLifecycle.claim(record, AutomationLifecycle.EventRun.make({ cursor }))

const required = <A>(value: A | undefined): A => {
  if (value === undefined) throw new Error("expected a value")
  return value
}

describe("AutomationLifecycle", () => {
  test("round-trips timers and watches through their row", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    const watch = created(watchPlan)
    for (const record of [timer, watch]) {
      const row = { ...AutomationLifecycle.encode(record), state: record.state }
      expect(AutomationLifecycle.decode(row)).toEqual(Result.succeed(record))
    }
    expect(AutomationLifecycle.encode(timer)).toMatchObject({
      status: "active",
      next_due_at: at(10),
      event_position: null,
    })
    expect(AutomationLifecycle.encode(watch)).toMatchObject({
      status: "active",
      next_due_at: null,
      event_position: { agent, cursor: null },
    })
  })

  test("refuses rows the model can't hold", () => {
    const timer = AutomationLifecycle.encode(created(timerPlan(every("10 minutes"), at(10))))
    const watch = AutomationLifecycle.encode(created(watchPlan))
    expect(Result.isFailure(AutomationLifecycle.decode({ ...timer, next_due_at: null }))).toBe(true)
    expect(Result.isFailure(AutomationLifecycle.decode({ ...timer, status: "paused", next_due_at: null }))).toBe(true)
    expect(Result.isFailure(AutomationLifecycle.decode({ ...watch, event_position: null }))).toBe(true)
    expect(
      Result.isFailure(
        AutomationLifecycle.decode({ ...timer, trigger: { type: "weekly" } as unknown as Automation.Trigger }),
      ),
    ).toBe(true)
    // A finished timer's leftover due time is dropped rather than shown.
    const done = AutomationLifecycle.decode({ ...timer, status: "done" })
    expect(Result.isSuccess(done) && AutomationLifecycle.nextDue(done.success.schedule)).toBeUndefined()
  })

  test("claims a scheduled slot only once it is due and past its retry time", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    expect(scheduled(timer, at(9))).toBeUndefined()
    expect(scheduled(timer, at(10))).toMatchObject({ runCount: 0, trigger: every("10 minutes"), due: at(10) })
    const deferred = required(AutomationLifecycle.defer(timer, 0, at(20), { lastOutcome: "disabled" }, at(10)))
    expect(scheduled(deferred, at(15))).toBeUndefined()
    expect(scheduled(deferred, at(20))).toBeDefined()
    expect(AutomationLifecycle.claim(timer, AutomationLifecycle.ManualRun.make({}))).toBeDefined()
    expect(delivered(timer, "a")).toBeUndefined()
    const watch = created(watchPlan)
    expect(AutomationLifecycle.claim(watch, AutomationLifecycle.ManualRun.make({}))).toBeUndefined()
    expect(delivered(watch, "a")).toBeDefined()
    expect(scheduled(required(AutomationLifecycle.pause(timer, at(1))), at(10))).toBeUndefined()
  })

  test("settles a run: counts it, skips missed slots and finishes at the end", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    const run = required(scheduled(timer, at(10)))
    const settled = required(AutomationLifecycle.settle(timer, run, { ended: at(25), ran: at(10) }))
    expect(settled.history).toMatchObject({ runCount: 1, lastRunAt: at(10) })
    expect(settled.schedule.lifecycle).toEqual(AutomationLifecycle.TimerActive.make({ nextDue: at(30) }))
    // The same run can't be recorded twice.
    expect(AutomationLifecycle.settle(settled, run, { ended: at(25), ran: at(10) })).toBeUndefined()

    const once = created(timerPlan({ type: "at", at: new Date(at(10)).toISOString() }, at(10)))
    const ran = AutomationLifecycle.settle(once, required(scheduled(once, at(10))), { ended: at(10), ran: at(10) })
    expect(ran?.schedule.lifecycle._tag).toBe("Done")

    const expiring = created(timerPlan(every("10 minutes"), at(10)), { expiresAt: at(15) })
    const last = AutomationLifecycle.settle(expiring, required(scheduled(expiring, at(10))), { ended: at(10) })
    expect(last?.schedule.lifecycle._tag).toBe("Done")

    const manual = required(AutomationLifecycle.claim(timer, AutomationLifecycle.ManualRun.make({})))
    const now = required(AutomationLifecycle.settle(timer, manual, { ended: at(3), ran: at(3) }))
    expect(AutomationLifecycle.nextDue(now.schedule)).toBe(at(10))
  })

  test("a run recorded after a pause keeps the automation paused; one that didn't happen isn't recorded", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    const run = required(scheduled(timer, at(10)))
    const paused = required(AutomationLifecycle.pause(timer, at(10)))
    expect(AutomationLifecycle.settle(paused, run, { ended: at(10), note: { lastOutcome: "skipped" } })).toBeUndefined()
    const settled = required(AutomationLifecycle.settle(paused, run, { ended: at(10), ran: at(10) }))
    expect(settled.schedule.lifecycle).toEqual(AutomationLifecycle.TimerPaused.make({ nextDue: at(20) }))
  })

  test("an edit during a run wins what it changed, and the run still moves past its slot", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    const run = required(scheduled(timer, at(10)))

    // A new trigger keeps its own schedule; the run is still counted.
    const retimed = AutomationLifecycle.edit(timer, change(timerPlan(every("1 hour"), at(70))), at(10))
    expect(retimed.schedule.trigger).toEqual(every("1 hour"))
    const afterRetime = required(AutomationLifecycle.settle(retimed, run, { ended: at(10), ran: at(10), done: true }))
    expect(afterRetime.history.runCount).toBe(1)
    expect(afterRetime.schedule.lifecycle).toEqual(AutomationLifecycle.TimerActive.make({ nextDue: at(70) }))

    // New state wins over the run's; the rest advances.
    const restated = AutomationLifecycle.edit(
      timer,
      change(timerPlan(every("10 minutes"), at(20)), { state: 1 }),
      at(10),
    )
    const afterState = required(AutomationLifecycle.settle(restated, run, { ended: at(10), ran: at(10), state: 2 }))
    expect(afterState.state).toBe(1)
    expect(AutomationLifecycle.nextDue(afterState.schedule)).toBe(at(20))

    // A new expiry decides whether another slot follows.
    const extended = AutomationLifecycle.edit(
      { ...timer, expiresAt: at(15) },
      change(timerPlan(every("10 minutes"), at(20)), { expires: "in 1 hour", expiresAt: at(70) }),
      at(10),
    )
    const afterExpiry = required(AutomationLifecycle.settle(extended, run, { ended: at(10), ran: at(10) }))
    expect(AutomationLifecycle.nextDue(afterExpiry.schedule)).toBe(at(20))
  })

  test("edits keep the schedule unless they replace the trigger or restart a finished automation", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    const deferred = required(AutomationLifecycle.defer(timer, 0, at(30), { lastOutcome: "failed" }, at(10)))
    const renamed = AutomationLifecycle.edit(deferred, change(timerPlan(every("10 minutes"), at(25))), at(15))
    expect(renamed.schedule.trigger).toEqual(every("10 minutes"))
    expect(renamed.schedule.lifecycle).toEqual(AutomationLifecycle.TimerActive.make({ nextDue: at(10) }))

    const paused = required(AutomationLifecycle.pause(timer, at(1)))
    const replaced = AutomationLifecycle.edit(paused, change(timerPlan(every("1 hour"), at(61))), at(1))
    expect(replaced.schedule.lifecycle).toEqual(AutomationLifecycle.TimerPaused.make({ nextDue: at(61) }))

    const done = required(
      AutomationLifecycle.settle(timer, required(scheduled(timer, at(10))), { ended: at(10), ran: at(10), done: true }),
    )
    expect(
      AutomationLifecycle.edit(done, change(timerPlan(every("10 minutes"), at(20))), at(10)).schedule.lifecycle._tag,
    ).toBe("Done")
    const restarted = AutomationLifecycle.edit(
      done,
      change(timerPlan(every("10 minutes"), at(20)), { expires: false }),
      at(10),
    )
    expect(restarted.schedule.lifecycle).toEqual(AutomationLifecycle.TimerActive.make({ nextDue: at(20) }))

    const once = { type: "at" as const, at: new Date(at(10)).toISOString() }
    const fired = AutomationLifecycle.settle(
      created(timerPlan(once, at(10))),
      required(scheduled(created(timerPlan(once, at(10))), at(10))),
      {
        ended: at(10),
        ran: at(10),
      },
    )
    const kept = AutomationLifecycle.edit(required(fired), change(timerPlan(once), { expires: false }), at(11))
    expect(kept.schedule.lifecycle._tag).toBe("Done")
  })

  test("a watch moves its cursor per event and starts from now when it starts again", () => {
    const watch = created(watchPlan, { expiresAt: at(10) })
    const moved = required(AutomationLifecycle.settle(watch, required(delivered(watch, "a")), { ended: at(1) }))
    expect(moved.schedule.lifecycle).toEqual(AutomationLifecycle.WatchActive.make({ cursor: "a" }))
    expect(moved.updated).toBe(watch.updated)

    expect(AutomationLifecycle.expire(moved, at(9))).toBeUndefined()
    const expired = required(AutomationLifecycle.expire(moved, at(10)))
    expect(expired.schedule.lifecycle).toEqual(AutomationLifecycle.WatchDone.make({ cursor: "a" }))
    expect(expired.history.lastOutcome).toBe("expired")

    const revived = AutomationLifecycle.edit(expired, change(watchPlan, { expires: false }), at(11))
    expect(revived.schedule.lifecycle).toEqual(AutomationLifecycle.WatchActive.make({ cursor: null }))

    const disabled = required(AutomationLifecycle.defer(moved, 0, at(60), { lastOutcome: "disabled" }, at(1)))
    expect(disabled.schedule.lifecycle).toEqual(AutomationLifecycle.WatchActive.make({ cursor: null, retryAt: at(60) }))
  })

  test("resumes at the next slot, runs a missed `at` once late, and finishes past expiry", () => {
    const timer = required(AutomationLifecycle.pause(created(timerPlan(every("10 minutes"), at(10))), at(1)))
    expect(AutomationLifecycle.resume(timer, at(5))?.schedule.lifecycle).toEqual(
      AutomationLifecycle.TimerActive.make({ nextDue: at(10) }),
    )
    expect(AutomationLifecycle.resume(timer, at(35))?.schedule.lifecycle).toEqual(
      AutomationLifecycle.TimerActive.make({ nextDue: at(40) }),
    )
    const once = required(
      AutomationLifecycle.pause(created(timerPlan({ type: "at", at: new Date(at(10)).toISOString() }, at(10))), at(1)),
    )
    expect(AutomationLifecycle.resume(once, at(35))?.schedule.lifecycle).toEqual(
      AutomationLifecycle.TimerActive.make({ nextDue: at(10) }),
    )
    expect(AutomationLifecycle.resume({ ...timer, expiresAt: at(30) }, at(35))?.schedule.lifecycle._tag).toBe("Done")
  })

  test("a timer expires only once its slot is late", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)), { expiresAt: at(5) })
    expect(AutomationLifecycle.expire(timer, at(10))).toBeUndefined()
    expect(AutomationLifecycle.expire(timer, at(11))?.schedule.lifecycle._tag).toBe("Done")
  })

  test("a run that can't go on pauses unless another run was recorded since", () => {
    const timer = created(timerPlan(every("10 minutes"), at(10)))
    const failed = required(AutomationLifecycle.pause(timer, at(10), { runCount: 0, reason: "gone" }))
    expect(failed.schedule.lifecycle._tag).toBe("Paused")
    expect(failed.history).toMatchObject({ lastOutcome: "failed", lastOutput: "gone" })
    expect(AutomationLifecycle.pause(timer, at(10), { runCount: 1, reason: "gone" })).toBeUndefined()
  })

  test("an expiry must leave the automation a run", () => {
    const plan = timerPlan(every("10 minutes"), at(10))
    expect(AutomationLifecycle.expiresFirst(undefined, { plan, expiresAt: at(5) }, start)).toBe(true)
    expect(AutomationLifecycle.expiresFirst(undefined, { plan, expiresAt: at(10) }, start)).toBe(false)
    const timer = created(plan)
    // An edit that keeps the trigger and expiry isn't checked again.
    expect(AutomationLifecycle.expiresFirst({ ...timer, expiresAt: at(5) }, { plan, expiresAt: at(5) }, start)).toBe(
      false,
    )
    expect(AutomationLifecycle.expiresFirst(timer, { plan, expiresAt: at(5), expires: "in 5 minutes" }, start)).toBe(
      true,
    )
  })
})
