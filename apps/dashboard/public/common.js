// Shared by the dashboard pages (index.html, stats.html): site picker and API helper.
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
 * choice in this browser, MGA_DASHBOARD_SITE_ID, then the first active site. onSiteChange runs
 * after the user picks another site.
 */
async function loadSites(onSiteChange) {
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
    onSiteChange();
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
  // Page links (總覽 ⇄ 統計) keep the selected site.
  document.querySelectorAll('a[data-keep-site]').forEach(function (a) {
    const target = new URL(a.getAttribute('href'), location.href);
    target.searchParams.set('site', id);
    a.setAttribute('href', target.pathname + target.search);
  });
  // Dim the previous site's numbers until the new site's first refresh has drawn.
  document.body.classList.add('switching');
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  const m = Math.floor(s / 60);
  return m ? m + ' 分 ' + (s % 60) + ' 秒' : s + ' 秒';
}

/** Show a load error for the whole page (site list or API unreachable). */
function siteLoadFailed(e) {
  console.error(e);
  setSiteStatus('無法載入站台清單（' + e.message + '）。請確認 Query API 已啟動、MGA_DASHBOARD_API_KEY 正確。');
}
