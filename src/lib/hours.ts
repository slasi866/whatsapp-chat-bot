/**
 * Opening hours.
 *
 * Every tenant could already store them, but nothing read the field: the bot
 * answered "jam berapa buka?" only if a document happened to say so, and a
 * handover at two in the morning promised an agent who would not appear until
 * nine. Both are the same missing fact, so it is parsed once here and used in
 * the prompt and in the handover message.
 *
 * The stored value is JSON and was never schema'd, so parsing stays forgiving:
 * a day may be a string ("09:00-17:00"), a list of ranges, or absent, and the
 * zone defaults to Jakarta.
 */

export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

export interface Range {
  from: string;
  to: string;
}

export interface BusinessHours {
  timeZone: string;
  days: Record<Day, Range[]>;
}

const DAYS: Day[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const DAY_LABEL: Record<Day, string> = {
  mon: 'Senin', tue: 'Selasa', wed: 'Rabu', thu: 'Kamis', fri: 'Jumat', sat: 'Sabtu', sun: 'Minggu',
};

/** Accepts the spellings people actually type for a weekday key. */
const DAY_ALIASES: Record<string, Day> = {
  mon: 'mon', monday: 'mon', senin: 'mon',
  tue: 'tue', tues: 'tue', tuesday: 'tue', selasa: 'tue',
  wed: 'wed', weds: 'wed', wednesday: 'wed', rabu: 'wed',
  thu: 'thu', thur: 'thu', thurs: 'thu', thursday: 'thu', kamis: 'thu',
  fri: 'fri', friday: 'fri', jumat: 'fri', "jum'at": 'fri',
  sat: 'sat', saturday: 'sat', sabtu: 'sat',
  sun: 'sun', sunday: 'sun', minggu: 'sun', ahad: 'sun',
};

const TIME = /^([0-2]?\d)[.:]([0-5]\d)$/;

function parseTime(value: string): string | null {
  const match = value.trim().match(TIME);
  if (!match) return null;
  const hour = Number(match[1]);
  if (hour > 24) return null;
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}

/** "09:00-17:00", "09.00 - 17.00", or a closed marker. */
function parseRange(value: unknown): Range[] {
  if (Array.isArray(value)) return value.flatMap((item) => parseRange(item));
  if (value && typeof value === 'object') {
    const record = value as { from?: unknown; to?: unknown; open?: unknown; close?: unknown };
    const from = parseTime(String(record.from ?? record.open ?? ''));
    const to = parseTime(String(record.to ?? record.close ?? ''));
    return from && to ? [{ from, to }] : [];
  }
  const text = String(value ?? '').trim();
  if (!text || /^(tutup|libur|closed|off|-)$/i.test(text)) return [];
  if (/^(24\s*jam|24h|always|buka)$/i.test(text)) return [{ from: '00:00', to: '24:00' }];
  return text.split(',').flatMap((part) => {
    const [from, to] = part.split(/\s*(?:-|–|sampai|s\/d|hingga)\s*/);
    const start = parseTime(from ?? '');
    const end = parseTime(to ?? '');
    return start && end ? [{ from: start, to: end }] : [];
  });
}

/** Returns null when nothing usable is configured, so callers can stay silent. */
export function parseBusinessHours(raw: string | null | undefined): BusinessHours | null {
  if (!raw?.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;

  const record = value as Record<string, unknown>;
  const source = (record.days && typeof record.days === 'object' ? record.days : record) as Record<string, unknown>;
  const timeZone = typeof record.tz === 'string' && record.tz.trim()
    ? record.tz.trim()
    : typeof record.timezone === 'string' && record.timezone.trim() ? record.timezone.trim() : 'Asia/Jakarta';

  const days = Object.fromEntries(DAYS.map((day) => [day, [] as Range[]])) as Record<Day, Range[]>;
  let any = false;
  for (const [key, entry] of Object.entries(source)) {
    const day = DAY_ALIASES[key.trim().toLowerCase()];
    if (!day) continue;
    const ranges = parseRange(entry);
    if (ranges.length) any = true;
    days[day] = ranges;
  }
  return any ? { timeZone, days } : null;
}

/** The tenant's local wall clock, which is the only clock customers care about. */
function localParts(hours: BusinessHours, at: Date): { day: Day; minutes: number; label: string } {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: hours.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
  const day = DAY_ALIASES[String(parts.weekday ?? '').toLowerCase()] ?? 'mon';
  const hour = Number(parts.hour ?? '0');
  const minute = Number(parts.minute ?? '0');
  return { day, minutes: hour * 60 + minute, label: `${parts.hour}:${parts.minute}` };
}

function toMinutes(time: string): number {
  const [hour, minute] = time.split(':').map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

export function isOpenAt(hours: BusinessHours, at: Date = new Date()): boolean {
  const { day, minutes } = localParts(hours, at);
  return hours.days[day].some((range) => minutes >= toMinutes(range.from) && minutes < toMinutes(range.to));
}

/** One line per day, for the system prompt and for the console to show back. */
export function describeHours(hours: BusinessHours): string {
  const lines = DAYS.map((day) => {
    const ranges = hours.days[day];
    const value = ranges.length ? ranges.map((range) => `${range.from}-${range.to}`).join(', ') : 'tutup';
    return `${DAY_LABEL[day]}: ${value}`;
  });
  return `${lines.join('; ')} (zona waktu ${hours.timeZone})`;
}

/**
 * When the next shift starts, phrased for a customer: "besok pukul 09:00".
 * Returns null when the week holds no opening at all.
 */
export function nextOpening(hours: BusinessHours, at: Date = new Date()): string | null {
  const { day, minutes } = localParts(hours, at);
  const start = DAYS.indexOf(day);
  for (let offset = 0; offset < 8; offset++) {
    const candidate = DAYS[(start + offset) % 7]!;
    for (const range of hours.days[candidate]) {
      const opensAt = toMinutes(range.from);
      if (offset === 0 && opensAt <= minutes) continue;
      if (offset === 0) return `hari ini pukul ${range.from}`;
      if (offset === 1) return `besok pukul ${range.from}`;
      return `${DAY_LABEL[candidate]} pukul ${range.from}`;
    }
  }
  return null;
}

/**
 * What the bot should tell someone it is handing to a human. Inside opening
 * hours an agent is around; outside them, saying when is the difference
 * between a customer who waits and one who leaves.
 */
export function handoverTiming(raw: string | null | undefined, at: Date = new Date()): string | null {
  const hours = parseBusinessHours(raw);
  if (!hours) return null;
  if (isOpenAt(hours, at)) return null;
  const next = nextOpening(hours, at);
  return next ? `Di luar jam operasional. Tim kami akan membalas ${next}.` : null;
}
