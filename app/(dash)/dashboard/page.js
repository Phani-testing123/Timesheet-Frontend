'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';

const apiUrl = (process.env.NEXT_PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
// PDF reader, loaded only when a holiday PDF is imported. The PDF itself never leaves the browser.
const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build';

// -------- browser storage keys --------
const PROFILE_KEY = 'ts_profile_v1';
const WEEKS_KEY = 'ts_weeks_v1'; // { "<monday>": { week_begin, week_end, days, exported } }
const HOLIDAYS_KEY = 'ts_holidays_v1'; // { "YYYY-MM-DD": "Holiday name" }
const SHARED_KEY = 'ts_shared_holidays_v1'; // last list read from the company PDF: { tag, holidays }

// Company holiday list for ALL users: the file public/holidays.pdf in this project.
// Replace that file and push to update everyone. While it does not exist, each user keeps their own list.
const SHARED_PDF_URL = '/holidays.pdf';

// -------- day types: change default hours here --------
const DAY_TYPES = {
  work: { label: 'Work', hours: 8 },
  half: { label: 'Half day', hours: 4 },
  leave: { label: 'Leave', hours: 0 },
  holiday: { label: 'Holiday', hours: 0 },
};
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const PROFILE_FIELDS = [
  { id: 'employee_name', label: 'Employee Name', type: 'text', placeholder: '' },
  { id: 'designation', label: 'Designation', type: 'text', placeholder: '' },
  { id: 'rbi_email', label: 'RBI Email', type: 'email', placeholder: 'e.g. john.doe@rbi.com' },
  { id: 'tiu_email', label: 'TIU Email', type: 'email', placeholder: 'e.g. john.backup@tiuconsulting.com' },
];

// -------- date helpers (local, no UTC shift) --------
function parseYMDLocal(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function dateToYMD(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}
function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}
// Monday of the week containing d (Sunday belongs to the week that just ended)
function mondayOf(d) {
  return addDays(d, -((d.getDay() + 6) % 7));
}
function relativeMonday(weeks) {
  return dateToYMD(addDays(mondayOf(new Date()), weeks * 7));
}
function formatDay(ymd, withYear = false) {
  return parseYMDLocal(ymd).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    ...(withYear ? { year: 'numeric' } : {}),
  });
}
function shiftMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  return dateToYMD(new Date(y, m - 1 + n, 1)).slice(0, 7);
}

// -------- week helpers --------
function makeDay(work_date, type) {
  return { work_date, type, hours: DAY_TYPES[type].hours };
}
function buildDays(monday, holidays) {
  const start = parseYMDLocal(monday);
  return WEEKDAYS.map((_, i) => {
    const date = dateToYMD(addDays(start, i));
    return makeDay(date, holidays[date] !== undefined ? 'holiday' : 'work');
  });
}
const sumHours = (days) => days.reduce((t, d) => t + (Number(d.hours) || 0), 0);
const fmtHours = (n) => String(Math.round(n * 100) / 100);

// -------- storage helpers --------
function readStore(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// -------- file helpers --------
function buildFilename(employeeName, weekEndStr) {
  const name = employeeName
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^\w]/g, '')
    .replace(/_+/g, '_')
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('_');
  const [yyyy, mm, dd] = weekEndStr.split('-');
  return `${name}_Timesheet_Week_Ending_${mm}${dd}${yyyy}.xlsx`;
}
function downloadBlob(blob, filename) {
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}
async function exportErrorText(e) {
  const data = e?.response?.data;
  if (data instanceof Blob) {
    const txt = await data.text();
    try {
      const { detail } = JSON.parse(txt);
      return typeof detail === 'string' ? detail : JSON.stringify(detail);
    } catch {
      return txt || e.message;
    }
  }
  return e.message;
}

// -------- holiday PDF reader --------
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MON =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const JOIN = '(?:\\s*(-|–|to|&|and)\\s*' + DAY + '(?!\\d))?'; // "14-15 January", "24 & 25 Dec"
const WEEKDAY = '(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)';
const NAMED_DAY = '(?<!\\b(?:good|easter|ash|maundy|holy|black|cyber|whit|palm|shrove)\\s)'; // keep "Good Friday"

const RE_ISO = '\\b(20\\d{2})[-/.](\\d{1,2})[-/.](\\d{1,2})\\b';
const RE_NUM = '\\b(\\d{1,2})[-/.](\\d{1,2})[-/.](20\\d{2}|\\d{2})\\b';
const RE_DMY = '\\b' + DAY + JOIN + '[\\s\\-./,]*(?:of\\s+)?' + MON + "(?:[\\s\\-./,'’]*(20\\d{2})\\b|[-/'’](\\d{2})\\b)?";
const RE_MDY = '\\b' + MON + '[\\s\\-]*' + DAY + '(?!\\d)' + JOIN + "(?:[\\s\\-,'’]*(20\\d{2})\\b)?";

const MARK = '\u0001';
const pad = (n) => String(n).padStart(2, '0');

function makeYMD(y, m, d) {
  const dt = new Date(y, m - 1, d);
  return dt.getMonth() === m - 1 && dt.getDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
}
const weekdayOf = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
};

function scanLine(line, year, monthFirstText, monthFirstNum) {
  const found = []; // { dates, start, end, hasYear }
  let rest = line;
  const take = (re, build) => {
    rest = rest.replace(new RegExp(re, 'gi'), (...args) => {
      const text = args[0];
      const start = args.find((a) => typeof a === 'number');
      const hit = build(args);
      if (!hit || hit.dates.length === 0) return text;
      found.push({ ...hit, start, end: start + text.length });
      return MARK.repeat(text.length);
    });
  };
  const named = (day, join, day2, mon, y4, y2) => {
    const y = y4 ? Number(y4) : y2 ? 2000 + Number(y2) : year;
    const m = MONTHS.indexOf(mon.slice(0, 3).toLowerCase()) + 1;
    const a = Number(day);
    const b = day2 ? Number(day2) : a;
    const list = [];
    if (day2 && /^(-|–|to)$/i.test(join) && b > a && b - a <= 10) for (let d = a; d <= b; d++) list.push(d);
    else list.push(...new Set([a, b]));
    return { dates: list.map((d) => makeYMD(y, m, d)).filter(Boolean), hasYear: Boolean(y4 || y2) };
  };
  take(RE_ISO, (a) => ({ dates: [makeYMD(+a[1], +a[2], +a[3])].filter(Boolean), hasYear: true }));
  take(RE_NUM, (a) => {
    const y = a[3].length === 2 ? 2000 + Number(a[3]) : Number(a[3]);
    const [m, d] = monthFirstNum ? [+a[1], +a[2]] : [+a[2], +a[1]];
    return { dates: [makeYMD(y, m, d)].filter(Boolean), hasYear: true };
  });
  const dmy = () => take(RE_DMY, (a) => named(a[1], a[2], a[3], a[4], a[5], a[6]));
  const mdy = () => take(RE_MDY, (a) => named(a[2], a[3], a[4], a[1], a[5]));
  if (monthFirstText) { mdy(); dmy(); } else { dmy(); mdy(); }
  return { found: found.sort((x, y) => x.start - y.start), rest };
}

