// Statistics page: daily device share, top pages by engagement per device, daily logins.
// Needs common.js (site picker, api()).

const STATS_REFRESH_MS = 60000;

// Fixed device order = fixed color slot (color follows the device, never its rank).
// Categorical palette, dark steps, validated against the panel surface #1a2332.
const DEVICES = [
  { key: 'pc', label: 'PC（Windows）', color: '#338ced' },
  { key: 'mac', label: 'Mac', color: '#e76624' },
  { key: 'iphone', label: 'iPhone', color: '#00a888' },
  { key: 'ipad', label: 'iPad', color: '#d28e05' },
  { key: 'android_phone', label: 'Android 手機', color: '#e24d8b' },
  { key: 'android_tablet', label: 'Android 平板', color: '#0aac23' },
  { key: 'other', label: '其他', color: '#9887ef' },
];
const LOGIN_COLOR = '#338ced';
const SURFACE = '#1a2332';
const GRID = '#2d3a4d';
const AXIS_TEXT = '#8b9cb3';

let rangeDays = 30;
let pageDevice = 'all';
let pageDate = null; // null = site's today
let siteToday = null;

function formatLong(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return h + ' 小時 ' + m + ' 分';
  return m ? m + ' 分 ' + (s % 60) + ' 秒' : s + ' 秒';
}

function shortDate(iso) {
  return iso.slice(5).replace('-', '/');
}

function weekday(iso) {
  return '日一二三四五六'[new Date(iso + 'T00:00:00Z').getUTCDay()];
}

function setTimeZoneLabel(tz) {
  if (!tz) return;
  document.querySelectorAll('.tz-name').forEach(function (el) {
    el.textContent = tz;
  });
}

// ---- canvas bar chart -------------------------------------------------------------------

/** Size the canvas to its box (CSS px × devicePixelRatio) and return a CSS-px context. */
function prepareCanvas(canvas, cssHeight) {
  const width = Math.max(280, canvas.parentElement.clientWidth);
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(cssHeight * dpr);
  canvas.style.width = width + 'px';
  canvas.style.height = cssHeight + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, cssHeight);
  return { ctx: ctx, width: width, height: cssHeight };
}

/** Rectangle with only the top corners rounded (data end); the baseline end stays square. */
function topRoundedRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
  ctx.fill();
}

/** Count axis: whole-number step (1, 2, 5 × 10^k) giving at most 5 intervals; top >= max. */
function countAxis(max) {
  const target = Math.max(1, max) / 5;
  const p = Math.pow(10, Math.floor(Math.log10(target)));
  let step = [1, 2, 5, 10].map(function (m) { return m * p; }).find(function (v) { return v >= target; });
  step = Math.max(1, Math.round(step));
  const intervals = Math.max(1, Math.ceil(Math.max(1, max) / step));
  return { top: step * intervals, intervals: intervals };
}

/**
 * Vertical bars per day. stacked + percent: each day's segments fill 0–100 %.
 * series: [{ key, color, values: number[] }]. Returns per-day hit columns for the tooltip.
 */
