import { CliError } from "@wirecat/cli-base"
import { calendarOf, type Notify, type Slot, WEEKDAYS, type Weekday, type When } from "../../background/schedules.js"
import { parseDuration } from "../../domain/duration.js"
import { aheadOf } from "../../services/moment.js"

export interface WhenOptions {
  every?: string
  at?: string[]
  atTime?: string
  notifyOn?: Notify
  deliverTo?: string[]
}

export const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

/** One `--at`: `HH:MM` every day, or weekdays and a time, `mon 09:00` or `mon,fri 09:00`. @experimental */
export const slotsOfAt = (at: string): Slot[] => {
  const [, words, clock = ""] = /^\s*(?:([a-z,]+)\s+)?(\S+)\s*$/i.exec(at) ?? []
  if (!CLOCK.test(clock))
    throw new CliError(
      "validation_error",
      `--at takes HH:MM, or a weekday and HH:MM such as 'mon 09:00' or 'mon,fri 09:00'; not "${at}"`,
    )
  if (words === undefined) return [{ at: clock }]
  return words.split(",").map((word) => {
    const day = word.toLowerCase().slice(0, 3)
    if (!(WEEKDAYS as readonly string[]).includes(day))
      throw new CliError("validation_error", `--at takes a weekday, ${WEEKDAYS.join(", ")}; not "${word}"`)
    return { at: clock, on: day as Weekday }
  })
}

export const whenOf = ({ every, at = [], atTime }: WhenOptions, minimum: number): When => {
  if ([every ?? at[0], atTime].filter(Boolean).length !== 1 || (atTime && at.length > 0)) {
    throw new CliError(
      "validation_error",
      "say when: --every <30m|2h|1d>, --at HH:MM (daily) or --at 'mon HH:MM' (weekly), repeated for more times, or --at-time <30m|2d|ISO time>",
    )
  }
  if (atTime) {
    // As messages send --at-time: a date alone would be its midnight, which nobody means by "send on the 20th".
    const time = aheadOf(atTime, "--at-time", Date.now(), { refuseDate: true, soonest: 0 })
    return { once: new Date(time).toISOString() }
  }
  if (at.length > 0) {
    const when = calendarOf(at.flatMap(slotsOfAt))
    if (every && ("calendar" in when || "weekly" in when || parseDuration(every, "--every") !== 86_400_000)) {
      throw new CliError(
        "validation_error",
        "daily" in when
          ? "--at runs once a day; leave out --every, or use --every 1d"
          : "weekly" in when
            ? "a weekday in --at runs once a week; leave out --every"
            : "--at sets the times; leave out --every",
      )
    }
    return when
  }
  const minutes = parseDuration(every ?? "", "--every") / 60_000
  if (!Number.isInteger(minutes) || minutes < minimum) {
    throw new CliError(
      "validation_error",
      `--every is at least ${minimum} minute${minimum === 1 ? "" : "s"} here, in whole minutes`,
    )
  }
  return { every: minutes }
}