function cleanName(text) {
  return text
    .replace(new RegExp(MARK + '+', 'g'), MARK)
    // a weekday next to the date is a "Day" column, not part of the name
    .replace(new RegExp(`${MARK}[\\s,()\\-–|]*${WEEKDAY}\\b\\)?`, 'i'), MARK)
    .replace(new RegExp(`${NAMED_DAY}\\b${WEEKDAY}[\\s,()\\-–|]*${MARK}`, 'i'), MARK)
    .replace(new RegExp(MARK, 'g'), ' ')
    .replace(new RegExp(`${NAMED_DAY}\\b${WEEKDAY}\\s*$`, 'i'), '')
    .replace(/^\s*\d{1,3}[.)]?(?=\s|$)/, '') // serial number
    .replace(/^[\s\-–—:|,.*•()]+|[\s\-–—:|,*•(]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseWith(lines, year, monthFirstText, monthFirstNum) {
  const out = [];
  let score = 0;
  let optional = false;
  lines.forEach((line, i) => {
    const { found, rest } = scanLine(line, year, monthFirstText, monthFirstNum);
    if (found.length === 0) {
      if (/optional|restricted|floating/i.test(line)) optional = true;
      else if (/\b(mandatory|fixed|public|national|company|general|paid|declared)\b.*holiday/i.test(line)) optional = false;
      return;
    }
    if (/\b(updated|issued|effective|published|version|revised|printed|dated|page)\b/i.test(line)) return;
    const wd = line.match(new RegExp(`\\b${WEEKDAY}\\b`, 'gi'))?.map((w) => DAYS.indexOf(w.slice(0, 3).toLowerCase())) ?? [];
    found.forEach((f, n) => {
      if (f.hasYear) score += 1;
      if (wd.length) score += f.dates.some((d) => wd.includes(weekdayOf(d))) ? 3 : -3;
      let name;
      if (found.length === 1) name = cleanName(rest);
      else {
        // several dates on one line: the name normally follows its own date
        const after = cleanName(MARK + rest.slice(f.end, found[n + 1]?.start ?? rest.length));
        name = after || cleanName(rest.slice(n ? found[n - 1].end : 0, f.start) + MARK);
      }
      if (!name && lines[i + 1] && scanLine(lines[i + 1], year, monthFirstText, monthFirstNum).found.length === 0) {
        name = cleanName(lines[i + 1]);
      }
      f.dates.forEach((date) =>
        out.push({ date, name: name || 'Holiday', selected: !(optional || /\b(optional|restricted|floating)\b/i.test(line)) })
      );
    });
  });
  return { out, score };
}

// lines of text -> [{ date, name, selected }]
function parseHolidayLines(lines, fileName = '', fallbackYear = new Date().getFullYear()) {
  const years = (`${lines.join(' ')} `.match(/\b20\d{2}\b/g) || []).concat(fileName.match(/20\d{2}/g) || []);
  const count = {};
  years.forEach((y) => { count[y] = (count[y] || 0) + 1; });
  const year = Number(Object.keys(count).sort((a, b) => count[b] - count[a] || b - a)[0] || fallbackYear);

  // Try each date order; year and weekday columns decide which one is right. Day-first wins a tie.
  let best = null;
  [[false, false], [true, false], [false, true], [true, true]].forEach(([t, n]) => {
    const r = parseWith(lines, year, t, n);
    if (!best || r.score > best.score || (r.score === best.score && r.out.length > best.out.length)) best = r;
  });

  const byDate = new Map();
  best.out.forEach((h) => {
    const prev = byDate.get(h.date);
    if (!prev) byDate.set(h.date, { ...h });
    else {
      if (!prev.name.toLowerCase().includes(h.name.toLowerCase())) prev.name += ` / ${h.name}`;
      prev.selected = prev.selected || h.selected;
    }
  });
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function readHolidayPdf(file) {
  const pdfjs = await import(/* webpackIgnore: true */ `${PDFJS_URL}/pdf.min.mjs`);
  pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS_URL}/pdf.worker.min.mjs`;
  const task = pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false });
  try {
    const doc = await task.promise;
    const lines = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const { items } = await (await doc.getPage(p)).getTextContent();
      const rows = [];
      items.filter((it) => it.str?.trim()).forEach((it) => {
        const [x, y] = [it.transform[4], it.transform[5]];
        const row = rows.find((r) => Math.abs(r.y - y) <= 3);
        if (row) row.items.push({ x, end: x + it.width, s: it.str });
        else rows.push({ y, items: [{ x, end: x + it.width, s: it.str }] });
      });
      rows.sort((a, b) => b.y - a.y).forEach((r) => {
        r.items.sort((a, b) => a.x - b.x);
        // pieces that touch belong to one word ("1" + "st")
        lines.push(r.items.reduce((t, it, i) => t + (i && it.x - r.items[i - 1].end > 1 ? ' ' : '') + it.s, '').replace(/\s+/g, ' ').trim());
      });
    }
    return { hasText: lines.length > 0, holidays: parseHolidayLines(lines, file.name) };
  } finally {
    task.destroy();
  }
}

// Company list from the shared PDF. Returns null when the PDF does not exist.
async function loadSharedHolidays(cached) {
  const res = await fetch(SHARED_PDF_URL, { cache: 'no-cache' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Holiday PDF: HTTP ${res.status}`);
  const tag = res.headers.get('etag') || res.headers.get('last-modified') || '';
  if (tag && cached.tag === tag && cached.holidays) return cached; // unchanged, no need to read it again
  const file = new File([await res.blob()], 'holidays.pdf');
  const { holidays: rows } = await readHolidayPdf(file);
  if (rows.length === 0) throw new Error('Holiday PDF: no dates found');
  return { tag, holidays: Object.fromEntries(rows.filter((h) => h.selected).map((h) => [h.date, h.name])) };
}

// -------- styles --------
const CSS = `
  body { margin: 0; background: #f3f5f8; }
  .ts { --ink: #17212e; --muted: #566372; --line: #dfe4ea; --line-strong: #b9c2cc; --accent: #0b5cad; --accent-dark: #084886; --soft: #f7f9fb;
    min-height: 100vh; background: #f3f5f8; color: var(--ink); font: 14px/1.45 Inter, 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif; }
  .ts *, .ts-dialog * { box-sizing: border-box; }
  .ts fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
  .ts h1, .ts h2, .ts p, .ts-dialog h2, .ts-dialog p { margin: 0; }
  .ts button, .ts input, .ts-dialog button, .ts-dialog input { font: inherit; color: inherit; }
  .ts-wrap { max-width: 1160px; margin: 0 auto; padding: 0 24px; }

  .ts-top { position: sticky; top: 0; z-index: 5; background: #fff; border-bottom: 1px solid var(--line); }
  .ts-top .ts-wrap { min-height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .ts-top h1 { font-size: 18px; font-weight: 700; }
  .ts-actions { display: flex; gap: 10px; }

  .ts-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 38px; padding: 0 14px; border: 1px solid var(--line-strong);
    border-radius: 7px; background: #fff; font-weight: 600 !important; cursor: pointer; white-space: nowrap; transition: background 0.12s, border-color 0.12s; }
  .ts-btn:hover { background: var(--soft); border-color: #8d99a6; }
  .ts-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .ts-btn.primary:hover { background: var(--accent-dark); border-color: var(--accent-dark); }
  .ts-btn.icon { width: 38px; padding: 0; }
  .ts-btn:disabled, fieldset:disabled .ts-btn { opacity: 0.6; cursor: not-allowed; }
  .ts :focus-visible, .ts-dialog :focus-visible { outline: 2px solid var(--accent, #0b5cad); outline-offset: 2px; }

  .ts-main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 20px; padding-top: 24px; padding-bottom: 56px; }
  .ts-card { background: #fff; border: 1px solid var(--line); border-radius: 10px; padding: 22px 24px; min-width: 0; }
  .ts-card.wide { grid-column: 1 / -1; }
  .ts-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  .ts-card h2, .ts-dialog h2 { font-size: 16px; font-weight: 700; }

  .ts-fields { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
  .ts-fields.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ts-field label { display: block; margin-bottom: 6px; font-size: 13px; font-weight: 600; color: var(--muted); }
  .ts-input { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--line-strong); border-radius: 7px; background: #fff; }
  .ts-input:hover { border-color: #8d99a6; }
  .ts-input[aria-invalid='true'] { border-color: #b42318; background: #fff6f5; }
  .ts-input::placeholder { color: #75808c; opacity: 1; }
  .ts-error { margin-top: 5px !important; font-size: 13px; color: #b42318; }

  .ts-range { font-size: 22px !important; letter-spacing: -0.01em; }
  .ts-status { display: inline-block; margin-top: 4px; font-size: 13px; color: var(--muted); }
  .ts-status.dirty { color: #8a4600; font-weight: 600; }
  .ts-seg { display: inline-flex; padding: 3px; gap: 2px; border-radius: 8px; background: #e9edf1; }
  .ts-seg button { min-height: 32px; padding: 0 12px; border: 0; border-radius: 6px; background: transparent; font-size: 13px; font-weight: 600; color: #45515e; cursor: pointer; white-space: nowrap; }
  .ts-seg button:hover { color: var(--ink); background: #dfe5ea; }
  .ts-seg button[aria-pressed='true'] { background: #fff; color: var(--accent-dark); box-shadow: 0 1px 2px rgb(23 33 46 / 0.18); }
  .ts-seg button.half[aria-pressed='true'] { background: #ffe59a; color: #574000; }
  .ts-seg button.leave[aria-pressed='true'] { background: #f9d0cd; color: #7a1a13; }
  .ts-seg button.holiday[aria-pressed='true'] { background: #c5e9d0; color: #0f4c27; }

  .ts-days { margin-top: 20px; }
  .ts-day { display: grid; grid-template-columns: minmax(0, 1fr) auto 92px; align-items: center; gap: 16px; min-height: 62px; padding: 8px 0; border-top: 1px solid var(--line); }
  .ts-day-name { font-weight: 600; }
  .ts-day-name span { margin-left: 6px; font-weight: 400; color: var(--muted); }
  .ts-day-note { font-size: 13px; color: #1b6b3a; }
  .ts-day-note.today { color: var(--accent); }
  .ts-hours { position: relative; }
  .ts-hours .ts-input { padding-right: 30px; text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; appearance: textfield; -moz-appearance: textfield; }
  .ts-hours input::-webkit-inner-spin-button, .ts-hours input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
  .ts-hours span { position: absolute; right: 12px; top: 0; line-height: 40px; color: var(--muted); pointer-events: none; }
  .ts-total { display: flex; justify-content: flex-end; gap: 32px; padding-top: 16px; border-top: 1px solid var(--line-strong); }
  .ts-total div { text-align: right; }
  .ts-total span { display: block; font-size: 13px; color: var(--muted); }
  .ts-total strong { font-size: 20px; font-variant-numeric: tabular-nums; }

  .ts-side { display: flex; flex-direction: column; }
  .ts-side form { display: grid; gap: 10px; }
  .ts-side form { margin-bottom: 20px; }
  .ts-list-head { display: flex; align-items: center; justify-content: space-between; min-height: 34px; padding-bottom: 6px; }
  .ts-list { list-style: none; margin: 0; padding: 0; flex: 1 1 0; min-height: 180px; overflow-y: auto; }
  .ts-list li { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 8px; padding: 9px 0; border-top: 1px solid var(--line); }
  .ts-list strong { display: block; font-weight: 600; overflow-wrap: anywhere; }
  .ts-list span { font-size: 13px; color: var(--muted); }
  .ts-x { width: 32px; height: 32px; border: 0; border-radius: 6px; background: transparent; color: var(--muted) !important; font-size: 18px !important; line-height: 1; cursor: pointer; }
  .ts-x:hover { background: #fdecea; color: #b42318 !important; }
  .ts-empty { padding-top: 14px; border-top: 1px solid var(--line); color: var(--muted); }

  .ts-month { display: flex; align-items: center; gap: 8px; }
  .ts-month strong { min-width: 140px; text-align: center; }
  .ts-stats { display: grid; grid-template-columns: repeat(5, 1fr); border: 1px solid var(--line); border-radius: 8px; background: var(--soft); margin-bottom: 18px; }
  .ts-stats > div { padding: 14px 18px; border-left: 1px solid var(--line); }
  .ts-stats > div:first-child { border-left: 0; }
  .ts-stats b { display: block; font-size: 24px; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .ts-stats span { font-size: 13px; color: var(--muted); }
  .ts-scroll { overflow-x: auto; }
  .ts-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .ts-table th { padding: 8px; font-size: 13px; font-weight: 600; color: var(--muted); text-align: center; border-bottom: 1px solid var(--line-strong); }
  .ts-table td { height: 46px; padding: 4px 8px; text-align: center; border-bottom: 1px solid var(--line); }
  .ts-table th:first-child, .ts-table td:first-child { text-align: left; white-space: nowrap; }
  .ts-table tbody tr:hover { background: var(--soft); }
  .ts-link { border: 0; padding: 4px 0; background: none; color: var(--accent) !important; font-weight: 600 !important; cursor: pointer; }
  .ts-link:hover { text-decoration: underline; }
  .ts-tag { display: inline-block; padding: 2px 9px; border-radius: 5px; font-size: 13px; font-weight: 600; }
  .ts-tag.half { background: #ffe59a; color: #574000; }
  .ts-tag.leave { background: #f9d0cd; color: #7a1a13; }
  .ts-tag.holiday { background: #c5e9d0; color: #0f4c27; }
  .ts-none { color: #6b7682; }
  .ts-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 18px; }
  .ts-foot > div { display: flex; flex-wrap: wrap; gap: 10px; }
  .ts-foot p { font-size: 13px; color: var(--muted); }

  .ts-toast { position: fixed; z-index: 20; top: 78px; right: 24px; max-width: min(420px, calc(100vw - 32px)); display: flex; align-items: flex-start; gap: 10px;
    padding: 12px 10px 12px 16px; border-radius: 8px; background: #17452a; color: #fff; box-shadow: 0 10px 30px rgb(23 33 46 / 0.25); overflow-wrap: anywhere; }
  .ts-toast.error { background: #8f1d14; }
  .ts-toast p { flex: 1; padding-top: 2px; }
  .ts-toast button { border: 0; background: transparent; color: #fff; width: 26px; height: 26px; border-radius: 5px; font-size: 18px; line-height: 1; cursor: pointer; }
  .ts-toast button:hover { background: rgb(255 255 255 / 0.18); }

  .ts-dialog { width: min(640px, calc(100vw - 24px)); max-height: min(720px, calc(100vh - 32px)); padding: 0; border: 0; border-radius: 12px; color: #17212e;
    font: 14px/1.45 Inter, 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif; box-shadow: 0 24px 64px rgb(23 33 46 / 0.35);
    --ink: #17212e; --muted: #566372; --line: #dfe4ea; --line-strong: #b9c2cc; --accent: #0b5cad; --accent-dark: #084886; --soft: #f7f9fb; }
  .ts-dialog[open] { display: flex; flex-direction: column; }
  .ts-dialog::backdrop { background: rgb(23 33 46 / 0.5); }
  .ts-dialog header { padding: 20px 24px 14px; }
  .ts-dialog header p { color: var(--muted); margin-top: 4px; }
  .ts-dialog-rows { overflow-y: auto; padding: 0 24px; }
  .ts-pdf-row { display: grid; grid-template-columns: 20px 150px 34px minmax(0, 1fr); align-items: center; gap: 10px; padding: 8px 0; border-top: 1px solid var(--line); }
  .ts-pdf-row input[type='checkbox'] { width: 18px; height: 18px; margin: 0; accent-color: var(--accent); }
  .ts-pdf-row > span { color: var(--muted); font-size: 13px; }
  .ts-dialog footer { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding: 16px 24px; border-top: 1px solid var(--line); }
  .ts-dialog footer .ts-error { margin: 0 auto 0 0 !important; }

  @media (max-width: 960px) {
    .ts-main { grid-template-columns: minmax(0, 1fr); }
    .ts-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .ts-list { flex: none; min-height: 0; max-height: 320px; }
  }
  @media (max-width: 640px) {
    .ts-wrap { padding: 0 12px; }
    .ts-main { gap: 12px; padding-top: 12px; padding-bottom: 96px; }
    .ts-card { padding: 18px 16px; }
    .ts-fields:not(.two) { grid-template-columns: minmax(0, 1fr); }
    .ts-top .ts-wrap { min-height: 54px; }
    .ts-actions { position: fixed; left: 0; right: 0; bottom: 0; z-index: 6; padding: 12px; background: #fff; border-top: 1px solid var(--line); }
    .ts-actions .ts-btn { flex: 1; min-height: 46px; }
    .ts-seg { display: flex; width: 100%; }
    .ts-seg button { flex: 1; min-height: 38px; padding: 0 6px; }
    .ts-input { font-size: 16px !important; height: 42px; }
    .ts-hours span { line-height: 42px; }
    .ts-day { grid-template-columns: minmax(0, 1fr) 92px; gap: 8px 12px; padding: 12px 0; }
    .ts-day .ts-seg { grid-column: 1 / -1; grid-row: 2; }
    .ts-total { justify-content: space-between; gap: 12px; }
    .ts-total div { text-align: left; }
    .ts-stats { grid-template-columns: repeat(6, 1fr); }
    .ts-stats > div { grid-column: span 2; padding: 12px; }
    .ts-stats > div:nth-child(-n + 2) { grid-column: span 3; border-bottom: 1px solid var(--line); }
    .ts-stats > div:nth-child(3) { border-left: 0; }
    .ts-table { min-width: 560px; }
    .ts-toast { top: 64px; right: 12px; left: 12px; max-width: none; }
    .ts-dialog header, .ts-dialog footer { padding-left: 16px; padding-right: 16px; }
    .ts-dialog-rows { padding: 0 16px; }
    .ts-pdf-row { grid-template-columns: 20px minmax(0, 1fr) 34px; }
    .ts-pdf-row input[type='text'] { grid-column: 2 / -1; }
  }
  @media (prefers-reduced-motion: reduce) { .ts *, .ts-dialog * { transition: none !important; } }
`;

export default function Timesheet() {
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState(null); // { kind: 'ok' | 'error', text }

  const [profile, setProfile] = useState({ employee_name: '', designation: '', rbi_email: '', tiu_email: '' });
  const [ownHolidays, setHolidays] = useState({}); // this user's own list, used only without a company PDF
  const [shared, setShared] = useState(null); // company list, the same for everyone
  const [sharedError, setSharedError] = useState(false);
  const [showAllHolidays, setShowAllHolidays] = useState(false);
  const holidays = shared ?? ownHolidays;
  const [weeks, setWeeks] = useState({});

  const [weekBegin, setWeekBegin] = useState('');
  const [days, setDays] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [draft, setDraft] = useState(null); // { field, value } while a week date is being typed
  const typing = useRef(false);

  const [month, setMonth] = useState('');
  const [newHoliday, setNewHoliday] = useState({ date: '', name: '' });
  const pdfInput = useRef(null);
  const [pdfRows, setPdfRows] = useState(null); // holidays found in a PDF, waiting to be added
  const [pdfError, setPdfError] = useState('');
  const pdfDialog = useRef(null);
  const [showMissing, setShowMissing] = useState(false); // mark empty details after a failed export

  const weekEnd = days[4]?.work_date ?? '';
  const total = sumHours(days);
  const savedWeek = weeks[weekBegin];

  // -------- load everything once, open on the current week --------
  useEffect(() => {
    const p = readStore(PROFILE_KEY);
    const own = readStore(HOLIDAYS_KEY);
    const cached = readStore(SHARED_KEY);
    const hol = cached.holidays ?? own;
    const wks = readStore(WEEKS_KEY);
    const monday = relativeMonday(0);
    setProfile({
      employee_name: p.employee_name || '',
      designation: p.designation || '',
      rbi_email: p.rbi_email || '',
      tiu_email: p.tiu_email || '',
    });
    setHolidays(own);
    setShared(cached.holidays ?? null);
    setWeeks(wks);
    setWeekBegin(monday);
    setDays(wks[monday]?.days ?? buildDays(monday, hol));
    setMonth(dateToYMD(new Date()).slice(0, 7));
    setHydrated(true);
    loadSharedHolidays(cached)
      .then((result) => {
        writeStore(SHARED_KEY, result ?? {});
        setShared(result?.holidays ?? null);
      })
      .catch((err) => {
        console.error(err);
        setSharedError(!cached.holidays); // with an earlier copy, keep using it
      });
    fetch(`${apiUrl}/healthz`).catch(() => {}); // wakes the backend early so the export is quicker
  }, []);

  useEffect(() => {
    if (hydrated) writeStore(PROFILE_KEY, profile);
  }, [profile, hydrated]);

  // success messages close by themselves, errors stay until closed
  useEffect(() => {
    if (message?.kind !== 'ok') return;
    const t = setTimeout(() => setMessage(null), 5000);
    return () => clearTimeout(t);
  }, [message]);

  useEffect(() => {
    if (pdfRows && !pdfDialog.current?.open) pdfDialog.current?.showModal();
    if (!pdfRows && pdfDialog.current?.open) pdfDialog.current.close();
  }, [pdfRows]);

  // When the company list arrives or changes, refresh the open week unless the user already worked on it
  useEffect(() => {
    if (!hydrated || dirty || savedWeek) return;
    setDays(buildDays(weekBegin, holidays));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared]);

  // -------- week selection --------
  const openWeek = (monday) => {
    if (monday === weekBegin) return;
    if (dirty && !window.confirm('This week has unsaved changes. Leave without saving?')) {
      setDraft(null);
      return;
    }
    setWeekBegin(monday);
    setDays(weeks[monday]?.days ?? buildDays(monday, holidays));
    setDirty(false);
    setMessage(null);
  };

  // Any date picked in either field opens the Monday to Friday of that week
  const pickDate = (field, value) => {
    // keep a typed date as it is until the field loses focus, so no keystroke is lost
    setDraft(typing.current ? { field, value } : null);
    // while a year is being typed the browser reports 0002, 0020... wait for a real one
    if (!value || Number(value.slice(0, 4)) < 2000) return;
    openWeek(dateToYMD(mondayOf(parseYMDLocal(value))));
  };

  // -------- day editing --------
  const updateDay = (i, patch) => {
    setDays((prev) => prev.map((d, idx) => (idx === i ? { ...d, ...patch } : d)));
    setDirty(true);
    setMessage(null);
  };

  // Hours can be typed on any day. Working on a leave day or holiday turns it into a Work day.
  const changeHours = (i, value) => {
    const off = days[i].type === 'leave' || days[i].type === 'holiday';
    updateDay(i, off && Number(value) > 0 ? { hours: value, type: 'work' } : { hours: value });
  };

  // -------- saving --------
  const saveWeek = (exported) => {
    const record = {
      week_begin: weekBegin,
      week_end: weekEnd,
      days: days.map((d) => ({ ...d, hours: Number(d.hours) })),
      exported,
    };
    const next = { ...weeks, [weekBegin]: record };
    if (!writeStore(WEEKS_KEY, next)) return false;
    setWeeks(next);
    setDays(record.days);
    setDirty(false);
    return true;
  };

  const hoursError = () => {
    const bad = days.find((d) => d.hours === '' || !(Number(d.hours) >= 0 && Number(d.hours) <= 24));
    return bad ? `Enter hours between 0 and 24 for ${formatDay(bad.work_date)}.` : null;
  };

  const handleSave = () => {
    const err = hoursError();
    if (err) return setMessage({ kind: 'error', text: err });
    // saving with no edits keeps the "Exported" mark
    const ok = saveWeek(!dirty && Boolean(savedWeek?.exported));
    setMessage(
      ok
        ? { kind: 'ok', text: 'Week saved. It is now included in the monthly summary.' }
        : { kind: 'error', text: 'Could not save. Browser storage is full or blocked.' }
    );
  };

  const handleExport = async () => {
    const missing = PROFILE_FIELDS.find((f) => !profile[f.id].trim());
    if (missing) {
      setShowMissing(true);
      document.getElementById(missing.id)?.focus();
      return setMessage({ kind: 'error', text: 'Please fill Employee Name, Designation, RBI Email and TIU Email.' });
    }
    const err = hoursError();
    if (err) return setMessage({ kind: 'error', text: err });

    setLoading(true);
    setMessage(null);
    try {
      // Same fields as before: the day type stays in the browser, Excel only gets date + hours
      const payload = {
        ...profile,
        week_begin: weekBegin,
        week_end: weekEnd,
        days: days.map((d) => ({ work_date: d.work_date, hours: Number(d.hours) })),
      };
      const res = await axios.post(`${apiUrl}/exports/weekly/download`, payload, { responseType: 'blob' });
      downloadBlob(
        new Blob([res.data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        buildFilename(profile.employee_name, weekEnd)
      );
      setMessage(
        saveWeek(true)
          ? { kind: 'ok', text: 'Exported and saved to the monthly summary.' }
          : { kind: 'error', text: 'Exported, but could not save it to the monthly summary (browser storage is full or blocked).' }
      );
    } catch (e) {
      console.error(e);
      setMessage({ kind: 'error', text: `Export failed: ${await exportErrorText(e)}` });
    } finally {
      setLoading(false);
    }
  };

  // -------- holidays --------
  const storeHolidays = (next) => {
    if (!writeStore(HOLIDAYS_KEY, next)) {
      setMessage({ kind: 'error', text: 'Could not save the holiday list. Browser storage is full or blocked.' });
      return false;
    }
    setHolidays(next);
    return true;
  };
  // Update the open week when its date is added to / removed from the list
  const retypeOpenDay = (date, from, to) => {
    if (!days.some((d) => d.work_date === date && d.type === from)) return;
    setDays((prev) => prev.map((d) => (d.work_date === date && d.type === from ? makeDay(date, to) : d)));
    if (savedWeek) setDirty(true);
  };
  const addHoliday = (e) => {
    e.preventDefault();
    const { date, name } = newHoliday;
    if (!date || !name.trim()) return;
    if (!storeHolidays({ ...ownHolidays, [date]: name.trim() })) return;
    retypeOpenDay(date, 'work', 'holiday');
    setNewHoliday({ date: '', name: '' });
  };
  const removeHoliday = (date) => {
    const next = { ...ownHolidays };
    delete next[date];
    if (storeHolidays(next)) retypeOpenDay(date, 'holiday', 'work');
  };

  // -------- holiday PDF import --------
  const importPdf = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPdfError('');
    setMessage({ kind: 'ok', text: 'Reading the PDF…' });
    try {
      const { hasText, holidays: rows } = await readHolidayPdf(file);
      if (rows.length === 0) {
        return setMessage({
          kind: 'error',
          text: hasText
            ? 'No holiday dates were found in this PDF. Please add them by hand.'
            : 'This PDF is a scanned image, so its text cannot be read. Please add the holidays by hand.',
        });
      }
      setMessage(null);
      setPdfRows(rows);
    } catch (err) {
      console.error(err);
      setMessage({
        kind: 'error',
        text: err?.name === 'PasswordException' ? 'This PDF is password protected.' : 'This PDF could not be read.',
      });
    }
  };
  const editPdfRow = (i, patch) => setPdfRows((rows) => rows.map((h, idx) => (idx === i ? { ...h, ...patch } : h)));
  const pdfSelected = (pdfRows ?? []).filter((h) => h.selected);
  const addPdfHolidays = () => {
    if (pdfSelected.some((h) => !h.date || Number(h.date.slice(0, 4)) < 2000 || !h.name.trim())) {
      return setPdfError('Every selected holiday needs a date and a name.');
    }
    const added = Object.fromEntries(pdfSelected.map((h) => [h.date, h.name.trim()]));
    if (!storeHolidays({ ...ownHolidays, ...added })) return;
    if (days.some((d) => d.type === 'work' && added[d.work_date])) {
      setDays((prev) => prev.map((d) => (d.type === 'work' && added[d.work_date] ? makeDay(d.work_date, 'holiday') : d)));
      if (savedWeek) setDirty(true);
    }
    setPdfRows(null);
    const n = Object.keys(added).length;
    setMessage({ kind: 'ok', text: `${n} ${n === 1 ? 'holiday' : 'holidays'} added. ${n === 1 ? 'That day fills' : 'Those days fill'} in as 0 hours.` });
  };

  // -------- monthly summary: each day counts in its own month --------
  const summary = useMemo(() => {
    if (!month) return null;
    const rows = [];
    const t = { hours: 0, worked: 0, holidays: 0, leave: 0, missing: 0 };
    const [y, m] = month.split('-').map(Number);
    const last = new Date(y, m, 0);
    for (let mon = mondayOf(new Date(y, m - 1, 1)); mon <= last; mon = addDays(mon, 7)) {
      const key = dateToYMD(mon);
      const rec = weeks[key];
      const cells = WEEKDAYS.map((_, i) => {
        const date = dateToYMD(addDays(mon, i));
        if (!date.startsWith(month)) return null;
        return { date, day: rec?.days[i] };
      });
      if (cells.every((c) => c === null)) continue; // only a weekend falls in this month
      let hours = 0;
      cells.forEach((c) => {
        if (!c) return;
        if (!c.day) return (t.missing += 1);
        hours += c.day.hours;
        if (c.day.hours > 0) t.worked += c.day.type === 'half' ? 0.5 : 1;
        if (c.day.type === 'holiday') t.holidays += 1;
        if (c.day.type === 'leave') t.leave += 1;
        if (c.day.type === 'half') t.leave += 0.5;
      });
      t.hours += hours;
      rows.push({ key, rec, cells, hours });
    }
    return { rows, totals: t };
  }, [month, weeks]);

  const downloadMonthCsv = () => {
    const lines = [['Date', 'Day', 'Type', 'Hours', 'Holiday']];
    summary.rows.forEach((r) =>
      r.cells.forEach((c, i) => {
        if (!c) return;
        lines.push([
          c.date,
          WEEKDAYS[i],
          c.day ? DAY_TYPES[c.day.type].label : 'Not saved',
          c.day ? fmtHours(c.day.hours) : '',
          c.day?.type === 'holiday' ? holidays[c.date] || '' : '',
        ]);
      })
    );
    lines.push(['Total', '', '', fmtHours(summary.totals.hours), '']);
    const csv = lines
      .map((l) => l.map((v) => `"${String(v).replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"`).join(','))
      .join('\r\n');
    downloadBlob(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }), `Timesheet_Summary_${month}.csv`);
  };

  const styles = <style dangerouslySetInnerHTML={{ __html: CSS }} />;
  if (!hydrated) return <div className="ts">{styles}</div>;

  const weekStatus = dirty ? 'Unsaved changes' : savedWeek ? (savedWeek.exported ? 'Exported' : 'Saved') : 'Not saved yet';
  const today = dateToYMD(new Date());
  // Holidays of one month: today's month, or the month of another week when it is opened
  const holidayMonth = (today >= weekBegin && today <= dateToYMD(addDays(parseYMDLocal(weekBegin), 6)) ? today : weekBegin).slice(0, 7);
  const holidayMonthName = parseYMDLocal(`${holidayMonth}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const allHolidays = Object.entries(holidays).sort(([a], [b]) => a.localeCompare(b));
  const holidayList = showAllHolidays ? allHolidays : allHolidays.filter(([date]) => date.startsWith(holidayMonth));

  return (
    <div className="ts">
      {styles}
      <fieldset disabled={loading}>
        <header className="ts-top">
          <div className="ts-wrap">
            <h1>Timesheet</h1>
            <div className="ts-actions">
              <button type="button" className="ts-btn" onClick={handleSave}>Save week</button>
              <button type="button" className="ts-btn primary" onClick={handleExport}>{loading ? 'Exporting…' : 'Export Excel'}</button>
            </div>
          </div>
        </header>

        <main className="ts-wrap ts-main">
          {/* ---------- Employee details ---------- */}
          <section className="ts-card wide">
            <div className="ts-head"><h2>Employee details</h2></div>
            <div className="ts-fields">
              {PROFILE_FIELDS.map((f) => {
                const missing = showMissing && !profile[f.id].trim();
                return (
                  <div key={f.id} className="ts-field">
                    <label htmlFor={f.id}>{f.label}</label>
                    <input
                      id={f.id}
                      className="ts-input"
                      type={f.type}
                      value={profile[f.id]}
                      placeholder={f.placeholder}
                      aria-invalid={missing}
                      onChange={(e) => setProfile((p) => ({ ...p, [f.id]: e.target.value }))}
                    />
                    {missing && <p className="ts-error">Required</p>}
                  </div>
                );
              })}
            </div>
          </section>

          {/* ---------- Week ---------- */}
          <section className="ts-card" data-testid="week">
            <div className="ts-head">
              <div>
                <h2 className="ts-range">Mon {formatDay(weekBegin)} to Fri {formatDay(weekEnd, true)}</h2>
                <span data-testid="week-status" className={`ts-status${dirty ? ' dirty' : ''}`}>{weekStatus}</span>
              </div>
              <div className="ts-seg">
                {[['Last week', -1], ['This week', 0], ['Next week', 1]].map(([label, n]) => (
                  <button key={label} type="button" aria-pressed={weekBegin === relativeMonday(n)} onClick={() => openWeek(relativeMonday(n))}>
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="ts-fields two">
              {[['week_begin', 'Week Begin (Monday)', weekBegin], ['week_end', 'Week End (Friday)', weekEnd]].map(([field, label, value]) => (
                <div key={field} className="ts-field">
                  <label htmlFor={field}>{label}</label>
                  <input
                    id={field}
                    className="ts-input"
                    type="date"
                    value={draft?.field === field ? draft.value : value}
                    onPointerDown={() => { typing.current = false; }}
                    onKeyDown={() => { typing.current = true; }}
                    onChange={(e) => pickDate(field, e.target.value)}
                    onBlur={() => { typing.current = false; setDraft(null); }}
                  />
                </div>
              ))}
            </div>

            <div className="ts-days">
              {days.map((d, i) => (
                <div key={d.work_date} className="ts-day" data-testid={`day-${WEEKDAYS[i]}`}>
                  <div>
                    <div className="ts-day-name">{WEEKDAYS[i]}<span>{formatDay(d.work_date)}</span></div>
                    {holidays[d.work_date] !== undefined
                      ? <div className="ts-day-note">{holidays[d.work_date]}</div>
                      : d.work_date === today && <div className="ts-day-note today">Today</div>}
                  </div>
                  <div className="ts-seg">
                    {Object.entries(DAY_TYPES).map(([type, { label }]) => (
                      <button
                        key={type}
                        type="button"
                        className={type}
                        aria-pressed={d.type === type}
                        onClick={() => d.type !== type && updateDay(i, makeDay(d.work_date, type))}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="ts-hours">
                    <input
                      className="ts-input"
                      type="number"
                      step="0.25"
                      min="0"
                      max="24"
                      aria-label={`Hours for ${WEEKDAYS[i]}`}
                      value={d.hours}
                      onChange={(e) => changeHours(i, e.target.value)}
                      onFocus={(e) => e.target.select()}
                      onWheel={(e) => e.currentTarget.blur()}
                    />
                    <span aria-hidden="true">h</span>
                  </div>
                </div>
              ))}
            </div>
            <div className="ts-total" data-testid="week-total">
              <div><span>Total</span> <strong>{fmtHours(total)}</strong></div>
              <div><span>Regular</span> <strong>{fmtHours(Math.min(total, 40))}</strong></div>
              <div><span>Overtime</span> <strong>{fmtHours(Math.max(total - 40, 0))}</strong></div>
            </div>
          </section>

          {/* ---------- Holidays ---------- */}
          <section className="ts-card ts-side" data-testid="holidays">
            <div className="ts-head">
              <h2>Company holidays</h2>
              {!shared && (
                <>
                  <button type="button" className="ts-btn" onClick={() => pdfInput.current?.click()}>Import PDF</button>
                  <input ref={pdfInput} type="file" accept=".pdf,application/pdf" onChange={importPdf} aria-label="Holiday PDF" style={{ display: 'none' }} />
                </>
              )}
            </div>
            {!shared && (
              <form onSubmit={addHoliday}>
                <input
                  type="date"
                  className="ts-input"
                  required
                  min="2000-01-01"
                  aria-label="Holiday date"
                  value={newHoliday.date}
                  onChange={(e) => setNewHoliday((h) => ({ ...h, date: e.target.value }))}
                />
                <input
                  type="text"
                  className="ts-input"
                  required
                  aria-label="Holiday name"
                  placeholder="Holiday name"
                  value={newHoliday.name}
                  onChange={(e) => setNewHoliday((h) => ({ ...h, name: e.target.value }))}
                />
                <button type="submit" className="ts-btn">Add holiday</button>
              </form>
            )}
            {sharedError && <p className="ts-error">The company holiday PDF could not be read.</p>}
            <div className="ts-list-head">
              <strong>{showAllHolidays ? 'All holidays' : holidayMonthName}</strong>
              {allHolidays.length > 0 && (
                <button type="button" className="ts-link" onClick={() => setShowAllHolidays((v) => !v)}>
                  {showAllHolidays ? 'Show one month' : `Show all (${allHolidays.length})`}
                </button>
              )}
            </div>
            {holidayList.length === 0 ? (
              <p className="ts-empty">No holidays in {holidayMonthName}.</p>
            ) : (
              <ul className="ts-list">
                {holidayList.map(([date, name]) => (
                  <li key={date}>
                    <div>
                      <strong>{name}</strong>
                      <span>{parseYMDLocal(date).toLocaleDateString('en-GB', { weekday: 'short' })}, {formatDay(date, true)}</span>
                    </div>
                    {!shared && (
                      <button type="button" className="ts-x" aria-label={`Remove ${name}`} title="Remove" onClick={() => removeHoliday(date)}>×</button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* ---------- Monthly summary ---------- */}
          <section className="ts-card wide" data-testid="monthly">
            <div className="ts-head">
              <h2>Monthly summary</h2>
              <div className="ts-month">
                <button type="button" className="ts-btn icon" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>‹</button>
                <strong>{parseYMDLocal(`${month}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</strong>
                <button type="button" className="ts-btn icon" aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))}>›</button>
              </div>
            </div>

            <div className="ts-stats">
              {[
                ['Total hours', summary.totals.hours],
                ['Days worked', summary.totals.worked],
                ['Leave days', summary.totals.leave],
                ['Holidays', summary.totals.holidays],
                ['Days not saved', summary.totals.missing],
              ].map(([label, value]) => (
                <div key={label} data-testid={`stat-${label}`}><b>{fmtHours(value)}</b><span>{label}</span></div>
              ))}
            </div>

            <div className="ts-scroll">
              <table className="ts-table">
                <thead>
                  <tr>
                    <th>Week of</th>
                    {WEEKDAYS.map((w) => <th key={w}>{w}</th>)}
                    <th>Hours</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.rows.map((r) => (
                    <tr key={r.key}>
                      <td><button type="button" className="ts-link" onClick={() => openWeek(r.key)}>{formatDay(r.key)}</button></td>
                      {r.cells.map((c, i) => {
                        if (!c) return <td key={i} />;
                        if (!c.day) return <td key={i} className="ts-none">–</td>;
                        const { type, hours } = c.day;
                        if (type === 'work') return <td key={i}>{fmtHours(hours)}</td>;
                        return (
                          <td key={i}>
                            <span className={`ts-tag ${type}`} title={type === 'holiday' ? holidays[c.date] : DAY_TYPES[type].label}>
                              {type === 'half' ? fmtHours(hours) : DAY_TYPES[type].label}
                            </span>
                          </td>
                        );
                      })}
                      <td><strong>{r.rec ? fmtHours(r.hours) : '–'}</strong></td>
                      <td className={r.rec ? undefined : 'ts-none'}>{r.rec ? (r.rec.exported ? 'Exported' : 'Saved') : 'Not saved'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="ts-foot">
              <div>
                <button type="button" className="ts-btn" onClick={downloadMonthCsv}>Download month (CSV)</button>
              </div>
              <p>Saved only in this browser. Clearing cookies and site data will delete it.</p>
            </div>
          </section>
        </main>
      </fieldset>

      <div role="status">
        {message && (
          <div className={`ts-toast ${message.kind}`}>
            <p>{message.text}</p>
            <button type="button" aria-label="Close message" onClick={() => setMessage(null)}>×</button>
          </div>
        )}
      </div>

      {/* ---------- Holiday PDF preview ---------- */}
      <dialog ref={pdfDialog} className="ts-dialog" aria-labelledby="pdf-title" data-testid="pdf-preview" onClose={() => setPdfRows(null)}>
        {pdfRows && (
          <>
            <header>
              <h2 id="pdf-title">Found {pdfRows.length} {pdfRows.length === 1 ? 'date' : 'dates'} in the PDF</h2>
              <p>Check the dates, untick any you do not get, then add them.</p>
            </header>
            <div className="ts-dialog-rows">
              {pdfRows.map((h, i) => (
                <div key={i} className="ts-pdf-row">
                  <input type="checkbox" aria-label={`Include ${h.name}`} checked={h.selected} onChange={(e) => editPdfRow(i, { selected: e.target.checked })} />
                  <input type="date" className="ts-input" aria-label={`Date ${i + 1}`} value={h.date} onChange={(e) => editPdfRow(i, { date: e.target.value })} />
                  <span>{h.date ? parseYMDLocal(h.date).toLocaleDateString('en-GB', { weekday: 'short' }) : ''}</span>
                  <input type="text" className="ts-input" aria-label={`Name ${i + 1}`} value={h.name} onChange={(e) => editPdfRow(i, { name: e.target.value })} />
                </div>
              ))}
            </div>
            <footer>
              {pdfError && <p className="ts-error" role="alert">{pdfError}</p>}
              <button type="button" className="ts-btn" onClick={() => setPdfRows(null)}>Cancel</button>
              <button type="button" className="ts-btn primary" disabled={pdfSelected.length === 0} onClick={addPdfHolidays}>
                Add {pdfSelected.length} {pdfSelected.length === 1 ? 'holiday' : 'holidays'}
              </button>
            </footer>
          </>
        )}
      </dialog>
    </div>
  );
}
