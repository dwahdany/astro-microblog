/**
 * Is this a day US equity and option markets were open?
 *
 * Needed because the broker issues a statement for an exchange holiday too,
 * with every position carried at the previous day's price. A price bar on such
 * a day would add a day to the return engine's calendar on which nothing
 * traded. Weekends and the regular NYSE holidays are computed here; an
 * unscheduled closure (a day of mourning, a storm) is not known to this file
 * and would simply come through as one flat bar.
 *
 * Dates are ISO `YYYY-MM-DD` strings throughout, handled in UTC so the answer
 * does not depend on where this runs.
 */

const utc = (y, m, d) => new Date(Date.UTC(y, m, d));
const iso = (date) => date.toISOString().slice(0, 10);

/** The n-th (1-based) given weekday of a month; n = -1 means the last one. */
function nthWeekday(year, month, weekday, n) {
  if (n > 0) {
    const first = utc(year, month, 1);
    const offset = (weekday - first.getUTCDay() + 7) % 7;
    return utc(year, month, 1 + offset + 7 * (n - 1));
  }
  const last = utc(year, month + 1, 0);
  const offset = (last.getUTCDay() - weekday + 7) % 7;
  return utc(year, month, last.getUTCDate() - offset);
}

/** A fixed-date holiday is observed on Friday if it falls on Saturday, Monday if on Sunday. */
function observed(year, month, day) {
  const date = utc(year, month, day);
  const k = date.getUTCDay();
  if (k === 6) return utc(year, month, day - 1);
  if (k === 0) return utc(year, month, day + 1);
  return date;
}

/** Easter Sunday (Gregorian), by the anonymous algorithm. */
function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

const cache = new Map();
function holidays(year) {
  if (cache.has(year)) return cache.get(year);
  const goodFriday = easter(year);
  goodFriday.setUTCDate(goodFriday.getUTCDate() - 2);
  const days = [
    observed(year, 0, 1),            // New Year's Day
    nthWeekday(year, 0, 1, 3),       // Martin Luther King Jr. Day
    nthWeekday(year, 1, 1, 3),       // Washington's Birthday
    goodFriday,
    nthWeekday(year, 4, 1, -1),      // Memorial Day
    observed(year, 5, 19),           // Juneteenth (a market holiday since 2022)
    observed(year, 6, 4),            // Independence Day
    nthWeekday(year, 8, 1, 1),       // Labor Day
    nthWeekday(year, 10, 4, 4),      // Thanksgiving
    observed(year, 11, 25),          // Christmas
  ];
  // New Year's Day on a Saturday is NOT observed on the Friday before: that
  // Friday is the last trading day of the old year and the market stays open.
  const set = new Set(days.map(iso).filter((d) => d !== `${year - 1}-12-31`));
  cache.set(year, set);
  return set;
}

export function isWeekday(isoDay) {
  const k = new Date(`${isoDay}T00:00:00Z`).getUTCDay();
  return k !== 0 && k !== 6;
}

export function isUsMarketHoliday(isoDay) {
  return holidays(Number(isoDay.slice(0, 4))).has(isoDay);
}

export function isUsTradingDay(isoDay) {
  return isWeekday(isoDay) && !isUsMarketHoliday(isoDay);
}
