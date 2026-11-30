import { CINEMA_HUB_TIMEZONE } from './cinema.constants';

const HUB_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: CINEMA_HUB_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDateAsUtc(isoDate: string): Date {
  return new Date(`${isoDate}T00:00:00Z`);
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` of `now` in the Cinema hub's timezone (Lisbon). */
export function cinemaHubToday(now: Date = new Date()): string {
  const parts = HUB_DATE_FORMAT.formatToParts(now);
  const partOf = (partType: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === partType)?.value ?? '';
  return `${partOf('year')}-${partOf('month')}-${partOf('day')}`;
}

/** The Monday on or before `isoDate`, as `YYYY-MM-DD`. */
export function mondayOf(isoDate: string): string {
  const date = parseIsoDateAsUtc(isoDate);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - daysSinceMonday);
  return formatUtcDate(date);
}

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const date = parseIsoDateAsUtc(value);
  return !Number.isNaN(date.getTime()) && formatUtcDate(date) === value;
}

export function isMonday(isoDate: string): boolean {
  return isIsoDate(isoDate) && parseIsoDateAsUtc(isoDate).getUTCDay() === 1;
}

/** The Monday of the programme week that is running now in Lisbon. */
export function currentProgrammeWeekStart(now: Date = new Date()): string {
  return mondayOf(cinemaHubToday(now));
}
