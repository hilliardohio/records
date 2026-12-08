/* City of Hilliard Public Records Portal: Cloudflare Worker
   ---------------------------------------------------------
   Serves self-service public-records reports to the page at hilliardohio.github.io/records
   and emails them on a schedule.

   Sources (all read-only):
     - OpenGov Permitting & Licensing, PLCE API v2 (OPENGOV_API_KEY secret), the same key
       Ask Clark uses. Permit and zoning records are kept in a KV snapshot that a Cron
       Trigger refreshes in small batches, so public traffic never hits OpenGov directly.
     - CivicWeb (hilliardohio.civicweb.net): MeetingsService JSON + Document Center folders.
     - hilliardohio.gov WordPress media library (bid tabulations, summaries, notices of
       commencement) + bid summaries uploaded by staff on /admin.

   Rules:
     - Only record types OpenGov does not mark private, and only form fields not marked
       internal, are reported. Everything else is assumed public (Dan, 2026-12-07).
     - Nothing here writes to OpenGov.
     - Email goes through Brevo (BREVO_API_KEY). Every address must confirm by link before
       it receives anything, and every email carries an unsubscribe link.

   Runs on the Workers Free plan: every invocation stays under 50 outbound requests
   (SUBREQ_BUDGET). Two of the account's 5 Cloudflare cron triggers belong to this Worker
   (Ask Clark uses two): every 5 minutes it refreshes the OpenGov snapshot, and every
   10 minutes from 12:00 to 13:50 UTC it sends due subscriptions a couple at a time
   (see wrangler.jsonc). POST /cron?job=refresh|send with CRON_TOKEN
   is a manual/backup way to run the same jobs.

   Secrets:  OPENGOV_API_KEY, ADMIN_PASSWORD, BREVO_API_KEY, CRON_TOKEN, TURNSTILE_SECRET (optional)
   Vars:     ALLOWED_ORIGIN, PUBLIC_URL, WORKER_URL, MAIL_FROM, MAIL_FROM_NAME,
             TURNSTILE_SITE_KEY (optional), SUBREQ_BUDGET (optional, default 45)
   KV:       KV                                                                         */

import BIDTABS from './bidtabs.json';   // Bid Express tabulations 2020-2026; files in public/bidtabs (served as static assets)
const PLCE_BASE = 'https://api.plce.opengov.com/plce/v2/hilliardoh';
const PORTAL_RECORD = 'https://hilliardoh.portal.opengov.com/records/';
const CIVICWEB = 'https://hilliardohio.civicweb.net';
const CITY_SITE = 'https://hilliardohio.gov';
const MUNICODE_ORDINANCES = 'https://library.municode.com/oh/hilliard/ordinances/code_of_ordinances';
const TZ = 'America/New_York';
const UA = { 'User-Agent': 'HilliardPublicRecordsPortal/1.0 (+https://hilliardohio.gov)' };

// Record type groups. IDs verified in Ask Clark; "zoning_cert" is found by name at refresh
// time. Override any group on /admin (stored in KV config:types).
const DEFAULT_TYPES = {
  building: [6395, 6468],        // Residential building, Commercial building
  planning: [6481],              // Planning & Zoning Commission
  zoning_cert: [6383],           // Zoning Certificate (ZONING_CERT_RE finds it if this is emptied)
  bza: [6469]                    // Board of Zoning Appeals
};
// Names shown before the first OpenGov listing has finished (record type IDs from Ask Clark).
const TYPE_NAMES = {
  6395: 'Building Permit - Residential', 6468: 'Building Permit - Commercial',
  6481: 'Planning & Zoning Commission Application', 6469: 'Board of Zoning Appeals Application',
  6383: 'Zoning Certificate'
};
const typeName = (snap, id) => (snap.types[id] || {}).name || TYPE_NAMES[id] || ('Record type ' + id);
const ZONING_CERT_RE = /zoning\s*certificate/i;
const ISSUE_STEP_RE = /issu/i;   // workflow step that means "permit issued" [assumption]

const FORM_LABELS = {
  valuation: /valuation|project cost|construction cost|cost of (the )?(construction|work|project|improvement)|job value|value of (the )?work|estimated cost/i,
  area: /square (feet|footage)|sq\.?\s?ft|total area|floor area|area of/i,
  units: /number of (new )?(dwelling |residential |living )?units|^units\b|unit count/i,
  desc: /description of (the )?(work|project|request|proposal)|scope of work|project description|work description|^description$/i,
  projectType: /type of (work|project|construction|improvement|permit)|project type|work type|permit type/i,
  contractor: /contractor|company name|business name/i,
  owner: /owner'?s? name|property owner/i,
  parcel: /parcel|\bmbl\b/i
};

const DATASETS = {
  pending_permits: {
    title: 'Permit applications not yet issued',
    blurb: 'Residential and commercial building permits, Planning and Zoning Commission applications and Zoning Certificates received but not yet issued.',
    source: 'OpenGov Permitting & Licensing', kind: 'opengov', defaultRange: '90d',
    filters: ['types'], typeGroups: ['building', 'planning', 'zoning_cert']
  },
  pending_zoning: {
    title: 'Pending zoning and Board of Zoning Appeals cases',
    blurb: 'Planning and Zoning Commission and Board of Zoning Appeals cases that are still open.',
    source: 'OpenGov Permitting & Licensing', kind: 'opengov', defaultRange: '365d',
    filters: ['types'], typeGroups: ['planning', 'bza']
  },
  issued_permits: {
    title: 'Building permits issued',
    blurb: 'Every building permit issued in the period, with its address, permit type, description, cost and owner or applicant. A summary by category (as used for the Dodge, Census, Auditor and Park Binn reports) is included below the list and in the Excel file.',
    source: 'OpenGov Permitting & Licensing', kind: 'opengov', defaultRange: 'last_month',
    filters: ['types'], typeGroups: ['building', 'zoning_cert']
  },
  meetings: {
    title: 'Meetings, agendas and minutes',
    blurb: 'City Council and board and commission meetings with links to the agenda, packet and minutes.',
    source: 'CivicWeb', kind: 'civicweb', defaultRange: '30d', filters: ['bodies']
  },
  legislation: {
    title: 'Adopted legislation',
    blurb: 'Ordinances and resolutions filed in the CivicWeb legislation library, by month adopted.',
    source: 'CivicWeb Document Center', kind: 'civicweb', defaultRange: '90d', filters: ['legis']
  },
  bids: {
    title: 'Bid tabulations, summaries and notices',
    blurb: 'Bid tabulations from Bid Express (2020 on, with the bids received, low bidder and every bidder\'s total), summaries of bids posted by the City, and Notices of Commencement for awarded projects. Each tabulation downloads as PDF and Excel.',
    source: 'Bid Express, hilliardohio.gov and City staff uploads', kind: 'bids', defaultRange: '365d', filters: []
  }
};
const RANGES = { '7d': 'Last 7 days', '30d': 'Last 30 days', '60d': 'Last 60 days', '90d': 'Last 90 days', '365d': 'Last 12 months', this_month: 'This month', last_month: 'Last month', next_30d: 'Next 30 days', custom: 'Custom dates' };

