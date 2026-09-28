import { describe, expect, it } from 'vitest';
import {
  describeHours, handoverTiming, isOpenAt, nextOpening, parseBusinessHours,
} from '../src/lib/hours';

/** 09:00-17:00 on weekdays, half day Saturday, closed Sunday, Jakarta time. */
const WEEKDAYS = JSON.stringify({
  tz: 'Asia/Jakarta',
  mon: '09:00-17:00', tue: '09:00-17:00', wed: '09:00-17:00', thu: '09:00-17:00',
  fri: '09:00-17:00', sat: '09:00-13:00', sun: 'tutup',
});

/** 2026-09-28 is a Monday; times below are UTC, so add 7 hours for Jakarta. */
const monday09 = new Date('2026-09-28T02:00:00Z');
const monday18 = new Date('2026-09-28T11:00:00Z');
const sunday10 = new Date('2026-09-27T03:00:00Z');
const saturday14 = new Date('2026-09-26T07:00:00Z');

describe('parseBusinessHours', () => {
  it('reads a simple per-day map and defaults the zone to Jakarta', () => {
    const hours = parseBusinessHours(WEEKDAYS)!;
    expect(hours.timeZone).toBe('Asia/Jakarta');
    expect(hours.days.mon).toEqual([{ from: '09:00', to: '17:00' }]);
    expect(hours.days.sun).toEqual([]);
  });

  it('accepts Indonesian day names, dots, and a nested days object', () => {
    const hours = parseBusinessHours(JSON.stringify({
      timezone: 'Asia/Makassar', days: { senin: '08.30-16.00', sabtu: ['09:00-12:00', '13:00-15:00'] },
    }))!;
    expect(hours.timeZone).toBe('Asia/Makassar');
    expect(hours.days.mon).toEqual([{ from: '08:30', to: '16:00' }]);
    expect(hours.days.sat).toHaveLength(2);
  });

  it('accepts an object range and a 24-hour marker', () => {
    const hours = parseBusinessHours(JSON.stringify({ mon: { open: '07:00', close: '22:00' }, tue: '24 jam' }))!;
    expect(hours.days.mon).toEqual([{ from: '07:00', to: '22:00' }]);
    expect(hours.days.tue).toEqual([{ from: '00:00', to: '24:00' }]);
  });

  it('returns null for empty, broken, or meaningless values', () => {
    expect(parseBusinessHours(null)).toBeNull();
    expect(parseBusinessHours('bukan json')).toBeNull();
    expect(parseBusinessHours('{"mon":"tutup"}')).toBeNull();
  });
});

describe('isOpenAt', () => {
  const hours = parseBusinessHours(WEEKDAYS)!;

  it('is open during the shift and closed after it', () => {
    expect(isOpenAt(hours, monday09)).toBe(true);
    expect(isOpenAt(hours, monday18)).toBe(false);
  });

  it('is closed on a day with no hours', () => {
    expect(isOpenAt(hours, sunday10)).toBe(false);
  });

  it('respects a shorter Saturday', () => {
    expect(isOpenAt(hours, saturday14)).toBe(false);
  });
});

describe('nextOpening', () => {
  const hours = parseBusinessHours(WEEKDAYS)!;

  it('points at tomorrow once today is over', () => {
    expect(nextOpening(hours, monday18)).toBe('besok pukul 09:00');
  });

  it('skips a closed day and names the weekday', () => {
    expect(nextOpening(hours, sunday10)).toBe('besok pukul 09:00');
    expect(nextOpening(hours, saturday14)).toBe('Senin pukul 09:00');
  });

  it('points at later today when a shift is still ahead', () => {
    expect(nextOpening(hours, new Date('2026-09-28T00:00:00Z'))).toBe('hari ini pukul 09:00');
  });
});

describe('handoverTiming', () => {
  it('stays silent during opening hours, because an agent is there', () => {
    expect(handoverTiming(WEEKDAYS, monday09)).toBeNull();
  });

  it('tells the customer when a human will answer', () => {
    expect(handoverTiming(WEEKDAYS, monday18)).toBe('Di luar jam operasional. Tim kami akan membalas besok pukul 09:00.');
  });

  it('stays silent when no hours are configured', () => {
    expect(handoverTiming(null, monday18)).toBeNull();
  });
});

describe('describeHours', () => {
  it('lists every day and the zone, for the prompt', () => {
    const text = describeHours(parseBusinessHours(WEEKDAYS)!);
    expect(text).toContain('Senin: 09:00-17:00');
    expect(text).toContain('Minggu: tutup');
    expect(text).toContain('Asia/Jakarta');
  });
});