function drawBars(canvas, dates, series, opts) {
  const c = prepareCanvas(canvas, 260);
  const ctx = c.ctx;
  const pad = { left: 44, right: 8, top: 10, bottom: 28 };
  const plotW = c.width - pad.left - pad.right;
  const plotH = c.height - pad.top - pad.bottom;
  const baseY = pad.top + plotH;
  const n = dates.length;
  const totals = dates.map(function (_, i) {
    return series.reduce(function (sum, s) { return sum + s.values[i]; }, 0);
  });
  const axis = opts.percent ? { top: 100, intervals: 4 } : countAxis(Math.max.apply(null, totals.concat([0])));
  const max = axis.top;

  // Recessive grid + y labels.
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let t = 0; t <= axis.intervals; t++) {
    const v = (max / axis.intervals) * t;
    const y = baseY - (v / max) * plotH;
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, Math.round(y) + 0.5);
    ctx.lineTo(c.width - pad.right, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillStyle = AXIS_TEXT;
    ctx.fillText(opts.percent ? v + '%' : String(Math.round(v)), pad.left - 6, y);
  }

  const slot = plotW / n;
  const barW = Math.max(2, Math.min(28, slot * 0.7));
  const GAP = 2; // surface gap between stacked segments
  const columns = [];
  for (let i = 0; i < n; i++) {
    const x = pad.left + i * slot + (slot - barW) / 2;
    columns.push({ x: pad.left + i * slot, w: slot, i: i });
    if (!totals[i]) continue;
    const scale = opts.percent ? plotH / totals[i] : plotH / max;
    let y = baseY;
    const visible = series.filter(function (s) { return s.values[i] > 0; });
    visible.forEach(function (s, k) {
      const h = s.values[i] * scale;
      const isTop = k === visible.length - 1;
      const drawH = isTop ? h : Math.max(0, h - GAP);
      ctx.fillStyle = s.color;
      if (isTop) topRoundedRect(ctx, x, y - h, barW, drawH, 4);
      else ctx.fillRect(x, y - drawH, barW, drawH);
      y -= h;
    });
  }

  // x labels: as many as fit without colliding.
  ctx.fillStyle = AXIS_TEXT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 46))));
  const labelled = [];
  for (let i = 0; i < n; i += step) labelled.push(i);
  // Always label the last day (today); drop the regular label it would collide with.
  if (labelled[labelled.length - 1] !== n - 1) {
    if (labelled.length > 1 && (n - 1 - labelled[labelled.length - 1]) * slot < 46) labelled.pop();
    labelled.push(n - 1);
  }
  labelled.forEach(function (i) {
    ctx.fillText(shortDate(dates[i]), pad.left + i * slot + slot / 2, baseY + 8);
  });
  return { columns: columns, plotTop: pad.top, baseY: baseY };
}

/** Tooltip for the day column under the pointer (hit target = the whole column). */
function bindColumnTooltip(canvas, tooltip, getState, render) {
  canvas.addEventListener('mousemove', function (e) {
    const state = getState();
    if (!state) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const col = state.layout.columns.find(function (cl) { return x >= cl.x && x < cl.x + cl.w; });
    if (!col) {
      tooltip.hidden = true;
      return;
    }
    tooltip.innerHTML = render(state, col.i);
    tooltip.hidden = false;
    const left = Math.min(Math.max(col.x + col.w / 2, 90), rect.width - 90);
    tooltip.style.left = left + 'px';
    tooltip.style.top = state.layout.plotTop + 4 + 'px';
  });
  canvas.addEventListener('mouseleave', function () {
    tooltip.hidden = true;
  });
}

function swatch(color) {
  return '<span class="swatch" style="background:' + color + '"></span>';
}

// ---- 1. device share per day ------------------------------------------------------------

let deviceState = null;

function renderDeviceLegend() {
  document.getElementById('deviceLegend').innerHTML = DEVICES.map(function (d) {
    return '<li>' + swatch(d.color) + escapeHtml(d.label) + '</li>';
  }).join('');
}

function drawDeviceChart() {
  if (!deviceState) return;
  const data = deviceState.data;
  const dates = data.daily.map(function (d) { return d.date; });
  const series = DEVICES.map(function (d) {
    return { key: d.key, color: d.color, values: data.daily.map(function (row) { return row.views[d.key] || 0; }) };
  });
  deviceState.layout = drawBars(document.getElementById('deviceChart'), dates, series, { percent: true });
}

function renderDeviceTooltip(state, i) {
  const row = state.data.daily[i];
  let html = '<strong>' + escapeHtml(row.date) + '（' + weekday(row.date) + '）</strong>';
  if (!row.total) return html + '<br>沒有瀏覽';
  html += '　共 ' + row.total + ' 次瀏覽';
  DEVICES.forEach(function (d) {
    const v = row.views[d.key] || 0;
    if (!v) return;
    html += '<br>' + swatch(d.color) + escapeHtml(d.label) + '　' + v + '（' + ((v / row.total) * 100).toFixed(1) + '%）';
  });
  return html;
}

