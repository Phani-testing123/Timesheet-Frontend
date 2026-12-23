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

// -------- backup validation --------
const YMD = /^\d{4}-\d{2}-\d{2}$/;
function isValidWeek(key, w) {
  return (
    YMD.test(key) &&
    w?.week_begin === key &&
    YMD.test(w.week_end) &&
    Array.isArray(w.days) &&
    w.days.length === 5 &&
    w.days.every(
      (d) => YMD.test(d?.work_date) && Object.hasOwn(DAY_TYPES, d.type) &&
        typeof d.hours === 'number' && d.hours >= 0 && d.hours <= 24
    )
  );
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

// -------- styles --------
const card = {
  background: '#fff',
  color: '#222',
  padding: 24,
  borderRadius: 8,
  boxShadow: '0 4px 12px rgb(0 0 0 / 0.1)',
  marginBottom: 20,
};
const h2 = { fontSize: 18, fontWeight: 600, margin: '0 0 12px' };
const input = {
  padding: '10px 12px',
  borderRadius: 4,
  border: '1px solid #aaa',
  fontSize: 14,
  background: '#fff',
  color: '#222',
};
const button = {
  padding: '9px 14px',
  borderRadius: 6,
  border: '1px solid #aaa',
  background: '#fff',
  color: '#222',
  fontSize: 14,
  cursor: 'pointer',
};
const primary = { ...button, background: '#0067b8', border: '1px solid #0067b8', color: '#fff', fontWeight: 600 };
const row = { display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' };
const cell = { padding: '8px 6px', borderBottom: '1px solid #e5e5e5', textAlign: 'center' };
const TYPE_COLORS = {
  work: { background: '#0067b8', color: '#fff' },
  half: { background: '#ffe8a3', color: '#5c4400' },
  leave: { background: '#fbd5d5', color: '#7a1515' },
  holiday: { background: '#cfeed8', color: '#11502a' },
};

export default function Dashboard() {
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState(null); // { kind: 'ok' | 'error', text }

  const [profile, setProfile] = useState({ employee_name: '', designation: '', rbi_email: '', tiu_email: '' });
  const [holidays, setHolidays] = useState({});
  const [weeks, setWeeks] = useState({});

  const [weekBegin, setWeekBegin] = useState('');
  const [days, setDays] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [draft, setDraft] = useState(null); // { field, value } while a week date is being typed
  const typing = useRef(false);

  const [month, setMonth] = useState('');
  const [newHoliday, setNewHoliday] = useState({ date: '', name: '' });
  const restoreInput = useRef(null);
  const pdfInput = useRef(null);
  const [pdfRows, setPdfRows] = useState(null); // holidays found in a PDF, waiting to be added
  const [holidayMessage, setHolidayMessage] = useState(null);

  const weekEnd = days[4]?.work_date ?? '';
  const total = sumHours(days);
  const savedWeek = weeks[weekBegin];

  // -------- load everything once, open on the current week --------
  useEffect(() => {
    const p = readStore(PROFILE_KEY);
    const hol = readStore(HOLIDAYS_KEY);
    const wks = readStore(WEEKS_KEY);
    const monday = relativeMonday(0);
    setProfile({
      employee_name: p.employee_name || '',
      designation: p.designation || '',
      rbi_email: p.rbi_email || '',
      tiu_email: p.tiu_email || '',
    });
    setHolidays(hol);
    setWeeks(wks);
    setWeekBegin(monday);
    setDays(wks[monday]?.days ?? buildDays(monday, hol));
    setMonth(dateToYMD(new Date()).slice(0, 7));
    setHydrated(true);
    fetch(`${apiUrl}/healthz`).catch(() => {}); // wakes the backend early so the export is quicker
  }, []);

  useEffect(() => {
    if (hydrated) writeStore(PROFILE_KEY, profile);
  }, [profile, hydrated]);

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
    if (PROFILE_FIELDS.some((f) => !profile[f.id].trim())) {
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
    if (!storeHolidays({ ...holidays, [date]: name.trim() })) return;
    retypeOpenDay(date, 'work', 'holiday');
    setNewHoliday({ date: '', name: '' });
  };
  const removeHoliday = (date) => {
    const next = { ...holidays };
    delete next[date];
    if (storeHolidays(next)) retypeOpenDay(date, 'holiday', 'work');
  };

  // -------- holiday PDF import --------
  const importPdf = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPdfRows(null);
    setHolidayMessage({ kind: 'ok', text: 'Reading the PDF…' });
    try {
      const { hasText, holidays: rows } = await readHolidayPdf(file);
      if (rows.length === 0) {
        return setHolidayMessage({
          kind: 'error',
          text: hasText
            ? 'No holiday dates were found in this PDF. Please add them by hand.'
            : 'This PDF is a scanned image, so its text cannot be read. Please add the holidays by hand.',
        });
      }
      setHolidayMessage(null);
      setPdfRows(rows);
    } catch (err) {
      console.error(err);
      setHolidayMessage({
        kind: 'error',
        text: err?.name === 'PasswordException' ? 'This PDF is password protected.' : 'This PDF could not be read.',
      });
    }
  };
  const editPdfRow = (i, patch) => setPdfRows((rows) => rows.map((h, idx) => (idx === i ? { ...h, ...patch } : h)));
  const pdfSelected = (pdfRows ?? []).filter((h) => h.selected);
  const addPdfHolidays = () => {
    if (pdfSelected.some((h) => !h.date || Number(h.date.slice(0, 4)) < 2000 || !h.name.trim())) {
      return setHolidayMessage({ kind: 'error', text: 'Every selected holiday needs a date and a name.' });
    }
    const added = Object.fromEntries(pdfSelected.map((h) => [h.date, h.name.trim()]));
    if (!storeHolidays({ ...holidays, ...added })) return;
    if (days.some((d) => d.type === 'work' && added[d.work_date])) {
      setDays((prev) => prev.map((d) => (d.type === 'work' && added[d.work_date] ? makeDay(d.work_date, 'holiday') : d)));
      if (savedWeek) setDirty(true);
    }
    setPdfRows(null);
    setHolidayMessage({ kind: 'ok', text: `${Object.keys(added).length} holidays added. Those days now fill in as 0 hours.` });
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

  // -------- backup / restore --------
  const downloadBackup = () => {
    const data = JSON.stringify({ version: 1, weeks, holidays }, null, 2);
    downloadBlob(new Blob([data], { type: 'application/json' }), `Timesheet_Backup_${dateToYMD(new Date())}.json`);
  };
  const restoreBackup = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      data = null;
    }
    const valid =
      data?.version === 1 &&
      data.weeks && typeof data.weeks === 'object' &&
      data.holidays && typeof data.holidays === 'object' &&
      Object.entries(data.weeks).every(([k, w]) => isValidWeek(k, w)) &&
      Object.entries(data.holidays).every(([k, n]) => YMD.test(k) && typeof n === 'string');
    if (!valid) return setMessage({ kind: 'error', text: 'That file is not a valid timesheet backup. Nothing was changed.' });
    if (!window.confirm('Restore this backup? Weeks in the backup replace the same weeks saved here, and any unsaved changes are lost.')) return;

    const nextWeeks = { ...weeks, ...data.weeks };
    const nextHolidays = { ...holidays, ...data.holidays };
    if (!writeStore(WEEKS_KEY, nextWeeks) || !storeHolidays(nextHolidays)) {
      return setMessage({ kind: 'error', text: 'Could not finish the restore. Browser storage is full or blocked.' });
    }
    setWeeks(nextWeeks);
    setDays(nextWeeks[weekBegin]?.days ?? buildDays(weekBegin, nextHolidays));
    setDirty(false);
    setMessage({ kind: 'ok', text: 'Backup restored.' });
  };

  if (!hydrated) return null;

  const weekStatus = dirty ? 'Unsaved changes' : savedWeek ? (savedWeek.exported ? 'Exported' : 'Saved') : 'Not saved yet';

  return (
    <main style={{ maxWidth: 800, margin: '24px auto', padding: '0 12px', fontFamily: 'Segoe UI, Tahoma, Geneva, Verdana, sans-serif' }}>
      <fieldset disabled={loading} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {/* ---------- Timesheet ---------- */}
        <div style={card}>
          <h1 style={{ fontWeight: 700, margin: '0 0 20px' }}>Timesheet Export</h1>

          <section style={{ marginBottom: 24 }}>
            <h2 style={h2}>Employee Details</h2>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
              {PROFILE_FIELDS.map((f) => (
                <div key={f.id} style={{ flex: '1 1 300px', display: 'flex', flexDirection: 'column' }}>
                  <label htmlFor={f.id} style={{ marginBottom: 6, fontWeight: 500 }}>{f.label}</label>
                  <input
                    id={f.id}
                    type={f.type}
                    value={profile[f.id]}
                    placeholder={f.placeholder}
                    onChange={(e) => setProfile((p) => ({ ...p, [f.id]: e.target.value }))}
                    style={input}
                  />
                </div>
              ))}
            </div>
          </section>

          <section style={{ marginBottom: 24 }}>
            <h2 style={h2}>Week</h2>
            <div style={row}>
              {[['Last week', -1], ['This week', 0], ['Next week', 1]].map(([label, n]) => {
                const active = weekBegin === relativeMonday(n);
                return (
                  <button key={label} type="button" aria-pressed={active} onClick={() => openWeek(relativeMonday(n))} style={active ? primary : button}>
                    {label}
                  </button>
                );
              })}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 14 }}>
              {[['week_begin', 'Week Begin (Monday)', weekBegin], ['week_end', 'Week End (Friday)', weekEnd]].map(([field, label, value]) => (
                <div key={field} style={{ flex: '1 1 200px', display: 'flex', flexDirection: 'column' }}>
                  <label htmlFor={field} style={{ marginBottom: 6, fontWeight: 500 }}>{label}</label>
                  <input
                    id={field}
                    type="date"
                    value={draft?.field === field ? draft.value : value}
                    onPointerDown={() => { typing.current = false; }}
                    onKeyDown={() => { typing.current = true; }}
                    onChange={(e) => pickDate(field, e.target.value)}
                    onBlur={() => { typing.current = false; setDraft(null); }}
                    style={input}
                  />
                </div>
              ))}
            </div>
            <p style={{ margin: '12px 0 0' }}>
              <strong>Mon {formatDay(weekBegin)} to Fri {formatDay(weekEnd, true)}</strong>
              <span data-testid="week-status" style={{ marginLeft: 10, color: dirty ? '#9a4b00' : '#555', fontSize: 14 }}>{weekStatus}</span>
            </p>
          </section>

          <section>
            <h2 style={h2}>Daily Hours</h2>
            {days.map((d, i) => (
              <div key={d.work_date} data-testid={`day-${WEEKDAYS[i]}`} style={{ ...row, padding: '10px 0', borderBottom: '1px solid #e5e5e5' }}>
                <div style={{ flex: '1 1 120px' }}>
                  <strong>{WEEKDAYS[i]}</strong> {formatDay(d.work_date)}
                  {holidays[d.work_date] !== undefined && (
                    <div style={{ fontSize: 13, color: '#11502a' }}>{holidays[d.work_date]}</div>
                  )}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {Object.entries(DAY_TYPES).map(([type, { label }]) => (
                    <button
                      key={type}
                      type="button"
                      aria-pressed={d.type === type}
                      onClick={() => d.type !== type && updateDay(i, makeDay(d.work_date, type))}
                      style={{ ...button, padding: '7px 10px', fontSize: 13, ...(d.type === type ? { ...TYPE_COLORS[type], fontWeight: 600 } : {}) }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <input
                  type="number"
                  step="0.25"
                  min="0"
                  max="24"
                  aria-label={`Hours for ${WEEKDAYS[i]}`}
                  value={d.hours}
                  onChange={(e) => changeHours(i, e.target.value)}
                  onFocus={(e) => e.target.select()}
                  style={{ ...input, width: 70, textAlign: 'center' }}
                />
              </div>
            ))}
            <p data-testid="week-total" style={{ textAlign: 'right', margin: '12px 0' }}>
              Total <strong>{fmtHours(total)}</strong> · Regular {fmtHours(Math.min(total, 40))} · Overtime {fmtHours(Math.max(total - 40, 0))}
            </p>
          </section>

          <div style={row}>
            <button type="button" onClick={handleExport} style={{ ...primary, padding: '12px 20px', opacity: loading ? 0.7 : 1 }}>
              {loading ? 'Exporting…' : 'Export Excel'}
            </button>
            <button type="button" onClick={handleSave} style={{ ...button, padding: '12px 20px' }}>Save week</button>
          </div>
          <div role="status">
            {message && (
              <p
                style={{
                  margin: '14px 0 0',
                  padding: '10px 12px',
                  borderRadius: 4,
                  overflowWrap: 'anywhere',
                  ...(message.kind === 'ok' ? TYPE_COLORS.holiday : TYPE_COLORS.leave),
                }}
              >
                {message.text}
              </p>
            )}
          </div>
        </div>

        {/* ---------- Monthly summary ---------- */}
        <div style={card} data-testid="monthly">
          <div style={{ ...row, justifyContent: 'space-between', marginBottom: 14 }}>
            <h2 style={{ ...h2, margin: 0 }}>Monthly Summary</h2>
            <div style={row}>
              <button type="button" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))} style={button}>‹</button>
              <strong style={{ minWidth: 130, textAlign: 'center' }}>
                {parseYMDLocal(`${month}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}
              </strong>
              <button type="button" aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))} style={button}>›</button>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
            {[
              ['Total hours', summary.totals.hours],
              ['Days worked', summary.totals.worked],
              ['Leave days', summary.totals.leave],
              ['Holidays', summary.totals.holidays],
              ['Days not saved', summary.totals.missing],
            ].map(([label, value]) => (
              <div key={label} data-testid={`stat-${label}`} style={{ flex: '1 1 110px', padding: 12, background: '#f4f6f8', borderRadius: 6 }}>
                <div style={{ fontSize: 22, fontWeight: 700 }}>{fmtHours(value)}</div>
                <div style={{ fontSize: 13, color: '#555' }}>{label}</div>
              </div>
            ))}
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead>
                <tr>
                  <th style={{ ...cell, textAlign: 'left' }}>Week of</th>
                  {WEEKDAYS.map((w) => <th key={w} style={cell}>{w}</th>)}
                  <th style={cell}>Hours</th>
                  <th style={cell}>Status</th>
                </tr>
              </thead>
              <tbody>
                {summary.rows.map((r) => (
                  <tr key={r.key}>
                    <td style={{ ...cell, textAlign: 'left', whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        onClick={() => openWeek(r.key)}
                        style={{ background: 'none', border: 0, padding: 0, color: '#0067b8', textDecoration: 'underline', cursor: 'pointer', font: 'inherit' }}
                      >
                        {formatDay(r.key)}
                      </button>
                    </td>
                    {r.cells.map((c, i) => {
                      if (!c) return <td key={i} style={cell} />;
                      if (!c.day) return <td key={i} style={{ ...cell, color: '#767676' }}>–</td>;
                      const { type, hours } = c.day;
                      const text = type === 'holiday' ? 'Holiday' : type === 'leave' ? 'Leave' : fmtHours(hours);
                      return (
                        <td key={i} style={{ ...cell, ...(type === 'work' ? {} : TYPE_COLORS[type]) }} title={type === 'holiday' ? holidays[c.date] : undefined}>
                          {text}
                        </td>
                      );
                    })}
                    <td style={{ ...cell, fontWeight: 600 }}>{r.rec ? fmtHours(r.hours) : '–'}</td>
                    <td style={cell}>{r.rec ? (r.rec.exported ? 'Exported' : 'Saved') : 'Not saved'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ ...row, marginTop: 16 }}>
            <button type="button" onClick={downloadMonthCsv} style={button}>Download month (CSV)</button>
            <button type="button" onClick={downloadBackup} style={button}>Backup all data</button>
            <button type="button" onClick={() => restoreInput.current?.click()} style={button}>Restore backup</button>
            <input ref={restoreInput} type="file" accept=".json,application/json" onChange={restoreBackup} aria-label="Backup file" style={{ display: 'none' }} />
          </div>
          <p style={{ fontSize: 13, color: '#555', margin: '10px 0 0' }}>
            Your data is stored only in this browser. Clearing browser data deletes it, so take a backup regularly.
          </p>
        </div>

        {/* ---------- Holidays ---------- */}
        <div style={card} data-testid="holidays">
          <h2 style={h2}>Company Holidays</h2>
          <form onSubmit={addHoliday} style={{ ...row, marginBottom: 12 }}>
            <input
              type="date"
              required
              min="2000-01-01"
              aria-label="Holiday date"
              value={newHoliday.date}
              onChange={(e) => setNewHoliday((h) => ({ ...h, date: e.target.value }))}
              style={input}
            />
            <input
              type="text"
              required
              aria-label="Holiday name"
              placeholder="Holiday name"
              value={newHoliday.name}
              onChange={(e) => setNewHoliday((h) => ({ ...h, name: e.target.value }))}
              style={{ ...input, flex: '1 1 180px' }}
            />
            <button type="submit" style={button}>Add holiday</button>
            <button type="button" onClick={() => pdfInput.current?.click()} style={primary}>Import PDF</button>
            <input ref={pdfInput} type="file" accept=".pdf,application/pdf" onChange={importPdf} aria-label="Holiday PDF" style={{ display: 'none' }} />
          </form>
          <div role="status">
            {holidayMessage && (
              <p style={{ margin: '0 0 12px', padding: '10px 12px', borderRadius: 4, ...(holidayMessage.kind === 'ok' ? TYPE_COLORS.holiday : TYPE_COLORS.leave) }}>
                {holidayMessage.text}
              </p>
            )}
          </div>
          {pdfRows && (
            <div data-testid="pdf-preview" style={{ background: '#f4f6f8', borderRadius: 6, padding: 14, marginBottom: 14 }}>
              <strong>Found {pdfRows.length} dates in the PDF</strong>
              <p style={{ fontSize: 13, color: '#555', margin: '4px 0 10px' }}>Check the dates, untick any you do not get, then add them.</p>
              {pdfRows.map((h, i) => (
                <div key={i} style={{ ...row, flexWrap: 'nowrap', marginBottom: 6 }}>
                  <input type="checkbox" aria-label={`Include ${h.name}`} checked={h.selected} onChange={(e) => editPdfRow(i, { selected: e.target.checked })} />
                  <input type="date" aria-label={`Date ${i + 1}`} value={h.date} onChange={(e) => editPdfRow(i, { date: e.target.value })} style={{ ...input, padding: '6px 8px' }} />
                  <span style={{ width: 34, fontSize: 13, color: '#555' }}>
                    {h.date ? parseYMDLocal(h.date).toLocaleDateString('en-GB', { weekday: 'short' }) : ''}
                  </span>
                  <input type="text" aria-label={`Name ${i + 1}`} value={h.name} onChange={(e) => editPdfRow(i, { name: e.target.value })} style={{ ...input, padding: '6px 8px', flex: '1 1 0', minWidth: 0 }} />
                </div>
              ))}
              <div style={{ ...row, marginTop: 12 }}>
                <button type="button" disabled={pdfSelected.length === 0} onClick={addPdfHolidays} style={primary}>Add {pdfSelected.length} holidays</button>
                <button type="button" onClick={() => setPdfRows(null)} style={button}>Cancel</button>
              </div>
            </div>
          )}
          {Object.keys(holidays).length === 0 ? (
            <p style={{ color: '#555', margin: 0 }}>No holidays yet. Dates you add here fill in as 0 hours.</p>
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {Object.entries(holidays).sort(([a], [b]) => a.localeCompare(b)).map(([date, name]) => (
                <li key={date} style={{ ...row, justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #e5e5e5' }}>
                  <span>{formatDay(date, true)} · {name}</span>
                  <button type="button" aria-label={`Remove ${name}`} onClick={() => removeHoliday(date)} style={{ ...button, padding: '5px 10px', fontSize: 13 }}>Remove</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </fieldset>
    </main>
  );
}
