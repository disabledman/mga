const REFRESH_MS = 10000;
const REQUEST_TIMEOUT_MS = 15000;

// Selected site. siteGen changes on every switch, so answers for the previous site are dropped
// instead of being drawn under the new site's name.
let siteId = null;
let siteGen = 0;

class StaleSiteError extends Error {}

async function api(path) {
  const gen = siteGen;
  const url = '/api' + path + (path.includes('?') ? '&' : '?') + 'site_id=' + encodeURIComponent(siteId);
  // A hung request must not stall the refresh loop forever.
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (gen !== siteGen) throw new StaleSiteError();
  if (!res.ok) throw new Error(await res.text());
  const body = await res.json();
  if (gen !== siteGen) throw new StaleSiteError();
  return body;
}

const SITE_STORAGE_KEY = 'mga_dashboard_site';

function setSiteStatus(msg) {
  const el = document.getElementById('siteStatus');
  el.textContent = msg || '';
  el.hidden = !msg;
}

/**
 * Fill the site picker with the API key's sites. Choice order: ?site= in the URL, the last
 * choice in this browser, MGA_DASHBOARD_SITE_ID, then the first active site.
 */
async function loadSites() {
  const res = await fetch('/api/sites', { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error('sites: HTTP ' + res.status + ' ' + (await res.text()));
  const data = await res.json();
  const sites = data.sites || [];
  document.getElementById('tenantId').textContent = data.tenant_id || '';
  const select = document.getElementById('siteSelect');
  select.innerHTML = sites
    .map(function (s) {
      const label = (s.name ? s.name + '（' + s.site_id + '）' : s.site_id) + (s.is_active ? '' : ' · 已停用');
      return '<option value="' + escapeHtml(s.site_id) + '">' + escapeHtml(label) + '</option>';
    })
    .join('');
  if (!sites.length) {
    select.disabled = true;
    setSiteStatus('這把報表 API key 所屬的租戶還沒有任何站台。請先在 analytics_sites 新增站台。');
    return false;
  }
  const ids = sites.map(function (s) { return s.site_id; });
  const fromUrl = new URLSearchParams(location.search).get('site');
  let saved = null;
  try { saved = localStorage.getItem(SITE_STORAGE_KEY); } catch (_) {}
  const firstActive = (sites.find(function (s) { return s.is_active; }) || sites[0]).site_id;
  const pick = [fromUrl, saved, data.default_site_id].find(function (id) { return id && ids.includes(id); });
  if (fromUrl && !ids.includes(fromUrl)) setSiteStatus('找不到站台「' + fromUrl + '」，已改顯示其他站台。');
  selectSite(pick || firstActive);
  select.addEventListener('change', function () {
    setSiteStatus('');
    selectSite(select.value);
    refreshLoop();
  });
  return true;
}

function selectSite(id) {
  siteId = id;
  siteGen += 1;
  document.getElementById('siteSelect').value = id;
  try { localStorage.setItem(SITE_STORAGE_KEY, id); } catch (_) {}
  const url = new URL(location.href);
  url.searchParams.set('site', id);
  history.replaceState(null, '', url);
  // Dim the previous site's numbers until the new site's first refresh has drawn.
  document.body.classList.add('switching');
}

function fillTable(tbody, rows, keys) {
  tbody.innerHTML = rows
    .map(function (r) {
      return (
        '<tr>' +
        keys
          .map(function (k) {
            return '<td>' + escapeHtml(String(r[k] ?? '')) + '</td>';
          })
          .join('') +
        '</tr>'
      );
    })
    .join('');
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseUtcDate(iso) {
  if (!iso) return null;
  const normalized = /[Zz]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : iso + 'Z';
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Site time zone from the Query API (daily reports are bucketed by it).
let siteTimeZone = 'Asia/Taipei';

function formatSiteTime(isoUtc) {
  const d = parseUtcDate(isoUtc);
  if (!d) return String(isoUtc ?? '');
  return (
    new Intl.DateTimeFormat('zh-TW', {
      timeZone: siteTimeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d) + ' (' + siteTimeZone + ')'
  );
}

function formatHourAxisLabel(statHour) {
  const d = parseUtcDate(statHour);
  if (!d) return String(statHour ?? '');
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: siteTimeZone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    hour12: false,
  }).format(d);
}

function renderOverview(data) {
  const items = [
    [data.page_views_today, '今日 PV'],
    [data.clicks_today, '今日點擊'],
    [data.queue_depth, '佇列'],
    [data.dlq_count ?? 0, 'DLQ'],
  ];
  document.getElementById('overview').innerHTML = items
    .map(function (pair) {
      return (
        '<div class="card"><motion class="value">' +
        pair[0] +
        '</div><div class="label">' +
        pair[1] +
        '</div></div>'
      );
    })
    .join('')
    .replace(/<motion class="value">/g, '<div class="value">');
}

function renderVisitorCards(data) {
  const retentionValue =
    typeof data.retention_rate_pct === 'number'
      ? data.retention_rate_pct.toFixed(1) + '%'
      : '0%';
  const items = [
    [data.unique_visitors ?? 0, '不重複訪客（今日）', false],
    [data.new_visitors ?? 0, '新訪客（今日）', false],
    [data.returning_visitors ?? 0, '回訪客（今日）', false],
    [retentionValue, '7天留存率（7天前活躍 → 近7天再訪）', true],
  ];
  const html = items
    .map(function (triple) {
      const extraClass = triple[2] ? ' card-retention' : '';
      return (
        '<div class="card card-visitor' +
        extraClass +
        '"><div class="value">' +
        escapeHtml(String(triple[0])) +
        '</div><div class="label">' +
        escapeHtml(triple[1]) +
        '</div></div>'
      );
    })
    .join('');
  document.getElementById('overview').insertAdjacentHTML('beforeend', html);
}

const CHANNEL_LABELS = {
  Direct: '直接',
  'Organic Search': '自然搜尋',
  'Paid Search': '付費搜尋',
  'Organic Social': '社群',
  'Paid Social': '付費社群',
  Email: 'Email',
  Referral: '推薦連結',
  Display: '多媒體廣告',
  Affiliates: '聯盟行銷',
  'Paid Other': '其他付費',
  Unassigned: '未分類',
};

const DEVICE_LABELS = { desktop: '桌機', mobile: '手機', tablet: '平板' };
const BROWSER_LABELS = {
  chrome: 'Chrome', safari: 'Safari', edge: 'Edge', firefox: 'Firefox', opera: 'Opera',
  samsung: 'Samsung Internet', yandex: 'Yandex', vivaldi: 'Vivaldi', uc: 'UC Browser',
  line: 'LINE 內建瀏覽器', facebook: 'Facebook 內建瀏覽器', instagram: 'Instagram 內建瀏覽器',
  wechat: 'WeChat 內建瀏覽器', other: '其他', unknown: '其他',
};
const OS_LABELS = {
  windows: 'Windows', macos: 'macOS', ios: 'iOS', ipados: 'iPadOS', android: 'Android',
  linux: 'Linux', chromeos: 'ChromeOS', other: '其他', unknown: '其他',
};
let regionNames = null;
try {
  regionNames = new Intl.DisplayNames(['zh-Hant'], { type: 'region' });
} catch (e) {
  regionNames = null;
}

function countryLabel(code) {
  if (!code || code === '(not set)') return '未知';
  try {
    return regionNames ? regionNames.of(code) + '（' + code + '）' : code;
  } catch (e) {
    return code;
  }
}

function audienceLabel(dim, value) {
  if (value === '(not set)') return dim === 'country' ? '未知' : '未知';
  if (dim === 'device_type') return DEVICE_LABELS[value] || value;
  if (dim === 'browser') return BROWSER_LABELS[value] || value;
  if (dim === 'os') return OS_LABELS[value] || value;
  return countryLabel(value);
}

function fillAudience(selector, dim, rows) {
  fillTable(
    document.querySelector(selector + ' tbody'),
    (rows || []).map(function (r) {
      return {
        name: audienceLabel(dim, r.value),
        sessions: r.sessions,
        users: r.users,
        engagement: r.engagement_rate_pct.toFixed(1) + '%',
      };
    }),
    ['name', 'sessions', 'users', 'engagement']
  );
}

function formatDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  const m = Math.floor(s / 60);
  return m ? m + ' 分 ' + (s % 60) + ' 秒' : s + ' 秒';
}

function renderSessionCards(t) {
  const items = [
    [String(t.sessions ?? 0), '工作階段'],
    [(t.engagement_rate_pct ?? 0).toFixed(1) + '%', '參與率'],
    [(t.bounce_rate_pct ?? 0).toFixed(1) + '%', '跳出率'],
    [formatDuration(t.avg_engagement_time_sec), '平均互動時間'],
    [String(t.pages_per_session ?? 0), '每次工作階段瀏覽頁數'],
  ];
  document.getElementById('sessionCards').innerHTML = items
    .map(function (pair) {
      return (
        '<div class="card"><div class="value">' +
        escapeHtml(pair[0]) +
        '</div><div class="label">' +
        escapeHtml(pair[1]) +
        '</div></div>'
      );
    })
    .join('');
}

let hourlyHitRegions = [];

function canvasPoint(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  return {
    x: (clientX - rect.left) * scaleX,
    y: (clientY - rect.top) * scaleY,
  };
}

function findHourlyHit(x, y) {
  for (let i = hourlyHitRegions.length - 1; i >= 0; i--) {
    const r = hourlyHitRegions[i];
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r;
  }
  return null;
}

function setupHourlyChartHover(canvas) {
  if (canvas._hourlyHoverBound) return;
  canvas._hourlyHoverBound = true;
  const tooltip = document.getElementById('hourlyTooltip');
  const wrap = canvas.closest('.chart-wrap');

  canvas.addEventListener('mousemove', function (e) {
    if (!tooltip || !wrap) return;
    const pt = canvasPoint(canvas, e.clientX, e.clientY);
    const hit = findHourlyHit(pt.x, pt.y);
    if (!hit) {
      tooltip.hidden = true;
      canvas.style.cursor = 'crosshair';
      return;
    }
    canvas.style.cursor = 'pointer';
    tooltip.hidden = false;
    tooltip.innerHTML =
      escapeHtml(hit.time) +
      '<br><span style="color:#4a9eff">PV</span> ' +
      hit.pv +
      ' · <span style="color:#7ee787">點擊</span> ' +
      hit.clicks +
      '<br><strong>' +
      escapeHtml(hit.label) +
      '：' +
      hit.value +
      '</strong>';

    const rect = canvas.getBoundingClientRect();
    const left = ((hit.x + hit.w / 2) / canvas.width) * rect.width;
    const top = (hit.y / canvas.height) * rect.height;
    tooltip.style.left = left + 'px';
    tooltip.style.top = Math.max(4, top - 8) + 'px';
  });

  canvas.addEventListener('mouseleave', function () {
    if (tooltip) tooltip.hidden = true;
    canvas.style.cursor = 'crosshair';
  });
}

function drawHourly(hourly) {
  const canvas = document.getElementById('hourlyChart');
  if (!canvas || !hourly.length) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const padBottom = 40;
  const padTop = 8;
  const chartH = h - padBottom - padTop;
  const baseY = h - padBottom;

  ctx.fillStyle = '#0f1419';
  ctx.fillRect(0, 0, w, h);

  const max = Math.max(1, ...hourly.map((x) => Math.max(x.page_views, x.clicks)));
  const barW = w / hourly.length;
  hourlyHitRegions = [];

  hourly.forEach(function (row, i) {
    const pvH = (row.page_views / max) * chartH;
    const clH = (row.clicks / max) * chartH;
    const timeLabel = formatHourAxisLabel(row.stat_hour);
    const pvX = i * barW + 2;
    const pvW = barW / 2 - 4;
    const clX = i * barW + barW / 2;
    const clW = barW / 2 - 4;

    ctx.fillStyle = '#4a9eff';
    ctx.fillRect(pvX, baseY - pvH, pvW, pvH);
    ctx.fillStyle = '#7ee787';
    ctx.fillRect(clX, baseY - clH, clW, clH);

    const minHit = 8;
    if (row.page_views > 0) {
      const hitH = Math.max(pvH, minHit);
      hourlyHitRegions.push({
        x: pvX,
        y: baseY - hitH,
        w: pvW,
        h: hitH,
        label: 'PV',
        value: row.page_views,
        pv: row.page_views,
        clicks: row.clicks,
        time: timeLabel,
      });
    }
    if (row.clicks > 0) {
      const hitH = Math.max(clH, minHit);
      hourlyHitRegions.push({
        x: clX,
        y: baseY - hitH,
        w: clW,
        h: hitH,
        label: '點擊',
        value: row.clicks,
        pv: row.page_views,
        clicks: row.clicks,
        time: timeLabel,
      });
    }
  });

  ctx.strokeStyle = '#2a3548';
  ctx.beginPath();
  ctx.moveTo(0, baseY);
  ctx.lineTo(w, baseY);
  ctx.stroke();

  const maxLabels = Math.max(4, Math.floor(w / 72));
  const labelStep = Math.max(1, Math.ceil(hourly.length / maxLabels));
  const labelIndices = [];
  for (let i = 0; i < hourly.length; i += labelStep) labelIndices.push(i);
  if (labelIndices[labelIndices.length - 1] !== hourly.length - 1) {
    labelIndices.push(hourly.length - 1);
  }

  ctx.fillStyle = '#8b9cb3';
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  labelIndices.forEach(function (i) {
    const x = i * barW + barW / 2;
    ctx.fillText(formatHourAxisLabel(hourly[i].stat_hour), x, baseY + 6);
  });

  setupHourlyChartHover(canvas);
}

async function refresh() {
  if (!siteId) return; // site list not loaded yet (or the tenant has no site)
  try {
    const overview = await api('/overview');
    if (overview.timezone) siteTimeZone = overview.timezone;
    document.querySelectorAll('.tz-name').forEach(function (el) {
      el.textContent = siteTimeZone;
    });
    renderOverview(overview);

    const visitors = await api('/visitors');
    renderVisitorCards(visitors);

    const sessions = await api('/sessions?days=7');
    renderSessionCards(sessions.totals || {});

    const channels = await api('/acquisition?days=7&dimension=channel');
    fillTable(
      document.querySelector('#channels tbody'),
      (channels.rows || []).map(function (r) {
        return {
          channel: CHANNEL_LABELS[r.channel] || r.channel,
          sessions: r.sessions,
          engagement: r.engagement_rate_pct.toFixed(1) + '%',
          time: formatDuration(r.avg_engagement_time_sec),
        };
      }),
      ['channel', 'sessions', 'engagement', 'time']
    );

    const sources = await api('/acquisition?days=7&dimension=source_medium');
    fillTable(
      document.querySelector('#sources tbody'),
      (sources.rows || []).map(function (r) {
        return {
          sm: r.source + ' / ' + r.medium,
          sessions: r.sessions,
          bounce: r.bounce_rate_pct.toFixed(1) + '%',
          time: formatDuration(r.avg_engagement_time_sec),
        };
      }),
      ['sm', 'sessions', 'bounce', 'time']
    );

    const audience = await api('/audience?days=7');
    fillAudience('#audDevice', 'device_type', audience.device_type);
    fillAudience('#audCountry', 'country', audience.country);
    fillAudience('#audBrowser', 'browser', audience.browser);
    fillAudience('#audOs', 'os', audience.os);

    const pages = await api('/pages?days=7');
    fillTable(
      document.querySelector('#pages tbody'),
      (pages.pages || []).map(function (r) {
        return {
          page_path: r.page_path,
          views: r.views,
          entrances: r.entrances,
          time: formatDuration(r.avg_engagement_time_sec),
          scroll: r.scroll_90_pct.toFixed(1) + '%',
          exit: r.exit_rate_pct.toFixed(1) + '%',
        };
      }),
      ['page_path', 'views', 'entrances', 'time', 'scroll', 'exit']
    );

    const clicks = await api('/clicks?days=7');
    fillTable(document.querySelector('#clicks tbody'), clicks.clicks, ['track_id', 'clicks']);

    const recentRows = (overview.recent_events || []).map(function (r) {
      return {
        event_time_utc: formatSiteTime(r.event_time_utc),
        event_name: r.event_name,
        page_path: r.page_path,
        track_id: r.track_id,
        country_code: r.country_code,
        client_ip: r.client_ip,
      };
    });
    fillTable(document.querySelector('#recent tbody'), recentRows, [
      'event_time_utc',
      'event_name',
      'page_path',
      'track_id',
      'country_code',
      'client_ip',
    ]);

    const hourlyRes = await api('/hourly');
    drawHourly(hourlyRes.hourly || []);
    document.body.classList.remove('switching');
  } catch (e) {
    if (!(e instanceof StaleSiteError)) console.error(e);
  }
}

// Schedule the next refresh only after the current one finished (setInterval would stack
// refreshes whenever the API is slower than the interval), and pause while the tab is hidden.
let refreshTimer = null;
let refreshing = false;

let rerunNow = false;

async function refreshLoop() {
  if (refreshing) {
    // Site switched mid-refresh: run again as soon as the current (now stale) one ends.
    rerunNow = true;
    return;
  }
  refreshing = true;
  clearTimeout(refreshTimer);
  try {
    await refresh();
  } finally {
    refreshing = false;
    const delay = rerunNow ? 0 : REFRESH_MS;
    rerunNow = false;
    if (!document.hidden) refreshTimer = setTimeout(refreshLoop, delay);
  }
}

document.addEventListener('visibilitychange', function () {
  if (document.hidden) {
    clearTimeout(refreshTimer);
  } else {
    refreshLoop();
  }
});

loadSites().then(
  function (ok) {
    if (ok) refreshLoop();
  },
  function (e) {
    console.error(e);
    setSiteStatus('無法載入站台清單（' + e.message + '）。請確認 Query API 已啟動、MGA_DASHBOARD_API_KEY 正確。');
  }
);