function renderDeviceTable(data) {
  const head = '<thead><tr><th>日期</th>' + DEVICES.map(function (d) {
    return '<th class="num">' + escapeHtml(d.label) + '</th>';
  }).join('') + '<th class="num">合計</th></tr></thead>';
  const body = data.daily.slice().reverse().map(function (row) {
    return '<tr><td>' + escapeHtml(row.date) + '</td>' + DEVICES.map(function (d) {
      const v = row.views[d.key] || 0;
      const pct = row.total ? ' <span class="muted">' + ((v / row.total) * 100).toFixed(0) + '%</span>' : '';
      return '<td class="num">' + v + pct + '</td>';
    }).join('') + '<td class="num">' + row.total + '</td></tr>';
  }).join('');
  document.getElementById('deviceTable').innerHTML = head + '<tbody>' + body + '</tbody>';
}

async function loadDevices() {
  const data = await api('/devices/daily?days=' + rangeDays);
  setTimeZoneLabel(data.timezone);
  deviceState = { data: data, layout: null };
  drawDeviceChart();
  renderDeviceTable(data);
}

// ---- 2. top pages by engagement, per device ---------------------------------------------

let pageSeq = 0;

function renderDeviceFilter(totals) {
  const byKey = {};
  (totals || []).forEach(function (t) { byKey[t.device] = t; });
  const all = (totals || []).reduce(function (s, t) { return s + t.views; }, 0);
  const chips = [{ key: 'all', label: '全部', color: null, views: all }].concat(
    DEVICES.map(function (d) { return { key: d.key, label: d.label, color: d.color, views: (byKey[d.key] || {}).views || 0 }; })
  );
  document.getElementById('deviceFilter').innerHTML = chips.map(function (c) {
    const active = c.key === pageDevice;
    return '<button type="button" class="chip' + (active ? ' active' : '') + '" data-device="' + c.key + '"' +
      ' aria-pressed="' + active + '">' + (c.color ? swatch(c.color) : '') + escapeHtml(c.label) +
      ' <span class="muted">' + c.views + '</span></button>';
  }).join('');
}

function renderPageTable(data) {
  const tbody = document.querySelector('#pageDeviceTable tbody');
  const pages = data.pages || [];
  const top = pages.length ? pages[0].engagement_ms : 0;
  const color = pageDevice === 'all'
    ? '#338ced'
    : (DEVICES.find(function (d) { return d.key === pageDevice; }) || DEVICES[0]).color;
  tbody.innerHTML = pages.map(function (p, i) {
    const pct = top ? Math.max(1, (p.engagement_ms / top) * 100) : 0;
    return '<tr><td class="num muted">' + (i + 1) + '</td>' +
      '<td class="path">' + escapeHtml(p.page_path) + '</td>' +
      '<td class="bar-cell"><span class="inline-bar" style="width:' + pct.toFixed(1) + '%;background:' + color + '"></span>' +
      '<span>' + formatLong(p.engagement_ms) + '</span></td>' +
      '<td class="num">' + p.views + '</td>' +
      '<td class="num">' + (p.avg_engagement_ms == null ? '—' : formatLong(p.avg_engagement_ms)) + '</td></tr>';
  }).join('');
  document.getElementById('pageDeviceEmpty').hidden = pages.length > 0;
}

async function loadPages() {
  const seq = ++pageSeq;
  const q = '/pages/devices?device=' + encodeURIComponent(pageDevice) + (pageDate ? '&date=' + pageDate : '');
  const data = await api(q);
  if (seq !== pageSeq) return; // a newer date/device choice is already loading
  if (!pageDate) siteToday = data.date;
  const input = document.getElementById('pageDate');
  input.max = siteToday || data.date;
  input.value = data.date;
  document.getElementById('dayNext').disabled = data.date >= input.max;
  renderDeviceFilter(data.device_totals);
  renderPageTable(data);
}

