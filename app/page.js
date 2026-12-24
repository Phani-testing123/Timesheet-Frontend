'use client';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import axios from 'axios';

const apiUrl = (process.env.NEXT_PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
// PDF reader, loaded only when a holiday PDF is imported. The PDF itself never leaves the browser.
const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build';

// -------- browser storage keys --------
const PROFILE_KEY = 'ts_profile_v1';
const WEEKS_KEY = 'ts_weeks_v1'; // { "<monday>": { week_begin, week_end, days, exported } }
const NOTIFY_KEY = 'ts_notify_v1'; // { on, time: '16:00', last: '<Friday already reminded>' }
const THEME_KEY = 'ts_theme_v1'; // { theme: 'light' | 'dark' }
const TOUR_KEY = 'ts_tour_v1'; // { seen: true } once played or closed
const WISH_KEY = 'ts_wish_v1'; // { closed: wish the user closed, played: day the animation last ran }
const LEAVE_KEY = 'ts_leave_v1'; // { "2026": { carry, added, usedBefore } }, carry null = last year's balance
const SHARED_KEY = 'ts_shared_holidays_v1'; // last list read from the company PDF: { tag, holidays }

// Company holiday list for ALL users: the file public/holidays.pdf in this project.
// Replace that file and push to update everyone. Users cannot change the list.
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

// -------- greeting --------
// Always about the current week, whichever week is open on screen
function greetingFor(now, name, thisWeek, unsaved) {
  const hour = now.getHours();
  const hello = hour < 5 ? 'Hello' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const who = name.trim().replace(/\s+/g, ' ');
  let text;
  if (!who) text = 'Fill in your details once to get started.';
  else if (unsaved) text = 'You have changes this week that are not saved yet.';
  else if (thisWeek?.exported) text = "This week is exported. You're all set.";
  else if (thisWeek) text = 'This week is saved. Export it when you are ready.';
  else if (now.getDay() >= 1 && now.getDay() <= 3) text = 'Mark any leave as you go, and export at the end of the week.';
  else text = 'This week is ready to check and export.';
  return { title: who ? `${hello}, ${who}` : hello, text };
}

// Next day off from the company list (weekends skipped): { name, days } or null
function nextHoliday(today, holidays) {
  const date = Object.keys(holidays).sort().find((d) => d > today && parseYMDLocal(d).getDay() % 6 !== 0);
  if (!date) return null;
  return { name: holidays[date].replace(/\s*\(observed\)/i, ''), days: Math.round((parseYMDLocal(date) - parseYMDLocal(today)) / 86400000) };
}

// -------- holiday and new year wishes --------
// Matched against the holiday name in holidays.pdf. Change the messages and animations here.
// Solemn days have no animation on purpose.
const WISHES = [
  [/new year/i, '🎉', (year) => `Happy New Year ${year}!`, 'Wishing you a great year ahead.', 'fireworks'],
  [/christmas/i, '🎄', () => 'Merry Christmas!', 'Enjoy your day with family and friends.', 'snow'],
  [/day after thanksgiving/i, '🍂', () => 'Enjoy the long weekend!', 'Have a relaxing day off.', 'leaves'],
  [/thanksgiving/i, '🍂', () => 'Happy Thanksgiving!', 'Thank you for all your hard work.', 'leaves'],
  [/easter/i, '🌷', () => 'Happy Easter!', 'Have a lovely day.', 'petals'],
  [/good friday/i, '🕊️', () => 'Wishing you a peaceful Good Friday.', ''],
  [/memorial/i, '🎗️', () => 'Memorial Day', 'Remembering those who gave their lives in service.'],
  [/martin luther king/i, '🕊️', () => 'Martin Luther King Jr. Day', 'Honoring his life and work today.'],
  [/independence/i, '🎆', () => 'Happy Independence Day!', 'Enjoy the celebrations.', 'usa'],
  [/labor/i, '🛠️', () => 'Happy Labor Day!', 'Thank you for all your hard work.', 'confetti'],
  [/president/i, '⭐', () => "Happy Presidents' Day!", 'Enjoy your day off.', 'confetti'],
];
// { key, icon, title, text, effect } for today, or null on a normal day
function wishFor(today, holidays) {
  const year = Number(today.slice(0, 4));
  const find = (name) => WISHES.find(([re]) => re.test(name));
  if (holidays[today] !== undefined) {
    const name = holidays[today].replace(/\s*\(observed\)/i, '');
    const w = find(name);
    // New Year's Day can be observed on 31 December
    const wishYear = today.endsWith('-12-31') ? year + 1 : year;
    return w
      ? { key: today, icon: w[1], title: w[2](wishYear), text: w[3], effect: w[4] }
      : { key: today, icon: '🎉', title: `Today is ${name}.`, text: 'Enjoy your day off.', effect: 'confetti' };
  }
  // first week of January, so people see it when they are back at work
  if (today.slice(5) <= '01-07') return { key: `${year}-new-year`, icon: '🎉', title: `Happy New Year ${year}!`, text: 'Wishing you a great year ahead.', effect: 'fireworks' };
  // last working day before a holiday (weekends in between are skipped)
  for (let n = 1; n <= 4; n++) {
    const d = addDays(parseYMDLocal(today), n);
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    const name = holidays[dateToYMD(d)];
    if (!weekend && name === undefined) return null;
    if (weekend) continue;
    const plain = name.replace(/\s*\(observed\)/i, '');
    const when = n === 1 ? 'tomorrow' : `on ${d.toLocaleDateString('en-GB', { weekday: 'long' })}`;
    const w = find(plain);
    const notice = `${plain} is ${when}. Enjoy your day off!`;
    // New Year's Day can be observed on 31 December
    const wishYear = d.getFullYear() + (d.getMonth() === 11 ? 1 : 0);
    // solemn days (no animation) get the notice only
    return {
      key: `${today}-before`,
      icon: w?.[1] ?? '🎉',
      title: w?.[4] ? w[2](wishYear) : `${plain} is ${when}.`,
      text: w?.[4] ? notice : 'Enjoy your day off.',
      effect: w ? w[4] : 'confetti',
    };
  }
  return null;
}

// -------- festive animation --------
// Draws on a see-through layer over the page. Clicks pass through it. Returns a function that stops it.
const FX_SECONDS = 9;
const FX_COLORS = {
  fireworks: ['#e11d48', '#f59e0b', '#0b5cad', '#16a34a', '#9333ea', '#ea580c'],
  usa: ['#c81e2b', '#1d4ed8', '#7c93b8'],
  confetti: ['#e11d48', '#f59e0b', '#0b5cad', '#16a34a', '#9333ea'],
  snow: ['#7fb0dc', '#a3c8e8', '#5f9bd1'],
  leaves: ['#c2410c', '#d97706', '#a16207', '#b91c1c'],
  petals: ['#f472b6', '#fb9ac4', '#fbbf24', '#c084fc'],
};
function playFestive(canvas, kind, onEnd) {
  const ctx = canvas.getContext('2d');
  const colors = FX_COLORS[kind];
  const isFireworks = kind === 'fireworks' || kind === 'usa';
  const rand = (a, b) => a + Math.random() * (b - a);
  const pickColor = () => colors[Math.floor(Math.random() * colors.length)];
  let w;
  let h;
  const resize = () => {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  };
  resize();
  window.addEventListener('resize', resize);

  const small = w < 640;
  let rockets = [];
  let sparks = [];
  let nextRocket = 0;
  const falling = isFireworks ? [] : Array.from({ length: small ? 45 : 110 }, () => ({
    x: rand(0, w), y: rand(-h, 0), r: kind === 'snow' ? rand(2, 6) : rand(6, 12), v: kind === 'snow' ? rand(60, 130) : rand(90, 190),
    sway: rand(15, 45), phase: rand(0, 6), spin: rand(-3, 3), color: pickColor(),
  }));

  const burst = (x, y) => {
    const color = pickColor();
    const second = pickColor();
    const count = small ? 45 : 80;
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + rand(-0.05, 0.05);
      const speed = rand(110, 300) * (small ? 0.7 : 1);
      sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 1, fade: rand(0.55, 0.9), color: i % 3 ? color : second });
    }
  };
  const drawFlake = (p) => {
    ctx.strokeStyle = p.color;
    ctx.lineWidth = Math.max(1, p.r / 4);
    ctx.beginPath();
    for (let a = 0; a < 3; a++) {
      const c = Math.cos((a * Math.PI) / 3) * p.r;
      const s = Math.sin((a * Math.PI) / 3) * p.r;
      ctx.moveTo(-c, -s);
      ctx.lineTo(c, s);
    }
    ctx.stroke();
  };
  const drawPiece = (p) => {
    ctx.fillStyle = p.color;
    ctx.beginPath();
    if (kind === 'confetti') ctx.rect(-p.r / 2, -p.r / 3, p.r, p.r * 0.6);
    else if (kind === 'petals') ctx.ellipse(0, 0, p.r * 0.8, p.r * 0.45, 0, 0, Math.PI * 2);
    else {
      ctx.moveTo(-p.r, 0);
      ctx.quadraticCurveTo(0, -p.r * 0.9, p.r, 0);
      ctx.quadraticCurveTo(0, p.r * 0.9, -p.r, 0);
    }
    ctx.fill();
  };

  let first = null;
  let last = null;
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener('resize', resize);
    ctx.clearRect(0, 0, w, h);
  };
  const step = (now) => {
    first ??= now;
    const t = (now - first) / 1000;
    const dt = Math.min(0.05, (now - (last ?? now)) / 1000);
    last = now;
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';

    if (isFireworks) {
      if (t >= nextRocket && t < FX_SECONDS - 2) {
        rockets.push({ x: rand(w * 0.12, w * 0.88), y: h, top: rand(h * 0.15, h * 0.45), color: pickColor() });
        nextRocket = t + rand(0.25, 0.6);
      }
      rockets = rockets.filter((k) => {
        k.y -= h * 1.1 * dt;
        if (k.y <= k.top) {
          burst(k.x, k.top);
          return false;
        }
        ctx.strokeStyle = k.color;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(k.x, k.y);
        ctx.lineTo(k.x, k.y + 22);
        ctx.stroke();
        return true;
      });
      sparks = sparks.filter((k) => {
        k.vx *= 1 - 1.1 * dt;
        k.vy = k.vy * (1 - 1.1 * dt) + 120 * dt;
        k.x += k.vx * dt;
        k.y += k.vy * dt;
        k.life -= k.fade * dt;
        if (k.life <= 0) return false;
        ctx.globalAlpha = Math.min(1, k.life * 1.6);
        ctx.strokeStyle = k.color;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(k.x, k.y);
        ctx.lineTo(k.x - k.vx * 0.06, k.y - k.vy * 0.06);
        ctx.stroke();
        return true;
      });
      ctx.globalAlpha = 1;
    } else {
      ctx.globalAlpha = Math.min(1, Math.max(0, (FX_SECONDS - t) / 1.5));
      falling.forEach((p) => {
        p.y += p.v * dt;
        if (p.y > h + 20) p.y = -20;
        ctx.save();
        ctx.translate(p.x + Math.sin(t * 1.3 + p.phase) * p.sway, p.y);
        ctx.rotate(p.phase + t * p.spin * (kind === 'snow' ? 0.3 : 1));
        if (kind === 'snow') drawFlake(p);
        else drawPiece(p);
        ctx.restore();
      });
      ctx.globalAlpha = 1;
    }
    if (t < FX_SECONDS) frame = requestAnimationFrame(step);
    else {
      stop();
      onEnd();
    }
  };
  frame = requestAnimationFrame(step);
  return stop;
}

// -------- leave balance --------
// Leave = 1 day, Half day = 0.5. Counted per calendar year from the timesheets.
function leaveUsed(weeks, year) {
  let used = 0;
  Object.values(weeks).forEach((w) =>
    w.days.forEach((d) => {
      if (!d.work_date.startsWith(year)) return;
      if (d.type === 'leave') used += 1;
      if (d.type === 'half') used += 0.5;
    })
  );
  return used;
}
// Returns null until the employee has entered leave for this year or an earlier one
function leaveBalance(leave, weeks, year) {
  const first = Object.keys(leave).sort()[0];
  if (!first || year < first) return null;
  const rec = leave[year] ?? { carry: null, added: 0, usedBefore: 0 };
  const autoCarry = year > first ? Math.max(0, leaveBalance(leave, weeks, String(Number(year) - 1)).left) : 0;
  const carry = rec.carry ?? autoCarry;
  const total = carry + rec.added;
  const used = rec.usedBefore + leaveUsed(weeks, year);
  return { ...rec, autoCarry, carry, total, used, left: total - used };
}
const daysText = (n) => `${fmtHours(n)} ${n === 1 ? 'day' : 'days'}`;