/* ------------------------------------------------------------------ helpers */
const json = (o, status, extra) => new Response(JSON.stringify(o), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extra || {}) });
const html = (s, status) => new Response(s, { status: status || 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stripTags = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/&#0?39;|&#8217;/g, "'").replace(/&#8211;/g, '-').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const tidy = x => String(x == null ? '' : x).replace(/\s+/g, ' ').trim();
const etDate = d => { if (!d) return ''; const t = new Date(d); return isNaN(t) ? String(d).slice(0, 10) : t.toLocaleDateString('en-CA', { timeZone: TZ }); };
const todayET = () => etDate(new Date());
const addDays = (ymd, n) => { const t = new Date(ymd + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const isYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
async function sha(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
const token = () => [...crypto.getRandomValues(new Uint8Array(18))].map(x => x.toString(16).padStart(2, '0')).join('');
const normEmail = e => String(e || '').trim().toLowerCase();
const validEmail = e => /^[^\s@<>"',;]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/i.test(e);

function resolveRange(p, maxDays) {
  const today = todayET();
  const r = (p && p.range) || 'custom';
  if (/^\d+d$/.test(r)) return { from: addDays(today, -parseInt(r, 10)), to: today, range: r };
  if (r === 'next_30d') return { from: today, to: addDays(today, 30), range: r };
  if (r === 'this_month') return { from: today.slice(0, 8) + '01', to: today, range: r };
  if (r === 'last_month') {
    const first = today.slice(0, 8) + '01';
    const end = addDays(first, -1);
    return { from: end.slice(0, 8) + '01', to: end, range: r };
  }
  let from = isYmd(p && p.from) ? p.from : addDays(today, -90);
  let to = isYmd(p && p.to) ? p.to : today;
  if (from > to) [from, to] = [to, from];
  const cap = maxDays || 800;   // custom ranges: ~2 years, longer for bid tabs (all from one index)
  if (addDays(from, cap) < to) from = addDays(to, -cap);
  return { from, to, range: 'custom' };
}

function cors(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || (!allowed.length);
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : allowed[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
}
function withCors(resp, h) { const r = new Response(resp.body, resp); for (const k in h) r.headers.set(k, h[k]); return r; }

async function rateLimit(env, request, bucket, perHour) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = 'rl:' + bucket + ':' + (await sha(ip)).slice(0, 16) + ':' + new Date().toISOString().slice(0, 13);
  const n = parseInt((await env.KV.get(key)) || '0', 10);
  if (n >= perHour) return false;
  await env.KV.put(key, String(n + 1), { expirationTtl: 3700 });
  return true;
}
async function turnstileOk(env, request, tokenValue) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!tokenValue) return false;
  const fd = new FormData();
  fd.append('secret', env.TURNSTILE_SECRET); fd.append('response', tokenValue);
  fd.append('remoteip', request.headers.get('CF-Connecting-IP') || '');
  try { const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: fd }); const j = await r.json(); return !!j.success; } catch (e) { return false; }
}

/* ------------------------------------------------------------------ OpenGov snapshot */
function ogHeaders(env) { return { Authorization: 'Token ' + env.OPENGOV_API_KEY, Accept: 'application/vnd.api+json' }; }
function ogGetter(env, counter) {
  const H = ogHeaders(env);
  // OpenGov limits how fast one API key may call it (Ask Clark uses the same key). Calls are
  // spaced OG_GAP_MS apart (slots are reserved up front, so parallel callers queue too). The
  // first 429 stops this run: what was read so far is kept and the next run carries on.
  const gap = Math.max(0, parseInt(env.OG_GAP_MS || '1500', 10));
  return async (p) => {
    if (counter.stopped) { const e = new Error('OpenGov asked to slow down'); e.throttled = true; throw e; }
    if (counter.max && counter.n >= counter.max) { counter.exhausted = true; const e = new Error('request budget used'); e.budget = true; throw e; }
    counter.n++;
    const slot = Math.max(Date.now(), counter.nextAt || 0); counter.nextAt = slot + gap;
    if (slot > Date.now()) await sleep(slot - Date.now());
    const r = await fetch(PLCE_BASE + '/' + p, { headers: H });
    if (r.status === 429) {
      counter.stopped = true; counter.exhausted = true;
      const h = n => r.headers.get(n) || undefined;
      counter.limitInfo = { retryAfter: h('Retry-After'), limit: h('X-RateLimit-Limit') || h('RateLimit-Limit'), remaining: h('X-RateLimit-Remaining') || h('RateLimit-Remaining'), reset: h('X-RateLimit-Reset') || h('RateLimit-Reset'), after: counter.n };
      const e = new Error('OpenGov HTTP 429'); e.throttled = true; throw e;
    }
    let body = null; try { body = r.ok ? await r.json() : null; } catch (e) {}
    return { status: r.status, body };
  };
}
const sleep = ms => new Promise(res => setTimeout(res, ms));
const attrsOf = d => ((Array.isArray(d) ? d[0] : d) || {}).attributes || {};

// "Private" flags vary by OpenGov version; any of these marks a type or field as not public.
// [assumption] /admin shows each type's real attribute names so this list can be pinned down.
function markedPrivate(a) {
  if (!a || typeof a !== 'object') return false;
  if (a.isPrivate === true || a.private === true || a.internal === true || a.isInternal === true || a.hideFromPublic === true || a.hiddenFromPublic === true || a.hideOnPortal === true) return true;
  if (a.isPublic === false || a.public === false || a.publicAccess === false || a.portalVisible === false || a.showOnPortal === false || a.visibleToPublic === false || a.publiclyVisible === false) return true;
  const v = String(a.visibility || a.privacy || a.accessLevel || '').toUpperCase();
  return /PRIVATE|INTERNAL|EMPLOYEE|STAFF/.test(v);
}

async function loadTypeConfig(env) {
  try { const s = await env.KV.get('config:types'); if (s) return Object.assign({}, DEFAULT_TYPES, JSON.parse(s)); } catch (e) {}
  return Object.assign({}, DEFAULT_TYPES);
}

function formExtract(form) {
  const out = {};
  (function walk(o, d) {
    if (!o || typeof o !== 'object' || d > 14) return;
    if (Array.isArray(o)) { o.forEach(x => walk(x, d + 1)); return; }
    if (markedPrivate(o)) return;                       // internal-only field or section
    const label = o.label || o.fieldLabel || o.name || o.title;
    let v = o.value; if (v == null && o.entry && typeof o.entry === 'object') v = o.entry.value;
    if (v == null) v = o.fieldValue;
    if (Array.isArray(v)) v = v.filter(x => typeof x !== 'object').join(', ');
    if (label && v != null && v !== '' && typeof v !== 'object') {
      for (const k in FORM_LABELS) if (out[k] == null && FORM_LABELS[k].test(String(label).trim())) out[k] = String(v).slice(0, 400);
    }
    for (const k in o) if (o[k] && typeof o[k] === 'object') walk(o[k], d + 1);
  })(form, 0);
  return out;
}

function workflowExtract(body) {
  const steps = ((body && body.data) || []).map(s => {
    const a = s.attributes || {};
    return {
      name: tidy(a.name || a.label || a.title || a.stepName || a.description),
      status: String(a.status || a.state || '').toUpperCase(),
      done: a.completedAt || a.completedDate || a.dateCompleted || a.completeDate || a.endDate || null,
      order: a.orderIndex != null ? a.orderIndex : (a.order != null ? a.order : a.sequence)
    };
  });
  const isDone = s => !!s.done || /COMPLETE|DONE|FINISH|APPROVED|ISSUED/.test(s.status);
  const issue = steps.find(s => ISSUE_STEP_RE.test(s.name));
  const current = steps.find(s => /ACTIVE|PROGRESS|CURRENT|OPEN|PENDING/.test(s.status) && !isDone(s));
  return {
    hasIssueStep: !!issue,
    issued: issue ? isDone(issue) : null,
    issuedOn: issue && isDone(issue) ? etDate(issue.done) : '',
    currentStep: current ? current.name : ''
  };
}

async function listRecords(get, params, maxPages) {
  const out = [];
  for (let page = 1; page <= (maxPages || 30); page++) {
    const q = new URLSearchParams(Object.assign({ 'page[size]': '100', 'page[number]': String(page) }, params));
    const r = await get('records?' + q);
    if (r.status !== 200) { const e = new Error('records HTTP ' + r.status); e.status = r.status; throw e; }
    const rows = (r.body && r.body.data) || [];
    out.push(...rows);
    const meta = (r.body && r.body.meta) || {};
    if (!rows.length || rows.length < 100 || (meta.totalPages && page >= meta.totalPages)) break;
  }
  return out;
}

async function getSnapshot(env) {
  try { const s = await env.KV.get('snap:opengov'); if (s) return JSON.parse(s); } catch (e) {}
  return { records: {}, types: {}, listedAt: 0, generated: null };
}

/* The last refresh result, for /admin. Written only when its outcome changes or once an hour,
   to save KV writes. */
async function saveLast(env, result) {
  const at = new Date().toISOString();
  let prev = null; try { prev = JSON.parse((await env.KV.get('snap:last')) || 'null'); } catch (e) {}
  const state = r => r ? [r.ok, r.error || '', r.slowed_down ? 1 : 0, r.listing || ''].join('|') : '';
  const stale = !prev || Date.now() - Date.parse(prev.at || 0) > 3600e3;
  if (stale || state(prev) !== state(result) || result.relisted) await env.KV.put('snap:last', JSON.stringify(Object.assign({ at }, result)));
}

/* One stretch of the listing: record types, then each (type, status) list page by page, then
   the Forms/workflow probes. Throws on a 429 or when the budget is used; L keeps its place. */
async function advanceListing(env, get, L, cfg, counter) {
  const ok = () => { L.moved = true; };
  if (L.step === 'types') {
    for (;;) {
      const r = await get('record-types?page[size]=100&page[number]=' + L.page);
      if (r.status !== 200) throw new Error('record-types HTTP ' + r.status);
      ok();
      const rows = (r.body && r.body.data) || [];
      rows.forEach(t => { const a = t.attributes || {}; L.types[t.id] = { id: Number(t.id), name: tidy(a.name || a.description || a.title || ('Type ' + t.id)), enabled: a.isEnabled !== false, private: markedPrivate(a), attrKeys: Object.keys(a).slice(0, 40) }; });
      const meta = (r.body && r.body.meta) || {};
      if (!rows.length || rows.length < 100 || (meta.totalPages && L.page >= meta.totalPages) || L.page >= 10) break;
      L.page++;
    }
    const types = L.types;
    const zc = cfg.zoning_cert && cfg.zoning_cert.length ? cfg.zoning_cert : Object.values(types).filter(t => ZONING_CERT_RE.test(t.name) && t.enabled).map(t => t.id);
    const groups = { building: cfg.building, planning: cfg.planning, zoning_cert: zc, bza: cfg.bza };
    const wanted = [...new Set([].concat(...Object.values(groups)))].filter(id => types[id] && !types[id].private);
    Object.values(groups).forEach(g => g.forEach(id => { if (types[id] && types[id].private) L.notes.push('Type ' + id + ' (' + types[id].name + ') is marked private in OpenGov and is left out.'); }));
    // ACTIVE for every wanted type; for building/zoning-cert also COMPLETE updated in the
    // last ~13 months (for the issued-permits report), at most 4 pages each
    L.since = addDays(todayET(), -400);
    L.queue = [];
    for (const id of wanted) {
      L.queue.push({ tid: id, status: 'ACTIVE', page: 1, max: 30 });
      if (groups.building.includes(id) || groups.zoning_cert.includes(id)) L.queue.push({ tid: id, status: 'COMPLETE', page: 1, max: 4 });
    }
    L.groups = groups; L.step = 'records';
  }
  if (L.step === 'records') {
    while (L.queue.length) {
      const it = L.queue[0];
      const params = { 'filter[recordTypeID]': String(it.tid), 'filter[status]': it.status, 'page[size]': '100', 'page[number]': String(it.page) };
      if (it.status === 'COMPLETE') params['filter[updatedAt][gte]'] = L.since + 'T00:00:00Z';
      const r = await get('records?' + new URLSearchParams(params));
      if (r.status !== 200) {
        if (it.status === 'ACTIVE') throw new Error('records HTTP ' + r.status);
        L.notes.push('Completed records could not be filtered by date (records HTTP ' + r.status + '); the issued-permits report covers permits that are still active.');
        L.queue.shift(); ok(); continue;
      }
      ok();
      const rows = (r.body && r.body.data) || [];
      rows.forEach(x => {
        const a = x.attributes || {};
        if (a.isEnabled === false) return;
        if (it.status === 'COMPLETE' && String(a.updatedAt || '') < L.since) return;
        L.listed[x.id] = { tid: it.tid, number: a.number || '', typeName: a.typeDescription || '', status: a.status || '', submitted: a.submittedAt || a.createdAt || '', updated: String(a.updatedAt || ''), desc: a.description || '' };
      });
      const meta = (r.body && r.body.meta) || {};
      if (!rows.length || rows.length < 100 || (meta.totalPages && it.page >= meta.totalPages) || it.page >= it.max) L.queue.shift();
      else it.page++;
    }
    L.step = 'probe';
  }
  if (L.step === 'probe') {
    // Probe the Forms API and the workflow-steps path once per listing (snap fields are set by the caller's snapshot)
    const any = Object.keys(L.listed)[0];
    if (any) {
      if (L.formsApi === undefined) { const f = await get('records/' + any + '/form'); L.formsApi = f.status === 200; ok(); }
      for (const p of (L.wfTried === undefined ? ['workflow-steps', 'workflowSteps', 'steps'] : ['workflow-steps', 'workflowSteps', 'steps'].slice(L.wfTried))) {
        const w = await get('records/' + any + '/' + p); L.wfTried = (L.wfTried || 0) + 1; ok();
        if (w.status === 200) { L.wfPath = p; break; }
      }
    }
    L.step = 'done';
  }
}

/* One refresh step: re-list (every 6 h or when forced), then enrich a batch of records
   whose updatedAt changed since they were last read. Runs from cron and /admin. */
async function refreshOpenGov(env, opts) {
  opts = opts || {};
  const t0 = Date.now(); const counter = { n: 0, max: Math.max(10, parseInt(env.SUBREQ_BUDGET || '45', 10)) };
  const get = ogGetter(env, counter);
  const snap = await getSnapshot(env);
  const notes = [];
  if (!env.OPENGOV_API_KEY) return { ok: false, error: 'OPENGOV_API_KEY is not set' };
  try {
    const cfg = await loadTypeConfig(env);
    let listingDone = false; const n0 = counter.n;
    // Listing runs in small steps that survive a 429 or the call budget: progress is kept in
    // snap.listing and the next run picks it up. Started every 6 h (or when forced).
    if (!snap.listing && (opts.relist || !snap.listedAt || Date.now() - snap.listedAt > 6 * 3600e3)) {
      snap.listing = { startedAt: Date.now(), step: 'types', page: 1, types: {}, queue: [], listed: {}, notes: [] };
    }
    const L = snap.listing;
    if (L) {
      try { await advanceListing(env, get, L, cfg, counter); }
      catch (e) { if (!e.throttled && !e.budget) throw e; }
      if (L.step === 'done') {
        snap.formsApi = !!L.formsApi; snap.wfPath = L.wfPath || null;
        const next = {};
        for (const id in L.listed) {
          const a = L.listed[id]; const prev = snap.records[id] || {};
          next[id] = Object.assign({}, prev, {
            id: Number(id), number: a.number || prev.number || '', typeId: a.tid,
            typeName: a.typeName || (L.types[a.tid] || {}).name || prev.typeName || '', status: a.status || '',
            submitted: etDate(a.submitted), updated: a.updated, recDesc: tidy(a.desc || prev.recDesc || '')
          });
        }
        if (snap.formsApi !== true && snap.formsApiWas === true) Object.values(next).forEach(r => r.enrichedAt = null);
        if (snap.formsApi && !snap.formsApiWas) Object.values(next).forEach(r => r.enrichedAt = null);  // pick up form fields
        snap.formsApiWas = snap.formsApi;
        snap.records = next; snap.types = L.types; snap.groups = L.groups; snap.listedAt = Date.now();
        notes.push(...L.notes); delete snap.listing; listingDone = true;
      }
    }
    // 4) enrich a batch
    const batch = Math.max(1, Math.min(200, parseInt(opts.batch || env.ENRICH_BATCH || '40', 10)));
    const perRecord = 2 + (snap.wfPath ? 1 : 0) + (snap.formsApi ? 1 : 0);
    const todo = Object.values(snap.records).filter(r => r.enrichedAt !== r.updated).sort((x, y) => (y.submitted || '').localeCompare(x.submitted || '')).slice(0, batch);
    async function one(rec) {
      if (counter.stopped || counter.n + perRecord > counter.max) return;      // leave it for the next run
      const row = snap.records[rec.id];
      try {
        const l = await get('records/' + rec.id + '/primary-location');
        const la = attrsOf((l.body || {}).data);
        row.streetNo = tidy(la.streetNo || la.streetNumber); row.streetName = tidy(la.streetName);
        row.unit = tidy(la.unit || la.unitNumber || '');
        row.addr = [row.streetNo, row.streetName].filter(Boolean).join(' ') + (row.unit ? ' ' + row.unit : '');
        row.parcel = tidy(la.mbl || la.MBL || la.parcelNumber || la.parcel || la.parcelID || '');
      } catch (e) {}
      try {
        const ap = await get('records/' + rec.id + '/applicant');
        const aa = attrsOf((ap.body || {}).data);
        row.applicant = tidy([aa.firstName, aa.lastName].filter(Boolean).join(' ')) || tidy(aa.companyName || aa.businessName || '');
        if (aa.companyName || aa.businessName) row.applicantCompany = tidy(aa.companyName || aa.businessName);
      } catch (e) {}
      if (snap.wfPath) { try { const w = await get('records/' + rec.id + '/' + snap.wfPath); if (w.body) Object.assign(row, workflowExtract(w.body)); } catch (e) {} }
      if (snap.formsApi) { try { const f = await get('records/' + rec.id + '/form'); if (f.body) Object.assign(row, formExtract(f.body)); } catch (e) {} }
      if (!counter.exhausted) row.enrichedAt = row.updated;
    }
    const work = todo.slice();
    await Promise.all(Array.from({ length: 3 }, async () => { while (work.length) await one(work.shift()); }));
    const enrichedNow = todo.filter(r => snap.records[r.id].enrichedAt === snap.records[r.id].updated).length;
    const remaining = Object.values(snap.records).filter(r => r.enrichedAt !== r.updated).length;
    const listingMoved = !!(snap.listing && snap.listing.moved);
    if (snap.listing) delete snap.listing.moved;
    const changed = listingDone || listingMoved || enrichedNow > 0;
    snap.pending = remaining; if (listingDone) snap.notes = notes;
    // KV writes are limited (1,000 a day on the Free plan, shared with Ask Clark): one write
    // a run at most, and only when something changed.
    if (listingDone || enrichedNow > 0) snap.generated = new Date().toISOString();
    if (changed) await env.KV.put('snap:opengov', JSON.stringify(snap));
    const result = {
      ok: true, ms: Date.now() - t0, subrequests: counter.n, slowed_down: !!counter.stopped, limit_info: counter.limitInfo,
      records: Object.keys(snap.records).length, listing: snap.listing ? (snap.listing.step + ' (' + Object.keys(snap.listing.listed).length + ' listed, ' + snap.listing.queue.length + ' lists to go)') : 'done',
      relisted: listingDone, enriched_now: enrichedNow, still_to_read: remaining, forms_api: !!snap.formsApi, workflow_path: snap.wfPath || null, notes
    };
    await saveLast(env, result);
    return result;
  } catch (e) {
    const result = { ok: false, ms: Date.now() - t0, subrequests: counter.n, error: e.message || String(e), note: 'The previous snapshot stays in use.' };
    try { await saveLast(env, result); } catch (x) {}
    return result;
  }
}

const CATS = ['New Build - Commercial', 'New Build - Residential', 'New Build - MultiFam -Com (4+ unit count)', 'New Build - MultiFam -Res (1-3 unit count)', 'Alt/Add - Commercial', 'ALT/ADD - Residential', 'DEMO - Commercial', 'DEMO - Residential'];
function categoryOf(r) {
  const com = /commercial/i.test(r.typeName), res = /residential/i.test(r.typeName);
  if (!com && !res) return 'Not categorized';
  const what = (r.projectType || '') + ' ' + (r.desc || r.recDesc || '');
  const units = parseInt(r.units, 10) || 0;
  if (/demo/i.test(what)) return com ? CATS[6] : CATS[7];
  if (/\bnew\b/i.test(what)) {
    if (units >= 4 || (com && /multi|apartment/i.test(what))) return CATS[2];
    if (res && (units >= 2 || /2 and 3|two|three|duplex|multi/i.test(what))) return CATS[3];
    return com ? CATS[0] : CATS[1];
  }
  if (/alter|addition|remodel|repair|replace|finish|deck|porch|interior|tenant/i.test(what)) return com ? CATS[4] : CATS[5];
  return 'Not categorized';
}
const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return isFinite(n) ? n : null; };

async function reportOpenGov(env, ds, p) {
  const def = DATASETS[ds];
  const snap = await getSnapshot(env);
  const { from, to } = resolveRange(p);
  const groups = snap.groups || {};
  const allowedTypes = new Set([].concat(...def.typeGroups.map(g => groups[g] || DEFAULT_TYPES[g] || [])).filter(id => !(snap.types[id] || {}).private));
  let pick = String(p.types || '').split(',').map(x => parseInt(x, 10)).filter(x => allowedTypes.has(x));
  if (!pick.length) pick = [...allowedTypes];
  const pickSet = new Set(pick);
  const notes = [].concat(snap.notes || []);
  if (!snap.generated) notes.push('The OpenGov snapshot has not been built yet. Run "Refresh now" on the admin page.');
  if (snap.pending) notes.push(snap.pending + ' records are still being read from OpenGov; their address and form details fill in over the next refresh runs.');
  if (!snap.formsApi) notes.push('Valuation, area, units, contractor and work description come from application form fields, which OpenGov\'s API does not provide for Hilliard yet. Those columns are blank until it does.');
  if (!snap.wfPath && ds === 'pending_permits') notes.push('OpenGov\'s API did not return workflow steps, so "issued" cannot be told apart from "applied". This list may include permits that have already been issued.');
  const recs = Object.values(snap.records || {}).filter(r => pickSet.has(r.typeId));
  const link = r => PORTAL_RECORD + r.id;
  let columns, rows, summary = null;
  if (ds === 'pending_permits' || ds === 'pending_zoning') {
    const list = recs.filter(r => r.status === 'ACTIVE' && r.submitted >= from && r.submitted <= to && (ds === 'pending_zoning' || r.issued !== true))
      .sort((a, b) => (b.submitted || '').localeCompare(a.submitted || ''));
    columns = [
      { key: 'number', label: ds === 'pending_zoning' ? 'Case number' : 'Application number', link: 'url' },
      { key: 'submitted', label: ds === 'pending_zoning' ? 'Filed' : 'Received', type: 'date' },
      { key: 'type', label: 'Type' }, { key: 'address', label: 'Address' }, { key: 'parcel', label: 'Parcel' },
      { key: 'description', label: 'Description' },
      ...(ds === 'pending_permits' ? [{ key: 'valuation', label: 'Valuation', type: 'money' }] : []),
      { key: 'applicant', label: 'Applicant' }, { key: 'contractor', label: 'Contractor' },
      { key: 'status', label: 'Status' }
    ];
    rows = list.map(r => ({
      number: r.number, url: link(r), submitted: r.submitted, type: r.typeName, address: r.addr || '', parcel: r.parcel || '',
      description: r.desc || r.projectType || r.recDesc || '', valuation: num(r.valuation), applicant: r.applicant || '', contractor: r.contractor || r.applicantCompany || '',
      status: r.currentStep ? 'In review: ' + r.currentStep : (r.status === 'ACTIVE' ? 'Pending' : r.status)
    }));
  } else {
    // Until OpenGov's API shows the issue step, list by date submitted: the same basis the
    // City's own monthly Dodge/Census report uses (Dan, 2026-12-07).
    const bySubmitted = !snap.wfPath;
    const dateOf = r => bySubmitted ? r.submitted : r.issuedOn;
    if (bySubmitted) notes.push('OpenGov\'s API does not show when a permit was issued yet, so this report lists building permits by the date the application was submitted, the same basis as the City\'s monthly Dodge and Census report. It will switch to the issued date once OpenGov provides it.');
    const list = recs.filter(r => dateOf(r) && dateOf(r) >= from && dateOf(r) <= to).sort((a, b) => (dateOf(b) || '').localeCompare(dateOf(a) || ''));
    columns = [
      { key: 'number', label: 'Record #', link: 'url' }, { key: 'issued', label: bySubmitted ? 'Date submitted' : 'Issued date', type: 'date' }, { key: 'type', label: 'Permit type' },
      { key: 'address', label: 'Address' }, { key: 'parcel', label: 'Parcel' }, { key: 'description', label: 'Description of work' },
      { key: 'cost', label: 'Project cost', type: 'money' }, { key: 'area', label: 'Area (sq ft)', type: 'number' }, { key: 'units', label: 'Residential units', type: 'number' },
      { key: 'owner', label: 'Owner or applicant' }, { key: 'contractor', label: 'Contractor' }, { key: 'category', label: 'Report category' }
    ];
    rows = list.map(r => ({
      number: r.number, url: link(r), issued: dateOf(r), type: r.typeName, address: r.addr || [r.streetNo, r.streetName].filter(Boolean).join(' '), parcel: r.parcel || '',
      description: r.projectType || r.desc || r.recDesc || '', cost: num(r.valuation), area: num(r.area), units: num(r.units),
      owner: r.owner || r.applicantCompany || r.applicant || '', contractor: r.contractor || '', category: categoryOf(r)
    }));
    const by = {}; CATS.forEach(c => by[c] = { category: c, area: 0, cost: 0, count: 0 });
    rows.forEach(r => { const b = by[r.category] || (by[r.category] = { category: r.category, area: 0, cost: 0, count: 0 }); b.area += r.area || 0; b.cost += r.cost || 0; b.count++; });
    const sumRows = Object.values(by);
    sumRows.push({ category: 'Total', area: sumRows.reduce((s, x) => s + x.area, 0), cost: sumRows.reduce((s, x) => s + x.cost, 0), count: rows.length });
    summary = { columns: [{ key: 'category', label: 'Permit type' }, { key: 'area', label: 'Area', type: 'number' }, { key: 'cost', label: 'Construction cost', type: 'money' }, { key: 'count', label: 'Count', type: 'number' }], rows: sumRows };
    if (rows.some(r => r.category === 'Not categorized')) notes.push('Some permits could not be put in a Dodge/Census category from their form answers. They are listed as "Not categorized" for staff to review.');
  }
  return { columns, rows, summary, notes, asOf: snap.generated, typeOptions: [...allowedTypes].map(id => ({ id, name: typeName(snap, id) })) };
}

/* ------------------------------------------------------------------ CivicWeb */
const CW_JSON = Object.assign({ Accept: 'application/json' }, UA);
async function cwJson(path, ttl) {
  const r = await fetch(CIVICWEB + path, { headers: CW_JSON, cf: { cacheTtlByStatus: { '200-299': ttl || 1800, '300-599': 0 } } });
  if (!r.ok) throw new Error('CivicWeb HTTP ' + r.status);
  const j = await r.json();
  return Array.isArray(j) ? j : (j.d || j);
}
async function cwFolder(id, ttl) {
  const r = await fetch(CIVICWEB + '/filepro/documents/' + id, { headers: UA, cf: { cacheTtlByStatus: { '200-299': ttl || 21600, '300-599': 0 } } });
  if (!r.ok) throw new Error('CivicWeb folder HTTP ' + r.status);
  const t = await r.text();
  if (t.length < 2000) throw new Error('CivicWeb returned an empty page (it may be blocking automated requests)');
  const out = [];
  for (const m of t.matchAll(/<div[^>]*class="document-list-view-documents"[^>]*>/g)) {
    const tag = m[0]; const g = k => { const x = tag.match(new RegExp('data-' + k + '="([^"]*)"')); return x ? x[1] : ''; };
    if (g('parentid') === String(id)) out.push({ id: g('id'), type: g('type'), title: stripTags(g('title')) });
  }
  return out;
}

async function reportMeetings(env, p) {
  const { from, to } = resolveRange(p);
  const list = await cwJson('/Services/MeetingsService.svc/meetings?from=' + from + '&to=' + to, 1800);
  const bodies = String(p.bodies || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  let ms = list.map(m => ({ id: m.Id, name: tidy(m.Name), date: String(m.MeetingDate || '').slice(0, 10), time: m.MeetingTime || '', location: tidy(m.MeetingLocation), published: String(m.Published) === 'true' }))
    .filter(m => m.date >= from && m.date <= to)
    .map(m => Object.assign(m, { body: m.name.replace(/^Public Notice\s*-\s*/i, '').replace(/\s*-\s*[A-Za-z]{3}[a-z]*\s+\d{1,2}\s+\d{4}.*$/, '').trim() }));
  const allBodies = [...new Set(ms.map(m => m.body))].sort();
  if (bodies.length) ms = ms.filter(m => bodies.some(b => m.body.toLowerCase().includes(b)));
  ms.sort((a, b) => b.date.localeCompare(a.date));
  const notes = [];
  if (ms.length > 40) { notes.push('Showing the 40 most recent of ' + ms.length + ' meetings. Narrow the dates or boards to see the rest.'); ms = ms.slice(0, 40); }
  const work = ms.slice();
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (work.length) {
      const m = work.shift();
      try {
        const docs = await cwJson('/Services/MeetingsService.svc/meetings/' + m.id + '/meetingDocuments', 3600);
        for (const d of (docs || [])) {
          const u = CIVICWEB + '/document/' + d.Id + '/';
          if (d.DocumentType === 1 && !m.agenda) m.agenda = u;
          else if (d.DocumentType === 4 && !m.packet) m.packet = u;
          else if (d.DocumentType === 53 && !m.minutes) m.minutes = u;
        }
      } catch (e) {}
    }
  }));
  const columns = [
    { key: 'date', label: 'Date', type: 'date' }, { key: 'time', label: 'Time' }, { key: 'body', label: 'Board or body' }, { key: 'location', label: 'Location' },
    { key: 'agenda', label: 'Agenda', link: 'agenda', text: 'Agenda' }, { key: 'packet', label: 'Packet', link: 'packet', text: 'Packet' },
    { key: 'minutes', label: 'Minutes', link: 'minutes', text: 'Minutes' }, { key: 'page', label: 'Meeting page', link: 'page', text: 'Open' }
  ];
  const rows = ms.map(m => ({ date: m.date, time: m.time, body: m.body, location: m.location, agenda: m.agenda || '', packet: m.packet || '', minutes: m.minutes || '', page: CIVICWEB + '/Portal/MeetingInformation.aspx?Id=' + m.id + '&Org=Cal' }));
  return { columns, rows, notes, asOf: new Date().toISOString(), bodyOptions: allBodies };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const LEGIS_ROOTS = { Ordinance: 3770, Resolution: 3775 };