function shiftDay(delta) {
  const input = document.getElementById('pageDate');
  if (!input.value) return;
  const d = new Date(input.value + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  const next = d.toISOString().slice(0, 10);
  if (input.max && next > input.max) return;
  pageDate = next === siteToday ? null : next;
  loadPages().catch(reportError);
}

// ---- 3. distinct logins per day ---------------------------------------------------------

let loginState = null;

function drawLoginChart() {
  if (!loginState) return;
  const data = loginState.data;
  loginState.layout = drawBars(
    document.getElementById('loginChart'),
    data.daily.map(function (d) { return d.date; }),
    [{ key: 'users', color: LOGIN_COLOR, values: data.daily.map(function (d) { return d.users; }) }],
    { percent: false }
  );
}

function renderLoginTooltip(state, i) {
  const row = state.data.daily[i];
  return '<strong>' + escapeHtml(row.date) + '（' + weekday(row.date) + '）</strong><br>不重覆登入 ' + row.users + ' 人';
}

function renderLoginTable(data) {
  document.getElementById('loginTable').innerHTML =
    '<thead><tr><th>日期</th><th class="num">不重覆登入數</th></tr></thead><tbody>' +
    data.daily.slice().reverse().map(function (row) {
      return '<tr><td>' + escapeHtml(row.date) + '</td><td class="num">' + row.users + '</td></tr>';
    }).join('') + '</tbody>';
}

async function loadLogins() {
  const data = await api('/logins/daily?days=' + rangeDays);
  loginState = { data: data, layout: null };
  drawLoginChart();
  renderLoginTable(data);
}

// ---- page wiring ------------------------------------------------------------------------

function reportError(e) {
  if (e instanceof StaleSiteError) return;
  console.error(e);
}

let statsTimer = null;
let statsRun = 0;

async function refreshStats() {
  if (!siteId) return;
  // Only the latest run schedules the next one (a site switch starts a new run mid-flight).
  const run = ++statsRun;
  clearTimeout(statsTimer);
  try {
    await Promise.all([loadDevices(), loadPages(), loadLogins()]);
    document.body.classList.remove('switching');
  } catch (e) {
    reportError(e);
  } finally {
    if (run === statsRun && !document.hidden) statsTimer = setTimeout(refreshStats, STATS_REFRESH_MS);
  }
}

function onSiteChange() {
  // Another site: its own "today".
  pageDate = null;
  siteToday = null;
  refreshStats();
}

document.querySelectorAll('[data-days]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    rangeDays = Number(btn.dataset.days);
    document.querySelectorAll('[data-days]').forEach(function (b) {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-pressed', String(b === btn));
    });
    Promise.all([loadDevices(), loadLogins()]).catch(reportError);
  });
});

document.getElementById('deviceFilter').addEventListener('click', function (e) {
  const btn = e.target.closest('[data-device]');
  if (!btn) return;
  pageDevice = btn.dataset.device;
  loadPages().catch(reportError);
});

document.getElementById('pageDate').addEventListener('change', function (e) {
  const v = e.target.value;
  if (!v) return;
  pageDate = siteToday && v >= siteToday ? null : v;
  loadPages().catch(reportError);
});
document.getElementById('dayPrev').addEventListener('click', function () { shiftDay(-1); });
document.getElementById('dayNext').addEventListener('click', function () { shiftDay(1); });

bindColumnTooltip(document.getElementById('deviceChart'), document.getElementById('deviceTooltip'),
  function () { return deviceState && deviceState.layout ? deviceState : null; }, renderDeviceTooltip);
bindColumnTooltip(document.getElementById('loginChart'), document.getElementById('loginTooltip'),
  function () { return loginState && loginState.layout ? loginState : null; }, renderLoginTooltip);

let resizeTimer = null;
window.addEventListener('resize', function () {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function () {
    drawDeviceChart();
    drawLoginChart();
  }, 150);
});

document.addEventListener('visibilitychange', function () {
  if (document.hidden) clearTimeout(statsTimer);
  else refreshStats();
});

renderDeviceLegend();
loadSites(onSiteChange).then(function (ok) {
  if (ok) refreshStats();
}, siteLoadFailed);
