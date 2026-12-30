/**
 * The cron text of a watch job: five fields of numbers, `*`, lists, ranges,
 * and steps. Timber expands it so the app never parses cron. Pure.
 *
 * Standard cron runs on either day when both the day of month and the day of
 * week are restricted, which five lists cannot say, so one of them must be `*`.
 * A time then matches when all five lists hold it.
 */

export interface CronSchedule {
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  /** 0 to 6, Sunday first. The text may also write Sunday as 7. */
  weekdays: number[];
}

const FIELDS = [
  { list: "minutes", name: "minute", min: 0, max: 59 },
  { list: "hours", name: "hour", min: 0, max: 23 },
  { list: "days", name: "day of month", min: 1, max: 31 },
  { list: "months", name: "month", min: 1, max: 12 },
  { list: "weekdays", name: "day of week", min: 0, max: 7 },
] as const;
type Field = typeof FIELDS[number];

/** One comma item: `*`, `a`, or `a-b`, with an optional `/step` on `*` and `a-b`. */
const ITEM = /^(?:\*|([0-9]{1,2})(?:-([0-9]{1,2}))?)(?:\/([0-9]{1,2}))?$/u;

/** The values one item names, or null when it is not valid for the field. */
function itemValues(item: string, field: Field): number[] | null {
  const match = ITEM.exec(item);
  if (!match) return null;
  const [, first, last, step] = match;
  // A step needs a range to step through: `5/15` means different things to different crons.
  if (step !== undefined && first !== undefined && last === undefined) return null;
  const [from, to] = first === undefined ? [field.min, field.max] : [Number(first), Number(last ?? first)];
  return stepped(from, to, Number(step ?? 1), field);
}

/** Every `by`th number from `from` to `to`; null when the field cannot hold them. */
function stepped(from: number, to: number, by: number, field: Field): number[] | null {
  if (from < field.min || to > field.max || from > to || by < 1 || by > field.max) return null;
  return Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, index) => from + index * by);
}

/** A field's values, sorted, with Sunday written as 7 folded to 0; null when an item is not valid. */
function fieldValues(text: string, field: Field): number[] | null {
  const items = text.split(",").map(item => itemValues(item, field));
  if (items.some(values => values === null)) return null;
  const values = (items as number[][]).flat().map(value => field.list === "weekdays" ? value % 7 : value);
  return [...new Set(values)].sort((a, b) => a - b);
}

/** The expanded schedule, or why the text is refused, worded to follow the setting's name. */
export function parseCron(text: string): CronSchedule | string {
  const parts = text.trim().split(/ +/u);
  if (parts.length !== FIELDS.length) return "must have five fields: minute, hour, day of month, month, and day of week.";
  const schedule: CronSchedule = { minutes: [], hours: [], days: [], months: [], weekdays: [] };
  for (const [index, field] of FIELDS.entries()) {
    const values = fieldValues(parts[index]!, field);
    if (values === null) return `has a bad ${field.name} field: use numbers from ${field.min} to ${field.max}, *, lists, ranges, and steps.`;
    schedule[field.list] = values;
  }
  if (parts[2] !== "*" && parts[4] !== "*") return "restricts both the day of month and the day of week; leave one of them as *.";
  return schedule;
}