async function reportLegislation(env, p) {
  const { from, to } = resolveRange(p);
  const want = String(p.legis || 'Ordinance,Resolution').split(',').filter(k => LEGIS_ROOTS[k]);
  const fromYm = from.slice(0, 7), toYm = to.slice(0, 7);
  const notes = []; const rows = [];
  let budget = 40;                                      // folder fetches per report (Free plan: 50 requests per run)
  for (const kind of want) {
    let years;
    try { years = await cwFolder(LEGIS_ROOTS[kind], 21600); budget--; } catch (e) { notes.push(kind + ' library could not be read: ' + e.message); continue; }
    for (const y of years.filter(y => /^\d{4}$/.test(y.title) && y.title >= from.slice(0, 4) && y.title <= to.slice(0, 4)).sort((a, b) => b.title.localeCompare(a.title))) {
      let months; try { months = await cwFolder(y.id); budget--; } catch (e) { notes.push(kind + ' ' + y.title + ': ' + e.message); continue; }
      for (const m of months) {
        const mi = MONTHS.indexOf(m.title); if (mi < 0) continue;
        const ym = y.title + '-' + String(mi + 1).padStart(2, '0');
        if (ym < fromYm || ym > toYm) continue;
        let subjects; try { subjects = await cwFolder(m.id); budget--; } catch (e) { continue; }
        for (const s of subjects) {
          if (budget <= 0) { if (!notes.includes('cap')) notes.push('cap'); break; }
          let docs = [];
          if (s.type === 'folder') { try { docs = (await cwFolder(s.id, 86400)).filter(d => d.type !== 'folder'); budget--; } catch (e) {} }
          else docs = [s];
          const d = docs.find(x => /pdf/i.test(x.title)) || docs[0];
          const title = d ? d.title.replace(/\s*-\s*Pdf$/i, '') : s.title;
          const numM = title.match(/No\.?\s*([0-9]{2}-(?:R-)?[0-9]+[A-Z]?)/i);
          rows.push({
            type: kind, number: numM ? numM[1] : '', title: s.type === 'folder' ? s.title : title, month: MONTHS[mi] + ' ' + y.title, ym,
            pdf: d ? CIVICWEB + '/document/' + d.id + '/' : '', folder: CIVICWEB + '/filepro/documents/' + s.id,
            municode: kind === 'Ordinance' ? MUNICODE_ORDINANCES : ''
          });
        }
      }
    }
  }
  const capIdx = notes.indexOf('cap');
  if (capIdx >= 0) notes[capIdx] = 'This range has more legislation than one report reads at once. Narrow the dates to see everything.';
  rows.sort((a, b) => b.ym.localeCompare(a.ym) || b.number.localeCompare(a.number, 'en', { numeric: true }));
  notes.push('The month is the CivicWeb library folder the document is filed under, normally the month it was adopted. Ordinances that change the City code also appear on Municode once codified; Municode is linked, not copied.');
  const columns = [
    { key: 'type', label: 'Type' }, { key: 'number', label: 'Number', link: 'pdf' }, { key: 'title', label: 'Subject' }, { key: 'month', label: 'Month adopted' },
    { key: 'pdf', label: 'PDF', link: 'pdf', text: 'PDF' }, { key: 'municode', label: 'Codified ordinances', link: 'municode', text: 'Municode' }
  ];
  return { columns, rows: rows.map(r => { delete r.ym; return r; }), notes, asOf: new Date().toISOString(), attachUrls: rows.filter(r => r.pdf).map(r => ({ url: r.pdf, name: (r.type + ' ' + (r.number || r.title)).replace(/[^\w .-]+/g, '').slice(0, 80) + '.pdf' })) };
}