// -------- leave planner --------
// Best breaks for a number of leave days: runs of leave that join up with holidays and weekends.
function planBreaks(count, today, holidays, weeks) {
  const last = Object.keys(holidays).sort().pop();
  if (!last) return [];
  const onLeave = new Set();
  Object.values(weeks).forEach((w) => w.days.forEach((d) => { if (d.type === 'leave') onLeave.add(d.work_date); }));
  const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;
  const kind = (d) => {
    const ymd = dateToYMD(d);
    if (isWeekend(d)) return 'weekend';
    if (holidays[ymd] !== undefined) return 'holiday';
    return onLeave.has(ymd) ? 'booked' : 'work';
  };
  const horizon = new Date(Number(last.slice(0, 4)), 11, 31);
  const found = [];
  for (let d = addDays(parseYMDLocal(today), 1); d <= horizon; d = addDays(d, 1)) {
    if (kind(d) !== 'work') continue;
    const leaveDays = [];
    let end = d;
    for (let x = d; leaveDays.length < count; x = addDays(x, 1)) {
      if (kind(x) === 'work') leaveDays.push(dateToYMD(x));
      end = x;
    }
    if (end > horizon) break;
    let start = d;
    while (kind(addDays(start, -1)) !== 'work') start = addDays(start, -1);
    while (kind(addDays(end, 1)) !== 'work') end = addDays(end, 1);
    const cells = [];
    for (let x = start; x <= end; x = addDays(x, 1)) {
      const ymd = dateToYMD(x);
      cells.push({ date: ymd, kind: leaveDays.includes(ymd) ? 'leave' : kind(x), letter: 'SMTWTFS'[x.getDay()] });
    }
    const names = [...new Set(cells.filter((c) => c.kind === 'holiday').map((c) => holidays[c.date].replace(/\s*\(observed\)/i, '')))];
    if (names.length) found.push({ start: cells[0].date, end: cells[cells.length - 1].date, leaveDays, cells, names });
  }
  // longest first, then soonest, without overlaps
  found.sort((a, b) => b.cells.length - a.cells.length || a.start.localeCompare(b.start));
  const picked = [];
  found.forEach((f) => { if (!picked.some((p) => f.start <= p.end && f.end >= p.start)) picked.push(f); });
  return picked.slice(0, 6);
}

// -------- year in review --------
// Uses only days saved in this browser, up to today. Returns null until enough weeks are saved for a good story.
const REVIEW_MIN_WEEKS = 8;
function reviewYear(weeks, year, today) {
  const r = { year, hours: 0, worked: 0, leave: 0, holidays: 0, weeks: 0, overtime: 0, longest: null, months: Array(12).fill(0), rest: null };
  const off = {};
  Object.values(weeks).forEach((w) => {
    const days = w.days.filter((d) => d.work_date.startsWith(year) && d.work_date <= today);
    if (!days.length) return;
    r.weeks += 1;
    days.forEach((d) => {
      r.hours += d.hours;
      r.months[Number(d.work_date.slice(5, 7)) - 1] += d.hours;
      if (d.hours > 0) r.worked += d.type === 'half' ? 0.5 : 1;
      if (d.type === 'leave') r.leave += 1;
      if (d.type === 'half') r.leave += 0.5;
      if (d.type === 'holiday') r.holidays += 1;
      if (d.type === 'leave' || d.type === 'holiday') off[d.work_date] = true;
    });
    const total = sumHours(days);
    r.overtime += Math.max(0, total - 40);
    if (!r.longest || total > r.longest.hours) r.longest = { monday: w.week_begin, hours: total };
  });
  if (r.weeks < REVIEW_MIN_WEEKS) return null;
  // longest break: leave and holidays joined by weekends
  let start = null;
  let hasDayOff = false;
  for (let d = new Date(Number(year), 0, 1); dateToYMD(d) <= today && d.getFullYear() === Number(year); d = addDays(d, 1)) {
    const ymd = dateToYMD(d);
    if (off[ymd] || d.getDay() === 0 || d.getDay() === 6) {
      start ??= ymd;
      hasDayOff ||= Boolean(off[ymd]);
      const length = Math.round((d - parseYMDLocal(start)) / 86400000) + 1;
      if (hasDayOff && length > (r.rest?.days ?? 2)) r.rest = { from: start, to: ymd, days: length };
    } else {
      start = null;
      hasDayOff = false;
    }
  }
  return r;
}
const bigNumber = (n) => (Math.round(n * 10) / 10).toLocaleString('en-IN');

// Draws the summary as a picture and downloads it
function saveReviewPicture(r, name) {
  const c = document.createElement('canvas');
  c.width = 1080;
  c.height = 1350;
  const x = c.getContext('2d');
  const font = getComputedStyle(document.querySelector('.ts')).fontFamily;
  const text = (t, px, py, size, weight = 400, color = '#fff', maxWidth = 920) => {
    x.font = `${weight} ${size}px ${font}`;
    x.fillStyle = color;
    x.fillText(t, px, py, maxWidth);
  };
  x.fillStyle = '#0b3d78';
  x.fillRect(0, 0, 1080, 1350);
  text(name, 80, 150, 44, 600, '#bcd7f2');
  text(`My ${r.year}`, 80, 270, 120, 800);
  text(bigNumber(r.hours), 80, 480, 170, 800, '#ffd15c');
  text('hours', 80, 566, 44, 600, '#bcd7f2');
  const top = Math.max(...r.months, 1);
  r.months.forEach((m, i) => {
    const h = Math.max(6, (m / top) * 210);
    x.fillStyle = m ? '#ffd15c' : '#2c5f9b';
    x.fillRect(80 + i * 77, 830 - h, 56, h);
    text('JFMAMJJASOND'[i], 96 + i * 77, 875, 30, 600, '#bcd7f2');
  });
  [
    [bigNumber(r.worked), 'days worked'], [bigNumber(r.overtime), 'overtime hours'], [bigNumber(r.leave), 'leave days'],
    [bigNumber(r.holidays), 'holidays'], [bigNumber(r.longest.hours), 'hours in the longest week'], [r.rest ? bigNumber(r.rest.days) : '–', 'days in the longest break'],
  ].forEach(([n, label], i) => {
    const px = 80 + (i % 2) * 480;
    const py = 1010 + Math.floor(i / 2) * 115;
    text(n, px, py, 60, 800);
    text(label, px, py + 38, 28, 400, '#bcd7f2', 440);
  });
  c.toBlob((blob) => blob && downloadBlob(blob, `My_${r.year}_in_review.png`), 'image/png');
}

// -------- storage helpers --------
function readStore(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
let storagePaused = false; // true during the tour, so sample data is never stored
function writeStore(key, value) {
  if (storagePaused) return true;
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

// -------- Friday reminder --------
// Weekly calendar event, from the next Friday that is not a holiday. Times have no
// zone, so the reminder follows the employee's own clock.
const REMINDER_TITLE = 'Submit your timesheet';
function reminderTimes(time, holidays) {
  const now = new Date();
  const [h, m] = (/^\d\d:\d\d/.test(time) ? time : '16:00').split(':').map(Number);
  let day = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
  while (day.getDay() !== 5 || day <= now || holidays[dateToYMD(day)] !== undefined) {
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, h, m);
  }
  const stamp = (d) => `${dateToYMD(d).replace(/-/g, '')}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
  return { first: day, start: stamp(day), end: stamp(new Date(day.getTime() + 15 * 60000)) };
}
function googleReminderUrl({ start, end }, link) {
  return `https://calendar.google.com/calendar/render?${new URLSearchParams({
    action: 'TEMPLATE', text: REMINDER_TITLE, dates: `${start}/${end}`, recur: 'RRULE:FREQ=WEEKLY;BYDAY=FR', details: link,
  })}`;
}
function reminderFile({ start, end }, link) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Timesheet//Reminder//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', 'UID:friday-timesheet-reminder@timesheet', `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`,
    `DTSTART:${start}`, `DTEND:${end}`, 'RRULE:FREQ=WEEKLY;BYDAY=FR', `SUMMARY:${REMINDER_TITLE}`, `DESCRIPTION:${link}`, `URL:${link}`, 'TRANSP:TRANSPARENT',
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${REMINDER_TITLE}`, 'TRIGGER:PT0M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

