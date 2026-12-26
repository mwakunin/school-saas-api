/** A school's days are Nairobi's, whatever the computer is set to. */
const ZONE = "Africa/Nairobi";

const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: ZONE });
const dayAndTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: ZONE,
});
/** `2026-05-01` names a day, not an instant, so no zone may move it. */
const plainDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const isoDay = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: ZONE });

/** "4 May 2026", from a date or from an instant. */
export function onDay(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? plainDay.format(new Date(`${value}T00:00:00Z`))
    : day.format(new Date(value));
}

/** "4 May 2026, 14:30" */
export function atTime(value: string): string {
  return dayAndTime.format(new Date(value));
}

/** Today in Nairobi, as a date field wants it. */
export function today(now = new Date()): string {
  return isoDay.format(now);
}

/**
 * The instant to record for a payment received on this day. Today means now;
 * an earlier day is its noon, which is that day in any reading of it.
 */
export function receivedOn(date: string, now = new Date()): string {
  return date === today(now) ? now.toISOString() : new Date(`${date}T12:00:00+03:00`).toISOString();
}