/* ------------------------------------------------------------------ Bids */
const BID_TERMS = ['bid tabulation', 'bid tab', 'bid summary', 'summary of bids', 'bid results', 'notice of commencement'];
function bidKind(t) { return /commencement|\bNOC\b/i.test(t) ? 'Notice of Commencement' : (/summar/i.test(t) ? 'Summary of bids' : (/tab/i.test(t) ? 'Bid tabulation' : 'Bid document')); }
async function reportBids(env, p) {
  const { from, to } = resolveRange(p, 4000);
  const seen = {}; const notes = [];
  await Promise.all(BID_TERMS.map(async term => {
    for (let page = 1; page <= 5; page++) {
      const q = new URLSearchParams({ search: term, per_page: '100', page: String(page), after: from + 'T00:00:00', before: to + 'T23:59:59', _fields: 'id,date,title,source_url,mime_type' });
      try {
        const r = await fetch(CITY_SITE + '/wp-json/wp/v2/media?' + q, { headers: Object.assign({ Accept: 'application/json' }, UA), cf: { cacheTtlByStatus: { '200-299': 3600, '300-599': 0 } } });
        if (!r.ok) break;
        const arr = await r.json(); if (!Array.isArray(arr) || !arr.length) break;
        arr.forEach(m => { seen[m.id] = { id: m.id, posted: String(m.date || '').slice(0, 10), title: stripTags(m.title && m.title.rendered), url: m.source_url, mime: m.mime_type || '' }; });
        if (arr.length < 100) break;
      } catch (e) { notes.push('hilliardohio.gov could not be searched for "' + term + '".'); break; }
    }
  }));
  let uploads = [];
  try { uploads = JSON.parse((await env.KV.get('bids:uploads')) || '[]'); } catch (e) {}
  const base = (env.WORKER_URL || '').replace(/\/$/, '');
  const rows = Object.values(seen).map(d => ({ docId: 'wp:' + d.id, posted: d.posted, title: d.title, kind: bidKind(d.title), format: /sheet|excel/i.test(d.mime) ? 'Excel' : (/pdf/i.test(d.mime) ? 'PDF' : (d.mime.split('/')[1] || '')), source: 'hilliardohio.gov', url: d.url }))
    .concat(uploads.filter(u => (u.opened || u.uploaded) >= from && (u.opened || u.uploaded) <= to).map(u => ({ docId: 'up:' + u.id, posted: u.opened || u.uploaded, title: u.title + (u.solicitation ? ' (' + u.solicitation + ')' : ''), kind: u.kind || 'Summary of bids', format: /sheet|excel|csv/i.test(u.mime) ? 'Excel/CSV' : 'PDF', source: 'City staff', url: base + '/files/' + u.id })))
    .concat(BIDTABS.filter(t => t.opened && t.opened >= from && t.opened <= to).map(t => ({
      docId: 'be:' + t.id, posted: t.opened, title: t.title, url: t.pdf ? base + '/bidtabs/' + t.id + '.pdf' : 'https://www.bidexpress.com/solicitations/' + t.id,
      kind: t.pdf ? (t.tab === 'yes' ? 'Bid tabulation' : 'Bid tabulation (responders only)') : 'Solicitation (no bid tab published)',
      format: t.pdf ? (t.xlsx ? 'PDF and Excel' : 'PDF') : 'Bid Express page', source: 'Bid Express',
      bids: t.bids == null ? null : t.bids, low: t.low || '', lowBid: t.lowBid == null ? null : t.lowBid, bidders: t.all || '',
      excel: t.xlsx ? 'Excel' : '', excelUrl: t.xlsx ? base + '/bidtabs/' + t.id + '.xlsx' : '', pdf: !!t.pdf
    })))
    .sort((a, b) => b.posted.localeCompare(a.posted));
  if (p.docs) {
    const pick = new Set(String(p.docs).split(',').map(x => x.trim()).filter(Boolean));
    const before = rows.length; const kept = rows.filter(r => pick.has(r.docId));
    rows.length = 0; rows.push(...kept);
    notes.push('Showing the ' + rows.length + ' selected document' + (rows.length === 1 ? '' : 's') + ' of ' + before + ' in this period.');
  }
  notes.push('Current solicitations and full bid documents are on Bid Express (free account required): https://www.bidexpress.com/businesses/41276/home');
  const columns = [{ key: 'posted', label: 'Posted or bids opened', type: 'date' }, { key: 'title', label: 'Document', link: 'url' }, { key: 'kind', label: 'Kind' },
    { key: 'bids', label: 'Bids received', type: 'number' }, { key: 'low', label: 'Low bidder' }, { key: 'lowBid', label: 'Low bid (base)', type: 'money' },
    { key: 'bidders', label: 'All bidders (base total)' }, { key: 'excel', label: 'Excel', link: 'excelUrl', text: 'Excel' }, { key: 'format', label: 'Format' }, { key: 'source', label: 'Source' }];
  const fname = r => r.title.replace(/[^\w .()-]+/g, '').slice(0, 90);
  const attachUrls = [];
  rows.forEach(r => {
    if (r.source === 'Bid Express') { if (r.pdf) attachUrls.push({ url: r.url, name: fname(r) + '.pdf' }); if (r.excelUrl) attachUrls.push({ url: r.excelUrl, name: fname(r) + '.xlsx' }); }
    else attachUrls.push({ url: r.url, name: fname(r) + (r.format === 'PDF' ? '.pdf' : (/excel/i.test(r.format) ? '.xlsx' : '')) });
  });
  // Files behind each row, for "download selected" (fetched by the browser; all CORS-enabled)
  rows.forEach(r => {
    const n = fname(r);
    if (r.source === 'Bid Express') r.docFiles = (r.pdf ? [{ name: n + '.pdf', url: r.url }] : []).concat(r.excelUrl ? [{ name: n + '.xlsx', url: r.excelUrl }] : []);
    else if (r.source === 'City staff') r.docFiles = [{ name: n + (r.format === 'PDF' ? '.pdf' : '.xlsx'), url: r.url }];
    else r.docFiles = [{ name: n + (r.format === 'PDF' ? '.pdf' : (/excel/i.test(r.format) ? '.xlsx' : '')), url: base + '/api/doc?u=' + encodeURIComponent(r.url) }];
    delete r.pdf;
  });
  return { columns, rows, notes, asOf: new Date().toISOString(), attachUrls };
}