// Browser notification: a web page can show one only while it is open in a tab.
// Phone browsers do not allow it from a page, so the option is not offered there.
const canNotify = () => 'Notification' in window && !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
function showNotification(title, body) {
  const n = new Notification(title, { body, icon: '/icon.png', tag: 'timesheet-reminder' });
  n.onclick = () => { window.focus(); n.close(); };
}
function checkReminder(holidays) {
  const { on, time, last } = readStore(NOTIFY_KEY);
  const now = new Date();
  const today = dateToYMD(now);
  if (!on || storagePaused || now.getDay() !== 5 || last === today || holidays[today] !== undefined) return;
  if (`${pad(now.getHours())}:${pad(now.getMinutes())}` < time) return;
  if (!canNotify() || Notification.permission !== 'granted') return;
  if (readStore(WEEKS_KEY)[dateToYMD(mondayOf(now))]?.exported) return;
  writeStore(NOTIFY_KEY, { on, time, last: today });
  showNotification(REMINDER_TITLE, "This week's timesheet is not exported yet.");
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

// Vercel Web Analytics: anonymous visitor numbers, shown in the Vercel project under Analytics
function startAnalytics() {
  if (window.location.hostname === 'localhost' || document.querySelector('script[data-ts-analytics]')) return;
  window.va = window.va || ((...args) => (window.vaq = window.vaq || []).push(args));
  const script = document.createElement('script');
  script.src = '/_vercel/insights/script.js';
  script.defer = true;
  script.dataset.tsAnalytics = '1';
  document.head.appendChild(script);
}

// -------- styles --------
const CSS = `
  :root { --page: #eaeff5; --card: #fff; --raised: #fff; --ink: #17212e; --muted: #566372; --hint: #6b7682; --line: #dfe4ea; --line-strong: #b9c2cc; --line-hover: #8d99a6;
    --accent: #0b5cad; --accent-dark: #084886; --btn: #0b5cad; --btn-hover: #084886; --soft: #f7f9fb; --track: #e9edf1; --track-ink: #45515e; --track-hover: #dfe5ea;
    --half: #ffe59a; --half-ink: #574000; --leave: #f9d0cd; --leave-ink: #7a1a13; --hol: #c5e9d0; --hol-ink: #0f4c27; --weekend: #e4e9ee; --good: #1b6b3a; --warn: #8a4600;
    --bad: #b42318; --bad-bg: #fff6f5; --wish: #fff3d6; --wish-ink: #4a3500;
    --m-work: #1f74c9; --m-over: #0a3a70; --m-leave: #df6257; --m-half: #e2a91b; --m-hol: #35a062; --m-none: #cfd7e0; --navy: #0b3d78; --navy-hover: #0f4c94;
    --shadow: 0 1px 2px rgb(16 42 76 / 0.07), 0 10px 28px -10px rgb(16 42 76 / 0.16); --shadow-up: 0 2px 4px rgb(16 42 76 / 0.08), 0 20px 40px -12px rgb(16 42 76 / 0.28); }
  :root[data-theme='dark'] { color-scheme: dark; --page: #11171e; --card: #1a222b; --raised: #435365; --ink: #e9eef3; --muted: #a6b3c0; --hint: #93a1ae; --line: #2c3742; --line-strong: #4a5865; --line-hover: #72818f;
    --accent: #7fbcf5; --accent-dark: #e3f1ff; --btn: #1a69ba; --btn-hover: #155697; --soft: #222c37; --track: #29343f; --track-ink: #bcc8d3; --track-hover: #35424f;
    --half: #5e4b10; --half-ink: #ffe9a8; --leave: #6d2b27; --leave-ink: #ffd8d4; --hol: #1f5535; --hol-ink: #ccf2d9; --weekend: #313c47; --good: #82d8a3; --warn: #f2b970;
    --bad: #ff9d93; --bad-bg: #3a2122; --wish: #3b3217; --wish-ink: #ffebb8;
    --m-work: #4f9fea; --m-over: #b5dbff; --m-leave: #e5766b; --m-half: #dcae37; --m-hol: #49b777; --m-none: #3d4a57; --navy: #143f73; --navy-hover: #1a4f8e;
    --shadow: 0 0 0 1px #28333e, 0 10px 28px -10px rgb(0 0 0 / 0.5); --shadow-up: 0 0 0 1px #3a4855, 0 20px 40px -12px rgb(0 0 0 / 0.7); }
  ::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
  body { margin: 0; background: var(--page); }
  .ts {
    min-height: 100vh; overflow-x: clip; background: var(--page); color: var(--ink); font: 14px/1.45 Inter, 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif; }
  .ts * { box-sizing: border-box; }
  .ts fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
  .ts h1, .ts h2, .ts p { margin: 0; }
  .ts button, .ts input { font: inherit; color: inherit; }
  .ts-wrap { max-width: 1160px; margin: 0 auto; padding: 0 24px; }

  .ts-top { position: sticky; top: 0; z-index: 5; background: var(--card); border-bottom: 1px solid var(--line); }
  .ts-top .ts-wrap { min-height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .ts-top h1 { display: flex; align-items: center; gap: 11px; margin-right: auto !important; font-size: 19px; font-weight: 700; letter-spacing: -0.01em; }
  .ts-tools { display: flex; align-items: center; gap: 4px; }
  .ts-tool { min-height: 38px; min-width: 38px; padding: 0 12px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 7px; background: transparent; color: var(--accent) !important; font-weight: 600 !important; cursor: pointer; white-space: nowrap; }
  .ts-tool.icon { padding: 0; color: var(--muted) !important; }
  .ts-tool:hover { background: var(--track); }
  .ts-actions { display: flex; gap: 10px; }

  .ts-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 38px; padding: 0 14px; border: 1px solid var(--line-strong);
    border-radius: 10px; background: var(--card); font-weight: 600 !important; cursor: pointer; white-space: nowrap; transition: background 0.15s, border-color 0.15s, box-shadow 0.15s, transform 0.1s; }
  .ts-btn:active { transform: scale(0.97); }
  .ts-btn:hover { background: var(--soft); border-color: var(--line-hover); }
  .ts-btn.primary { background: var(--btn); border-color: var(--btn); color: #fff; box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.22), 0 4px 12px -4px rgb(11 92 173 / 0.6); }
  .ts-btn.primary:hover { background: var(--btn-hover); border-color: var(--btn-hover); }
  .ts-btn.icon { width: 38px; padding: 0; }
  .ts-btn:disabled, fieldset:disabled .ts-btn { opacity: 0.6; cursor: not-allowed; }
  .ts :focus-visible { outline: 2px solid var(--accent, #0b5cad); outline-offset: 2px; }

  .ts-main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 20px; padding-top: 24px; padding-bottom: 56px; }
  .ts-card { background: var(--card); border-radius: 18px; padding: 24px 26px; min-width: 0; box-shadow: var(--shadow); }
  .ts-card.wide { grid-column: 1 / -1; }
  .ts-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  .ts-card h2 { font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }

  .ts-fields { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
  .ts-fields.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ts-field label { display: block; margin-bottom: 6px; font-size: 13px; font-weight: 600; color: var(--muted); }
  .ts-input { width: 100%; height: 42px; padding: 0 13px; border: 1px solid var(--line-strong); border-radius: 10px; background: var(--card); transition: border-color 0.15s, box-shadow 0.15s;
  }
  .ts-input:focus { outline: none !important; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent); }
  .ts-input:hover { border-color: var(--line-hover); }
  .ts-input[aria-invalid='true'] { border-color: var(--bad); background: var(--bad-bg); }
  .ts-input::placeholder { color: var(--hint); opacity: 1; }
  .ts-error { margin-top: 5px !important; font-size: 13px; color: var(--bad); }

  .ts-range { font-size: 24px !important; letter-spacing: -0.02em !important; }
  .ts-status { display: inline-block; margin-top: 4px; font-size: 13px; color: var(--muted); }
  .ts-status.dirty { color: var(--warn); font-weight: 600; }
  .ts-seg { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; padding: 3px; border-radius: 11px; background: var(--track); }
  .ts-seg button { position: relative; min-height: 34px; padding: 0 12px; border: 0; border-radius: 8px; background: transparent; font-size: 13px; font-weight: 600; color: var(--track-ink); cursor: pointer; white-space: nowrap; transition: color 0.2s; }
  .ts-seg button:hover { color: var(--ink); }
  .ts-seg button[aria-pressed='true'] { color: var(--accent-dark); }
  .ts-seg button.half[aria-pressed='true'] { color: var(--half-ink); }
  .ts-seg button.leave[aria-pressed='true'] { color: var(--leave-ink); }
  .ts-seg button.holiday[aria-pressed='true'] { color: var(--hol-ink);
  }
  .ts-seg::before { content: ""; position: absolute; top: 3px; bottom: 3px; left: 3px; width: calc((100% - 6px) / var(--n)); border-radius: 8px; background: var(--raised); box-shadow: 0 1px 3px rgb(16 42 76 / 0.22); transform: translateX(calc(var(--i) * 100%)); transition: transform 0.32s cubic-bezier(0.3, 1.25, 0.5, 1), background 0.25s;
  }
  .ts-seg.off::before { opacity: 0; }
  .ts-seg.half::before { background: var(--half); }
  .ts-seg.leave::before { background: var(--leave); }
  .ts-seg.holiday::before { background: var(--hol); }

  .ts-days { margin-top: 20px; }
  .ts-day { display: grid; grid-template-columns: minmax(0, 1fr) auto 92px; align-items: center; gap: 18px; min-height: 74px; padding: 10px 0; border-top: 1px solid var(--line); }
  .ts-day-name { display: flex; align-items: baseline; gap: 8px; font-size: 15px; font-weight: 700; line-height: 1.3; }
  .ts-day-name span { font-size: 13px; font-weight: 500; color: var(--good); }
  .ts .ts-day-name .today { color: var(--accent); }
  .ts-day-main { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 14px; }
  .ts-tile { width: 44px; border-radius: 10px; overflow: hidden; text-align: center; background: var(--soft); box-shadow: 0 0 0 1px var(--line), 0 3px 8px -3px rgb(16 42 76 / 0.25); }
  .ts-tile i { display: block; padding: 2px 0; font-size: 11px; line-height: 14px; font-style: normal; font-weight: 700; color: #fff; background: #1a69ba; transition: background 0.25s; }
  .ts-tile b { display: block; font-size: 19px; line-height: 28px; font-weight: 800; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .ts-tile.half i { background: #8a6200; }
  .ts-tile.leave i { background: #b93d33; }
  .ts-tile.holiday i { background: #1c7a43; }
  .ts-bar { position: relative; height: 7px; margin-top: 8px; border-radius: 4px; overflow: hidden; background: var(--track); }
  .ts-bar i { position: absolute; inset: 0 auto 0 0; border-radius: 4px; background: var(--m-work); transition: width 0.45s cubic-bezier(0.2, 0.8, 0.2, 1), background 0.25s; }
  .ts-bar i.over { background: var(--m-over); }
  .ts-bar i.half { background: var(--m-half); }
  .ts-hours { position: relative; }
  .ts-hours .ts-input { padding-right: 30px; text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; appearance: textfield; -moz-appearance: textfield; }
  .ts-hours input::-webkit-inner-spin-button, .ts-hours input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
  .ts-hours span { position: absolute; right: 12px; top: 0; line-height: 42px; color: var(--muted); pointer-events: none; }
  .ts-total { display: flex; align-items: center; justify-content: flex-end; gap: 30px; padding-top: 18px; border-top: 1px solid var(--line-strong); }
  .ts-total div { text-align: left; }
  .ts-remind { display: inline-flex; align-items: center; gap: 7px; margin-right: auto; }
  .ts .ts-remind-text { margin-top: 6px; color: var(--muted); }
  .ts-remind-h { margin-bottom: 8px; font-size: 13px; font-weight: 600; color: var(--muted); }
  .ts-check { display: flex; gap: 11px; cursor: pointer; }
  .ts-check input { flex: none; width: 18px; height: 18px; margin: 1px 0 0; accent-color: var(--accent); cursor: pointer; }
  .ts-check span { font-size: 13px; color: var(--muted); }
  .ts-check b { display: block; font-size: 15px; font-weight: 600; color: var(--ink); }
  .ts .ts-check-note:not(:empty) { margin-top: 8px; font-size: 13px; color: var(--bad); }
  .ts-remind-pick { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .ts-remind-pick .ts-btn { display: grid; place-items: center; text-decoration: none; text-align: center; }
  .ts-total span { display: block; font-size: 13px; color: var(--muted); }
  .ts-total strong { font-size: 24px; font-weight: 800; line-height: 1.2; letter-spacing: -0.02em; font-variant-numeric: tabular-nums;
  }
  .ts-total .ts-ring { position: relative; display: grid; align-content: center; width: 104px; height: 104px; text-align: center; }
  .ts-ring span { order: 1; line-height: 1.2; }
  .ts-ring strong { font-size: 28px; line-height: 1.1; }
  .ts-ring svg { position: absolute; inset: 0; transform: rotate(-90deg); }
  .ts-ring circle { fill: none; stroke-width: 9; stroke: var(--track); }
  .ts-ring .fill { stroke: var(--m-work); transition: stroke-dasharray 0.5s cubic-bezier(0.2, 0.8, 0.2, 1), stroke 0.25s; }
  .ts-ring .over { stroke: var(--m-over); }
  .ts-ring .half { stroke: var(--m-half); }
  .ts-ring .leave { stroke: var(--m-leave); }
  .ts-ring .holiday { stroke: var(--m-hol); }

  .ts-hello { grid-column: 1 / -1; min-width: 0; position: relative; padding: 14px 0 62px; color: #fff; }
  .ts .ts-hello h2 { font-size: 34px; font-weight: 800; line-height: 1.15; letter-spacing: -0.025em; overflow-wrap: anywhere; }
  .ts .ts-hello p { margin-top: 6px; font-size: 16px; color: #fff; }
  .ts-hello-side { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 22px; }
  .ts-count { display: flex; align-items: center; gap: 12px; min-height: 44px; }
  .ts-count b { font-size: 54px; font-weight: 800; line-height: 1; letter-spacing: -0.04em; color: #ffd15c; font-variant-numeric: tabular-nums; }
  .ts-count span { color: #fff; line-height: 1.3; }
  .ts-count strong { display: block; font-size: 17px;
  }
  .ts-hello > :not(.ts-sky), .ts-main > :not(.ts-hello) { position: relative; z-index: 1; }
  .ts-sky { position: absolute; top: -28px; bottom: -34px; left: 50%; width: 100vw; transform: translateX(-50%); overflow: hidden; background: linear-gradient(#0a4b93, #1b69b8 62%, #f3bd78 92%); --h1: #2f6ea6; --h2: #1d5288; --h3: #123c69; }
  .ts-sky.day { background: linear-gradient(#0a529c, #1a6cb8 62%, #78b9e6 92%); --h1: #2c7a8f; --h2: #1e6274; --h3: #14495b; }
  .ts-sky.evening { background: linear-gradient(#262262, #6b3070 60%, #ec8450 92%); --h1: #6a3566; --h2: #452652; --h3: #2a1a3d; }
  .ts-sky.night { background: linear-gradient(#070e24, #12234c 65%, #2d4680 95%); --h1: #1f3363; --h2: #15254b; --h3: #0d1833; }
  :root[data-theme='dark'] .ts-sky { filter: brightness(0.8); }
  .ts-sky .orb { position: absolute; width: 60px; height: 60px; margin-left: -30px; border-radius: 50%; background: #ffe08a; box-shadow: 0 0 0 14px rgb(255 224 138 / 0.2), 0 0 70px 26px rgb(255 214 120 / 0.42); animation: ts-orb 1.4s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  .ts-sky.evening .orb { background: #ffb765; box-shadow: 0 0 0 14px rgb(255 183 101 / 0.2), 0 0 70px 26px rgb(255 150 80 / 0.45); }
  .ts-sky.night .orb { width: 46px; height: 46px; background: transparent; box-shadow: inset -13px -5px 0 0 #f4ecd2; transform: rotate(-18deg); animation: none; }
  @keyframes ts-orb { from { transform: translateY(90px); } }
  .ts-sky .star { position: absolute; width: 3px; height: 3px; border-radius: 50%; background: #fff; animation: ts-star 5s ease-in-out infinite; }
  @keyframes ts-star { 50% { opacity: 0.25; } }
  .ts-sky .cloud { position: absolute; width: 130px; fill: #fff; opacity: 0.2; animation: ts-cloud 70s ease-in-out infinite alternate; }
  .ts-sky .cloud.a { left: 54%; top: 92px; }
  .ts-sky .cloud.b { left: 72%; top: 22px; width: 100px; animation-duration: 95s; }
  .ts-sky.night .cloud { opacity: 0.06; }
  @keyframes ts-cloud { to { transform: translateX(-60px); } }
  .ts-sky .hills { position: absolute; left: -2%; bottom: 0; width: 104%; height: 96px; }
  .ts-sky .hills path { transition: transform 0.5s ease-out; }
  .ts-sky .h1 { transform: translateX(calc(var(--px, 0) * -14px)); } .ts-sky .h2 { transform: translateX(calc(var(--px, 0) * -30px)); } .ts-sky .h3 { transform: translateX(calc(var(--px, 0) * -52px)); }
  .ts-sky .orb { translate: calc(var(--px, 0) * 18px) 0; transition: translate 0.5s ease-out; }
  .ts-sky .birds { position: absolute; left: 70%; top: 44%; width: 84px; opacity: 0; fill: none; stroke: #fff; stroke-width: 2.4; stroke-linecap: round; animation: ts-birds 24s linear 1s infinite; }
  .ts-sky .birds path { animation: ts-flap 0.7s ease-in-out infinite alternate; }
  @keyframes ts-birds { 0% { transform: none; opacity: 0; } 8%, 42% { opacity: 0.85; } 52%, 100% { transform: translate(-24vw, -40px); opacity: 0; } }
  @keyframes ts-flap { to { transform: scaleY(0.35); } }
  .ts-sky .shoot { position: absolute; left: 78%; top: 4%; width: 110px; height: 2px; border-radius: 2px; opacity: 0; background: linear-gradient(90deg, #fff, transparent); rotate: -24deg; animation: ts-shoot 9s ease-in 2s infinite; }
  @keyframes ts-shoot { 0% { transform: translateX(60px); opacity: 0; } 2% { opacity: 1; } 8%, 100% { transform: translateX(-260px); opacity: 0; } }
  .ts-sky .lights { position: absolute; left: 0; top: 0; width: 100%; height: 40px; }
  .ts-sky .lights path { stroke: rgb(255 255 255 / 0.5); stroke-width: 1.5; }
  .ts-sky .lights ellipse { animation: ts-bulb 2.4s ease-in-out infinite; }
  @keyframes ts-bulb { 50% { opacity: 0.35; } }
  .ts-sky .h1 { fill: var(--h1); } .ts-sky .h2 { fill: var(--h2); } .ts-sky .h3 { fill: var(--h3); }
  .ts-offer { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 12px 16px; padding: 18px 18px 18px 24px; border-radius: 18px; background: var(--navy); color: #fff; box-shadow: var(--shadow), inset 0 0 0 1px rgb(255 255 255 / 0.14); }
  .ts-offer p { flex: 1 1 260px; font-size: 15px; }
  .ts-offer strong { display: block; font-size: 18px; }
  .ts-offer .ts-btn { background: #ffd15c; border-color: #ffd15c; color: #2b2000; min-height: 42px; }
  .ts-offer .ts-btn:hover { background: #ffdc85; }
  .ts-hello.with-review { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 20px; }
  .ts-review-btn { background: #fff !important; border-color: #fff !important; color: #0b3d78 !important; min-height: 46px; padding: 0 20px; }
  .ts-review-btn:hover { background: #e4effb !important; }
  .ts-review-btn b { color: #0b5cad; }

  .ts-plan-head p { color: var(--muted); margin-top: 3px; }
  .ts-plan-pick { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-weight: 600; }
  .ts-plans { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
  .ts-plan { display: flex; flex-direction: column; padding: 20px; border: 1px solid var(--line); border-radius: 14px; min-width: 0; transition: transform 0.2s, box-shadow 0.2s;
  }
  .ts-plan:hover { transform: translateY(-3px); box-shadow: var(--shadow-up); }
  .ts-plan:first-child { background: var(--navy); border-color: var(--navy); color: #fff; }
  .ts .ts-plan:first-child p, .ts .ts-plan:first-child p.when { color: #fff; }
  .ts-plan:first-child h3 { color: #ffd15c; }
  .ts-plan:first-child .ts-btn { background: #ffd15c; border-color: #ffd15c; color: #2b2000; }
  .ts-plan:first-child .ts-btn:hover { background: #ffdc85; }
  .ts-plan h3 { margin: 0; font-size: 32px; font-weight: 800; letter-spacing: -0.03em; line-height: 1.1; }
  .ts .ts-plan p { margin-top: 4px; color: var(--muted); }
  .ts .ts-plan p.when { color: var(--ink); font-weight: 600; }
  .ts-strip { display: flex; gap: 3px; margin: 16px 0; }
  .ts-strip span { flex: 1 1 0; min-width: 0; padding: 7px 0; border-radius: 7px; text-align: center; font-size: 12px; line-height: 1.25; background: var(--weekend); color: var(--track-ink); }
  .ts-strip span { animation: ts-cell 0.4s cubic-bezier(0.3, 1.3, 0.5, 1) calc(var(--k) * 35ms) backwards; }
  @keyframes ts-cell { from { transform: translateY(12px) scale(0.7); opacity: 0; } }
  .ts-plan:first-child { position: relative; overflow: hidden; }
  .ts-plan:first-child > * { position: relative; }
  .ts-plan:first-child::before { content: ''; position: absolute; top: -46px; right: -46px; width: 104px; height: 104px; border-radius: 50%; background: #ffd15c; box-shadow: 0 0 0 16px rgb(255 209 92 / 0.22), 0 0 0 34px rgb(255 209 92 / 0.1); transition: scale 0.5s cubic-bezier(0.3, 1.3, 0.5, 1); }
  .ts-plan:first-child:hover::before { scale: 1.25; }
  .ts-strip b { display: block; font-size: 13px; font-variant-numeric: tabular-nums; }
  .ts-strip .holiday { background: var(--hol); color: var(--hol-ink); }
  .ts-strip .leave { background: var(--leave); color: var(--leave-ink); }
  .ts-strip .booked { background: var(--leave); color: var(--leave-ink); opacity: 0.65; }
  .ts-plan .ts-btn { margin-top: auto; }
  .ts .ts-plan p.short { margin-bottom: 12px; font-size: 13px; color: var(--warn); }
  .ts-key { display: flex; flex-wrap: wrap; gap: 8px 18px; margin-top: 16px; font-size: 13px; color: var(--muted); }
  .ts-key i { display: inline-block; width: 12px; height: 12px; margin-right: 6px; border-radius: 3px; vertical-align: -1px; }
  .ts-toast .ts-undo { width: auto; padding: 0 8px; font-size: 14px; font-weight: 700; text-decoration: underline; }

  @keyframes ts-count-pop { from { transform: scale(1.35); color: var(--accent); } }
  .ts-tour { position: fixed; inset: 0; z-index: 40; overflow: hidden; }
  .ts-tour-spot { position: absolute; top: 0; left: 0; border-radius: 22px; box-shadow: 0 0 0 3px #ffd15c, 0 0 0 200vmax rgb(8 14 22 / 0.66); transition: opacity 0.3s; }
  .ts-tour.end { background: rgb(8 14 22 / 0.66); }
  .ts-tour-card { position: absolute; z-index: 2; left: 50%; bottom: 20px; width: min(520px, calc(100vw - 24px)); transform: translateX(-50%); padding: 20px 22px; border-radius: 14px; background: var(--card); color: var(--ink); box-shadow: 0 20px 60px rgb(8 14 22 / 0.45); }
  .ts-tour-card.top { top: 20px; bottom: auto; }
  .ts-tour.end .ts-tour-card { top: 50%; bottom: auto; transform: translate(-50%, -50%); text-align: center; padding: 34px 28px 26px; }
  .ts-tour.end .ts-tour-foot { justify-content: center; }
  .ts-tour.end .ts-tour-dots { display: none; }
  .ts-tour-text { animation: ts-tour-in 0.35s ease-out; }
  @keyframes ts-tour-in { from { transform: translateY(8px); opacity: 0; } }
  .ts .ts-tour h2 { font-size: 21px; font-weight: 700; line-height: 1.25; }
  .ts .ts-tour.end h2 { font-size: 28px; }
  .ts .ts-tour p { margin-top: 6px; text-wrap: balance; font-size: 16px; color: var(--muted); }
  .ts-tour-foot { display: flex; align-items: center; gap: 10px; margin-top: 18px; }
  .ts-tour-dots { display: flex; gap: 5px; margin-right: auto; }
  .ts-tour-dots span { width: 26px; height: 5px; border-radius: 3px; overflow: hidden; background: var(--track-hover); }
  .ts-tour-dots i { display: block; width: 0; height: 100%; background: var(--accent); }
  .ts-tour-dots .done i { width: 100%; }
  .ts-tour-dots .now i { animation: ts-progress linear forwards; }
  .ts-story { box-sizing: border-box; width: min(460px, 100vw); height: min(820px, 100dvh); max-width: none; max-height: none; padding: 0; border: 0; border-radius: 18px; overflow: hidden; color: #fff; background: #0b3d78; transition: background 0.5s; font: 16px/1.45 Inter, 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif; }
  .ts-story::backdrop { background: rgb(10 18 30 / 0.82); }
  .ts-story * { box-sizing: border-box; }
  .ts-story p { margin: 0; }
  .ts-story.s1 { background: #0a5c4c; }
  .ts-story.s2 { background: #8a2f14; }
  .ts-story.s3 { background: #5a2a82; }
  .ts-story button { font: inherit; color: inherit; cursor: pointer; }
  .ts-story button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
  .ts-story-progress { position: absolute; z-index: 3; top: 16px; left: 20px; right: 20px; display: flex; gap: 5px; }
  .ts-story-progress span { flex: 1; height: 4px; border-radius: 2px; overflow: hidden; background: rgb(255 255 255 / 0.3); }
  .ts-story-progress i { display: block; width: 0; height: 100%; background: #fff; }
  .ts-story-progress .done i { width: 100%; }
  .ts-story-progress .now i { animation: ts-progress 6s linear forwards; }
  @keyframes ts-progress { to { width: 100%; } }
  .ts-story-close { position: absolute; z-index: 3; top: 28px; right: 14px; width: 44px; height: 44px; border: 0; border-radius: 50%; background: transparent; font-size: 28px !important; line-height: 1; }
  .ts-story-close:hover, .ts-story-nav:hover { background: rgb(255 255 255 / 0.15); }
  .ts-story-nav { position: absolute; z-index: 2; bottom: 20px; width: 52px; height: 52px; border: 0; border-radius: 50%; background: transparent; font-size: 34px !important; line-height: 1; }
  .ts-story-nav.prev { left: 14px; }
  .ts-story-nav.next { right: 14px; }
  .ts-story-body { height: 100%; display: flex; flex-direction: column; justify-content: center; padding: 84px 32px 84px; }
  .ts-story-body > * { animation: ts-rise 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  .ts-story-body > :nth-child(2) { animation-delay: 0.12s; }
  .ts-story-body > :nth-child(n + 3) { animation-delay: 0.26s; }
  @keyframes ts-rise { from { transform: translateY(26px); opacity: 0; } }
  .ts-story-small { font-size: 22px; font-weight: 600; }
  .ts-story-huge { font-size: clamp(88px, 30vw, 132px); font-weight: 800; line-height: 1.05; letter-spacing: -0.03em; color: #ffd15c; font-variant-numeric: tabular-nums; }
  .ts-story-title { font-size: 52px; font-weight: 800; line-height: 1.1; letter-spacing: -0.02em; }
  .ts-story-text { margin-top: 12px !important; font-size: 21px; }
  .ts-bars { display: flex; gap: 6px; height: 150px; margin-top: 32px; }
  .ts-bars div { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; text-align: center; font-size: 13px; }
  .ts-bars i { flex: none; display: block; border-radius: 4px 4px 0 0; background: rgb(255 255 255 / 0.45); transform-origin: bottom; animation: ts-grow 0.7s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  .ts-bars i.best { background: #ffd15c; }
  .ts-bars span { flex: none; margin-top: 5px; }
  @keyframes ts-grow { from { transform: scaleY(0); } }
  .ts-story-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px 20px; margin-top: 22px; }
  .ts-story-grid b { display: block; font-size: 32px; font-weight: 800; line-height: 1.15; color: #ffd15c; font-variant-numeric: tabular-nums; }
  .ts-story-grid span { font-size: 14px; }
  .ts-story.s4 .ts-bars { height: 110px; margin-top: 22px; }
  .ts-story-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 24px; }
  .ts-story-actions button { min-height: 46px; padding: 0 20px; border: 1px solid #fff; border-radius: 8px; background: transparent; font-weight: 700; }
  .ts-story-actions button:first-child { background: #fff; color: #0b3d78; }
  .ts-wish { grid-column: 1 / -1; display: flex; align-items: center; gap: 14px; padding: 16px 18px 16px 22px; border-radius: 18px; box-shadow: var(--shadow); background: var(--wish); color: var(--wish-ink); animation: ts-wish-in 0.4s ease-out; }
  .ts-wish-icon { flex: none; padding: 4px; border: 0; border-radius: 8px; background: transparent; font-size: 36px !important; line-height: 1; }
  button.ts-wish-icon { cursor: pointer; }
  button.ts-wish-icon:hover { background: rgb(74 53 0 / 0.1); }
  .ts-fx { position: fixed; inset: 0; z-index: 15; width: 100vw; height: 100vh; pointer-events: none; }
  .ts-wish p { flex: 1; font-size: 15px; }
  .ts-wish strong { display: block; font-size: 18px; }
  .ts-x { width: 34px; height: 34px; flex: none; border: 0; border-radius: 6px; background: transparent; color: inherit; font-size: 20px !important; line-height: 1; cursor: pointer; }
  .ts-x:hover { background: rgb(74 53 0 / 0.1); }
  @keyframes ts-wish-in { from { transform: translateY(-8px); opacity: 0; } }
  .ts-right { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
  .ts-side { display: flex; flex-direction: column; flex: 1; }
  .ts-left { font-size: 16px; }
  .ts-left b { display: inline-block; animation: ts-count-pop 0.35s ease-out; font-size: 44px; font-weight: 800; line-height: 1; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
  .ts-left.over { color: var(--bad); }
  .ts .ts-leave-line { color: var(--muted); margin-top: 8px;
  }
  .ts-bar.big { height: 10px; margin-top: 14px; border-radius: 5px; }
  .ts-bar.big i { border-radius: 5px; background: var(--m-hol); }
  .ts-add { display: grid; grid-template-columns: 1fr auto; gap: 10px; margin-top: 16px; }
  .ts-add .ts-btn { min-height: 40px; }
  .ts-dialog { background: var(--card); width: min(440px, calc(100vw - 24px)); padding: 0; border: 1px solid var(--line); border-radius: 18px; color: var(--ink); box-shadow: 0 24px 64px rgb(23 33 46 / 0.35); }
  .ts-dialog::backdrop { background: rgb(23 33 46 / 0.5); }
  .ts-dialog form { display: grid; gap: 18px; padding: 22px 24px; }
  .ts-dialog h2 { font-size: 18px; font-weight: 700; }
  .ts-dialog .ts-field p { margin-top: 5px; font-size: 13px; color: var(--muted); }
  .ts-dialog footer { display: flex; justify-content: flex-end; gap: 10px; }
  .ts-list-head { display: flex; align-items: center; justify-content: space-between; min-height: 34px; padding-bottom: 6px; }
  .ts-list { list-style: none; margin: 0; padding: 0; flex: 1 1 0; min-height: 120px; overflow-y: auto; }
  .ts-list.short { flex: none; min-height: 0; }
  .ts-list li { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 14px; padding: 11px 2px; border-top: 1px solid var(--line); }
  .ts-list strong { display: block; font-weight: 600; overflow-wrap: anywhere; }
  .ts-list span { font-size: 13px; color: var(--muted); }
  .ts-mini { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); font-size: 13px; font-variant-numeric: tabular-nums; }
  .ts-mini > div { display: grid; grid-template-columns: repeat(7, 1fr); border-radius: 10px; }
  .ts-mini > .open { background: var(--track); }
  .ts-mini i, .ts-mini b { display: grid; place-items: center; height: 30px; font-style: normal; font-weight: 500; }
  .ts-mini i { font-size: 12px; font-weight: 600; color: var(--muted); }
  .ts-mini b { width: 30px; height: 26px; margin: 2px auto; border-radius: 8px; transition: background 0.25s, color 0.25s; }
  .ts-mini b.off { color: var(--muted); }
  .ts-mini b.half { background: var(--half); color: var(--half-ink); font-weight: 700; }
  .ts-mini b.leave { background: var(--leave); color: var(--leave-ink); font-weight: 700; }
  .ts-mini b.holiday { background: var(--hol); color: var(--hol-ink); font-weight: 700; }
  .ts-mini b.today { box-shadow: 0 0 0 2px var(--accent); font-weight: 800; }
  .ts-empty { padding-top: 14px; border-top: 1px solid var(--line); color: var(--muted); }

  .ts-month { display: flex; align-items: center; gap: 8px; }
  .ts-month strong { min-width: 140px; text-align: center; }
  .ts-stats { display: grid; grid-template-columns: repeat(5, 1fr); margin-bottom: 20px; }
  .ts-stats > div { padding: 0 18px; border-left: 1px solid var(--line); }
  .ts-stats > div:first-child { border-left: 0; padding-left: 0; }
  .ts-stats b { display: block; font-size: 32px; font-weight: 800; line-height: 1.15; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
  .ts-stats span { font-size: 13px; color: var(--muted);
  }
  .ts-stats i { display: inline-block; width: 9px; height: 9px; margin-right: 7px; border-radius: 3px; }
  .ts-mix { display: flex; gap: 3px; height: 14px; margin-bottom: 20px; border-radius: 7px; overflow: hidden; }
  .ts-mix i { min-width: 0; transition: flex-grow 0.5s cubic-bezier(0.2, 0.8, 0.2, 1); }
  .ts-scroll { overflow-x: auto; }
  .ts-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .ts-table th { padding: 8px; font-size: 13px; font-weight: 600; color: var(--muted); text-align: center; border-bottom: 1px solid var(--line-strong); }
  .ts-total strong, .ts-stats b { animation: ts-roll 0.45s cubic-bezier(0.2, 0.9, 0.3, 1.2); }
  .ts-total strong { display: block; }
  @keyframes ts-roll { from { transform: translateY(0.55em); opacity: 0; } }
  .ts-tag.work { min-width: 44px; background: color-mix(in srgb, var(--m-work) calc(var(--h) * 34%), transparent); }
  .ts-table td { height: 50px; padding: 4px 8px; text-align: center; border-bottom: 1px solid var(--line); }
  .ts-table th:first-child, .ts-table td:first-child { text-align: left; white-space: nowrap; }
  .ts-table tbody tr:hover { background: var(--soft); }
  .ts-link { border: 0; padding: 4px 0; background: none; color: var(--accent) !important; font-weight: 600 !important; cursor: pointer; }
  .ts-link:hover { text-decoration: underline; }
  .ts-tag { display: inline-block; padding: 3px 10px; border-radius: 7px; font-size: 13px; font-weight: 600; }
  .ts-tag.half { background: var(--half); color: var(--half-ink); }
  .ts-tag.leave { background: var(--leave); color: var(--leave-ink); }
  .ts-tag.holiday { background: var(--hol); color: var(--hol-ink); }
  .ts-none { color: var(--hint); }
  .ts-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 18px; }
  .ts-foot > div { display: flex; flex-wrap: wrap; gap: 10px; }
  .ts-foot p { font-size: 13px; color: var(--muted); }

  .ts-toast { position: fixed; z-index: 20; bottom: 24px; right: 24px; max-width: min(420px, calc(100vw - 32px)); display: flex; align-items: flex-start; gap: 10px;
    padding: 14px 12px 14px 18px; border-radius: 14px; background: #17452a; color: #fff; box-shadow: 0 10px 30px rgb(23 33 46 / 0.25); overflow-wrap: anywhere; }
  .ts-toast { animation: ts-toast-in 0.4s cubic-bezier(0.3, 1.3, 0.5, 1); }
  @keyframes ts-toast-in { from { transform: translateY(24px); opacity: 0; } }
  .ts-toast .tick { flex: none; }
  .ts-toast .tick circle { fill: #5fd08a; }
  .ts-toast .tick path { fill: none; stroke: #0e3320; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 16; animation: ts-tick 0.45s ease-out 0.25s backwards; }
  @keyframes ts-tick { from { stroke-dashoffset: 16; } }
  .ts-toast.error { background: #8f1d14; }
  .ts-toast p { flex: 1; padding-top: 2px; }
  .ts-toast button { border: 0; background: transparent; color: #fff; width: 26px; height: 26px; border-radius: 5px; font-size: 18px; line-height: 1; cursor: pointer; }
  .ts-toast button:hover { background: rgb(255 255 255 / 0.18); }

  @media (min-width: 961px) and (max-width: 1130px) {
    .ts-main { grid-template-columns: minmax(0, 1fr) 290px; }
    .ts-day { gap: 12px; }
    .ts-day-name { flex-wrap: wrap; gap: 0 8px; }
    .ts-seg button { padding: 0 8px; }
  }
  @media (max-width: 960px) {
    .ts-main { grid-template-columns: minmax(0, 1fr); }
    .ts-plans { grid-template-columns: minmax(0, 1fr); }
    .ts-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .ts-list { flex: none; min-height: 0; max-height: 320px; }
  }
  @media (max-width: 640px) {
    .ts-wrap { padding: 0 12px; }
    .ts-right { gap: 12px; }
    .ts-story { width: 100vw; height: 100dvh; border-radius: 0; }
    .ts-plan-pick, .ts-plan-pick .ts-seg { width: 100%; }
    .ts-review-btn { width: 100%; }
    .ts .ts-hello h2 { font-size: 27px; }
    .ts-hello { padding: 8px 4px 58px; }
    .ts-hello:has(.lights) { padding-top: 28px; }
    .ts-sky .birds { top: 46%; width: 70px; }
    .ts-sky { top: -14px; bottom: -30px; }
    .ts-sky .orb { left: 84% !important; bottom: 27% !important; width: 48px; height: 48px; }
    .ts-sky .cloud { display: none; }
    .ts .ts-hello p { max-width: 34ch; }
    .ts-range { font-size: 20px !important; }
    .ts-sky .hills { height: 74px; }
    .ts-ring { margin-left: -4px; }
    .ts-main { gap: 12px; padding-top: 12px; padding-bottom: 96px; }
    .ts-card { padding: 18px 16px; }
    .ts-fields:not(.two) { grid-template-columns: minmax(0, 1fr); }
    .ts-top .ts-wrap { min-height: 54px; }
    .ts-hello-side, .ts-offer .ts-btn:not(.x) { width: 100%; }
    .ts-offer { position: relative; }
    .ts-offer .ts-x { position: absolute; top: 8px; right: 8px; }
    .ts-offer p { flex-basis: 100%; padding-right: 32px; }
    .ts-actions { position: fixed; left: 0; right: 0; bottom: 0; z-index: 6; padding: 12px; background: var(--card); border-top: 1px solid var(--line); }
    .ts-actions .ts-btn { flex: 1; min-height: 46px; }
    .ts-seg { display: grid; width: 100%; }
    .ts-seg button { min-height: 38px; padding: 0 4px; }
    .ts-input { font-size: 16px !important; height: 42px; }
    .ts-day { grid-template-columns: minmax(0, 1fr) 92px; gap: 8px 12px; padding: 12px 0; }
    .ts-day .ts-seg { grid-column: 1 / -1; grid-row: 2; }
    .ts-total { justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .ts-remind { order: 1; width: 100%; min-height: 40px; }
    .ts-total div { text-align: left; }
    .ts-stats { grid-template-columns: 1fr 1fr; gap: 16px 0; }
    .ts-stats > div:nth-child(odd) { padding-left: 0; border-left: 0; }
    .ts-stats > div:last-child { grid-column: span 2; }
    .ts-table { min-width: 560px; }
    .ts-toast { bottom: 84px; right: 12px; left: 12px; max-width: none; }
  }
  @media (prefers-reduced-motion: reduce) { .ts-story, .ts-story * { transition: none !important; animation: none !important; } .ts *, .ts *::before { transition: none !important; animation: none !important; } }
`;

const MONTH_PARTS = [
  ['Total hours', 'hours'],
  ['Days worked', 'worked', 'var(--m-work)'],
  ['Leave days', 'leave', 'var(--m-leave)'],
  ['Holidays', 'holidays', 'var(--m-hol)'],
  ['Days not saved', 'missing', 'var(--m-none)'],
];

// Small calendar page: month on a strip in the colour of the day type, date below
function DateTile({ ymd, type }) {
  const [day, month] = formatDay(ymd).split(' ');
  return <div className={`ts-tile ${type}`}><i>{month}</i><b>{day}</b></div>;
}

// Five parts, one per day. Work days fill up to 8 hours; leave and holidays show in their own colour.
function WeekRing({ days }) {
  const overtime = days.reduce((sum, d) => sum + (Number(d.hours) || 0), 0) > 40;
  const R = 46.5;
  const slot = (2 * Math.PI * R) / 5;
  const part = slot - 5;
  return (
    <svg viewBox="0 0 104 104" aria-hidden="true">
      {days.map((d, i) => {
        const hours = Number(d.hours) || 0;
        const share = d.type === 'leave' || d.type === 'holiday' ? 1 : Math.min(hours / 8, 1);
        const ring = { cx: 52, cy: 52, r: R, strokeDashoffset: -(i * slot + 2.5) };
        return (
          <g key={i}>
            <circle {...ring} strokeDasharray={`${part} 1000`} />
            <circle {...ring} className={`fill ${overtime && hours > 8 ? 'over' : d.type}`} strokeDasharray={`${part * share} 1000`} />
          </g>
        );
      })}
    </svg>
  );
}

// Sky behind the greeting: follows the clock on the employee's device
function Sky({ now }) {
  const box = useRef(null);
  const hour = now.getHours();
  const day = dateToYMD(now).slice(5);
  const festive = day >= '12-15' || day <= '01-07'; // string lights over Christmas and New Year
  const time = hour < 5 || hour >= 20 ? 'night' : hour < 11 ? 'morning' : hour < 17 ? 'day' : 'evening';
  // 6:00 to 18:00 the sun crosses from left to right, highest at noon
  const arc = Math.min(1, Math.max(0, (hour - 6) / 12));
  const high = time === 'night' ? 0.85 : Math.sin(arc * Math.PI);
  // hills and sun shift a little with the mouse, for depth
  useEffect(() => {
    const area = box.current?.parentElement;
    if (!area || window.matchMedia('(prefers-reduced-motion: reduce), (pointer: coarse)').matches) return undefined;
    const move = (e) => box.current?.style.setProperty('--px', (e.clientX / window.innerWidth - 0.5).toFixed(3));
    area.addEventListener('pointermove', move);
    return () => area.removeEventListener('pointermove', move);
  }, []);
  return (
    <div ref={box} className={`ts-sky ${time}`} aria-hidden="true">
      {time === 'night'
        ? <div className="shoot" />
        : <svg className="birds" viewBox="0 0 120 50">{[[8, 30, 1], [44, 12, 1.25], [84, 34, 0.9]].map(([x, y, size], i) => <g key={x} transform={`translate(${x} ${y}) scale(${size})`}><path style={{ animationDelay: `${i * -0.23}s` }} d="M0 0q6-8 11 0q5-8 11 0" /></g>)}</svg>}
      {time === 'night' && [[6, 5], [15, 3], [24, 6], [33, 72], [41, 4], [49, 68], [57, 5], [66, 70], [72, 4], [81, 4], [90, 70], [96, 5]].map(([x, y], i) => <i key={x} className="star" style={{ left: `${x}%`, top: `${y}%`, animationDelay: `${i * 0.7}s` }} />)}
      <div className="orb" style={{ left: `${time === 'night' ? 62 : 50 + arc * 16}%`, bottom: `${22 + high * 38}%` }} />
      <svg className="cloud a" viewBox="0 0 120 40"><path d="M18 36a13 13 0 0 1 2-26 20 20 0 0 1 37-3 15 15 0 0 1 24 8 11 11 0 0 1 19 8 7 7 0 0 1-2 13z" /></svg>
      <svg className="cloud b" viewBox="0 0 120 40"><path d="M18 36a13 13 0 0 1 2-26 20 20 0 0 1 37-3 15 15 0 0 1 24 8 11 11 0 0 1 19 8 7 7 0 0 1-2 13z" /></svg>
      <svg className="hills" viewBox="0 0 1600 150" preserveAspectRatio="none">
        <path className="h1" d="M0 92C120 50 210 40 330 74S560 118 700 62 930 20 1060 60s210 52 330 16 160-26 210-10v84H0z" />
        <path className="h2" d="M0 112c140-34 260-30 400-4s250 16 380-14 240-32 380-2 280 26 440-12v70H0z" />
        <path className="h3" d="M0 128c200-22 380-10 560 2s380 6 540-8 340-14 500 2v26H0z" />
      </svg>
      {festive && (
        <svg className="lights" viewBox="0 0 1600 44" preserveAspectRatio="xMidYMin slice">
          {Array.from({ length: 8 }, (_, n) => <path key={n} d={`M${n * 200} 2q100 36 200 0`} fill="none" />)}
          {Array.from({ length: 40 }, (_, n) => {
            const t = ((n % 5) + 0.5) / 5;
            return <ellipse key={n} cx={Math.floor(n / 5) * 200 + t * 200} cy={2 + 72 * t * (1 - t) + 7} rx="4.6" ry="6.6" fill={['#ff6b5e', '#ffd15c', '#5fd08a', '#6db8ff'][n % 4]} style={{ animationDelay: `${(n % 4) * 0.6}s` }} />;
          })}
        </svg>
      )}
    </div>
  );
}

// Month at a glance, Monday first: holidays, leave, half days and the open week
function MiniMonth({ month, holidays, weeks, today, weekBegin }) {
  const first = parseYMDLocal(`${month}-01`);
  const start = addDays(first, -((first.getDay() + 6) % 7));
  const types = {};
  Object.values(weeks).forEach((w) => w.days.forEach((d) => { types[d.work_date] = d.type; }));
  const rows = [];
  for (let d = start; d.getTime() <= new Date(first.getFullYear(), first.getMonth() + 1, 0).getTime(); d = addDays(d, 7)) {
    rows.push([0, 1, 2, 3, 4, 5, 6].map((n) => addDays(d, n)));
  }
  return (
    <div className="ts-mini" aria-hidden="true" data-testid="mini">
      <div className="names">{['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((n, i) => <i key={i}>{n}</i>)}</div>
      {rows.map((row) => (
        <div key={dateToYMD(row[0])} className={dateToYMD(row[0]) === weekBegin ? 'open' : undefined}>
          {row.map((d, i) => {
            const date = dateToYMD(d);
            if (!date.startsWith(month)) return <i key={date} />;
            const kind = i < 5 && holidays[date] !== undefined ? 'holiday' : types[date] ?? '';
            return <b key={date} className={`${kind}${i > 4 ? ' off' : ''}${date === today ? ' today' : ''}`}>{d.getDate()}</b>;
          })}
        </div>
      ))}
    </div>
  );
}

// Full-screen story: moves on by itself, tap or arrow keys to go back and forward
function YearReview({ data, name, onClose }) {
  const [slide, setSlide] = useState(0);
  const box = useRef(null);
  const LAST = 4;
  const go = (n) => setSlide((s) => Math.min(LAST, Math.max(0, s + n)));
  useEffect(() => { box.current?.showModal(); }, []);
  const onKeyDown = (e) => {
    if (e.key === 'ArrowRight') go(1);
    if (e.key === 'ArrowLeft') go(-1);
  };
  const top = Math.max(...data.months, 1);
  const best = data.months.indexOf(Math.max(...data.months));
  const monthName = new Date(2026, best, 1).toLocaleDateString('en-GB', { month: 'long' });
  const bars = (
    <div className="ts-bars" role="img" aria-label={`Hours by month, highest in ${monthName}`}>
      {data.months.map((m, i) => (
        <div key={i}><i style={{ height: `calc((100% - 24px) * ${Math.max(0.03, m / top).toFixed(3)})`, animationDelay: `${i * 0.05}s` }} className={i === best ? 'best' : undefined} /><span>{'JFMAMJJASOND'[i]}</span></div>
      ))}
    </div>
  );
  const slides = [
    <>
      <p className="ts-story-small">{name || 'Your year'}</p>
      <p className="ts-story-huge">{data.year}</p>
      <p className="ts-story-text">Here is your year at work, from the {data.weeks} weeks saved in this browser.</p>
    </>,
    <>
      <p className="ts-story-small">You worked</p>
      <p className="ts-story-huge">{bigNumber(data.hours)}</p>
      <p className="ts-story-text">hours over {bigNumber(data.worked)} days. {monthName} was your busiest month.</p>
      {bars}
    </>,
    <>
      <p className="ts-story-small">Your longest week</p>
      <p className="ts-story-huge">{bigNumber(data.longest.hours)}</p>
      <p className="ts-story-text">hours, in the week of {formatDay(data.longest.monday)}. {data.overtime > 0 ? `You did ${bigNumber(data.overtime)} hours of overtime in total.` : 'No week went over 40 hours.'}</p>
    </>,
    <>
      <p className="ts-story-small">Time off</p>
      <p className="ts-story-huge">{bigNumber(data.leave + data.holidays)}</p>
      <p className="ts-story-text">
        days: {bigNumber(data.leave)} leave and {bigNumber(data.holidays)} {data.holidays === 1 ? 'holiday' : 'holidays'}.
        {data.rest && ` Your longest break was ${data.rest.days} days, ${formatDay(data.rest.from)} to ${formatDay(data.rest.to)}.`}
      </p>
    </>,
    <>
      <p className="ts-story-small">{name}</p>
      <p className="ts-story-title">My {data.year}</p>
      <div className="ts-story-grid">
        {[
          [data.hours, 'hours'], [data.worked, 'days worked'], [data.overtime, 'overtime hours'], [data.leave, 'leave days'],
          [data.longest.hours, 'longest week, hours'], [data.rest?.days ?? 0, 'longest break, days'],
        ].map(([n, label]) => <div key={label}><b>{bigNumber(n)}</b><span>{label}</span></div>)}
      </div>
      {bars}
      <div className="ts-story-actions">
        <button type="button" onClick={() => saveReviewPicture(data, name)}>Save as picture</button>
        <button type="button" onClick={() => setSlide(0)}>Play again</button>
      </div>
    </>,
  ];
  return (
    <dialog ref={box} className={`ts-story s${slide}`} aria-label={`Your ${data.year} in review`} data-testid="story" onClose={onClose} onKeyDown={onKeyDown}>
      <div className="ts-story-progress" aria-hidden="true">
        {slides.map((_, i) => (
          <span key={i} className={i < slide ? 'done' : i === slide ? 'now' : ''}>
            <i onAnimationEnd={() => i === slide && slide < LAST && go(1)} />
          </span>
        ))}
      </div>
      <button type="button" className="ts-story-close" aria-label="Close review" onClick={() => box.current?.close()}>×</button>
      <div className="ts-story-body" key={slide} aria-live="polite">{slides[slide]}</div>
      {slide > 0 && <button type="button" className="ts-story-nav prev" aria-label="Previous" onClick={() => go(-1)}>‹</button>}
      {slide < LAST && <button type="button" className="ts-story-nav next" aria-label="Next" onClick={() => go(1)}>›</button>}
    </dialog>
  );
}

// -------- guided tour --------
// Shows the real page with sample data. The page is restored when it ends and nothing is stored meanwhile.
const TOUR_SECONDS = 6;
function Tour({ steps, onEnd }) {
  const [at, setAt] = useState(0);
  const spot = useRef(null);
  const card = useRef(null);
  const nextButton = useRef(null);
  const confetti = useRef(null);
  const step = steps[at];
  const last = at === steps.length - 1;
  const calm = useRef(false);
  const go = (n) => setAt((i) => Math.min(steps.length - 1, Math.max(0, i + n)));

  // actions of this step, scroll to its part of the page, and keep the spotlight on it
  useEffect(() => {
    calm.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const parts = () => [...document.querySelectorAll(`[data-tour="${step.target}"]`)].map((el) => el.getBoundingClientRect());
    const box = () => {
      const all = parts();
      if (!all.length) return null;
      const left = Math.min(...all.map((r) => r.left));
      const top = Math.min(...all.map((r) => r.top));
      return { left, top, width: Math.max(...all.map((r) => r.right)) - left, height: Math.max(...all.map((r) => r.bottom)) - top };
    };
    const first = box();
    if (first && !step.fixed) window.scrollTo({ top: first.top + window.scrollY - 84, behavior: calm.current ? 'auto' : 'smooth' });
    const timers = step.run.map(([ms, fn]) => setTimeout(fn, calm.current ? 0 : ms));
    let frame = 0;
    const follow = () => {
      const r = step.target ? box() : null;
      const s = spot.current;
      const c = card.current;
      if (s && c) {
        const pad = 8;
        s.style.opacity = r ? 1 : 0;
        if (r) {
          s.style.transform = `translate(${r.left - pad}px, ${r.top - pad}px)`;
          s.style.width = `${r.width + pad * 2}px`;
          s.style.height = `${r.height + pad * 2}px`;
        }
        const h = c.offsetHeight;
        c.classList.toggle('top', Boolean(r) && r.top + r.height > window.innerHeight - h - 32 && r.top > h + 40);
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    nextButton.current?.focus({ preventScroll: true });
    return () => {
      timers.forEach(clearTimeout);
      cancelAnimationFrame(frame);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  useEffect(() => {
    if (!last || !confetti.current || calm.current) return;
    return playFestive(confetti.current, 'confetti', () => {});
  }, [last]);

  return (
    <div
      className={`ts-tour${last ? ' end' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="How it works"
      data-testid="tour"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onEnd();
        if (e.key === 'ArrowRight' && !last) go(1);
        if (e.key === 'ArrowLeft') go(-1);
      }}
    >
      <div ref={spot} className="ts-tour-spot" aria-hidden="true" />
      {last && <canvas ref={confetti} className="ts-fx" aria-hidden="true" />}
      <div ref={card} className="ts-tour-card">
        <div aria-live="polite" key={at} className="ts-tour-text">
          <h2>{step.title}</h2>
          <p>{step.text}</p>
        </div>
        <div className="ts-tour-foot">
          <div className="ts-tour-dots" aria-hidden="true">
            {steps.map((_, i) => (
              <span key={i} className={i < at ? 'done' : i === at ? 'now' : undefined}>
                <i style={{ animationDuration: `${TOUR_SECONDS}s` }} onAnimationEnd={() => i === at && !last && go(1)} />
              </span>
            ))}
          </div>
          {!last && <button type="button" className="ts-btn" onClick={onEnd}>Skip</button>}
          {last && <button type="button" className="ts-btn" onClick={() => setAt(0)}>Play again</button>}
          <button ref={nextButton} type="button" className="ts-btn primary" onClick={() => (last ? onEnd() : go(1))}>{last ? 'Start my timesheet' : 'Next'}</button>
        </div>
      </div>
    </div>
  );
}

// Runs before the page is painted, so a dark page does not flash white first
const THEME_SCRIPT = `try{if(JSON.parse(localStorage.getItem('${THEME_KEY}')).theme==='dark')document.documentElement.dataset.theme='dark'}catch(e){}`;

export default function Timesheet() {
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState(null); // { kind: 'ok' | 'error', text }

  const [profile, setProfile] = useState({ employee_name: '', designation: '', rbi_email: '', tiu_email: '' });
  const [holidays, setHolidays] = useState({}); // company list, the same for everyone
  const [sharedError, setSharedError] = useState(false);
  const [showAllHolidays, setShowAllHolidays] = useState(false);
  const [weeks, setWeeks] = useState({});

  const [weekBegin, setWeekBegin] = useState('');
  const [days, setDays] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [draft, setDraft] = useState(null); // { field, value } while a week date is being typed
  const [leave, setLeave] = useState({});
  const [closedWish, setClosedWish] = useState('');
  const [playing, setPlaying] = useState(false);
  const fxCanvas = useRef(null);
  const [leaveForm, setLeaveForm] = useState(null); // values while the leave window is open
  const [addLeave, setAddLeave] = useState('');
  const leaveDialog = useRef(null);
  const daysBox = useRef(null);
  const lastWeek = useRef('');
  const remindDialog = useRef(null);
  const [notifyOn, setNotifyOn] = useState(false);
  const [notifyNote, setNotifyNote] = useState('');
  const [remindAt, setRemindAt] = useState(null); // time in the open reminder dialog
  const [planDays, setPlanDays] = useState(4); // leave days to use in the planner
  const [morePlans, setMorePlans] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [theme, setTheme] = useState('light');
  const [touring, setTouring] = useState(false);
  const [offerTour, setOfferTour] = useState(false);
  const beforeTour = useRef(null);
  const pageRef = useRef(null);
  const [, setNow] = useState(0); // new day: refresh the countdown and greeting when the page is opened again
  const typing = useRef(false);

  const [month, setMonth] = useState('');
  const [showMissing, setShowMissing] = useState(false); // mark empty details after a failed export

  const weekEnd = days[4]?.work_date ?? '';
  const total = sumHours(days);
  const savedWeek = weeks[weekBegin];

  // -------- load everything once, open on the current week --------
  useEffect(() => {
    const p = readStore(PROFILE_KEY);
    const cached = readStore(SHARED_KEY);
    const hol = cached.holidays ?? {};
    const wks = readStore(WEEKS_KEY);
    const monday = relativeMonday(0);
    setProfile({
      employee_name: p.employee_name || '',
      designation: p.designation || '',
      rbi_email: p.rbi_email || '',
      tiu_email: p.tiu_email || '',
    });
    setHolidays(hol);
    setLeave(readStore(LEAVE_KEY));
    setClosedWish(readStore(WISH_KEY).closed ?? '');
    setWeeks(wks);
    setWeekBegin(monday);
    setDays(wks[monday]?.days ?? buildDays(monday, hol));
    setMonth(dateToYMD(new Date()).slice(0, 7));
    setTheme(readStore(THEME_KEY).theme === 'dark' ? 'dark' : 'light');
    setOfferTour(!p.employee_name && !readStore(TOUR_KEY).seen);
    setHydrated(true);
    loadSharedHolidays(cached)
      .then((result) => {
        writeStore(SHARED_KEY, result ?? {});
        setHolidays(result?.holidays ?? {});
      })
      .catch((err) => {
        console.error(err);
        setSharedError(!cached.holidays); // with an earlier copy, keep using it
      });
    startAnalytics();
    fetch(`${apiUrl}/healthz`).catch(() => {}); // wakes the backend early so the export is quicker
  }, []);

  useEffect(() => {
    if (hydrated) writeStore(PROFILE_KEY, profile);
  }, [profile, hydrated]);

  // success messages close by themselves, errors stay until closed
  useEffect(() => {
    if (message?.kind !== 'ok') return;
    const t = setTimeout(() => setMessage(null), message.undo ? 10000 : 5000);
    return () => clearTimeout(t);
  }, [message]);

  // When the company list arrives or changes, refresh the open week unless the user already worked on it
  useEffect(() => {
    if (!hydrated || dirty || savedWeek) return;
    setDays(buildDays(weekBegin, holidays));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holidays]);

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

  // -------- festive animation: once a day, or when the picture is clicked --------
  useEffect(() => {
    if (!hydrated) return;
    const day = dateToYMD(new Date());
    const w = wishFor(day, holidays);
    const saved = readStore(WISH_KEY);
    if (!w?.effect || saved.closed === w.key || saved.played === w.key + day) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    writeStore(WISH_KEY, { ...saved, played: w.key + day });
    setPlaying(true);
  }, [hydrated, holidays]);
  useEffect(() => {
    if (!playing || !fxCanvas.current) return;
    const effect = wishFor(dateToYMD(new Date()), holidays)?.effect;
    if (!effect) return setPlaying(false);
    return playFestive(fxCanvas.current, effect, () => setPlaying(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  useEffect(() => {
    const refresh = () => document.visibilityState === 'visible' && setNow(Date.now());
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, []);

  // -------- dark mode: spreads out from the button where the browser can do that --------
  const toggleTheme = (e) => {
    const next = theme === 'dark' ? 'light' : 'dark';
    writeStore(THEME_KEY, { theme: next });
    const apply = () => {
      if (next === 'dark') document.documentElement.dataset.theme = 'dark';
      else delete document.documentElement.dataset.theme;
      flushSync(() => setTheme(next));
    };
    if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
    const r = e.currentTarget.getBoundingClientRect();
    const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    document.startViewTransition(apply).ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 550, easing: 'ease-in-out', pseudoElement: '::view-transition-new(root)' }
      );
    }).catch(() => {});
  };

  // -------- guided tour --------
  const startTour = () => {
    beforeTour.current = { profile, weeks, leave, days, dirty, weekBegin, month, planDays, morePlans };
    storagePaused = true;
    const monday = relativeMonday(0);
    setProfile({ employee_name: 'Asha Rao', designation: 'QA Engineer', rbi_email: 'asha@example.com', tiu_email: 'asha.rao@example.com' });
    setWeeks({});
    setLeave({ [monday.slice(0, 4)]: { carry: 0, added: 18, usedBefore: 0 } });
    setWeekBegin(monday);
    setDays(buildDays(monday, holidays));
    setDirty(true);
    setMorePlans(false);
    setPlaying(false);
    setMessage(null);
    setShowMissing(false);
    setTouring(true);
  };
  const endTour = () => {
    const b = beforeTour.current;
    setProfile(b.profile);
    setWeeks(b.weeks);
    setLeave(b.leave);
    setWeekBegin(b.weekBegin);
    setDays(b.dirty || b.weeks[b.weekBegin] ? b.days : buildDays(b.weekBegin, holidays));
    setDirty(b.dirty);
    setMonth(b.month);
    setPlanDays(b.planDays);
    setMorePlans(b.morePlans);
    setTouring(false);
    storagePaused = false;
    closeTourOffer();
    window.scrollTo({ top: 0 });
  };
  const closeTourOffer = () => {
    writeStore(TOUR_KEY, { seen: true });
    setOfferTour(false);
  };
  useEffect(() => {
    // the page behind the tour cannot be clicked or reached with the keyboard
    if (touring) pageRef.current?.setAttribute('inert', '');
    else pageRef.current?.removeAttribute('inert');
  }, [touring]);
  useEffect(() => () => { storagePaused = false; }, []);
  // sample changes: the first two working days after Monday become a leave day and a half day
  const tourMark = (nth, type) => setDays((prev) => {
    const open = prev.map((d, i) => i).filter((i) => i > 0 && holidays[prev[i].work_date] === undefined);
    return prev.map((d, i) => (i === open[nth] ? makeDay(d.work_date, type) : d));
  });
  const tourPlan = touring ? planBreaks(4, dateToYMD(new Date()), holidays, {})[0] : null;
  const tourSteps = [
    {
      target: 'week',
      title: 'Your week is already filled in',
      text: 'Tap only what changed. Leave sets the day to 0 hours, and holidays are marked for you.',
      run: [[0, () => { tourMark(0, 'work'); tourMark(1, 'work'); setPlanDays(1); }], [1600, () => tourMark(0, 'leave')]],
    },
    {
      target: 'leave',
      title: 'Your leave counts itself',
      text: 'A leave day takes 1 day off your balance, and a half day takes 0.5.',
      run: [[0, () => { tourMark(0, 'leave'); tourMark(1, 'work'); }], [1800, () => tourMark(1, 'half')]],
    },
    ...(tourPlan ? [{
      target: 'planner',
      title: `Get ${tourPlan.cells.length} days off for 4 leave days`,
      text: 'The leave planner finds the best days to take around holidays and weekends.',
      run: [[0, () => setPlanDays(1)], [1300, () => setPlanDays(2)], [2100, () => setPlanDays(3)], [2900, () => setPlanDays(4)]],
    }] : []),
    {
      target: 'export',
      fixed: true,
      title: 'One click, and it is ready',
      text: 'Export Excel downloads your finished timesheet.',
      run: [],
    },
    { target: null, fixed: true, title: "That's it!", text: 'That was sample data. Your own timesheet is just as you left it.', run: [] },
  ];

  // -------- leave planner --------
  const plans = useMemo(
    () => (hydrated ? planBreaks(planDays, dateToYMD(new Date()), holidays, weeks) : []),
    [hydrated, planDays, holidays, weeks]
  );
  const storeWeeks = (next) => {
    if (!writeStore(WEEKS_KEY, next)) {
      setMessage({ kind: 'error', text: 'Could not save. Browser storage is full or blocked.' });
      return false;
    }
    setWeeks(next);
    setDays(next[weekBegin]?.days ?? buildDays(weekBegin, holidays));
    setDirty(false);
    return true;
  };
  const markPlan = (plan) => {
    if (dirty) return setMessage({ kind: 'error', text: 'Please save the open week first, so its changes are not lost.' });
    const next = { ...weeks };
    plan.leaveDays.forEach((date) => {
      const monday = dateToYMD(mondayOf(parseYMDLocal(date)));
      const week = next[monday] ?? { week_begin: monday, week_end: dateToYMD(addDays(parseYMDLocal(monday), 4)), days: buildDays(monday, holidays) };
      next[monday] = { ...week, exported: false, days: week.days.map((d) => (d.work_date === date ? makeDay(date, 'leave') : d)) };
    });
    const undo = weeks;
    if (storeWeeks(next)) setMessage({ kind: 'ok', text: `${daysText(plan.leaveDays.length)} marked as leave in your timesheet. Remember to apply for it as usual.`, undo });
  };
  const undoPlan = () => {
    if (dirty) return setMessage({ kind: 'error', text: 'The open week has new changes, so this was not undone. You can change the days by hand.' });
    if (storeWeeks(message.undo)) setMessage(null);
  };

  // -------- leave --------
  const storeLeave = (year, record) => {
    const next = { ...leave, [year]: record };
    if (!writeStore(LEAVE_KEY, next)) {
      setMessage({ kind: 'error', text: 'Could not save your leave. Browser storage is full or blocked.' });
      return false;
    }
    setLeave(next);
    return true;
  };
  useEffect(() => {
    if (!hydrated) return undefined;
    const check = () => checkReminder(holidays);
    check();
    const timer = setInterval(check, 30000);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, [hydrated, holidays]);
  const openReminder = () => {
    const saved = readStore(NOTIFY_KEY);
    setNotifyOn(Boolean(saved.on) && canNotify() && Notification.permission === 'granted');
    setNotifyNote('');
    setRemindAt(saved.time || '16:00');
    remindDialog.current?.showModal();
  };
  const changeRemindAt = (time) => {
    setRemindAt(time);
    if (notifyOn) writeStore(NOTIFY_KEY, { on: true, time });
  };
  const toggleNotify = async (on) => {
    setNotifyNote('');
    if (on && (await Notification.requestPermission()) !== 'granted') {
      setNotifyNote("Notifications are blocked. Allow them for this site in your browser's settings, then try again.");
      return;
    }
    if (!writeStore(NOTIFY_KEY, { on, time: remindAt })) {
      setNotifyNote('This browser could not save the reminder.');
      return;
    }
    setNotifyOn(on);
    if (on) showNotification('Friday reminder is on', 'You will see it here if your timesheet is not exported.');
  };
  const downloadReminder = () => {
    downloadBlob(new Blob([reminderFile(reminder, window.location.origin)], { type: 'text/calendar;charset=utf-8' }), 'Friday_timesheet_reminder.ics');
    remindDialog.current?.close();
    setMessage({ kind: 'ok', text: 'Open the downloaded file to add the reminder to your calendar.' });
  };
  const openLeaveForm = (year, bal) => {
    setLeaveForm({ year, carry: fmtHours(bal?.carry ?? 0), added: fmtHours(bal?.added ?? 0), usedBefore: fmtHours(bal?.usedBefore ?? 0) });
    leaveDialog.current?.showModal();
  };
  const submitLeaveForm = (e, bal) => {
    e.preventDefault();
    const carry = Number(leaveForm.carry);
    const record = {
      // left unchanged, it keeps following last year's balance
      carry: bal && bal.carry === carry && leave[leaveForm.year]?.carry == null && bal.autoCarry === carry ? null : carry,
      added: Number(leaveForm.added),
      usedBefore: Number(leaveForm.usedBefore),
    };
    if (!storeLeave(leaveForm.year, record)) return;
    leaveDialog.current?.close();
    setMessage({ kind: 'ok', text: `Leave for ${leaveForm.year} saved.` });
  };
  const submitAddLeave = (e, year, bal) => {
    e.preventDefault();
    const n = Number(addLeave);
    if (!(n > 0)) return;
    const rec = leave[year] ?? { carry: null, added: 0, usedBefore: 0 };
    if (!storeLeave(year, { ...rec, added: Math.round((rec.added + n) * 100) / 100 })) return;
    setAddLeave('');
    setMessage({ kind: 'ok', text: `${daysText(n)} added. You now have ${daysText(bal.left + n)} left.` });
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
  // days slide in from the side of the week you move to
  useLayoutEffect(() => {
    const from = lastWeek.current;
    lastWeek.current = weekBegin;
    if (!from || from === weekBegin || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    daysBox.current?.animate([{ transform: `translateX(${weekBegin > from ? 46 : -46}px)`, opacity: 0.15 }, { transform: 'none', opacity: 1 }], { duration: 380, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
  }, [weekBegin]);
  // the lower cards rise the first time they are scrolled to
  useEffect(() => {
    if (!hydrated || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const seen = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (!e.isIntersecting) return;
      seen.unobserve(e.target);
      if (e.boundingClientRect.top > window.innerHeight * 0.5) e.target.animate([{ transform: 'translateY(44px)', opacity: 0.2 }, { transform: 'none', opacity: 1 }], { duration: 650, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    }));
    pageRef.current?.querySelectorAll('.ts-card.wide[data-testid]').forEach((c) => seen.observe(c));
    return () => seen.disconnect();
  }, [hydrated]);
  if (!hydrated) return <div className="ts"><script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />{styles}</div>;

  const weekStatus = dirty ? 'Unsaved changes' : savedWeek ? (savedWeek.exported ? 'Exported' : 'Saved') : 'Not saved yet';
  const today = dateToYMD(new Date());
  // Holidays of one month: today's month, or the month of another week when it is opened
  const holidayMonth = (today >= weekBegin && today <= dateToYMD(addDays(parseYMDLocal(weekBegin), 6)) ? today : weekBegin).slice(0, 7);
  const holidayMonthName = parseYMDLocal(`${holidayMonth}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const thisMonday = relativeMonday(0);
  const greeting = greetingFor(new Date(), profile.employee_name, weeks[thisMonday], dirty && weekBegin === thisMonday);
  const wish = wishFor(today, holidays);
  const upcoming = nextHoliday(today, holidays);
  const closeWish = () => {
    writeStore(WISH_KEY, { ...readStore(WISH_KEY), closed: wish.key });
    setPlaying(false);
    setClosedWish(wish.key);
  };
  // Review: December for this year, January for the year that just ended
  const reviewFor = today.slice(5, 7) === '12' ? today.slice(0, 4) : today.slice(5, 7) === '01' ? String(Number(today.slice(0, 4)) - 1) : null;
  const review = reviewFor && reviewYear(weeks, reviewFor, today);
  const canPlay = Boolean(wish?.effect) && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Leave count includes the open week as it is on screen, so it changes as soon as Leave is clicked
  const leaveYear = holidayMonth.slice(0, 4);
  const balance = leaveBalance(leave, { ...weeks, [weekBegin]: { days } }, leaveYear);
  const reminder = remindAt !== null && reminderTimes(remindAt, holidays);
  const allHolidays = Object.entries(holidays).sort(([a], [b]) => a.localeCompare(b));
  const holidayList = showAllHolidays ? allHolidays : allHolidays.filter(([date]) => date.startsWith(holidayMonth));

  const barMax = Math.max(8, ...days.map((d) => Number(d.hours) || 0)); // hour bars share one scale
  return (
    <div className="ts">
      <title>Timesheet</title>
      {styles}
      {playing && <canvas ref={fxCanvas} className="ts-fx" aria-hidden="true" data-testid="fx" />}
      {touring && <Tour steps={tourSteps} onEnd={endTour} />}
      <fieldset ref={pageRef} disabled={loading}>
        <header className="ts-top">
          <div className="ts-wrap">
            <h1>
              <svg viewBox="0 0 512 512" width="34" height="34" aria-hidden="true"><rect width="512" height="512" rx="120" fill="#0b5cad" /><g transform="translate(256 256) scale(1.22) translate(-256 -252)"><rect x="112" y="120" width="288" height="288" rx="44" fill="#fff" /><path d="M112 164a44 44 0 0 1 44-44h200a44 44 0 0 1 44 44v36H112z" fill="#ffd15c" /><path d="M184 96v48M328 96v48" stroke="#fff" strokeWidth="28" strokeLinecap="round" /><path d="M190 304l46 46 88-94" fill="none" stroke="#0b5cad" strokeWidth="40" strokeLinecap="round" strokeLinejoin="round" /></g></svg>
              Timesheet
            </h1>
            <div className="ts-tools">
              <button type="button" className="ts-tool" onClick={startTour}>See how it works</button>
              <button type="button" className="ts-tool icon" aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} title={theme === 'dark' ? 'Light mode' : 'Dark mode'} onClick={toggleTheme}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {theme === 'dark'
                    ? <><circle cx="12" cy="12" r="4.5" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>
                    : <path d="M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a7 7 0 0 0 10.7 10.7z" />}
                </svg>
              </button>
            </div>
            <div className="ts-actions">
              <button type="button" className="ts-btn" onClick={handleSave}>Save week</button>
              <button type="button" data-tour="export" className="ts-btn primary" onClick={handleExport}>{loading ? 'Exporting…' : 'Export Excel'}</button>
            </div>
          </div>
        </header>

        <main className="ts-wrap ts-main">
          <section className="ts-hello with-review">
            <Sky now={new Date()} />
            <div data-testid="greeting">
              <h2>{greeting.title}</h2>
              <p>{greeting.text}</p>
            </div>
            <div className="ts-hello-side">
              {upcoming && (
                <div className="ts-count" data-testid="countdown">
                  <b>{upcoming.days}</b>
                  <span>{upcoming.days === 1 ? 'day' : 'days'} to <strong>{upcoming.name}</strong></span>
                </div>
              )}
              {review && <button type="button" className="ts-btn ts-review-btn" onClick={() => setShowReview(true)}>My <b>{reviewFor}</b> in review</button>}
            </div>
          </section>

          {offerTour && (
            <section className="ts-offer" aria-label="New here?" data-testid="offer">
              <p><strong>New here?</strong> See how it works in 30 seconds, with sample data.</p>
              <button type="button" className="ts-btn" onClick={startTour}>Play the tour</button>
              <button type="button" className="ts-x" aria-label="Close tour offer" title="Close" onClick={closeTourOffer}>×</button>
            </section>
          )}

          {wish && wish.key !== closedWish && (
            <section className="ts-wish" aria-label="Wishes" data-testid="wish">
              {canPlay ? (
                <button type="button" className="ts-wish-icon" aria-label="Play the animation again" title="Play again" onClick={() => setPlaying(true)}>{wish.icon}</button>
              ) : (
                <span className="ts-wish-icon" aria-hidden="true">{wish.icon}</span>
              )}
              <p><strong>{wish.title}</strong> {wish.text}</p>
              <button type="button" className="ts-x" aria-label="Close wish" title="Close" onClick={closeWish}>×</button>
            </section>
          )}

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
              <div className={`ts-seg${[-1, 0, 1].some((n) => weekBegin === relativeMonday(n)) ? '' : ' off'}`} style={{ '--n': 3, '--i': Math.max(0, [-1, 0, 1].findIndex((n) => weekBegin === relativeMonday(n))) }}>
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

            <div ref={daysBox} className="ts-days" data-tour="week">
              {days.map((d, i) => (
                <div key={d.work_date} className="ts-day" data-testid={`day-${WEEKDAYS[i]}`}>
                  <div className="ts-day-main">
                    <DateTile ymd={d.work_date} type={d.type} />
                    <div>
                      <div className="ts-day-name">
                        {WEEKDAYS[i]}
                        {holidays[d.work_date] !== undefined
                          ? <span>{holidays[d.work_date]}</span>
                          : d.work_date === today && <span className="today">Today</span>}
                      </div>
                      <div className="ts-bar" aria-hidden="true">
                        {Number(d.hours) > 8 && <i className="over" style={{ width: `${(Number(d.hours) / barMax) * 100}%` }} />}
                        <i className={d.type} style={{ width: `${(Math.min(Number(d.hours) || 0, 8) / barMax) * 100}%` }} />
                      </div>
                    </div>
                  </div>
                  <div className={`ts-seg ${d.type}`} style={{ '--n': 4, '--i': Object.keys(DAY_TYPES).indexOf(d.type) }}>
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
            <div className="ts-total" data-testid="week-total" data-tour="week">
              <button type="button" className="ts-link ts-remind" onClick={openReminder}>
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9zM10 20.5h4" /></svg>
                Friday reminder
              </button>
              <div className="ts-ring"><WeekRing days={days} /><span>Total</span> <strong key={total}>{fmtHours(total)}</strong></div>
              <div><span>Regular</span> <strong key={Math.min(total, 40)}>{fmtHours(Math.min(total, 40))}</strong></div>
              <div><span>Overtime</span> <strong key={Math.max(total - 40, 0)}>{fmtHours(Math.max(total - 40, 0))}</strong></div>
            </div>
          </section>

          <div className="ts-right">
            {/* ---------- Leave ---------- */}
            <section className="ts-card" data-testid="leave" data-tour="leave">
              <div className="ts-head">
                <h2>My leave {leaveYear}</h2>
                {balance && <button type="button" className="ts-btn" onClick={() => openLeaveForm(leaveYear, balance)}>Edit</button>}
              </div>
              {balance ? (
                <>
                  <div className={`ts-left${balance.left < 0 ? ' over' : ''}`}>
                    <b key={balance.left}>{fmtHours(Math.abs(balance.left))}</b> {Math.abs(balance.left) === 1 ? 'day' : 'days'} {balance.left < 0 ? 'over your leave' : 'left'}
                  </div>
                  <div className="ts-bar big" aria-hidden="true"><i style={{ width: `${balance.total > 0 ? Math.min(100, Math.max(0, (balance.left / balance.total) * 100)) : 0}%` }} /></div>
                  <p className="ts-leave-line">Total {fmtHours(balance.total)}, used {fmtHours(balance.used)}</p>
                  <form className="ts-add" onSubmit={(e) => submitAddLeave(e, leaveYear, balance)}>
                    <input
                      type="number"
                      className="ts-input"
                      min="0.25"
                      max="365"
                      step="0.25"
                      required
                      aria-label="Days to add"
                      placeholder="Days, e.g. 1.5"
                      value={addLeave}
                      onChange={(e) => setAddLeave(e.target.value)}
                    />
                    <button type="submit" className="ts-btn">Add leave</button>
                  </form>
                </>
              ) : (
                <>
                  <p className="ts-leave-line">Enter your leave once. Each Leave or Half day you mark is then counted for you.</p>
                  <button type="button" className="ts-btn primary" style={{ marginTop: 14 }} onClick={() => openLeaveForm(leaveYear, null)}>Set my leave</button>
                </>
              )}
            </section>

            {/* ---------- Holidays ---------- */}
            <section className="ts-card ts-side" data-testid="holidays">
              <div className="ts-head">
                <h2>Company holidays</h2>
              </div>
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
                <p className="ts-empty">
                  {allHolidays.length === 0 ? 'The company holiday list has not been added yet.' : `No holidays in ${holidayMonthName}.`}
                </p>
              ) : (
                <ul className={`ts-list${showAllHolidays ? '' : ' short'}`}>
                  {holidayList.map(([date, name]) => (
                    <li key={date}>
                      <DateTile ymd={date} type="holiday" />
                      <div>
                        <strong>{name}</strong>
                        <span>{parseYMDLocal(date).toLocaleDateString('en-GB', { weekday: 'short' })}, {formatDay(date, true)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {!showAllHolidays && <MiniMonth month={holidayMonth} holidays={holidays} weeks={{ ...weeks, [weekBegin]: { days } }} today={today} weekBegin={weekBegin} />}
            </section>
          </div>

          {/* ---------- Leave planner ---------- */}
          {plans.length > 0 && (
            <section className="ts-card wide" data-testid="planner" data-tour="planner">
              <div className="ts-head">
                <div className="ts-plan-head">
                  <h2>Leave planner</h2>
                  <p>The best days to take off, using company holidays and weekends.</p>
                </div>
                <div className="ts-plan-pick">
                  <span id="plan-label">Leave days to use</span>
                  <div className="ts-seg" role="group" aria-labelledby="plan-label" style={{ '--n': 5, '--i': planDays - 1 }}>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button key={n} type="button" aria-pressed={planDays === n} onClick={() => setPlanDays(n)}>{n}</button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="ts-plans">
                {plans.slice(0, morePlans ? 6 : 3).map((p) => {
                  const year = p.leaveDays[0].slice(0, 4);
                  const bal = leaveBalance(leave, weeks, year);
                  return (
                    <div key={p.start} className="ts-plan" data-testid="plan">
                      <h3>{p.cells.length} days off</h3>
                      <p className="when">{formatDay(p.start)} to {formatDay(p.end, true)}</p>
                      <p>{p.names.join(', ')}</p>
                      <div className="ts-strip" role="img" aria-label={`Take leave on ${p.leaveDays.map((d) => formatDay(d)).join(', ')}`}>
                        {p.cells.map((c, k) => <span key={c.date} className={c.kind} style={{ '--k': k }}>{c.letter}<b>{Number(c.date.slice(8))}</b></span>)}
                      </div>
                      {bal && bal.left < p.leaveDays.length && <p className="short">You have {daysText(Math.max(0, bal.left))} left for {year} right now.</p>}
                      <button type="button" className="ts-btn" onClick={() => markPlan(p)}>Mark {p.leaveDays.length === 1 ? 'this day' : `these ${p.leaveDays.length} days`} as leave</button>
                    </div>
                  );
                })}
              </div>
              <div className="ts-foot">
                <div className="ts-key" style={{ marginTop: 0 }}>
                  <span><i style={{ background: 'var(--leave)' }} />Your leave</span>
                  <span><i style={{ background: 'var(--hol)' }} />Holiday</span>
                  <span><i style={{ background: 'var(--weekend)' }} />Weekend</span>
                </div>
                {plans.length > 3 && <button type="button" className="ts-link" onClick={() => setMorePlans((v) => !v)}>{morePlans ? 'Show fewer' : 'Show more'}</button>}
              </div>
            </section>
          )}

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

            <div className="ts-mix" aria-hidden="true">
              {MONTH_PARTS.filter(([, key]) => key !== 'hours' && summary.totals[key] > 0).map(([label, key, colour]) => <i key={label} style={{ flex: `${summary.totals[key]} 0 0`, background: colour }} />)}
            </div>
            <div className="ts-stats">
              {MONTH_PARTS.map(([label, key, colour]) => (
                <div key={label} data-testid={`stat-${label}`}>
                  <b key={summary.totals[key]}>{fmtHours(summary.totals[key])}</b>
                  <span>{colour && <i style={{ background: colour }} />}{label}</span>
                </div>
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
                        if (type === 'work') return <td key={i}><span className="ts-tag work" style={{ '--h': Math.min(Number(hours) / 10, 1) }}>{fmtHours(hours)}</span></td>;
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

      {showReview && review && <YearReview data={review} name={profile.employee_name.trim()} onClose={() => setShowReview(false)} />}

      <dialog ref={leaveDialog} className="ts-dialog" aria-labelledby="leave-title" onClose={() => setLeaveForm(null)}>
        {leaveForm && (
          <form onSubmit={(e) => submitLeaveForm(e, balance)}>
            <h2 id="leave-title">My leave {leaveForm.year}</h2>
            {[
              ['carry', 'Carried forward from last year', 'Leave you brought into this year.'],
              ['added', `Leave for ${leaveForm.year}`, 'Yearly leave, or the sum of your monthly additions so far.'],
              ['usedBefore', 'Used but not in this tool', 'Leave you took in weeks that are not saved here.'],
            ].map(([id, label, hint]) => (
              <div key={id} className="ts-field">
                <label htmlFor={`leave_${id}`}>{label}</label>
                <input
                  id={`leave_${id}`}
                  className="ts-input"
                  type="number"
                  min="0"
                  max="365"
                  step="0.25"
                  required
                  value={leaveForm[id]}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setLeaveForm((f) => ({ ...f, [id]: e.target.value }))}
                />
                <p>{hint}</p>
              </div>
            ))}
            <footer>
              <button type="button" className="ts-btn" onClick={() => leaveDialog.current?.close()}>Cancel</button>
              <button type="submit" className="ts-btn primary">Save leave</button>
            </footer>
          </form>
        )}
      </dialog>

      <dialog ref={remindDialog} className="ts-dialog" aria-labelledby="remind-title" onClose={() => setRemindAt(null)}>
        {reminder && (
          <form onSubmit={(e) => e.preventDefault()}>
            <div>
              <h2 id="remind-title">Friday reminder</h2>
              <p className="ts-remind-text">Get reminded every Friday to submit your timesheet.</p>
            </div>
            <div className="ts-field">
              <label htmlFor="remind_time">Remind me at</label>
              <input id="remind_time" className="ts-input" type="time" value={remindAt} onChange={(e) => changeRemindAt(e.target.value || '16:00')} />
              <p>First calendar reminder: {reminder.first.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' }).replace(',', '')}</p>
            </div>
            {canNotify() && (
              <div>
                <label className="ts-check">
                  <input type="checkbox" checked={notifyOn} onChange={(e) => toggleNotify(e.target.checked)} />
                  <span><b>Notify me in this browser</b>Only while the timesheet is open in a tab, and only if the week is not exported.</span>
                </label>
                <p className="ts-check-note" role="alert">{notifyNote}</p>
              </div>
            )}
            <div>
              <h3 className="ts-remind-h">Add to my calendar</h3>
              <div className="ts-remind-pick">
              <a className="ts-btn primary" href={googleReminderUrl(reminder, window.location.origin)} target="_blank" rel="noopener noreferrer" onClick={() => remindDialog.current?.close()}>Google Calendar</a>
              <button type="button" className="ts-btn" onClick={downloadReminder}>Outlook or Apple</button>
              </div>
            </div>
            <footer><button type="button" className="ts-link" onClick={() => remindDialog.current?.close()}>Close</button></footer>
          </form>
        )}
      </dialog>

      <div role="status">
        {message && (
          <div className={`ts-toast ${message.kind}`}>
            {message.kind === 'ok' && <svg className="tick" viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><circle cx="12" cy="12" r="11" /><path d="M7 12.5l3.4 3.4L17 9" /></svg>}
            <p>{message.text}</p>
            {message.undo && <button type="button" className="ts-undo" onClick={undoPlan}>Undo</button>}
            <button type="button" aria-label="Close message" onClick={() => setMessage(null)}>×</button>
          </div>
        )}
      </div>

    </div>
  );
}