async function runReport(env, ds, p) {
  const def = DATASETS[ds]; if (!def) throw new Error('Unknown report');
  let out;
  if (def.kind === 'opengov') out = await reportOpenGov(env, ds, p);
  else if (ds === 'meetings') out = await reportMeetings(env, p);
  else if (ds === 'legislation') out = await reportLegislation(env, p);
  else out = await reportBids(env, p);
  const rr = resolveRange(p, ds === 'bids' ? 4000 : 800);
  if (out.rows.length > 5000) { out.notes.push('Showing the first 5,000 rows.'); out.rows = out.rows.slice(0, 5000); }
  return Object.assign({ dataset: ds, title: def.title, source: def.source, from: rr.from, to: rr.to, range: rr.range, rangeLabel: RANGES[rr.range] || '' }, out);
}

/* ------------------------------------------------------------------ CSV / XLSX */
function cellText(c, r) { const v = r[c.key]; if (v == null) return ''; if (c.link && c.text) return r[c.link] || ''; return v; }
function toCsv(rep) {
  const q = v => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const cols = rep.columns.slice(); const extra = rep.columns.filter(c => c.link && !c.text);
  const head = cols.map(c => c.label).concat(extra.map(c => c.label + ' link'));
  const lines = [head.map(q).join(',')];
  rep.rows.forEach(r => lines.push(cols.map(c => q(cellText(c, r))).concat(extra.map(c => q(r[c.link] || ''))).join(',')));
  return '﻿' + lines.join('\r\n') + '\r\n';
}
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipStore(files) {                                  // files: [{name, data: Uint8Array}]
  const enc = new TextEncoder(); const parts = []; const central = []; let off = 0;
  const u16 = n => [n & 255, (n >>> 8) & 255], u32 = n => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), sz = f.data.length;
    const local = new Uint8Array([0x50, 0x4b, 3, 4, ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(sz), ...u32(sz), ...u16(name.length), ...u16(0)]);
    parts.push(local, name, f.data);
    central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(sz), ...u32(sz), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off)]), name);
    off += local.length + name.length + sz;
  }
  const cdSize = central.reduce((s, x) => s + x.length, 0);
  const end = new Uint8Array([0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(off), ...u16(0)]);
  const all = parts.concat(central, [end]); const total = all.reduce((s, x) => s + x.length, 0);
  const out = new Uint8Array(total); let p = 0; for (const x of all) { out.set(x, p); p += x.length; }
  return out;
}
function xmlEsc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''); }
function colName(i) { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function sheetXml(blocks) {                                // blocks: [{title?, columns, rows}]
  let rowsXml = ''; let rn = 0; const widths = [];
  const cell = (ci, v, style) => {
    const ref = colName(ci) + rn;
    if (typeof v === 'number' && isFinite(v)) return '<c r="' + ref + '"' + (style ? ' s="' + style + '"' : '') + '><v>' + v + '</v></c>';
    if (v == null || v === '') return '';
    return '<c r="' + ref + '" t="inlineStr"' + (style ? ' s="' + style + '"' : '') + '><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>';
  };
  for (const b of blocks) {
    if (b.title) { rn++; rowsXml += '<row r="' + rn + '">' + cell(0, b.title, 2) + '</row>'; }
    rn++; rowsXml += '<row r="' + rn + '">' + b.columns.map((c, i) => cell(i, c.label, 1)).join('') + '</row>';
    for (const r of b.rows) {
      rn++;
      rowsXml += '<row r="' + rn + '">' + b.columns.map((c, i) => { const v = cellText(c, r); widths[i] = Math.max(widths[i] || 8, Math.min(60, String(v == null ? '' : v).length + 2)); return cell(i, v, c.type === 'money' ? 3 : 0); }).join('') + '</row>';
    }
    rn++;
  }
  const cols = widths.length ? '<cols>' + widths.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols>' : '';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"/></sheetViews>' + cols + '<sheetData>' + rowsXml + '</sheetData></worksheet>';
}
function toXlsx(rep) {
  const enc = new TextEncoder();
  const sheets = [];
  // The record-by-record list comes first; the category summary (Dodge/Census use) follows.
  sheets.push({ name: 'Report', blocks: [{ title: rep.title + ', ' + rep.from + ' to ' + rep.to + ' (source: ' + rep.source + ')', columns: rep.columns, rows: rep.rows }] });
  if (rep.summary) sheets.push({ name: 'Summary by category', blocks: [{ title: rep.title + ' by category, ' + rep.from + ' to ' + rep.to, columns: rep.summary.columns, rows: rep.summary.rows }] });
  if (rep.notes && rep.notes.length) sheets.push({ name: 'Notes', blocks: [{ columns: [{ key: 'n', label: 'Notes' }], rows: rep.notes.map(n => ({ n })).concat([{ n: 'Data as of ' + (rep.asOf || '') }]) }] });
  const files = [
    { name: '[Content_Types].xml', s: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>' },
    { name: '_rels/.rels', s: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', s: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + sheets.map((s, i) => '<sheet name="' + s.name + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', s: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
    { name: 'xl/styles.xml', s: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="13"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' }
  ].concat(sheets.map((s, i) => ({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', s: sheetXml(s.blocks) })));
  return zipStore(files.map(f => ({ name: f.name, data: enc.encode(f.s) })));
}
function b64(bytes) { let s = ''; const CH = 0x8000; for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH)); return btoa(s); }
function fileBase(rep) { return (rep.title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') + '_' + rep.from + '_to_' + rep.to); }

/* ------------------------------------------------------------------ email */
async function sendMail(env, to, subject, htmlBody, attachments) {
  if (!env.BREVO_API_KEY || !env.MAIL_FROM) throw new Error('Email is not set up yet (BREVO_API_KEY and MAIL_FROM).');
  const body = { sender: { email: env.MAIL_FROM, name: env.MAIL_FROM_NAME || 'Hilliard Public Records Portal' }, to: [{ email: to }], subject, htmlContent: htmlBody };
  if (attachments && attachments.length) body.attachment = attachments;
  const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('Email service HTTP ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return true;
}
function mailShell(env, inner, unsubUrl) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1f2937;max-width:640px">' +
    '<p style="font-size:16px;font-weight:bold;color:#0b3d5c;margin:0 0 12px">City of Hilliard Public Records Portal</p>' + inner +
    '<hr style="border:none;border-top:1px solid #ddd;margin:20px 0"><p style="font-size:12px;color:#6b7280">This report was built automatically from the City\'s public systems. For records not available here, email <a href="mailto:publicrecords@hilliardohio.gov">publicrecords@hilliardohio.gov</a>.' +
    (unsubUrl ? ' <a href="' + esc(unsubUrl) + '">Unsubscribe from this report</a>.' : '') + '</p></div>';
}
function viewUrl(env, ds, p) {
  const base = env.PUBLIC_URL || 'https://hilliardohio.github.io/records/';
  const q = new URLSearchParams(Object.assign({ report: ds }, cleanParams(p)));
  return base + '?' + q;
}
function cleanParams(p) { const o = {}; ['range', 'from', 'to', 'types', 'bodies', 'legis', 'docs'].forEach(k => { if (p && p[k]) o[k] = String(p[k]).slice(0, k === 'docs' ? 2000 : 300); }); if (o.range !== 'custom') { delete o.from; delete o.to; } return o; }

async function deliverReport(env, email, ds, p, unsubUrl, label) {
  const rep = await runReport(env, ds, p);
  const name = fileBase(rep);
  const atts = [{ name: name + '.xlsx', content: b64(toXlsx(rep)) }, { name: name + '.csv', content: b64(new TextEncoder().encode(toCsv(rep))) }];
  // Bid reports carry every listed bid tab in full (PDFs first, then Excel), up to 40 files
  let docLinks = (rep.attachUrls || []);
  if (ds === 'bids') docLinks = docLinks.filter(d => /\.pdf$/i.test(d.name)).concat(docLinks.filter(d => !/\.pdf$/i.test(d.name)));
  const cap = ds === 'bids' ? 40 : 10;
  docLinks.slice(0, cap).forEach(d => atts.push({ url: d.url, name: d.name }));
  const inner = '<p><b>' + esc(rep.title) + '</b><br>' + esc(rep.from) + ' to ' + esc(rep.to) + (label ? ' (' + esc(label) + ')' : '') + '<br>' + rep.rows.length + ' rows. Source: ' + esc(rep.source) + '.</p>' +
    '<p>The report is attached as Excel and CSV' + (docLinks.length ? (ds === 'bids' ? ', with the full bid tabulation for each bid listed' + (docLinks.length > cap ? ' (the first ' + cap + ' files; the rest are linked below)' : '') : ', with up to 10 of the documents attached') : '') + '. <a href="' + esc(viewUrl(env, ds, p)) + '">View it online</a>.</p>' +
    (docLinks.length > cap ? '<p>More documents in this report:</p><ul>' + docLinks.slice(cap, 120).map(d => '<li><a href="' + esc(d.url) + '">' + esc(d.name) + '</a></li>').join('') + '</ul>' : '') +
    (rep.notes && rep.notes.length ? '<p style="font-size:12px;color:#6b7280">' + rep.notes.map(esc).join('<br>') + '</p>' : '');
  try { await sendMail(env, email, rep.title + ': ' + rep.from + ' to ' + rep.to, mailShell(env, inner, unsubUrl), atts); }
  catch (e) {
    if (docLinks.length && /attach|url|download/i.test(e.message)) await sendMail(env, email, rep.title + ': ' + rep.from + ' to ' + rep.to, mailShell(env, inner, unsubUrl), atts.slice(0, 2));   // documents as links only
    else throw e;
  }
  return rep.rows.length;
}

async function isVerified(env, email) { return !!(await env.KV.get('verified:' + await sha(email))); }
async function markVerified(env, email) { await env.KV.put('verified:' + await sha(email), new Date().toISOString(), { expirationTtl: 400 * 86400 }); }
async function subsIndex(env) { try { return JSON.parse((await env.KV.get('subs:index')) || '[]'); } catch (e) { return []; } }

async function handleEmailRequest(env, request, b, isSubscribe) {
  const email = normEmail(b.email);
  if (!validEmail(email)) return json({ error: 'Enter a valid email address.' }, 400);
  const ds = String(b.dataset || ''); if (!DATASETS[ds]) return json({ error: 'Unknown report.' }, 400);
  const p = cleanParams(b.params || {});
  if (isSubscribe || ds !== 'bids') delete p.docs;   // a selection is a one-time email of the bids report
  const freq = isSubscribe ? (b.frequency === 'monthly' ? 'monthly' : 'weekly') : null;
  if (isSubscribe && (!p.range || p.range === 'custom')) return json({ error: 'Pick a relative period such as "Last 7 days" or "Last month" for a subscription, so each email covers new records.' }, 400);
  if (!(await turnstileOk(env, request, b.turnstile))) return json({ error: 'Please complete the "verify you are human" check.' }, 400);
  if (!(await rateLimit(env, request, 'mail', 6))) return json({ error: 'Too many requests from this connection. Try again in an hour.' }, 429);
  const t = token();
  const job = { email, dataset: ds, params: p, frequency: freq, created: new Date().toISOString(), confirmed: false };
  const base = (env.WORKER_URL || new URL(request.url).origin).replace(/\/$/, '');
  if (isSubscribe) {
    await env.KV.put('sub:' + t, JSON.stringify(job));
    const idx = await subsIndex(env); idx.push(t); await env.KV.put('subs:index', JSON.stringify(idx));
    const inner = '<p>Please confirm that you want a <b>' + freq + '</b> email of <b>' + esc(DATASETS[ds].title) + '</b> (' + esc(RANGES[p.range] || p.range) + ').</p><p><a href="' + base + '/confirm?t=' + t + '" style="display:inline-block;background:#0b3d5c;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Confirm subscription</a></p><p>If you did not ask for this, ignore this email and nothing more will be sent.</p>';
    await sendMail(env, email, 'Confirm your Hilliard records subscription', mailShell(env, inner, null));
    return json({ ok: true, message: 'Check your email and click the confirmation link to start the ' + freq + ' report.' });
  }
  if (await isVerified(env, email)) {
    const n = await deliverReport(env, email, ds, p, null, null);
    return json({ ok: true, message: 'Sent to ' + email + ' (' + n + ' rows).' });
  }
  await env.KV.put('once:' + t, JSON.stringify(job), { expirationTtl: 3 * 86400 });
  const inner = '<p>Please confirm this address to receive <b>' + esc(DATASETS[ds].title) + '</b>. You only need to do this once.</p><p><a href="' + base + '/confirm?t=' + t + '" style="display:inline-block;background:#0b3d5c;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Confirm and send my report</a></p><p>If you did not ask for this, ignore this email.</p>';
  await sendMail(env, email, 'Confirm your email for the Hilliard records portal', mailShell(env, inner, null));
  return json({ ok: true, message: 'Check your email: confirm your address once and the report will be sent.' });
}

function plainPage(title, body) {
  return html('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><style>body{font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;color:#1f2937}h1{color:#0b3d5c;font-size:22px}a{color:#0b5c8a}</style></head><body><h1>' + esc(title) + '</h1>' + body + '</body></html>');
}

async function handleConfirm(env, t) {
  if (!/^[a-f0-9]{36}$/.test(t || '')) return plainPage('Link not valid', '<p>This confirmation link is not valid.</p>');
  const base = env.PUBLIC_URL || 'https://hilliardohio.github.io/records/';
  const s = await env.KV.get('sub:' + t);
  if (s) {
    const sub = JSON.parse(s);
    sub.confirmed = true; sub.confirmedAt = new Date().toISOString();
    await env.KV.put('sub:' + t, JSON.stringify(sub)); await markVerified(env, sub.email);
    const unsub = (env.WORKER_URL || '').replace(/\/$/, '') + '/unsubscribe?t=' + t;
    let sent = '';
    try { const n = await deliverReport(env, sub.email, sub.dataset, sub.params, unsub, 'first ' + sub.frequency + ' report'); sent = '<p>Your first report (' + n + ' rows) is on its way.</p>'; } catch (e) { sent = '<p>The first report could not be sent right now; it will come with the next scheduled run.</p>'; }
    return plainPage('Subscription confirmed', '<p>You will get <b>' + esc(DATASETS[sub.dataset].title) + '</b> ' + esc(sub.frequency) + '.</p>' + sent + '<p><a href="' + esc(base) + '">Back to the records portal</a></p>');
  }
  const o = await env.KV.get('once:' + t);
  if (o) {
    const job = JSON.parse(o); await env.KV.delete('once:' + t); await markVerified(env, job.email);
    try { const n = await deliverReport(env, job.email, job.dataset, job.params, null, null); return plainPage('Report sent', '<p>Your report (' + n + ' rows) has been emailed to ' + esc(job.email) + '. Future reports to this address are sent right away.</p><p><a href="' + esc(base) + '">Back to the records portal</a></p>'); }
    catch (e) { return plainPage('Report not sent', '<p>Your address is confirmed, but the report could not be sent: ' + esc(e.message) + '</p><p><a href="' + esc(base) + '">Back to the records portal</a></p>'); }
  }
  return plainPage('Link expired', '<p>This link has already been used or has expired.</p><p><a href="' + esc(base) + '">Back to the records portal</a></p>');
}
async function handleUnsubscribe(env, t) {
  if (!/^[a-f0-9]{36}$/.test(t || '')) return plainPage('Link not valid', '<p>This unsubscribe link is not valid.</p>');
  await env.KV.delete('sub:' + t);
  const idx = (await subsIndex(env)).filter(x => x !== t); await env.KV.put('subs:index', JSON.stringify(idx));
  return plainPage('Unsubscribed', '<p>You will not receive this report again.</p>');
}

/* Daily at 12:00 UTC: weekly subscriptions go out on Mondays, monthly on the 1st. */
async function sendDue(env, force, maxSends) {
  if ((await env.KV.get('config:paused')) === '1' && !force) return { ok: true, paused: true, more: false };
  maxSends = maxSends || 2;                              // each delivery can use up to ~42 requests on the Free plan
  const today = todayET(); const dow = new Date(today + 'T12:00:00Z').getUTCDay();
  const idx = await subsIndex(env); const res = { sent: 0, failed: 0, skipped: 0, errors: [], more: false };
  const base = (env.WORKER_URL || '').replace(/\/$/, '');
  for (const t of idx) {
    const s = await env.KV.get('sub:' + t); if (!s) continue;
    const sub = JSON.parse(s);
    const due = sub.confirmed && sub.lastSent !== today && (force || (sub.frequency === 'weekly' && dow === 1) || (sub.frequency === 'monthly' && today.endsWith('-01')));
    if (!due) { res.skipped++; continue; }
    if (res.sent + res.failed >= maxSends) { res.more = true; break; }
    try { await deliverReport(env, sub.email, sub.dataset, sub.params, base + '/unsubscribe?t=' + t, sub.frequency + ' report'); sub.lastSent = today; sub.fails = 0; res.sent++; }
    catch (e) { sub.fails = (sub.fails || 0) + 1; res.failed++; res.errors.push(e.message.slice(0, 120)); if (sub.fails < 3) sub.lastSent = today; }
    await env.KV.put('sub:' + t, JSON.stringify(sub));
  }
  if (res.sent || res.failed) await env.KV.put('send:last', JSON.stringify(Object.assign({ at: new Date().toISOString() }, res)));
  return res;
}

/* ------------------------------------------------------------------ admin */
async function adminApi(env, b) {
  const a = b.action;
  if (a === 'status') {
    const snap = await getSnapshot(env);
    const groups = snap.groups || {};
    const typeInfo = Object.entries(groups).map(([g, ids]) => ({ group: g, types: ids.map(id => Object.assign({ id }, snap.types[id] || { name: '(not found)' })) }));
    const idx = await subsIndex(env);
    let uploads = []; try { uploads = JSON.parse((await env.KV.get('bids:uploads')) || '[]'); } catch (e) {}
    return {
      snapshot: { generated: snap.generated, records: Object.keys(snap.records || {}).length, still_to_read: snap.pending || 0, forms_api: !!snap.formsApi, workflow_path: snap.wfPath || null, notes: snap.notes || [] },
      last_refresh: JSON.parse((await env.KV.get('snap:last')) || 'null'), last_send: JSON.parse((await env.KV.get('send:last')) || 'null'),
      types: typeInfo, type_override: JSON.parse((await env.KV.get('config:types')) || 'null'), subscriptions: idx.length, paused: (await env.KV.get('config:paused')) === '1',
      email_ready: !!(env.BREVO_API_KEY && env.MAIL_FROM), turnstile: !!env.TURNSTILE_SECRET, uploads
    };
  }
  if (a === 'refresh') return await refreshOpenGov(env, { relist: !!b.relist, batch: b.batch });
  if (a === 'probe') {
    const counter = { n: 0 }; const get = ogGetter(env, counter);
    const id = parseInt(b.recordId, 10);
    if (!id) return { error: 'Give a record id (the number at the end of its portal URL).' };
    const out = {};
    for (const p of ['', '/primary-location', '/applicant', '/form', '/workflow-steps', '/workflowSteps', '/steps', '/contacts', '/record-contacts']) {
      const r = await get('records/' + id + p);
      out['records/' + id + p] = { status: r.status, sample: r.body ? JSON.stringify(r.body).slice(0, 1500) : null };
    }
    return out;
  }
  if (a === 'record_types') {
    const counter = { n: 0 }; const get = ogGetter(env, counter); const out = [];
    for (let page = 1; page <= 10; page++) { const r = await get('record-types?page[size]=100&page[number]=' + page); const rows = (r.body && r.body.data) || []; rows.forEach(t => { const at = t.attributes || {}; out.push({ id: t.id, name: at.name || at.description, enabled: at.isEnabled, private: markedPrivate(at), attributes: at }); }); if (rows.length < 100) break; }
    const q = String(b.q || '').toLowerCase();
    return { types: out.filter(t => !q || String(t.name || '').toLowerCase().includes(q)).slice(0, 60) };
  }
  if (a === 'set_types') {
    if (!b.types) { await env.KV.delete('config:types'); return { ok: true, cleared: true }; }
    const o = typeof b.types === 'string' ? JSON.parse(b.types) : b.types;
    for (const k in o) if (!DEFAULT_TYPES[k] || !Array.isArray(o[k]) || o[k].some(x => !Number.isInteger(x))) return { error: 'Use {"building":[6395,6468],"planning":[6481],"zoning_cert":[6383],"bza":[6469]}' };
    await env.KV.put('config:types', JSON.stringify(o)); return { ok: true, note: 'Takes effect on the next re-list (use Refresh with re-list).' };
  }
  if (a === 'send_due') return await sendDue(env, !!b.force);
  if (a === 'pause') { await env.KV.put('config:paused', b.paused ? '1' : '0'); return { ok: true, paused: !!b.paused }; }
  if (a === 'subscriptions') {
    const idx = await subsIndex(env); const out = [];
    for (const t of idx.slice(0, 500)) { const s = await env.KV.get('sub:' + t); if (s) { const x = JSON.parse(s); out.push({ token: t, email: x.email, dataset: x.dataset, params: x.params, frequency: x.frequency, confirmed: x.confirmed, lastSent: x.lastSent || '', fails: x.fails || 0 }); } }
    return { subscriptions: out };
  }
  if (a === 'remove_subscription') { await handleUnsubscribe(env, b.token); return { ok: true }; }
  if (a === 'test_email') { await sendMail(env, normEmail(b.email), 'Test from the Hilliard records portal', mailShell(env, '<p>Email sending works.</p>', null)); return { ok: true }; }
  if (a === 'upload_bid') {
    const bytes = Uint8Array.from(atob(String(b.content || '')), c => c.charCodeAt(0));
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) return { error: 'Choose a file under 20 MB.' };
    const id = token().slice(0, 16);
    await env.KV.put('bidfile:' + id, bytes, { metadata: { name: String(b.filename || 'bid-summary').slice(0, 120), mime: String(b.mime || 'application/octet-stream').slice(0, 100) } });
    const list = JSON.parse((await env.KV.get('bids:uploads')) || '[]');
    list.push({ id, title: tidy(b.title || b.filename).slice(0, 200), solicitation: tidy(b.solicitation).slice(0, 60), opened: isYmd(b.opened) ? b.opened : '', kind: b.kind === 'Bid tabulation' ? 'Bid tabulation' : 'Summary of bids', filename: String(b.filename || '').slice(0, 120), mime: String(b.mime || ''), size: bytes.length, uploaded: todayET() });
    await env.KV.put('bids:uploads', JSON.stringify(list));
    return { ok: true, id };
  }
  if (a === 'delete_bid') {
    const list = JSON.parse((await env.KV.get('bids:uploads')) || '[]').filter(u => u.id !== b.id);
    await env.KV.put('bids:uploads', JSON.stringify(list)); await env.KV.delete('bidfile:' + b.id); return { ok: true };
  }
  return { error: 'Unknown action' };
}

/* ------------------------------------------------------------------ router */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url); const path = url.pathname.replace(/\/+$/, '') || '/';
    const ch = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: ch });
    try {
      if (path === '/api/config') {
        const snap = await getSnapshot(env);
        return withCors(json({
          datasets: Object.entries(DATASETS).map(([id, d]) => ({ id, title: d.title, blurb: d.blurb, source: d.source, defaultRange: d.defaultRange, filters: d.filters })),
          ranges: RANGES, turnstileSiteKey: env.TURNSTILE_SITE_KEY || '', emailReady: !!(env.BREVO_API_KEY && env.MAIL_FROM),
          opengov: { asOf: snap.generated, formsApi: !!snap.formsApi }
        }, 200, { 'Cache-Control': 'public, max-age=300' }), ch);
      }
      if (path === '/api/report' && request.method === 'GET') {
        const p = Object.fromEntries(url.searchParams);
        const ds = p.dataset; if (!DATASETS[ds]) return withCors(json({ error: 'Unknown report' }, 400), ch);
        const rep = await runReport(env, ds, p);
        const fmt = p.format || 'json';
        if (fmt === 'csv') return withCors(new Response(toCsv(rep), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + fileBase(rep) + '.csv"' } }), ch);
        if (fmt === 'xlsx') return withCors(new Response(toXlsx(rep), { headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="' + fileBase(rep) + '.xlsx"' } }), ch);
        delete rep.attachUrls;
        return withCors(json(rep, 200, { 'Cache-Control': 'public, max-age=120' }), ch);
      }
      if ((path === '/api/email' || path === '/api/subscribe') && request.method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return withCors(await handleEmailRequest(env, request, b, path === '/api/subscribe'), ch);
      }
      if (path === '/confirm') return await handleConfirm(env, url.searchParams.get('t'));
      if (path === '/unsubscribe') return await handleUnsubscribe(env, url.searchParams.get('t'));
      if (path === '/api/doc' && request.method === 'GET') {
        // Pass-through for hilliardohio.gov documents so the page can zip selected bids
        let t; try { t = new URL(url.searchParams.get('u') || ''); } catch (e) { return json({ error: 'bad url' }, 400, env); }
        if (t.protocol !== 'https:' || !/(^|\.)hilliardohio\.gov$/.test(t.hostname) || !/^\/wp-content\/uploads\//.test(t.pathname)) return json({ error: 'not allowed' }, 403, env);
        const r = await fetch(t.toString(), { headers: UA, cf: { cacheTtlByStatus: { '200-299': 86400, '300-599': 0 } } });
        if (!r.ok) return json({ error: 'upstream ' + r.status }, 502, env);
        return new Response(r.body, { headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' } });
      }
      if (path.startsWith('/files/')) {
        const id = path.slice(7); if (!/^[a-f0-9]{16}$/.test(id)) return new Response('Not found', { status: 404 });
        const { value, metadata } = await env.KV.getWithMetadata('bidfile:' + id, { type: 'arrayBuffer' });
        if (!value) return new Response('Not found', { status: 404 });
        return new Response(value, { headers: { 'Content-Type': (metadata && metadata.mime) || 'application/octet-stream', 'Content-Disposition': 'inline; filename="' + String((metadata && metadata.name) || 'document').replace(/"/g, '') + '"', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' } });
      }
      if (path === '/cron' && request.method === 'POST') {
        const auth = request.headers.get('Authorization') || '';
        if (!env.CRON_TOKEN || auth !== 'Bearer ' + env.CRON_TOKEN) return json({ error: 'Not authorized' }, 401);
        const job = url.searchParams.get('job');
        if (job === 'refresh') { const r = await refreshOpenGov(env, {}); return json(Object.assign({ more: !!(r.ok && r.still_to_read > 0) }, r), r.ok ? 200 : 500); }
        if (job === 'send') return json(await sendDue(env, false));
        return json({ error: 'job must be refresh or send' }, 400);
      }
      if (path === '/admin') return html(ADMIN_HTML);
      if (path === '/admin/api' && request.method === 'POST') {
        const b = await request.json().catch(() => ({}));
        if (!env.ADMIN_PASSWORD || b.password !== env.ADMIN_PASSWORD) {
          await rateLimit(env, request, 'adminfail', 1000);
          return json({ error: 'Wrong password' }, 401);
        }
        return json(await adminApi(env, b));
      }
      if (path === '/') return plainPage('Hilliard Public Records Portal API', '<p>This is the data service for the <a href="' + esc(env.PUBLIC_URL || 'https://hilliardohio.github.io/records/') + '">City of Hilliard Public Records Portal</a>.</p>');
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.log('error', path, e && e.stack);
      return withCors(json({ error: (e && e.message) || 'Something went wrong', unavailable: true }, 502), ch);
    }
  },
  async scheduled(event, env, ctx) {
    if (String(event.cron || '').includes(' 12-13 ')) { ctx.waitUntil(sendDue(env, false).then(r => console.log('send', JSON.stringify(r)))); return; }
    ctx.waitUntil(refreshOpenGov(env, {}).then(r => console.log('refresh', JSON.stringify(r))));
  }
};

const ADMIN_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Records portal admin</title>
<style>body{font-family:Arial,Helvetica,sans-serif;max-width:980px;margin:24px auto;padding:0 16px;color:#1f2937}h1{color:#0b3d5c;font-size:22px}h2{font-size:16px;margin-top:28px;color:#0b3d5c}button{background:#0b3d5c;color:#fff;border:0;border-radius:6px;padding:7px 12px;margin:2px;cursor:pointer}button.secondary{background:#e5e7eb;color:#111}input,select,textarea{padding:6px;border:1px solid #cbd5e1;border-radius:6px;margin:2px}pre{background:#f3f4f6;padding:10px;border-radius:6px;white-space:pre-wrap;word-break:break-word;max-height:420px;overflow:auto;font-size:12px}.card{border:1px solid #e5e7eb;border-radius:8px;padding:12px;margin:10px 0}label{display:inline-block;margin:4px 8px 4px 0}</style></head><body>
<h1>Records portal admin</h1>
<div class="card"><input type="password" id="pw" placeholder="Admin password" autocomplete="current-password"> <button onclick="status()">Sign in</button></div>
<div id="main" style="display:none">
<h2>Status</h2><pre id="st"></pre>
<h2>OpenGov snapshot</h2><div class="card">
<button onclick="run('refresh',{relist:true})">Refresh now (re-list records)</button>
<button class="secondary" onclick="run('refresh',{})">Read next records</button>
<p style="font-size:13px">The snapshot refreshes every 5 minutes. OpenGov limits how fast one API key may call it, so each run reads what it can and stops when OpenGov asks it to slow down; the next run picks up where it left off. The first full read can take a few hours. "Read next records" runs one more step now.</p>
<label>Record id <input id="rid" size="10" placeholder="e.g. 114789"></label><button class="secondary" onclick="run('probe',{recordId:g('rid')})">Probe API for one record</button>
<label>Find record types <input id="tq" size="18" placeholder="zoning"></label><button class="secondary" onclick="run('record_types',{q:g('tq')})">List types</button>
<p><label>Type groups (JSON) <textarea id="types" rows="2" cols="70" placeholder='{"building":[6395,6468],"planning":[6481],"zoning_cert":[6383],"bza":[6469]}'></textarea></label><button class="secondary" onclick="run('set_types',{types:g('types')||null})">Save type groups</button></p>
</div>
<h2>Email</h2><div class="card">
<label>Send a test to <input id="te" size="28" type="email"></label><button class="secondary" onclick="run('test_email',{email:g('te')})">Send test</button>
<button class="secondary" onclick="run('subscriptions',{})">List subscriptions</button>
<button class="secondary" onclick="run('send_due',{})">Send what is due today</button>
<button class="secondary" onclick="run('pause',{paused:true})">Pause scheduled emails</button><button class="secondary" onclick="run('pause',{paused:false})">Resume</button>
<p><label>Remove subscription (token) <input id="tok" size="40"></label><button class="secondary" onclick="run('remove_subscription',{token:g('tok')})">Remove</button></p>
</div>
<h2>Upload a bid summary</h2><div class="card">
<label>Title <input id="bt" size="40" placeholder="Municipal Way Waterline Improvements"></label>
<label>Solicitation # <input id="bs" size="12" placeholder="CIP W-53"></label>
<label>Opened <input id="bo" type="date"></label>
<label>Kind <select id="bk"><option>Summary of bids</option><option>Bid tabulation</option></select></label>
<label><input id="bf" type="file" accept=".pdf,.xlsx,.xls,.csv"></label><button onclick="upload()">Upload</button>
</div>
<h2>Result</h2><pre id="out"></pre></div>
<script>
const g=id=>document.getElementById(id).value.trim();
async function api(action,extra){const r=await fetch('/admin/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({password:document.getElementById('pw').value,action},extra||{}))});return r.json();}
async function status(){const d=await api('status');if(d.error){alert(d.error);return;}document.getElementById('main').style.display='';document.getElementById('st').textContent=JSON.stringify(d,null,2);}
async function run(a,x){document.getElementById('out').textContent='Working...';const d=await api(a,x);document.getElementById('out').textContent=JSON.stringify(d,null,2);if(a!=='status')status();}
async function upload(){const f=document.getElementById('bf').files[0];if(!f){alert('Choose a file');return;}const buf=new Uint8Array(await f.arrayBuffer());let s='';for(let i=0;i<buf.length;i+=32768)s+=String.fromCharCode.apply(null,buf.subarray(i,i+32768));run('upload_bid',{content:btoa(s),filename:f.name,mime:f.type,title:g('bt')||f.name,solicitation:g('bs'),opened:g('bo'),kind:g('bk')});}
</script></body></html>`;
