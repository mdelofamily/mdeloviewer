// runtime.js — viewer zoom, pan, hotspots, popups, menu, dialogue, notifications
// static file (mdeloviewer/js/runtime.js), loaded via <script src> from index.html
// depends on: _CFG, _OBJS, _W, _H, _TS, DIALOGS (set by data.js, which loads first)

// ── i18n resolver — visitor-facing language for dialogue/menu/legend text ──
// Content fields (node.text, button.label, legend raw text, menu title/segments)
// are moving from plain strings to { ka, en } objects, ka authoritative, en
// optional. This resolver is the single read-path for that migration:
//   - plain string  → returned as-is (pre-migration data, language-agnostic)
//   - { ka, en }    → returns the field for _mdeloLang, falling back to the
//                     other language if the chosen one is empty/missing
// _mdeloLang itself is the VISITOR's display language — separate from the
// editor-side _tmEditLang in terminal.js, which controls which field an
// editor is writing into during an edit session. No switcher UI wires into
// this yet (still to be placed); it defaults to 'ka' and persists via
// localStorage so a visitor's choice survives reload once a switcher exists.
var _mdeloLang = (function () {
  try { return localStorage.getItem('mdelo_lang') === 'en' ? 'en' : 'ka'; } catch (e) { return 'ka'; }
})();

function _mdeloSetLang(lang) {
  _mdeloLang = (lang === 'en') ? 'en' : 'ka';
  try { localStorage.setItem('mdelo_lang', _mdeloLang); } catch (e) {}
  _mdeloSyncStaticUi();
}

// Static UI chrome (hardcoded button/label text baked into viewer.html,
// not user-authored content) that needs to reflect a language switch
// immediately — not just the next time its popup happens to open.
function _mdeloSyncStaticUi() {
  var yesLbl = document.getElementById('cpYesLbl');
  if (yesLbl) yesLbl.textContent = _i18n({ ka: 'თანხმობა', en: 'Agree' });
  var noLbl = document.getElementById('cpNoLbl');
  if (noLbl) noLbl.textContent = _i18n({ ka: 'უარყოფა', en: 'Refuse' });
}

function _i18n(field) {
  if (field == null) return '';
  if (typeof field === 'string') return field;
  if (_mdeloLang === 'en') return field.en || field.ka || '';
  return field.ka || field.en || '';
}

window._mdeloSetLang = _mdeloSetLang;
window._i18n = _i18n;
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _mdeloSyncStaticUi);
} else {
  _mdeloSyncStaticUi();
}

// Resolves an object's display name for the current visitor language,
// preferring .title over .lb if both are set (mirrors the existing
// title-then-lb fallback order used at the call sites below).
function _objDisplayName(obj) {
  if (!obj) return '';
  return _i18n(obj.title) || _i18n(obj.lb) || '';
}

// Plain-text equality check against a field that may be a legacy string or
// a { ka, en } object — matches either language, since callers here pass a
// title string of unknown origin/language (e.g. from a saved link or
// notification payload) rather than going through _mdeloLang.
function _lbMatches(field, str) {
  if (field == null) return false;
  if (typeof field === 'string') return field === str;
  return field.ka === str || field.en === str;
}

// ── map DOM builder ──
// Replaces the old export-time baking (export-html.js used to write these as
// static HTML strings). Builds, from window._CFG / _W / _H / _TS:
//   #sizer size · <canvas id="mapImg"> · .hotspot / .hs-area divs
//   #questBtn + #questPopup (default legend block) · .info line
// The resulting DOM is identical to what the old export baked. Must run before
// anything reads these elements (zoom/pan block below, canvas-renderer.js).
// plain string from a legacy string or a { ka, en } field
function _mdeloTxt(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  return v.ka || v.en || '';
}
function _mdeloPlace(el, ox, oy, ow, oh) {
  el.setAttribute('data-ox', ox); el.setAttribute('data-oy', oy);
  el.setAttribute('data-ow', ow); el.setAttribute('data-oh', oh);
  el.setAttribute('style', 'left:' + ox + 'px;top:' + oy + 'px;width:' + ow + 'px;height:' + oh + 'px;');
}

// One .hs-area div from an area { id, x1, y1, x2, y2, label, tooltip, label_en, tooltip_en, groupId }.
// Grouped areas share the group master's label/tooltip. data-title stays the ka label
// (identity / lookup key everywhere); the *-en attributes only change popup display text.
function _mdeloMakeAreaEl(a, all) {
  var TS = _TS, label = a.label, tooltip = a.tooltip, labelEn = a.label_en, tooltipEn = a.tooltip_en;
  if (a.groupId) {
    var master = all.find(function (x) { return x.groupId === a.groupId && x.label; }) || a;
    label = master.label; tooltip = master.tooltip; labelEn = master.label_en; tooltipEn = master.tooltip_en;
  }
  var el = document.createElement('div');
  el.className = 'hotspot hs-area';
  if (a.groupId) el.setAttribute('data-group', a.groupId);
  if (a.id) el.setAttribute('data-aid', a.id);   // NOT data-area-id — unlock.js owns that attribute
  _mdeloPlace(el, a.x1 * TS, a.y1 * TS, (a.x2 - a.x1) * TS, (a.y2 - a.y1) * TS);
  el.setAttribute('data-title', _mdeloTxt(label));
  el.setAttribute('data-tooltip', _mdeloTxt(tooltip));
  if (labelEn) el.setAttribute('data-title-en', _mdeloTxt(labelEn));
  if (tooltipEn) el.setAttribute('data-tooltip-en', _mdeloTxt(tooltipEn));
  // fill overlay state (raw values; expiry is evaluated by _areaFillActive at read time)
  if (a.fill_tile_id) {
    el.setAttribute('data-fill-tile', a.fill_tile_id);
    el.setAttribute('data-fill-days', a.fill_days || '');
    el.setAttribute('data-filled-at', a.filled_at || '');
  }
  return el;
}

// (Re)build every .hs-area div from a list of areas. Areas are plain DOM overlays
// (never painted on the canvas), and every consumer queries them at call time,
// so a full rebuild is safe and cheap. List order = DOM order = stacking order.
function _mdeloRenderAreas(list) {
  var inner = document.getElementById('mapInner');
  if (!inner) return;
  inner.querySelectorAll('.hs-area').forEach(function (e) { e.remove(); });
  var frag = document.createDocumentFragment();
  list.forEach(function (a) { frag.appendChild(_mdeloMakeAreaEl(a, list)); });
  inner.appendChild(frag);
}
window._mdeloMakeAreaEl = _mdeloMakeAreaEl;
window._mdeloRenderAreas = _mdeloRenderAreas;

// ── console-placed objects (dynamic, mdeloviewer terminal /ობიექტი) ──
// Row shape (object_overrides): { object_id, tile_id, x, y, cols, rows, title, title_en }.
// tile_id references a catalog tile in _CFG.custom (isObject:true) — the SAME catalog
// baked objects draw from, so canvas-renderer.js needs no extra asset loading for these.
// Pure additions on top of baked _CFG.objects (never merges/overrides one) — hard delete
// only (see object_overrides in the migration SQL), unlike areas' soft-delete pattern.
//
// window._consoleObjs (object_id -> {lb,title,dialogue,requires,on_complete,marker}) caches
// dialogue state patched in by _applyDlgOverride (dialogue_overrides is a separate table,
// loaded independently) — without this cache a DOM rebuild here would wipe it, since this
// function has no other memory of which console objects have a dialogue attached.
window._consoleObjs = window._consoleObjs || new Map();
// last dialogue_overrides row seen per object title — lets a newly placed object with an
// existing name pick up that name's dialogue immediately (see _mdeloRenderObjects).
window._dlgRowByTitle = window._dlgRowByTitle || {};

function _mdeloMakeObjectEl(o) {
  var TS = _TS;
  var co = window._consoleObjs.get(o.object_id);
  var hasDlg = !!(co && co.dialogue && co.dialogue.length);
  var hasInteraction = !!(o.title || (co && co.marker) || (hasDlg && co.dialogue[0] && co.dialogue[0].text));
  var el = document.createElement('div');
  el.className = 'hotspot hs-object' + (hasInteraction ? '' : ' no-interact');
  _mdeloPlace(el, o.x * TS, o.y * TS, (o.cols || 1) * TS, (o.rows || 1) * TS);
  el.setAttribute('data-title', o.title || '');
  if (o.title_en) el.setAttribute('data-title-en', o.title_en);
  el.setAttribute('data-obj-id', o.object_id);
  el.setAttribute('data-tile-id', o.tile_id);
  if (hasDlg) el.setAttribute('data-dialog-id', 'dlg_obj_' + o.object_id);
  if (hasInteraction) {
    var mkChar = co && co.marker;
    var markerCls = mkChar === '!' ? 'exc' : mkChar === '?' ? 'q' : mkChar === '...' ? 'chat' : '';
    var mk = document.createElement('div');
    if (markerCls) { mk.className = 'hs-marker ' + markerCls; mk.textContent = mkChar; }
    else { mk.className = 'hs-dot'; }
    el.appendChild(mk);
  }
  return el;
}
// (Re)build every .hs-object div from a list of object_overrides rows, and hand
// canvas-renderer.js the plain {tile_id,x,y,cols,rows} it needs to paint them
// (window._dynamicObjects, read by its composite() pass — see canvas-renderer.js).
function _mdeloRenderObjects(list) {
  var inner = document.getElementById('mapInner');
  if (!inner) return;
  inner.querySelectorAll('.hs-object').forEach(function (e) { e.remove(); });
  var frag = document.createDocumentFragment();
  (list || []).forEach(function (o) { frag.appendChild(_mdeloMakeObjectEl(o)); });
  inner.appendChild(frag);
  // same name = same dialogue: re-apply the known dialogue row to every object by title
  var _seenT = {};
  (list || []).forEach(function (o) {
    if (o.title && !_seenT[o.title] && window._dlgRowByTitle[o.title]) {
      _seenT[o.title] = 1; _applyDlgOverride(window._dlgRowByTitle[o.title]);
    }
  });
  window._dynamicObjects = (list || []).map(function (o) {
    return { tile_id: o.tile_id, x: o.x, y: o.y, cols: o.cols, rows: o.rows };
  });
  if (typeof window.redrawMap === 'function') window.redrawMap();
}
window._mdeloMakeObjectEl = _mdeloMakeObjectEl;
window._mdeloRenderObjects = _mdeloRenderObjects;

function _mdeloBuildMapDom() {
  var TS = _TS, cfg = _CFG;
  var inner = document.getElementById('mapInner');
  var sizerEl = document.getElementById('sizer');
  var wrapEl = document.getElementById('mapWrap');
  if (!inner) return;

  if (sizerEl) { sizerEl.style.width = _W + 'px'; sizerEl.style.height = _H + 'px'; }

  // map canvas — canvas-renderer.js paints it (the only map renderer)
  var cv = document.createElement('canvas');
  cv.id = 'mapImg'; cv.width = _W; cv.height = _H;
  inner.appendChild(cv);

  var frag = document.createDocumentFragment();

  // object hotspots (data-oi = index in _CFG.objects, same as export order)
  (cfg.objects || []).forEach(function (o, oi) {
    var hasDlg = !!(o.dialogue && o.dialogue.length);
    var hasInteraction = !!(o.title || o.marker || (hasDlg && o.dialogue[0].text));
    var el = document.createElement('div');
    el.className = 'hotspot' + (hasInteraction ? '' : ' no-interact');
    _mdeloPlace(el, o.x * TS, o.y * TS, o.cols * TS, o.rows * TS);
    el.setAttribute('data-title', _mdeloTxt(o.title || o.lb));
    el.setAttribute('data-tooltip', _mdeloTxt(o.tooltip));
    el.setAttribute('data-oi', oi);
    if (hasDlg) el.setAttribute('data-dialog-id', 'dlg_' + oi);
    if (hasInteraction) {
      var markerCls = o.marker === '!' ? 'exc' : o.marker === '?' ? 'q' : o.marker === '...' ? 'chat' : '';
      var mk = document.createElement('div');
      if (markerCls) { mk.className = 'hs-marker ' + markerCls; mk.textContent = o.marker; }
      else { mk.className = 'hs-dot'; }
      el.appendChild(mk);
    }
    frag.appendChild(el);
  });

  inner.appendChild(frag);
  // area hotspots — baked ones here; console overrides are merged in later by loadAreaOverrides()
  _mdeloRenderAreas(cfg.hotAreas || []);

  // legend button + popup — only the default block (before the first ">>flag"
  // line) is baked into the DOM; flag blocks resolve later from legend_overrides.
  // #questPopup must always exist so /ლეგენდა რედაქტირება has a target.
  var raw = String(_mdeloTxt(cfg.description));
  var fm = raw.match(/^\s*>>\s*\S+\s*$/m);
  var def = (fm ? raw.slice(0, fm.index) : raw).trim();
  var questHtml = def
    ? '<button id="questBtn" onclick="toggleQuest()">?</button><div id="questPopup">' + def.replace(/\n/g, '<br>') + '</div>'
    : '<button id="questBtn" onclick="toggleQuest()" style="display:none">?</button><div id="questPopup"></div>';
  if (wrapEl) wrapEl.insertAdjacentHTML('afterend', questHtml);

  var info = document.querySelector('.info');
  if (info) info.textContent = _W + '×' + _H + ' · ' + cfg.cols + '×' + cfg.rows;
}
window._mdeloBuildMapDom = _mdeloBuildMapDom;
if (!document.getElementById('mapImg')) _mdeloBuildMapDom();

// ── zoom / pan ──
const wrap = document.getElementById('mapWrap'),
      inner = document.getElementById('mapInner'),
      sizer = document.getElementById('sizer');
let scale = 1;

function applyScale(s, ox, oy) {
  const prev = scale;
  const minS = Math.max(wrap.clientWidth / _W, wrap.clientHeight / _H);
  scale = Math.max(minS, Math.min(8, s));
  const ratio = scale / prev;
  wrap.scrollLeft = (wrap.scrollLeft + ox) * ratio - ox;
  wrap.scrollTop  = (wrap.scrollTop  + oy) * ratio - oy;
  inner.style.transform = 'scale(' + scale + ')';
  sizer.style.width  = (_W * scale) + 'px';
  sizer.style.height = (_H * scale) + 'px';
}

wrap.addEventListener('wheel', e => {
  e.preventDefault();
  const r = wrap.getBoundingClientRect();
  applyScale(scale * (e.deltaY < 0 ? 1.12 : 0.89), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

let p0 = null, pDist = 0, pScale = 1;
wrap.addEventListener('touchstart', e => {
  if (e.touches.length === 2) {
    wrap.style.touchAction = 'none';
    p0 = e.touches[0];
    const p1 = e.touches[1];
    pDist = Math.hypot(p1.clientX - p0.clientX, p1.clientY - p0.clientY);
    pScale = scale;
    e.preventDefault();
  }
}, { passive: false });
wrap.addEventListener('touchmove', e => {
  if (e.touches.length === 2) {
    const a = e.touches[0], b = e.touches[1];
    const d = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    const r = wrap.getBoundingClientRect();
    applyScale(pScale * (d / pDist), (a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top);
    e.preventDefault();
  }
}, { passive: false });
wrap.addEventListener('touchend', e => {
  if (e.touches.length < 2) wrap.style.touchAction = 'pan-x pan-y';
}, { passive: true });

// ── Supabase credentials ──
const SUPA_URL = 'https://miqenmsgwkkmtxwwbxzo.supabase.co';
const SUPA_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1pcWVubXNnd2trbXR4d3dieHpvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzkzMDc0NzYsImV4cCI6MjA5NDg4MzQ3Nn0.VfJgVoPC-ZbjlcuwMriYrNXb-3E2OgC92nOR9hOPgKI';
window.SUPABASE_URL = SUPA_URL; window.SUPABASE_ANON_KEY = SUPA_KEY; window.MDELO_ROOM_ID = 'mdelo-chat';

// ══════════════════════════════════════════════════════════════
// ── auth (magic link, PKCE) — raw GoTrue REST, no supabase-js ──
// PKCE (not implicit/hash flow) is deliberate: the redirect lands with
// ?code=... in the query string, never in the URL hash — so it can never
// collide with this app's existing #area=/#spot= hash navigation
// (see applyAreaHash/applySpotHash below).
// All map exports live on one origin (mdeloviewer), so one localStorage
// session is visible from every page/map without any cross-tab relay.
// ══════════════════════════════════════════════════════════════
const AUTH_URL = SUPA_URL + '/auth/v1';
const _AUTH_SESSION_KEY  = 'mdelo_auth_session';   // {access_token, refresh_token, expires_at, user}
const _TIER_RANK = { visitor: 0, caretaker: 1, resident: 2, shadow_admin: 3 };

function _authGetSession() {
  try { return JSON.parse(localStorage.getItem(_AUTH_SESSION_KEY) || 'null'); } catch (e) { return null; }
}
function _authSetSession(sess) {
  try { sess ? localStorage.setItem(_AUTH_SESSION_KEY, JSON.stringify(sess)) : localStorage.removeItem(_AUTH_SESSION_KEY); } catch (e) {}
}
window.isLoggedIn = function () {
  const s = _authGetSession();
  return !!(s && s.access_token && s.expires_at > Date.now());
};

// Headers for Supabase calls — real user JWT when logged in, anon key otherwise.
// `to authenticated` RLS policies reject the anon key outright by design:
// a logged-out visitor simply can't write, which matches the UI-gating model
// (the button/command never appears for them in the first place).
function _authHeaders() {
  const s = _authGetSession();
  const tok = (s && s.access_token) ? s.access_token : SUPA_KEY;
  return { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + tok };
}
window._authHeaders = _authHeaders;

// Sends the magic-link email. redirectTo = current page (origin + path, no
// query/hash) so the person lands back exactly where they clicked from.
// NOTE: the Supabase "Magic Link" email template must be edited (Dashboard →
// Authentication → Email Templates) to point to {{ .RedirectTo }}?token_hash=
// {{ .TokenHash }}&type=email — the *default* template uses Supabase's own
// hosted /verify redirect, which never lands back on our page with a usable
// query param at all, so none of this works until that template is changed.
window.requestMagicLink = async function (email) {
  try {
    const redirectTo = window.location.origin + window.location.pathname;
    const r = await fetch(AUTH_URL + '/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPA_KEY },
      body: JSON.stringify({
        email: email,
        create_user: true,
        options: { email_redirect_to: redirectTo }
      })
    });
    if (r.ok) return true;
    const body = await r.text().catch(() => '');
    return { ok: false, status: r.status, msg: body.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// Exchanges the token_hash (from the magic-link redirect, once the email
// template points back here) for a real session — POST /verify returns the
// session directly in the response body, no separate code/verifier step.
async function _authVerifyTokenHash(token_hash, type) {
  try {
    const r = await fetch(AUTH_URL + '/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPA_KEY },
      body: JSON.stringify({ type: type || 'email', token_hash: token_hash })
    });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

// Returns { ok:true, data } on success, { ok:false, network:true } for
// anything that ISN'T a confirmed Supabase rejection — a genuine
// connectivity failure (fetch threw), OR a captive-portal / proxy
// intercepting the request and answering with its own unrelated status
// code (seen in the wild: "Tbilisi Loves You" free wifi silently
// swallows the POST and returns something that isn't Supabase's actual
// response). Only { ok:false, network:false, status:400 } — Supabase's own
// invalid_grant status for a genuinely expired/revoked/already-used
// refresh_token — counts as a confirmed rejection. Any other non-2xx
// status is treated the same as a network failure: we simply don't know
// what answered, so we don't trust it enough to sign someone out over it.
async function _authRefresh(refresh_token) {
  try {
    const r = await fetch(AUTH_URL + '/token?grant_type=refresh_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPA_KEY },
      body: JSON.stringify({ refresh_token: refresh_token })
    });
    if (r.ok) return { ok: true, data: await r.json() };
    if (r.status === 400) return { ok: false, network: false, status: r.status }; // Supabase's real invalid_grant
    return { ok: false, network: true, status: r.status }; // anything else — untrusted responder
  } catch (e) { return { ok: false, network: true }; }
}

function _authStoreFromTokenResponse(data) {
  if (!data || !data.access_token) return null;
  const sess = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + ((data.expires_in || 3600) * 1000),
    user: data.user
  };
  _authSetSession(sess);
  return sess;
}

window.signOut = function () {
  _authSetSession(null);
  window._myTier = null;
  if (typeof toast === 'function') toast('გამოხვედი სისტემიდან');
};

// Small custom modal — email + name together in one form (prompt() only
// supports a single field, so a real DOM popup is needed for both at once).
// Resolves { email, name } on submit, or null if the person cancels/closes.
window.showLoginModal = function (prefillEmail) {
  return new Promise((resolve) => {
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:99999;display:flex;align-items:center;justify-content:center;';
    wrap.innerHTML =
      '<div style="background:#161b22;border:1px solid rgba(88,166,255,0.4);border-radius:12px;padding:20px;width:min(90vw,320px);color:#e6edf3;font-family:inherit;">' +
        '<div style="font-size:15px;font-weight:600;margin-bottom:14px;">' + _i18n({ ka: 'შესვლა', en: 'Log in' }) + '</div>' +
        '<input id="_loginEmail" type="email" placeholder="' + _i18n({ ka: 'ელფოსტა', en: 'Email' }) + '" style="width:100%;box-sizing:border-box;height:36px;margin-bottom:10px;padding:0 10px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:8px;color:#e6edf3;font-size:14px;" />' +
        '<input id="_loginName" type="text" placeholder="' + _i18n({ ka: 'სახელი (გამოჩნდება დიალოგებში)', en: 'Name (shown in dialogues)' }) + '" style="width:100%;box-sizing:border-box;height:36px;margin-bottom:14px;padding:0 10px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:8px;color:#e6edf3;font-size:14px;" />' +
        '<div style="display:flex;gap:8px;">' +
          '<button id="_loginCancel" style="flex:1;height:36px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);color:#e6edf3;border-radius:8px;font-size:13px;cursor:pointer;">' + _i18n({ ka: 'გაუქმება', en: 'Cancel' }) + '</button>' +
          '<button id="_loginSubmit" style="flex:1;height:36px;background:rgba(88,166,255,0.25);border:1px solid rgba(88,166,255,0.6);color:#e6edf3;border-radius:8px;font-size:13px;cursor:pointer;">' + _i18n({ ka: 'გაგზავნა', en: 'Send' }) + '</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);

    var emailEl = wrap.querySelector('#_loginEmail');
    var nameEl  = wrap.querySelector('#_loginName');
    if (prefillEmail) { emailEl.value = prefillEmail; nameEl.focus(); } else { emailEl.focus(); }

    function done(result) { wrap.remove(); resolve(result); }
    wrap.querySelector('#_loginCancel').onclick = () => done(null);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) done(null); });
    function trySubmit() {
      var email = emailEl.value.trim();
      var name = nameEl.value.trim();
      if (!email) { emailEl.focus(); return; }
      done({ email: email, name: name });
    }
    wrap.querySelector('#_loginSubmit').onclick = trySubmit;
    [emailEl, nameEl].forEach((el) => {
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') trySubmit(); });
    });
  });
};

// Popup form for sending a /შეტყობინება notification or consensus request —
// collects the message text + optional detail from the person. The sender
// name is taken automatically (myDisplayName()) and shown read-only, never
// re-typed by hand. Used by terminal.js's _tmNotify when the command is run
// bare (no text) — e.g. from inside a low-tier-whitelisted macro that bundles
// a "/შეტყობინება^" consensus request without hardcoding its wording.
// Resolves { text, detail } on submit, or null if cancelled.
window.showNotifyFormModal = function (opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:99999;display:flex;align-items:center;justify-content:center;';
    var name = (typeof window.myDisplayName === 'function') ? window.myDisplayName() : 'მოგზაური';
    var hasTierChoice = opts.tierOptions && opts.tierOptions.length > 1;
    var tierRowHtml = '';
    if (hasTierChoice) {
      tierRowHtml = '<div id="_nfTierRow" style="display:flex;gap:6px;margin-bottom:12px;">' +
        opts.tierOptions.map(function (t, i) {
          return '<button type="button" data-tier="' + t.value + '" style="flex:1;height:34px;border-radius:8px;font-size:13px;cursor:pointer;border:1px solid rgba(88,166,255,' + (i === 0 ? '0.7' : '0.25') + ');background:rgba(88,166,255,' + (i === 0 ? '0.22' : '0.05') + ');color:#e6edf3;">' + _i18n(t.label) + '</button>';
        }).join('') +
      '</div>';
    }
    wrap.innerHTML =
      '<div style="background:#161b22;border:1px solid rgba(88,166,255,0.4);border-radius:12px;padding:20px;width:min(92vw,360px);color:#e6edf3;font-family:inherit;">' +
        '<div style="font-size:15px;font-weight:600;margin-bottom:4px;">' + (opts.title || _i18n({ ka: 'შეტყობინება', en: 'Notification' })) + '</div>' +
        '<div style="font-size:12px;opacity:0.6;margin-bottom:12px;">👤 ' + name + '</div>' +
        tierRowHtml +
        '<textarea id="_nfText" placeholder="' + _i18n({ ka: 'რას აცხადებ?', en: 'What are you announcing?' }) + '" rows="' + (opts.lockText ? '1' : '3') + '"' + (opts.lockText ? ' readonly' : '') + ' style="width:100%;box-sizing:border-box;margin-bottom:10px;padding:8px 10px;background:' + (opts.lockText ? 'rgba(255,255,255,0.03)' : 'rgba(255,255,255,0.06)') + ';border:1px solid rgba(255,255,255,' + (opts.lockText ? '0.08' : '0.15') + ');border-radius:8px;color:' + (opts.lockText ? '#9aa4ae' : '#e6edf3') + ';font-size:14px;font-family:inherit;resize:vertical;' + (opts.lockText ? 'cursor:default;' : '') + '"></textarea>' +
        '<textarea id="_nfDetail" placeholder="' + _i18n({ ka: 'დეტალი (არასავალდებულო)', en: 'Detail (optional)' }) + '" rows="4" style="width:100%;box-sizing:border-box;margin-bottom:14px;padding:8px 10px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:8px;color:#e6edf3;font-size:14px;font-family:inherit;resize:vertical;"></textarea>' +
        '<div style="display:flex;gap:8px;">' +
          '<button id="_nfCancel" style="flex:1;height:36px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);color:#e6edf3;border-radius:8px;font-size:13px;cursor:pointer;">' + _i18n({ ka: 'გაუქმება', en: 'Cancel' }) + '</button>' +
          '<button id="_nfSubmit" style="flex:1;height:36px;background:rgba(88,166,255,0.25);border:1px solid rgba(88,166,255,0.6);color:#e6edf3;border-radius:8px;font-size:13px;cursor:pointer;">' + _i18n({ ka: 'გაგზავნა', en: 'Send' }) + '</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);

    var textEl = wrap.querySelector('#_nfText');
    var detailEl = wrap.querySelector('#_nfDetail');
    var selectedTier = opts.tierOptions && opts.tierOptions[0] ? opts.tierOptions[0].value : null;
    var lastAutoText = null;
    if (typeof opts.textForTier === 'function' && selectedTier && !opts.presetText) {
      lastAutoText = opts.textForTier(selectedTier);
      textEl.value = lastAutoText;
    } else if (opts.presetText) {
      textEl.value = opts.presetText;
    }
    if (opts.presetDetail) detailEl.value = opts.presetDetail;
    if (hasTierChoice) {
      var tierBtns = wrap.querySelectorAll('#_nfTierRow button');
      tierBtns.forEach(function (b) {
        b.onclick = function () {
          selectedTier = b.getAttribute('data-tier');
          tierBtns.forEach(function (o) {
            var active = o === b;
            o.style.border = '1px solid rgba(88,166,255,' + (active ? '0.7' : '0.25') + ')';
            o.style.background = 'rgba(88,166,255,' + (active ? '0.22' : '0.05') + ')';
          });
          // locked text always follows the tier choice; unlocked text only
          // refreshes if the person hasn't typed their own text yet
          if (typeof opts.textForTier === 'function' && (opts.lockText || textEl.value === lastAutoText || !textEl.value.trim())) {
            lastAutoText = opts.textForTier(selectedTier);
            textEl.value = lastAutoText;
          }
        };
      });
    }
    (opts.lockText ? detailEl : textEl).focus();
    if (!opts.lockText && textEl.value) textEl.setSelectionRange(textEl.value.length, textEl.value.length);

    function done(result) { wrap.remove(); resolve(result); }
    wrap.querySelector('#_nfCancel').onclick = () => done(null);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) done(null); });
    function trySubmit() {
      var text = textEl.value.trim();
      if (!text) { textEl.focus(); return; }
      done({ text: text, detail: detailEl.value.trim(), tier: selectedTier });
    }
    wrap.querySelector('#_nfSubmit').onclick = trySubmit;
    textEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) trySubmit(); });
    detailEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) trySubmit(); });
  });
};

// ── tier cache (one row per user in user_tiers) ──
window._myTier = null; // { user_id, tier, view_mode, display_name } once loaded

// Mirrors the last successfully-fetched tier row to localStorage, keyed by
// user id. Purely a fallback for the offline-reload case below — never
// consulted while a live fetch is possible.
function _tierCacheKey(userId) { return 'mdelo_tier_cache_' + userId; }
function _tierCacheSave(userId, row) { try { localStorage.setItem(_tierCacheKey(userId), JSON.stringify(row)); } catch (e) {} }
function _tierCacheLoad(userId) { try { return JSON.parse(localStorage.getItem(_tierCacheKey(userId)) || 'null'); } catch (e) { return null; } }

async function _authLoadTier(_retried) {
  const s = _authGetSession();
  if (!s || !s.user) { window._myTier = null; return null; }
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/user_tiers?user_id=eq.' + s.user.id + '&select=*', { headers: _authHeaders() });
    if (!r.ok) {
      // Same captive-portal risk as _authRefresh above — only 401/403 are
      // Supabase itself confirming this token can't read this row. Any
      // other status (0, 500, 502, 511, a portal's own login-redirect
      // page, etc.) means we can't trust what answered, so fall back to
      // the cache exactly like a network failure instead of demoting to
      // visitor and locking someone out of their own admin commands over
      // a wifi login wall.
      if (r.status !== 401 && r.status !== 403) {
        const cachedOnBadStatus = _tierCacheLoad(s.user.id);
        if (cachedOnBadStatus) { window._myTier = cachedOnBadStatus; return cachedOnBadStatus; }
      } else if (!_retried) {
        // 401/403 isn't necessarily a confirmed rejection either: expires_at
        // is just a client-side timer, unaware of connectivity, so on flaky
        // connections (metro, tunnels) the REST request can land AFTER the
        // access_token has quietly expired while the refresh_token is still
        // perfectly valid. Try one real refresh + a single retry before
        // trusting this 401/403 as "Supabase confirms this token is dead".
        await _authMaybeRefresh();
        if (window.isLoggedIn()) return await _authLoadTier(true);
      }
      const errBody = await r.text().catch(() => '');
      if (typeof toast === 'function') toast('✗ tier GET ჩავარდა (' + r.status + '): ' + errBody.slice(0, 100));
      window._myTier = null;
      return null;
    }
    const rows = await r.json();
    if (rows[0]) { window._myTier = rows[0]; _tierCacheSave(s.user.id, rows[0]); return rows[0]; }
    // Empty result — either a genuine first login for this account (DB
    // default tier='visitor'), OR a captive portal/proxy answering with a
    // fake, well-formed "200 OK, []" that never actually reached Supabase
    // (this is real — "Tbilisi Loves You" free wifi has been observed
    // doing exactly this to REST calls it doesn't recognize). A blind POST
    // here used to be able to create a genuine DUPLICATE user_tiers row
    // for an already-provisioned account, silently reverting someone from
    // shadow_admin to a fresh visitor row.
    //
    // ignore-duplicates makes this safe regardless of which case it is: if
    // a row already exists (real duplicate risk), Postgres's own ON
    // CONFLICT no-ops and returns nothing — we then re-fetch to find out
    // what's actually there instead of assuming 'visitor'. This requires a
    // UNIQUE constraint on user_tiers.user_id — if the Tbilisi incident
    // did create a duplicate row, check the table directly and add that
    // constraint (after removing the duplicate) so this can't recur even
    // on a POST that isn't gated this carefully.
    const c = await fetch(SUPA_URL + '/rest/v1/user_tiers?on_conflict=user_id', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation,resolution=ignore-duplicates' }, _authHeaders()),
      body: JSON.stringify({ user_id: s.user.id })
    });
    if (!c.ok) {
      if (c.status !== 401 && c.status !== 403) {
        const cachedOnBadStatus2 = _tierCacheLoad(s.user.id);
        if (cachedOnBadStatus2) { window._myTier = cachedOnBadStatus2; return cachedOnBadStatus2; }
      } else if (!_retried) {
        // Same flaky-connectivity token-expiry risk as the GET branch above.
        await _authMaybeRefresh();
        if (window.isLoggedIn()) return await _authLoadTier(true);
      }
      const errBody = await c.text().catch(() => '');
      if (typeof toast === 'function') toast('✗ tier POST ჩავარდა (' + c.status + '): ' + errBody.slice(0, 100));
      window._myTier = null;
      return null;
    }
    const created = await c.json();
    if (created[0]) {
      // Genuinely brand new row — real first login.
      window._myTier = created[0];
      _tierCacheSave(s.user.id, created[0]);
      return created[0];
    }
    // ignore-duplicates fired: a row already existed server-side (exactly
    // the scenario this whole guard is for). Fetch it for real instead of
    // reporting 'visitor'.
    try {
      const r2 = await fetch(SUPA_URL + '/rest/v1/user_tiers?user_id=eq.' + s.user.id + '&select=*', { headers: _authHeaders() });
      if (r2.ok) {
        const rows2 = await r2.json();
        if (rows2[0]) { window._myTier = rows2[0]; _tierCacheSave(s.user.id, rows2[0]); return rows2[0]; }
      }
    } catch (e2) {}
    const cachedAfterConflict = _tierCacheLoad(s.user.id);
    if (cachedAfterConflict) { window._myTier = cachedAfterConflict; return cachedAfterConflict; }
    window._myTier = null;
    return null;
  } catch (e) {
    // No network at all (offline page load/reload) — distinct from the
    // `!r.ok` branch above, which is a real server-confirmed rejection and
    // correctly nulls out. A network failure here just means we can't ask
    // right now; falling back to the last known-good tier keeps the
    // local-staging commands (/დიალოგი, /მენიუ, /ლეგენდა, todo-toggle)
    // usable through an offline reload instead of silently demoting to
    // visitor and locking someone out of their own queued edits. Real
    // writes still go through _authHeaders() with the real access token,
    // so an actually-expired/invalid session still fails at sync time
    // regardless of this cache — see scope-offline-viewer.md §2.
    const cached = _tierCacheLoad(s.user.id);
    if (cached) { window._myTier = cached; return cached; }
    if (typeof toast === 'function') toast('✗ tier load exception: ' + e.message);
    window._myTier = null;
    return null;
  }
}
window.myRealTier = function () { return window._myTier ? window._myTier.tier : 'visitor'; };

// ── Magic-Link → dialogue flag bridge ──────────────────────────────────────
// Purely narrative: sets a unlock.js flag mirroring the person's tier, so
// dialogue branches (canTrigger/completeDialog) can react to "ვინაა ეს
// ადამიანი" without any privileged action ever depending on it (see
// scope-command-access-and-flag-trigger.md, ნაწილი 2). shadow_admin has no
// entry — /რეჟიმი already covers that visibility, no flag needed.
var _TIER_FLAG_MAP = {
  visitor:   'სტუმარი',
  caretaker: 'მეურვე',
  resident:  'მაცხოვრებელი'
};

// Safe to call on every _authBoot() (fresh magic-link verify AND silent
// session refresh): flagSet() on a tier name now writes to unlock.js's
// exclusive single-value tier store, so this both (a) never re-fires
// pointlessly once a tier is already reflected, and (b) correctly replaces
// the flag when the person's tier changes (e.g. caretaker → resident)
// instead of leaving the old tier flag stacked alongside the new one.
function _applyTierFlag() {
  if (!window._myTier) return;
  var flagName = _TIER_FLAG_MAP[window._myTier.tier];
  if (!flagName) return;
  if (typeof window.flagHas !== 'function' || typeof window.flagSet !== 'function') return;
  if (!window.flagHas(flagName)) window.flagSet(flagName);
}
window._applyTierFlag = _applyTierFlag;
// No dev-view-tier override anymore (removed — /რეჟიმი is free again):
// myTier() is now just an alias for the real tier.
window.myTier = function () { return window.myRealTier(); };
window.myUserId = function () { const s = _authGetSession(); return (s && s.user && s.user.id) || null; };
window.myDisplayName = function () {
  return (window._myTier && window._myTier.display_name) || localStorage.getItem('mdelo_nick') || 'მოგზაური';
};
// tier-order check used by dialogue buttons / menu gating — e.g. _tierAtLeast('resident')
window._tierAtLeast = function (min) { return (_TIER_RANK[window.myTier()] || 0) >= (_TIER_RANK[min] || 0); };

// Sets display_name on first login — replaces /nick for authenticated users.
// (Anonymous /nick in terminal.js is untouched for now; that consolidation
// is a separate, later step.)
window.setDisplayName = async function (name) {
  const s = _authGetSession();
  if (!s || !s.user || !name) return false;
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/user_tiers?user_id=eq.' + s.user.id, {
      method: 'PATCH',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHeaders()),
      body: JSON.stringify({ display_name: name })
    });
    if (r.ok && window._myTier) window._myTier.display_name = name;
    return r.ok;
  } catch (e) { return false; }
};

// shadow_admin only — returns [{ user_id, display_name, email, tier }, ...]
// for every account with a user_tiers row. Backed by the `list_users` SQL
// RPC (SECURITY DEFINER, joins auth.users for email — never exposed via
// plain PostgREST) which re-validates the caller is shadow_admin server-side;
// this client-side gate is just fail-fast, same pattern as macro @tier checks.
window.listUsers = async function () {
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/rpc/list_users', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, _authHeaders()),
      body: '{}'
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
    }
    return await r.json();
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// shadow_admin only — hard-deletes a logged-in user via the `delete_user` SQL
// RPC (SECURITY DEFINER, re-validates the caller server-side; the client-side
// tier gate in terminal.js is just fail-fast). confirm=false → preview only,
// nothing is deleted. Returns the RPC's jsonb ({ ok, mode, reason?, target,
// blocking_votes, will_delete, quorum }) — business refusals come back with
// ok:false AND a .reason; transport/HTTP errors come back as
// { ok:false, status, msg } with no .reason.
window.deleteUser = async function (email, confirm) {
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/rpc/delete_user', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, _authHeaders()),
      body: JSON.stringify({ p_email: String(email || ''), p_confirm: !!confirm })
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
    }
    return await r.json();
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// Refreshes the session if it's expired or about to be (within 60s). A
// tab left open longer than the access-token lifetime (~1h by default)
// would otherwise sit past expires_at with nothing re-checking it until
// the next full page load — isLoggedIn() would then wrongly report
// logged-out even though the refresh_token is still perfectly valid.
// Called once at boot, and then on a recurring timer (see the 'load'
// listener at the bottom of this file) so a long-lived tab never goes stale.
//
// CRITICAL #1: only a genuine server rejection wipes the session. A network
// failure while trying to refresh (offline, or just a bad moment to be
// reaching Supabase) must NOT sign the person out — the refresh_token
// itself is still perfectly valid, sitting untouched in localStorage; the
// only thing that failed was reaching the network just now. Wiping the
// session here would silently and permanently log someone out over a
// transient connectivity blip they may never even have noticed.
//
// CRITICAL #2: this function has FIVE independent call sites (boot, the
// 4-min timer, the boot-time pending-flush check, the burger-menu sync
// row's click handler, and the 'online' listener) — on a flaky/roaming
// connection it's entirely plausible for two of these to fire within
// milliseconds of each other, both reading the SAME refresh_token from
// localStorage. Supabase rotates refresh tokens on every use (single-use):
// whichever request completes first gets a new token pair and overwrites
// localStorage; the second request — already in flight with the now-
// stale token — comes back with a genuine "already used" rejection. That
// used to look identical to an actually-expired session and would wipe a
// perfectly good, just-renewed one moments after it was stored. The
// in-flight guard below collapses concurrent callers onto the SAME
// promise instead of each firing their own request.
let _authRefreshInFlight = null;
async function _authMaybeRefresh() {
  if (_authRefreshInFlight) return _authRefreshInFlight;
  const s = _authGetSession();
  if (!(s && s.refresh_token && s.expires_at < Date.now() + 60000)) return;
  _authRefreshInFlight = (async () => {
    const res = await _authRefresh(s.refresh_token);
    if (res.ok) _authStoreFromTokenResponse(res.data);
    else if (!res.network) _authSetSession(null); // real rejection (expired/revoked/reused) — only now sign out
    // res.network === true: leave the session untouched, try again next time
  })();
  try { await _authRefreshInFlight; }
  finally { _authRefreshInFlight = null; }
}

// Handles the ?token_hash=...&type=... redirect on load, or silently
// refreshes/restores an existing session. Awaited from
// window.addEventListener('load', ...) below, before anything that might
// want to know the person's tier.
async function _authBoot() {
  const params = new URLSearchParams(window.location.search);
  const tokenHash = params.get('token_hash');
  let data = null;
  if (tokenHash) {
    data = await _authVerifyTokenHash(tokenHash, params.get('type'));
    if (data) _authStoreFromTokenResponse(data);
    params.delete('token_hash');
    params.delete('type');
    const clean = window.location.pathname + (params.toString() ? '?' + params.toString() : '') + window.location.hash;
    history.replaceState(null, '', clean);
    if (typeof toast === 'function') toast(data ? '✓ ავტორიზებული ხარ' : '✗ login ბმული აღარ არის ვალიდური');
  } else {
    await _authMaybeRefresh();
  }
  // Load tier whenever a session EXISTS at all — not just when the access
  // token happens to still be time-valid right now. If we're offline and
  // the token expired since the last time this tab ran, _authMaybeRefresh()
  // above correctly left the refresh_token untouched (network failure ≠
  // real logout — see the comment on that function), but isLoggedIn()
  // will still (correctly) report false until a refresh actually succeeds.
  // Gating _authLoadTier() on isLoggedIn() here would mean its own
  // tier-cache fallback never even gets a chance to run — exactly the
  // "was shadow_admin earlier, offline a few hours later, back to being
  // asked to log in" symptom. _authLoadTier() itself still won't do
  // anything unsafe offline: its fetch either fails on the network (falls
  // back to the cached tier) or, if we're secretly online after all,
  // succeeds/fails on its own honest terms.
  const sess = _authGetSession();
  if (sess && sess.user) {
    await _authLoadTier();
    _applyTierFlag();
    // fresh login (token_hash just verified) + no name yet → apply the name
    // that was collected up-front at /ლოგინი time; only ask again if it's
    // not there (e.g. the magic link was opened on a different device)
    if (data && window._myTier && !window._myTier.display_name) {
      let name = null;
      try { name = localStorage.getItem('mdelo_pending_name'); } catch (e) {}
      if (!name) name = prompt('პირველად ხარ! რა გქვია? (ეს სახელი გამოჩნდება დიალოგებში)');
      if (name && name.trim()) await window.setDisplayName(name.trim());
      try { localStorage.removeItem('mdelo_pending_name'); } catch (e) {}
    }
  }
}
window._authBoot = _authBoot;

// ── link parser ──
function parseLinks(t) {
  let o = '', i = 0;
  while (i < t.length) {
    const s = t.indexOf('[[', i);
    if (s < 0) { o += t.slice(i); break; }
    o += t.slice(i, s);
    const e = t.indexOf(']]', s + 2);
    if (e < 0) { o += t.slice(s); break; }
    const inner2 = t.slice(s + 2, e);
    const p = inner2.indexOf('|');
    if (p < 0) { o += inner2; }
    else {
      const lbl = inner2.slice(0, p), url = inner2.slice(p + 1).trim();
      if (url.startsWith('menu:')) {
        const slug = url.slice(5).trim();
        o += '<a href="#" class="gm-link" data-menu-slug="' + _escAttr(slug) + '" style="color:#58a6ff;">' + lbl + '</a>';
      } else {
        const safe = (url.startsWith('http') || url.startsWith('//') || url.startsWith('/')) ? url : '#';
        o += '<a href="' + safe + '" target="_blank" style="color:#58a6ff;">' + lbl + '</a>';
      }
    }
    i = e + 2;
  }
  return o.replace(/\n/g, '<br>');
}

function _escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// ── leaf text markup ──
// # / ## / ### headings, "- " bullets (nesting = number of dashes), **bold**,
// *italic*, ***both***, plus the existing [[label|url]] / [[label|menu:slug]] links.
// Order: links are lifted out first (opaque tokens), the rest is HTML-escaped,
// then block rules (per line) and inline rules are applied. Text is ALWAYS escaped:
// nothing typed into a leaf can inject HTML. (parseLinks stays unchanged for
// the other callers — dialogues, todo labels.)
function _gmMkEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function _gmMkLink(inner) {
  const p = inner.indexOf('|');
  if (p < 0) return _gmMkEsc(inner);
  const lbl = _gmMkEsc(inner.slice(0, p)), url = inner.slice(p + 1).trim();
  if (url.startsWith('menu:')) {
    return '<a href="#" class="gm-link" data-menu-slug="' + _escAttr(url.slice(5).trim()) + '" style="color:#58a6ff;">' + lbl + '</a>';
  }
  const safe = (url.startsWith('http') || url.startsWith('//') || url.startsWith('/')) ? url : '#';
  return '<a href="' + _escAttr(safe) + '" target="_blank" rel="noopener noreferrer" style="color:#58a6ff;">' + lbl + '</a>';
}
function _gmMkInline(line, links) {
  let t = _gmMkEsc(line);
  // content may not start/end with a space or "*", so an unclosed marker stays a plain symbol
  t = t.replace(/\*\*\*([^\s*]|[^\s*].*?[^\s*])\*\*\*/g, '<strong><em>$1</em></strong>')
       .replace(/\*\*([^\s*]|[^\s*].*?[^\s*])\*\*/g, '<strong>$1</strong>')
       .replace(/\*([^\s*]|[^\s*].*?[^\s*])\*/g, '<em>$1</em>');
  return t.replace(/\u0001(\d+)\u0002/g, function (_, n) { return links[+n] || ''; });
}
// -> { html, block }. block=false: plain run of lines (legacy layout, <br>-joined).
function _gmRenderMarkup(text, prefixHtml) {
  let pre = prefixHtml || '';  // already-escaped html, goes inside the FIRST block only
  const links = [];
  const src = String(text == null ? '' : text).replace(/[\u0001\u0002]/g, '');
  let out = '', i = 0;
  while (i < src.length) {
    const st = src.indexOf('[[', i);
    if (st < 0) { out += src.slice(i); break; }
    out += src.slice(i, st);
    const e = src.indexOf(']]', st + 2);
    if (e < 0) { out += src.slice(st); break; }
    links.push(_gmMkLink(src.slice(st + 2, e)));
    out += '\u0001' + (links.length - 1) + '\u0002';
    i = e + 2;
  }
  let hasBlock = false;
  const rows = out.split('\n').map(function (ln) {
    const raw = ln.replace(/\s+$/, '');
    let m = /^(#{1,3})\s+(\S.*)$/.exec(raw);
    if (m) { hasBlock = true; return { k: 'h', lvl: m[1].length, t: m[2].replace(/\s+#+\s*$/, '') || m[2] }; }
    m = /^(-+)\s+(\S.*)$/.exec(raw);
    if (m) { hasBlock = true; return { k: 'li', lvl: Math.min(m[1].length, 4), t: m[2] }; }
    return { k: 'p', t: ln };
  });
  if (!hasBlock) return { html: rows.map(function (r) { return _gmMkInline(r.t, links); }).join('<br>'), block: false };
  const parts = []; let run = [];
  function flush() {
    while (run.length && !run[0].trim()) run.shift();
    while (run.length && !run[run.length - 1].trim()) run.pop();
    if (run.length) { parts.push('<div class="gm-mk-p">' + pre + run.map(function (t) { return _gmMkInline(t, links); }).join('<br>') + '</div>'); pre = ''; }
    run = [];
  }
  // consecutive "- " rows form one list; the number of dashes is the depth (clamped to 1..4,
  // a jump deeper than one level attaches to the deepest open item) → nested containers so CSS can draw connector lines
  let list = [];
  function flushList() {
    if (!list.length) return;
    const roots = [], stack = [];
    list.forEach(function (r) {
      const node = { t: r.t, kids: [] };
      const depth = Math.min(r.lvl, stack.length + 1);
      stack.length = depth - 1;
      (depth > 1 ? stack[depth - 2].kids : roots).push(node);
      stack.push(node);
    });
    function li(n, sub) {
      const row = '<div class="gm-mk-row">' + pre + _gmMkInline(n.t, links) + '</div>'; pre = '';
      return '<div class="gm-mk-li' + (sub ? ' gm-mk-sub' : '') + '">' + row +
        (n.kids.length ? '<div class="gm-mk-kids">' + n.kids.map(function (k) { return li(k, true); }).join('') + '</div>' : '') + '</div>';
    }
    parts.push('<div class="gm-mk-ul">' + roots.map(function (n) { return li(n, false); }).join('') + '</div>');
    list = [];
  }
  rows.forEach(function (r) {
    if (r.k === 'li') { flush(); list.push(r); return; }
    if (r.k === 'p') { flushList(); run.push(r.t); return; }
    flush(); flushList();
    parts.push('<div class="gm-mk-h gm-mk-h' + r.lvl + '">' + pre + _gmMkInline(r.t, links) + '</div>');
    pre = '';
  });
  flushList();
  flush();
  return { html: parts.join(''), block: true };
}
window._gmRenderMarkup = _gmRenderMarkup;

// Styles injected here: index.html is regenerated by the editor export.
(function () {
  if (document.getElementById('gmMarkupStyles')) return;
  var st = document.createElement('style');
  st.id = 'gmMarkupStyles';
  st.textContent =
    '.gm-mk-h{font-weight:700;line-height:1.3;color:rgba(230,237,243,0.95);margin:0.5em 0 0.15em;}' +
    '.gm-mk-h1{font-size:1.35em;}.gm-mk-h2{font-size:1.15em;}.gm-mk-h3{font-size:1em;}' +
    '.gm-mk-p{margin:0.2em 0;}' +
    '.gm-mk-ul{margin:0.2em 0;}' +
    '.gm-mk-row{position:relative;padding-left:16px;line-height:1.4;}' +
    '.gm-mk-row::before{content:\'\';position:absolute;left:0;top:calc(0.7em - 3px);width:6px;height:6px;box-sizing:border-box;border-radius:50%;background:currentColor;opacity:0.75;}' +
    '.gm-mk-sub>.gm-mk-row::before{background:none;border:1.5px solid currentColor;}' +
    '.gm-mk-li{position:relative;padding-top:0.1em;padding-bottom:0.1em;}' +
    '.gm-mk-kids{margin-left:3px;}' +
    '.gm-mk-sub{padding-left:14px;}' +
    '.gm-mk-sub::before{content:\'\';position:absolute;left:0;top:0;width:13px;height:0.8em;border-left:1px solid rgba(180,190,200,0.28);border-bottom:1px solid rgba(180,190,200,0.28);}' +
    '.gm-mk-sub::after{content:\'\';position:absolute;left:0;top:0.8em;bottom:0;border-left:1px solid rgba(180,190,200,0.28);}' +
    '.gm-mk-sub:last-child::after{display:none;}' +
    '.gm-mk-h:first-child,.gm-mk-p:first-child,.gm-mk-ul:first-child{margin-top:0;}';
  document.head.appendChild(st);
})();

/* slug -> {id, nodes, path} resolved from _gmCfg.menu, built lazily and cached.
   nodes/path here mean: the siblings array + breadcrumb path TO the panel containing this node
   (mirrors what _gmShowPanel/_gmOpenOverlay expect). */
var _gmSlugCache = null;
function _gmSlugify(title) {
  return (title || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[|[\]#]/g, '');
}
function _gmBuildSlugIndex() {
  const index = new Map(); // slug -> {node, nodes, path}
  const seen  = new Map(); // base slug -> count
  // Slugs are stable cross-reference ids ([[label|menu:slug]] links) — they
  // must not shift when the visitor's display language changes, so always
  // derive from .ka specifically, never through _i18n/_mdeloLang.
  const kaTitle = (f) => (typeof f === 'string') ? f : ((f && f.ka) || '');
  function walk(nodes, path) {
    nodes.forEach(node => {
      const base  = _gmSlugify(kaTitle(node.title)) || node.id;
      const count = (seen.get(base) || 0) + 1;
      seen.set(base, count);
      const slug  = count === 1 ? base : base + '-' + count;
      index.set(slug, { node, nodes, path });
      if (node.children && node.children.length) {
        walk(node.children, [...path, _gmPathEntry(node)]);
      }
    });
  }
  walk((_gmCfg && _gmCfg.menu) || [], []);
  return index;
}
function _gmResolveSlug(slug) {
  if (!_gmCfg) _gmCfg = _CFG;
  if (!_gmSlugCache) _gmSlugCache = _gmBuildSlugIndex();
  return _gmSlugCache.get(slug) || null;
}
/* Navigate to a menu node by slug — opens the burger menu if closed, then drills/overlays to it. */
function _gmGoToSlug(slug) {
  const hit = _gmResolveSlug(slug);
  if (!hit) { toast('⚠️ მენიუს ბმული ვერ მოიძებნა'); return; }
  const gm = document.getElementById('gameMenu');
  if (!gm.classList.contains('open')) {
    gm.classList.add('open');
    wrap.style.overflow = 'hidden';
    if (!window._cfgLoaded) { window._cfgLoaded = true; _gmCfg = _CFG; }
  }
  const hasChildren = hit.node.children && hit.node.children.length > 0;
  if (hasChildren) {
    _gmShowPanel(hit.node.children, [...hit.path, _gmPathEntry(hit.node)]);
  } else {
    _gmOpenLeaf(hit.node, hit.nodes, hit.path);
  }
}
// global click dispatcher for internal menu links rendered by parseLinks
document.addEventListener('click', e => {
  const a = e.target.closest('.gm-link');
  if (!a) return;
  e.preventDefault();
  _gmGoToSlug(a.getAttribute('data-menu-slug'));
});

// ── hotspot click dispatcher ──
wrap.addEventListener('click', e => {
  if (e.target.closest('#menuBtn') || e.target.closest('#gameMenu')) return;
  const hs = e.target.closest('.hotspot');
  if (hs && !hs.classList.contains('no-interact')) {
    closeHsPopup(); closeAreaPopup();
    if (typeof closeTerm === 'function' && typeof _tmOpen !== 'undefined' && _tmOpen) closeTerm();
    if (hs.classList.contains('hs-area')) {
      const t = hs.dataset.title || '', grp = hs.dataset.group || '';
      // a filled area already reads visually from the overlay tile itself — the blink outline
      // would just be a redundant yellow border on top of it, so skip it (popup still opens)
      const frow = { fill_tile_id: hs.dataset.fillTile || null, fill_days: +hs.dataset.fillDays || 0, filled_at: hs.dataset.filledAt || '' };
      const fillExp = hs.dataset.fillTile && typeof window._areaFillExpiry === 'function' ? window._areaFillExpiry(frow) : null;
      const filled = fillExp != null && fillExp > Date.now();
      if (!filled) blinkAreasByGroupOrTitle(grp, t);
      // whole days left, rounded up so "დარჩა: 1 დღე" never reads as already-expired
      const daysLeft = filled ? Math.max(1, Math.ceil((fillExp - Date.now()) / 86400000)) : null;
      if (t) openAreaPopup(_areaDisp(hs, 'title') || t, _areaDisp(hs, 'tooltip'), daysLeft);
    } else {
      const oi = hs.dataset.oi;
      const cid = hs.dataset.objId;
      const objData = (oi != null && _OBJS[+oi]) ? _OBJS[+oi]
                     : (cid && window._consoleObjs.has(cid)) ? window._consoleObjs.get(cid) : null;
      const displayTitle = _objDisplayName(objData) || hs.dataset.title || '';
      const _dlgId = hs.dataset.dialogId;
      const _dlgEntry = (_dlgId && window.DIALOGS) ? window.DIALOGS[_dlgId] : null;
      if (_dlgEntry && typeof canTrigger === 'function' && !canTrigger(_dlgEntry)) return;
      _dlgActive = _dlgEntry || null;
      openHsPopup(hs, displayTitle, hs.dataset.tooltip || '', objData);
    }
    return;
  }
  if (!e.target.closest('#hsPopup') && !e.target.closest('#areaPopup')) {
    closeHsPopup(); closeAreaPopup();
  }
});

// ── object marker blink ──
let _objBlinkRaf = null, _objBlinkMarker = null;
function _startObjBlink(el) {
  _stopObjBlink();
  var _mk = el.querySelector('.hs-marker');
  var _dt = el.querySelector('.hs-dot');
  _objBlinkMarker = (_mk && _mk.style.display !== 'none') ? _mk : _dt;
  if (!_objBlinkMarker) return;
  let t = 0;
  function frame() {
    t += 0.06;
    const s = (1.2 + 0.3 * Math.sin(t * 3)).toFixed(2);
    const a = (0.7 + 0.3 * Math.sin(t * 3)).toFixed(2);
    _objBlinkMarker.style.transform = 'translate(-50%,-50%) scale(' + s + ')';
    _objBlinkMarker.style.opacity = a;
    _objBlinkRaf = requestAnimationFrame(frame);
  }
  frame();
}
function _stopObjBlink() {
  if (_objBlinkRaf) { cancelAnimationFrame(_objBlinkRaf); _objBlinkRaf = null; }
  if (_objBlinkMarker) {
    _objBlinkMarker.style.transform = 'translate(-50%,-50%) scale(1)';
    _objBlinkMarker.style.opacity = '1';
    _objBlinkMarker = null;
  }
}

// ── popups ──
function closeHsPopup() {
  const p = document.getElementById('hsPopup');
  p.classList.remove('show'); p.style.display = 'none';
  wrap.style.overflow = 'auto'; _stopObjBlink();
  _dlgNodes = {}; _dlgObj = null;
}
// Popup text for an area: en override when the visitor language is en and one exists,
// otherwise the ka text. (data-title itself stays ka — it is the lookup key.)
function _areaDisp(el, key) {
  var en = (typeof _mdeloLang !== 'undefined' && _mdeloLang === 'en') ? (el.getAttribute('data-' + key + '-en') || '') : '';
  return en || el.getAttribute('data-' + key) || '';
}
function openAreaPopup(title, tip, daysLeft) {
  closeHsPopup();
  document.getElementById('areaPopupTitle').textContent = title || '';
  const tipEl = document.getElementById('areaPopupTip');
  tipEl.textContent = tip || ''; tipEl.style.display = tip ? '' : 'none';
  // fill overlay countdown — only shown when the area currently has an active fill (daysLeft set)
  const expEl = document.getElementById('areaPopupExpiry');
  if (expEl) {
    if (daysLeft != null) { expEl.textContent = 'დარჩა: ' + daysLeft + ' დღე.'; expEl.style.display = ''; }
    else { expEl.textContent = ''; expEl.style.display = 'none'; }
  }
  const pop = document.getElementById('areaPopup');
  const pw = Math.min(window.innerWidth * 0.88, 320);
  pop.style.cssText = 'left:' + ((window.innerWidth - pw) / 2) + 'px;top:' + Math.max(60, (window.innerHeight - 180) / 2) + 'px;max-width:' + pw + 'px;';
  pop.classList.add('show');
}
function closeAreaPopup() {
  document.getElementById('areaPopup').classList.remove('show');
  if (_areaHlCanvas) { _areaHlCanvas.remove(); _areaHlCanvas = null; }
}

// ── area blink outline ──
var _areaHlCanvas = null;
function _tracePoly(cells, TS) {
  const edgeSet = new Set();
  const norm = (x1,y1,x2,y2) => x1<x2||(x1===x2&&y1<y2)?x1+','+y1+','+x2+','+y2:x2+','+y2+','+x1+','+y1;
  cells.forEach(key => {
    const [r,cc] = key.split(',').map(Number);
    const px=cc*TS, py=r*TS;
    if (!cells.has(r+','+(cc-1))) edgeSet.add(norm(px,py,px,py+TS));
    if (!cells.has(r+','+(cc+1))) edgeSet.add(norm(px+TS,py,px+TS,py+TS));
    if (!cells.has((r-1)+','+cc)) edgeSet.add(norm(px,py,px+TS,py));
    if (!cells.has((r+1)+','+cc)) edgeSet.add(norm(px,py+TS,px+TS,py+TS));
  });
  const edges = [...edgeSet].map(s=>s.split(',').map(Number));
  const adj = new Map();
  edges.forEach(([x1,y1,x2,y2],i) => {
    const k1=x1+','+y1, k2=x2+','+y2;
    if (!adj.has(k1)) adj.set(k1,[]);
    if (!adj.has(k2)) adj.set(k2,[]);
    adj.get(k1).push(i); adj.get(k2).push(i);
  });
  const used = new Set(), polys = [];
  for (let si=0; si<edges.length; si++) {
    if (used.has(si)) continue;
    const [sx,sy] = [edges[si][0],edges[si][1]];
    let cx=sx, cy=sy, ci=si;
    const poly = [];
    do {
      used.add(ci);
      const [x1,y1,x2,y2]=edges[ci];
      poly.push([cx,cy]);
      [cx,cy] = (x1===cx&&y1===cy)?[x2,y2]:[x1,y1];
      const nb=(adj.get(cx+','+cy)||[]).find(i=>!used.has(i));
      if (nb===undefined) break;
      ci=nb;
    } while (cx!==sx||cy!==sy);
    if (poly.length>=3) polys.push(poly);
  }
  return polys;
}
function _drawRounded(ctx, poly, R) {
  ctx.beginPath();
  const n=poly.length;
  for (let i=0; i<n; i++) {
    const prev=poly[(i-1+n)%n], curr=poly[i], next=poly[(i+1)%n];
    const dx1=curr[0]-prev[0], dy1=curr[1]-prev[1];
    const dx2=next[0]-curr[0], dy2=next[1]-curr[1];
    const l1=Math.sqrt(dx1*dx1+dy1*dy1)||1, l2=Math.sqrt(dx2*dx2+dy2*dy2)||1;
    const r=Math.min(R,l1/2,l2/2);
    const p1x=curr[0]-r*dx1/l1, p1y=curr[1]-r*dy1/l1;
    if (i===0) ctx.moveTo(p1x,p1y); else ctx.lineTo(p1x,p1y);
    ctx.arcTo(curr[0],curr[1],curr[0]+r*dx2/l2,curr[1]+r*dy2/l2,r);
  }
  ctx.closePath(); ctx.stroke();
}
function _doBlink(els) {
  if (!els.length) return;
  const TS=_TS;
  const cells=new Set();
  els.forEach(el => {
    const ox=+el.dataset.ox,oy=+el.dataset.oy,ow=+el.dataset.ow,oh=+el.dataset.oh;
    for (let r=0;r<Math.round(oh/TS);r++)
      for (let cc=0;cc<Math.round(ow/TS);cc++)
        cells.add((Math.round(oy/TS)+r)+','+(Math.round(ox/TS)+cc));
  });
  const polys=_tracePoly(cells,TS);
  if (!polys.length) return;
  if (_areaHlCanvas) { _areaHlCanvas.remove(); _areaHlCanvas=null; }
  const ov=document.createElement('canvas');
  ov.width=_W; ov.height=_H;
  ov.style.cssText='position:absolute;top:0;left:0;pointer-events:none;z-index:15;';
  inner.appendChild(ov);
  const ctx=ov.getContext('2d');
  const R=Math.max(4,TS*0.25);
  ctx.lineWidth=2.5; ctx.lineCap='round'; ctx.lineJoin='round';
  function draw(alpha) {
    ctx.clearRect(0,0,ov.width,ov.height);
    if (alpha<=0) return;
    ctx.strokeStyle='rgba(255,220,80,'+alpha.toFixed(2)+')';
    polys.forEach(p=>_drawRounded(ctx,p,R));
  }
  const PULSE=550; let start=null, phase=0;
  function frame(ts) {
    if (!start) start=ts;
    const t=Math.min((ts-start)/PULSE,1);
    draw(phase%2===0?t:1-t);
    if (t<1) { requestAnimationFrame(frame); return; }
    phase++;
    if (phase<6) { start=null; requestAnimationFrame(frame); return; }
    // blink done — keep persistent at low alpha
    draw(0.45);
    _areaHlCanvas=ov;
  }
  requestAnimationFrame(frame);
}
function blinkAreasByGroupOrTitle(grp, title) {
  let els = grp ? [...document.querySelectorAll('.hs-area[data-group="' + grp + '"]')] : [];
  if (!els.length && title) els = [...document.querySelectorAll('.hs-area[data-title="' + title + '"]')];
  _doBlink(els);
}
// Navigate to a named area or hotspot — shared by btn.area and goToArea
function _gotoNamedLocation(title) {
  var aEls = document.querySelectorAll('.hs-area[data-title="' + title + '"]');
  if (aEls.length) { fitAreas(title); blinkAreasByGroupOrTitle('', title); return; }

  // try exact data-title match — prefer instance with dialogue
  var _cands = document.querySelectorAll('.hotspot[data-title="' + title + '"]');
  var hs = null;
  for (var _j = 0; _j < _cands.length; _j++) {
    var _cOi = +(_cands[_j].dataset.oi);
    if (typeof _OBJS !== 'undefined' && _OBJS[_cOi] && _OBJS[_cOi].dialogue && _OBJS[_cOi].dialogue.length) {
      hs = _cands[_j]; break;
    }
  }
  if (!hs && _cands.length) hs = _cands[0];

  // fallback: search by obj.lb or obj.title (renamed objects)
  if (!hs && typeof _OBJS !== 'undefined') {
    for (var _i = 0; _i < _OBJS.length; _i++) {
      if (_OBJS[_i] && (_lbMatches(_OBJS[_i].lb, title) || _lbMatches(_OBJS[_i].title, title))) {
        hs = document.querySelector('.hotspot[data-oi="' + _i + '"]');
        if (hs) break;
      }
    }
  }

  if (hs) {
    var ox = +(hs.dataset.ox || 0), oy = +(hs.dataset.oy || 0);
    var ow = +(hs.dataset.ow || 64),  oh = +(hs.dataset.oh || 64);
    wrap.scrollLeft = (ox + ow / 2) * scale - wrap.clientWidth  / 2;
    wrap.scrollTop  = (oy + oh / 2) * scale - wrap.clientHeight / 2;
  }
}

function fitAreas(title) {
  const els = [...document.querySelectorAll('.hs-area[data-title="' + title + '"]')];
  if (!els.length) return;
  let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
  els.forEach(el => {
    const ox = +el.dataset.ox, oy = +el.dataset.oy, ow = +el.dataset.ow, oh = +el.dataset.oh;
    minX = Math.min(minX, ox); minY = Math.min(minY, oy);
    maxX = Math.max(maxX, ox + ow); maxY = Math.max(maxY, oy + oh);
  });
  const PAD = 80, sw = wrap.clientWidth - PAD * 2, sh = wrap.clientHeight - PAD * 2;
  const z = Math.min(sw / (maxX - minX || 1), sh / (maxY - minY || 1), 4);
  applyScale(Math.max(0.2, z), wrap.clientWidth / 2, wrap.clientHeight / 2);
  const cx = (minX + (maxX - minX) / 2) * scale, cy = (minY + (maxY - minY) / 2) * scale;
  let n = 0;
  (function go() { wrap.scrollLeft = cx - wrap.clientWidth / 2; wrap.scrollTop = cy - wrap.clientHeight / 2; if (++n < 6) setTimeout(go, 120); })();
}

// ── game menu (drill-down) ──
var _gmCfg = null;

// ── offline/queue status row ────────────────────────────────────────────
// A persistent row, always visible whenever the burger menu is open (not
// just a one-off toast at save-time) — someone can easily close the
// terminal after an offline edit and never think to check again whether
// it actually synced. Sits right under the breadcrumb, same "row card"
// visual language as the existing gm-progress-row items, so it reads as
// part of the menu rather than a bolted-on banner. Click = manual sync
// (same refresh-then-flush sequence as /სინქრონიზაცია).
function _gmEnsureSyncStatusEl() {
  var el = document.getElementById('gmSyncStatus');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'gmSyncStatus';
  // small pill pinned to the bottom-left of the screen: position:fixed takes NO room in the menu, so the
  // breadcrumb stays on the same line as ‹ ✕ (a flow element above it used to push the names down)
  el.style.cssText = 'display:none;position:fixed;left:12px;bottom:calc(4px + env(safe-area-inset-bottom,0px));z-index:41;' +
    'align-items:center;gap:6px;padding:5px 11px;font-size:12px;line-height:1.2;border-radius:14px;cursor:pointer;' +
    'max-width:calc(100vw - 24px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:opacity .15s;';
  if (!document.getElementById('gmSyncStatusCss')) {
    var st = document.createElement('style'); st.id = 'gmSyncStatusCss';
    st.textContent = '#gameMenu.ov-open #gmSyncStatus{display:none !important;}';   // hidden while a full-screen panel is open
    document.head.appendChild(st);
  }
  var bc = document.getElementById('gmBreadcrumb');
  var panel = document.getElementById('gmPanel');
  if (bc && bc.parentNode) bc.parentNode.insertBefore(el, bc);
  else if (panel && panel.parentNode) panel.parentNode.insertBefore(el, panel);
  el.onclick = function () {
    var _rej = (typeof window.pendingRejectedList === 'function') ? window.pendingRejectedList() : [];
    if (_rej.length && window.pendingCount() === 0) {   // only rejected entries are left: show why, then clear
      if (typeof toast === 'function') toast('✗ უარყოფილი: ' + _rej.map(function (x) { return (x.entry && x.entry.label || '?') + ' (' + x.status + (x.msg ? ' ' + x.msg : '') + ')'; }).join('; ').slice(0, 300));
      window.pendingRejectedClear();
      return;
    }
    if (!navigator.onLine || typeof window.pendingFlush !== 'function' || window.pendingCount() === 0) return;
    el.style.opacity = '0.5';
    (async () => {
      if (typeof _authMaybeRefresh === 'function') await _authMaybeRefresh();
      if (typeof window.isLoggedIn === 'function' && !window.isLoggedIn()) {
        if (typeof toast === 'function') toast('სესია ვადაგასულია — /ლოგინი ტერმინალში');
        _gmUpdateSyncStatus();
        return;
      }
      await window.pendingFlush();
      _gmUpdateSyncStatus();
    })();
  };
  return el;
}
function _gmUpdateSyncStatus() {
  var el = _gmEnsureSyncStatusEl();
  var n = (typeof window.pendingCount === 'function') ? window.pendingCount() : 0;
  var offline = !navigator.onLine;
  var nRej = (typeof window.pendingRejectedList === 'function') ? window.pendingRejectedList().length : 0;
  el.style.opacity = '1';
  if (!n && !offline && !nRej) { el.style.display = 'none'; return; }
  el.style.display = 'flex';
  if (!n && !offline && nRej) {
    el.style.background = 'rgba(110,30,30,0.92)'; el.style.color = '#f87171'; el.style.cursor = 'pointer';
    el.textContent = '⚠ ' + nRej + ' უარყოფილი — დააჭირე';
    return;
  }
  if (offline && n) {
    el.style.background = 'rgba(110,60,10,0.92)'; el.style.color = '#ffb066'; el.style.cursor = 'default';
    el.textContent = '📴 ოფლაინ · ' + n + ' რიგში';
  } else if (offline) {
    el.style.background = 'rgba(40,40,40,0.92)'; el.style.color = '#aaa'; el.style.cursor = 'default';
    el.textContent = '📴 ოფლაინ';
  } else {
    el.style.background = 'rgba(20,80,45,0.92)'; el.style.color = '#4ade80'; el.style.cursor = 'pointer';
    el.textContent = '↑ ' + n + ' დასინქრონება — დააჭირე';
  }
}
window.addEventListener('offline', _gmUpdateSyncStatus);

function toggleMenu() {
  const gm = document.getElementById('gameMenu');
  const open = gm.classList.toggle('open');
  wrap.style.overflow = open ? 'hidden' : 'auto';
  if (!open) {
    gm.classList.remove('ov-open');
    document.getElementById('gmOverlay').classList.remove('open');
  }
  if (open) _gmUpdateSyncStatus();
  if (open && !window._cfgLoaded) {
    window._cfgLoaded = true;
    _gmCfg = _CFG;
    _gmShowPanel((_CFG.menu || []), []);
  }
}

/* path = [{title, nodes}] — each entry is a node already entered; `nodes` = its children array (siblings shown at that level).
   Root level is path = []. */
// ── leaf items as separate titled rows ──
// A leaf's items (text / todo) are listed by TITLE (= the item's first line, or the
// todo list's name) and each opens alone; the title joins the title bar next to the
// section name. A todo WITHOUT children is a slider (0..100%): its row shows the bar
// and tapping it opens the slider view. (Legacy "progress" items are read as sliders.)
function _gmNormItem(item) {
  if (typeof item === 'string') return { type: 'text', emoji: '•', label: item };
  return (item && item.type === 'progress') ? Object.assign({}, item, { type: 'todo' }) : item;   // legacy indicator -> slider
}
// breadcrumb entry for a node we have entered; `go` (optional) overrides the default "show its children panel"
function _gmPathEntry(node) { return { title: _i18n(node.title) || '', icon: node.icon || '', nodes: node.children || [], node: node }; }
function _gmPlainTitle(line) {
  return String(line || '').replace(/\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g, '$1')
    .replace(/^\s*#{1,3}\s+/, '').replace(/^\s*-+\s+/, '').replace(/\s+#+\s*$/, '')
    .replace(/\*\*\*|\*\*|\*/g, '').trim();
}
function _gmSplitFirst(text) {
  const lines = String(text || '').split('\n');
  let i = 0; while (i < lines.length && !lines[i].trim()) i++;
  if (i >= lines.length) return { first: '', rest: '' };
  return { first: lines[i], rest: lines.slice(i + 1).join('\n').replace(/^\n+/, '') };
}
// claimers anywhere in this todo's subtree, for the list row: "👤 name" or "👤 name +2"
function _gmClaimTag(it) {
  const ini = it.init && it.init.id ? it.init : null;   // creator of the todo, if recorded
  const names = [];
  if (_gmClaimState.size) (function walk(n) {
    const c = n.id ? _gmClaimState.get(n.id) : null;
    if (c && !(ini && c.by === ini.id)) { const nm = c.name || '?'; if (names.indexOf(nm) < 0) names.push(nm); }
    (n.children || []).forEach(walk);
  })(it);
  if (!ini) {   // no initiator on record: old format (👤 first claimer +N)
    if (!names.length) return '';
    return '👤 ' + names[0] + (names.length > 1 ? ' +' + (names.length - 1) : '') + '  ';
  }
  return '⭐ ' + (ini.name || '?') + '  ' + (names.length ? '🤝 ' + names[0] + (names.length > 1 ? ' +' + (names.length - 1) : '') + '  ' : '');
}
// -> { icon, title, meta, bodyItem } ; bodyItem = what the opened view renders
function _gmItemInfo(it) {
  if (it.type === 'todo') {
    const kids = !!(it.children && it.children.length);
    if (!kids) return { icon: it.emoji || '📊', title: _gmPlainTitle(_i18n(it.label) || '') || '(უსახელო)', meta: _gmClaimTag(it) + _gmSliderValue(it) + '%', bodyItem: it };
    const c = kids ? _gmTodoCount(it) : null;
    return { icon: _gmTodoIsDone(it) ? '✅' : '⬜', title: _gmPlainTitle(_i18n(it.label) || '') || '(უსახელო)',
             meta: _gmClaimTag(it) + (kids ? c.done + '/' + c.total : ''), bodyItem: it };
  }
  let first = '', body = it, hasBody = false;
  if (it.segments && it.segments.length) {
    const si = it.segments.findIndex(seg => seg.type === 'text' && (_i18n(seg.value) || '').trim());
    if (si >= 0) {
      const sp = _gmSplitFirst(_i18n(it.segments[si].value));
      first = sp.first;
      const segs = it.segments.map((seg, i) => i === si ? Object.assign({}, seg, { value: sp.rest }) : seg);
      body = Object.assign({}, it, { segments: segs });
    }
    hasBody = body.segments.some(seg => (seg.type === 'text' && (_i18n(seg.value) || '').trim()) || seg.type === 'files');
  } else {
    const sp = _gmSplitFirst(_i18n(it.label) || '');
    first = sp.first;
    body = Object.assign({}, it, { label: sp.rest });
    hasBody = !!sp.rest.trim();
  }
  if (!hasBody) body = { type: 'text', label: first };   // one-line item: the opened view shows that line
  return { icon: it.emoji || '•', title: _gmPlainTitle(first) || '(უსახელო)', meta: '', bodyItem: body };
}
// ‹ back button, fixed next to the ✕ (top-right). One level up = same as tapping the previous crumb.
// Created from JS so the viewer.html / index.html templates stay untouched.
function _gmEnsureBackBtn() {
  let b = document.getElementById('gmBackBtn');
  if (b) return b;
  const gm = document.getElementById('gameMenu');
  if (!gm) return null;
  const st = document.createElement('style');
  // ‹ is a bare glyph (no circle), the same colour/size as ✕ and tucked right next to it; ✕ and ‹ share
  // one top/height so they sit on one line, and both are raised a few px to line up with the breadcrumb text.
  st.textContent =
    '.gmClose,.gmBack{top:5px;height:30px;}' +
    '.gmBack{position:fixed;right:27px;z-index:41;width:28px;padding:0;border:none;background:none;' +
    'color:rgba(139,148,158,0.8);font-size:26px;line-height:1;cursor:pointer;display:none;align-items:center;justify-content:center;}' +
    '.gmBack.on{display:flex;}#gameMenu.ov-open .gmBack{display:none;}';
  document.head.appendChild(st);
  b = document.createElement('button');
  b.id = 'gmBackBtn'; b.className = 'gmBack'; b.type = 'button';
  b.textContent = '‹'; b.setAttribute('aria-label', 'უკან');
  gm.appendChild(b);
  return b;
}
function _gmDrawBc(path) {
  const bc = document.getElementById('gmBreadcrumb');
  const back = _gmEnsureBackBtn();
  if (path.length === 0) {
    bc.innerHTML = '';
    bc.classList.remove('visible');
    bc.style.paddingRight = '';
    if (back) back.classList.remove('on');
    return;
  }
  bc.classList.add('visible');
  bc.style.paddingRight = '70px';   // clear the fixed ‹ and ✕
  if (back) {
    back.classList.add('on');
    back.onclick = () => {
      const k = path.length - 2;   // previous crumb; -1 = the menu root
      if (k < 0) { _gmShowPanel((_gmCfg.menu || []), []); return; }
      const p = path[k];
      if (p.go) p.go(); else _gmShowPanel(p.nodes, path.slice(0, k + 1));
    };
  }
  bc.innerHTML = '';
  const root = document.createElement('span');
  root.className = 'gm-bc-part';
  root.textContent = _i18n((_gmCfg && _gmCfg.title)) || '☰';
  root.onclick = () => _gmShowPanel((_gmCfg.menu || []), []);
  bc.appendChild(root);
  path.forEach((p, i) => {
    const sep = document.createElement('span'); sep.className = 'gm-bc-sep'; sep.textContent = '/'; bc.appendChild(sep);
    const part = document.createElement('span');
    const isLast = (i === path.length - 1);
    part.className = 'gm-bc-part' + (isLast ? ' current' : '');
    part.textContent = (p.icon ? p.icon + ' ' : '') + p.title;
    if (!isLast) part.onclick = p.go ? p.go : () => _gmShowPanel(p.nodes, path.slice(0, i + 1));
    bc.appendChild(part);
  });
  requestAnimationFrame(() => { bc.scrollLeft = bc.scrollWidth; });
}
function _gmShowItem(it, info, crumbPath) {
  const panel = document.getElementById('gmPanel');
  panel.innerHTML = '';
  _gmDrawBc(crumbPath);
  const wrap = document.createElement('div'); wrap.className = 'gm-item-view';
  wrap.appendChild(it.type === 'todo' ? _gmRenderItem(it, { skipRoot: true }) : _gmRenderItem(info.bodyItem, { noEmoji: true }));
  panel.appendChild(wrap);
}
// Slider as a panel row: same icon column, title font and left edge as every other row
// (icon · title · bar with the % in its centre · arrow). Tapping it opens the slider view.
function _gmProgressRow(it) {
  const v = _gmSliderValue(it);
  const color = _gmBarColor(v);
  const el = document.createElement('div'); el.className = 'gm-panel-item gm-item-row gm-pi-bar-row';
  const icon  = document.createElement('span'); icon.className = 'gm-pi-icon'; icon.textContent = it.emoji || '📊';
  const title = document.createElement('span'); title.className = 'gm-pi-title'; title.textContent = _gmPlainTitle(_i18n(it.label) || '');
  const bar = document.createElement('div'); bar.className = 'gm-pi-bar';
  const fill = document.createElement('div'); fill.className = 'gm-pi-bar-fill'; fill.style.width = v + '%'; fill.style.background = color;
  const num = document.createElement('span'); num.className = 'gm-pi-num'; num.textContent = v + '%';
  bar.appendChild(fill); bar.appendChild(num);   // number sits inside the bar, above the fill (like a phone battery)
  const sp = document.createElement('span'); sp.className = 'gm-pi-arrow'; sp.textContent = '›';
  el.appendChild(icon); el.appendChild(title); el.appendChild(bar); el.appendChild(sp);
  return el;
}
// rows for node.items appended to `container`; myPath = breadcrumb path ending with this node
function _gmItemRows(container, node, myPath) {
  (node.items || []).forEach(item => {
    const it = _gmNormItem(item);
    const info = _gmItemInfo(it);
    if (_gmIsSlider(it)) {   // slider: the familiar bar row; tap opens the slider view
      const sr = _gmProgressRow(it);
      sr.onclick = () => _gmShowItem(it, info, [...myPath, { title: info.title, icon: info.icon }]);
      container.appendChild(sr); return;
    }
    const el = document.createElement('div'); el.className = 'gm-panel-item gm-item-row';
    const icon  = document.createElement('span'); icon.className = 'gm-pi-icon'; icon.textContent = info.icon;
    const title = document.createElement('span'); title.className = 'gm-pi-title'; title.textContent = info.title;
    el.appendChild(icon); el.appendChild(title);
    if (info.meta) { const m = document.createElement('span'); m.className = 'gm-pi-meta'; m.textContent = info.meta; el.appendChild(m); }
    const arr = document.createElement('span'); arr.className = 'gm-pi-arrow'; arr.textContent = '›'; el.appendChild(arr);
    el.onclick = () => _gmShowItem(it, info, [...myPath, { title: info.title, icon: info.icon }]);
    container.appendChild(el);
  });
}
function _gmShowItems(node, parentNodes, parentPath) {
  const entry = _gmPathEntry(node); entry.go = () => _gmShowItems(node, parentNodes, parentPath);
  const myPath = [...parentPath, entry];
  const panel = document.getElementById('gmPanel');
  panel.innerHTML = '';
  _gmDrawBc(myPath);
  _gmItemRows(panel, node, myPath);
}
// Entry point for a node that has items: one item (or a deep-linked item index) → that item directly;
// otherwise the list of titles. A node without items opens the (empty) overlay.
function _gmOpenLeaf(node, parentNodes, parentPath, standalone, itemIdx) {
  const items = (node.items || []).map(_gmNormItem);
  if (!items.length) { _gmOpenOverlay(node, parentNodes, parentPath, standalone); return; }
  const direct = (itemIdx != null && items[itemIdx]) ? items[itemIdx] : (items.length === 1 ? items[0] : null);
  if (!direct) { _gmShowItems(node, parentNodes, parentPath); return; }
  const entry = _gmPathEntry(node);
  entry.go = () => items.length === 1 ? _gmShowPanel(parentNodes, parentPath) : _gmShowItems(node, parentNodes, parentPath);
  const info = _gmItemInfo(direct);
  _gmShowItem(direct, info, [...parentPath, entry, { title: info.title, icon: info.icon }]);
}

/* path = [{title, icon?, nodes, node}] — each entry is a node already entered; `nodes` = its children array (siblings shown at that level).
   Root level is path = []. A section that also has items shows them after its sub-sections. */
function _gmShowPanel(nodes, path) {
  const panel = document.getElementById('gmPanel');
  panel.innerHTML = '';
  _gmDrawBc(path);
  nodes.forEach(node => {
    const hasChildren = node.children && node.children.length > 0;
    const hasItems    = node.items && node.items.length > 0;
    const el = document.createElement('div');
    el.className = 'gm-panel-item' + (hasItems && !hasChildren ? ' has-items' : '');
    const icon  = document.createElement('span'); icon.className = 'gm-pi-icon'; icon.textContent = node.icon || '📁';
    const title = document.createElement('span'); title.className = 'gm-pi-title'; title.textContent = _i18n(node.title) || '';
    el.appendChild(icon); el.appendChild(title);
    if (hasChildren) {
      const arr = document.createElement('span'); arr.className = 'gm-pi-arrow'; arr.textContent = '›';
      el.appendChild(arr);
      el.onclick = () => _gmShowPanel(node.children, [...path, _gmPathEntry(node)]);
    } else if (hasItems) {
      const arr = document.createElement('span'); arr.className = 'gm-pi-arrow'; arr.textContent = '›';
      el.appendChild(arr);
      el.onclick = () => _gmOpenLeaf(node, nodes, path);
    } else {
      el.style.opacity = '0.5';
      el.style.cursor = 'default';
    }
    panel.appendChild(el);
  });
  const owner = path.length ? path[path.length - 1].node : null;
  if (owner && owner.children && owner.children.length && owner.items && owner.items.length) {
    _gmItemRows(panel, owner, path);
  }
}

(function () {
  if (document.getElementById('gmItemRowStyles')) return;
  var st = document.createElement('style');
  st.id = 'gmItemRowStyles';
  st.textContent =
    '.gm-item-row .gm-pi-title{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
    '.gm-pi-meta{flex-shrink:0;font-size:12px;color:rgba(180,190,200,0.6);}' +
    '.gm-item-view{padding:6px 4px 14px;}' +
    '.gm-pi-bar-row{cursor:pointer;}' +
    '.gm-pi-bar{position:relative;flex:0 0 40%;height:16px;background:rgba(48,54,61,0.6);border-radius:4px;overflow:hidden;}' +
    '.gm-pi-bar-fill{height:100%;border-radius:4px;transition:width .3s;}' +
    '.gm-pi-num{position:absolute;left:0;right:0;top:0;bottom:0;display:flex;align-items:center;justify-content:center;font:10px/1 sans-serif;color:rgba(220,228,236,.95);text-shadow:0 0 3px rgba(0,0,0,.9),0 0 1px rgba(0,0,0,.9);}';
  document.head.appendChild(st);
})();

// Fullscreen image viewer for photo-report-grid thumbnails. `images` is the
// list of {url,name} for the files-segment the clicked thumbnail belongs to
// (only the 'image' type entries — audio/text/video/epub/pdf stay as plain
// download links, a carousel doesn't make sense for those) — `idx` is which
// one was clicked. </>  cycle within that same list.
// Fullscreen one-shot video player, triggered by /play. Plain <video controls
// autoplay> in an overlay — closes itself when the video ends, or via ✕/
// background click same as the lightbox. No cinematic-engine state machine —
// this is intentionally "just play this file", nothing more.
function _gmVideoPlay(url) {
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.92);z-index:10000;display:flex;align-items:center;justify-content:center;';

  let closed = false;
  function closeAndExit() {
    if (closed) return;
    closed = true;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl === ov) {
      if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    }
    ov.remove();
  }
  // Covers the OS/browser's own fullscreen-exit gesture (back button, swipe,
  // Esc) — without this, exiting fullscreen that way would leave the overlay
  // sitting on screen (no longer fullscreen, but not closed either).
  document.addEventListener('fullscreenchange', function onFsChange() {
    if (document.fullscreenElement !== ov) { document.removeEventListener('fullscreenchange', onFsChange); closeAndExit(); }
  });

  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) closeAndExit(); });

  const vid = document.createElement('video');
  vid.src = url; vid.controls = true; vid.playsInline = true;
  vid.style.cssText = 'max-width:94vw;max-height:88vh;';
  vid.addEventListener('ended', closeAndExit);
  vid.addEventListener('error', () => { if (typeof _tmL === 'function') _tmL('ter', '✗ ვიდეო ვერ ჩაიტვირთა (404/CORS/ტიპი?): ' + url); });

  const closeB = document.createElement('div');
  closeB.textContent = '✕';
  closeB.style.cssText = 'position:absolute;top:14px;right:18px;color:#fff;font-size:26px;cursor:pointer;line-height:1;padding:6px;z-index:1;';
  closeB.onclick = closeAndExit;

  ov.appendChild(vid); ov.appendChild(closeB);
  document.body.appendChild(ov);

  // Best-effort — some browsers (notably iOS Safari, depending on how the
  // request was triggered) may refuse this; the overlay already covers the
  // whole viewport either way, so a refusal just means the browser chrome
  // (address bar) stays visible, nothing actually breaks.
  try {
    const reqFs = ov.requestFullscreen || ov.webkitRequestFullscreen;
    if (reqFs) { const p = reqFs.call(ov); if (p && p.catch) p.catch(() => {}); }
  } catch (e) {}

  vid.play().catch((e) => { if (typeof _tmL === 'function') _tmL('ter', '✗ play() ჩავარდა: ' + e.message); });
}

// Persistent background music — one <audio> element for the whole page
// lifetime (created lazily, reused across every /მუსიკა call), advances
// through a playlist on 'ended' and loops back to track 0 at the end. Plain
// singleton state, no wrapper object needed — there's only ever one of these
// per page.
let _gmMusicEl = null, _gmMusicList = [], _gmMusicIdx = 0;

function _gmMusicEnsureEl() {
  if (_gmMusicEl) return _gmMusicEl;
  _gmMusicEl = document.createElement('audio');
  _gmMusicEl.addEventListener('ended', () => {
    _gmMusicIdx = (_gmMusicIdx + 1) % _gmMusicList.length;
    _gmMusicEl.src = _gmMusicList[_gmMusicIdx];
    _gmMusicEl.play().catch(() => {});
  });
  _gmMusicEl.addEventListener('error', () => {
    if (typeof _tmL === 'function') _tmL('ter', '✗ track ვერ ჩაიტვირთა (404/CORS/ტიპი?): ' + _gmMusicEl.src);
  });
  document.body.appendChild(_gmMusicEl);
  return _gmMusicEl;
}

function _gmMusicPlay(urls) {
  if (!urls || !urls.length) return;
  _gmMusicList = urls; _gmMusicIdx = 0;
  const el = _gmMusicEnsureEl();
  el.src = _gmMusicList[0];
  el.play().catch((e) => { if (typeof _tmL === 'function') _tmL('ter', '✗ play() ჩავარდა: ' + e.message); });
}

function _gmMusicStop() {
  if (_gmMusicEl) { _gmMusicEl.pause(); _gmMusicEl.src = ''; }
  _gmMusicList = []; _gmMusicIdx = 0;
}

function _gmMusicSkip() {
  if (!_gmMusicEl || !_gmMusicList.length) return;
  _gmMusicIdx = (_gmMusicIdx + 1) % _gmMusicList.length;
  _gmMusicEl.src = _gmMusicList[_gmMusicIdx];
  _gmMusicEl.play().catch(() => {});
}

function _gmMusicVolume(v) {
  _gmMusicEnsureEl().volume = Math.max(0, Math.min(1, v));
}

function _gmLightboxOpen(images, idx) {
  if (!images || !images.length) return;
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.9);z-index:10000;display:flex;align-items:center;justify-content:center;';
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) ov.remove(); });

  const img = document.createElement('img');
  img.style.cssText = 'max-width:92vw;max-height:80vh;object-fit:contain;border-radius:4px;';

  const cap = document.createElement('div');
  cap.style.cssText = 'position:absolute;bottom:16px;left:0;right:0;text-align:center;color:#fff;font-size:12px;';

  const closeB = document.createElement('div');
  closeB.textContent = '✕';
  closeB.style.cssText = 'position:absolute;top:14px;right:18px;color:#fff;font-size:26px;cursor:pointer;line-height:1;padding:6px;';
  closeB.onclick = () => ov.remove();

  let i = idx < 0 ? 0 : idx;
  function render() {
    img.src = images[i].url;
    cap.textContent = (i + 1) + ' / ' + images.length + (images[i].name ? ' — ' + images[i].name : '');
  }
  render();

  ov.appendChild(img); ov.appendChild(cap); ov.appendChild(closeB);

  if (images.length > 1) {
    const prevB = document.createElement('div');
    prevB.textContent = '‹';
    prevB.style.cssText = 'position:absolute;left:6px;top:50%;transform:translateY(-50%);color:#fff;font-size:40px;cursor:pointer;padding:10px 16px;user-select:none;';
    prevB.onclick = (e) => { e.stopPropagation(); i = (i - 1 + images.length) % images.length; render(); };

    const nextB = document.createElement('div');
    nextB.textContent = '›';
    nextB.style.cssText = 'position:absolute;right:6px;top:50%;transform:translateY(-50%);color:#fff;font-size:40px;cursor:pointer;padding:10px 16px;user-select:none;';
    nextB.onclick = (e) => { e.stopPropagation(); i = (i + 1) % images.length; render(); };

    ov.appendChild(prevB); ov.appendChild(nextB);
  }

  document.body.appendChild(ov);
}

// One leaf item -> element (indicator / todo / text). opts: noEmoji (title is shown elsewhere),
// skipRoot (todo list: the list title is in the title bar, show only its checks).
function _gmRenderItem(itObj, opts) {
  opts = opts || {};
  if (itObj.type === 'progress') itObj = Object.assign({}, itObj, { type: 'todo' });   // legacy indicator -> slider
  if (itObj.type === 'todo' && itObj.children && itObj.children.length) {
    return _gmBuildTodoTree(itObj, { skipRoot: !!opts.skipRoot });
  } else if (itObj.type === 'todo') {
    return _gmSliderView(itObj, opts);   // a todo without children is a slider
  } else {
    const d = document.createElement('div'); d.className = 'gm-item';
    if (itObj.segments && itObj.segments.length) {
      // first text segment in block mode (heading/bullets): the emoji goes inside its first block
      // (the default "•" is not shown there); otherwise the usual inline emoji prefix
      const emo = opts.noEmoji ? '•' : (itObj.emoji || '•');
      const firstTi = itObj.segments.findIndex(seg => seg.type === 'text' && _i18n(seg.value));
      const mks = itObj.segments.map((seg, si) => seg.type === 'text'
        ? _gmRenderMarkup(_i18n(seg.value) || '', (si === firstTi && emo !== '•') ? _gmMkEsc(emo) + ' ' : '') : null);
      if (!opts.noEmoji && !(firstTi >= 0 && mks[firstTi].block)) {
        const head = document.createElement('span');
        head.textContent = (itObj.emoji || '•') + ' ';
        d.appendChild(head);
      }
      itObj.segments.forEach((seg, si) => {
        if (seg.type === 'text') {
          var segText = _i18n(seg.value);
          if (!segText) return;
          const span = document.createElement(mks[si].block ? 'div' : 'span');
          span.style.cssText = 'white-space:pre-wrap;';
          span.innerHTML = mks[si].html;
          d.appendChild(span);
        } else if (seg.type === 'files') {
          const grid = document.createElement('div');
          grid.className = 'photo-report-grid';
          grid.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:8px 0;';
          const imgList = (seg.items || []).filter(f => f.type === 'image');
          (seg.items || []).forEach(f => {
            const cell = document.createElement('div');
            cell.className = 'photo-report-item';
            cell.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:3px;width:80px;';
            if (f.type === 'image') {
              const img = document.createElement('img');
              img.src = f.url; img.alt = f.name || '';
              img.style.cssText = 'width:80px;height:80px;object-fit:cover;border-radius:8px;border:1px solid var(--border);cursor:pointer;';
              img.onclick = () => _gmLightboxOpen(imgList, imgList.findIndex(x => x.url === f.url));
              cell.appendChild(img);
            } else if (f.type === 'youtube') {
              const a = document.createElement('a');
              a.href = f.url; a.target = '_blank';
              a.style.cssText = 'position:relative;display:block;width:80px;height:80px;';
              const img = document.createElement('img');
              img.src = 'https://img.youtube.com/vi/' + f.videoId + '/hqdefault.jpg'; img.alt = 'YouTube';
              img.style.cssText = 'width:80px;height:80px;object-fit:cover;border-radius:8px;border:1px solid var(--border);';
              const badge = document.createElement('span');
              badge.textContent = '▶';
              badge.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:26px;color:#fff;text-shadow:0 0 4px rgba(0,0,0,.8);';
              a.appendChild(img); a.appendChild(badge);
              cell.appendChild(a);
            } else {
              const icon = f.type === 'audio' ? '🎵' : f.type === 'text' ? '📄' : f.type === 'video' ? '🎬' : f.type === 'epub' ? '📚' : f.type === 'pdf' ? '📕' : '📎';
              const a = document.createElement('a');
              a.href = f.url; a.target = '_blank'; a.textContent = icon;
              a.style.cssText = 'width:80px;height:80px;display:flex;align-items:center;justify-content:center;font-size:30px;background:var(--panel);border:1px solid var(--border);border-radius:8px;text-decoration:none;';
              cell.appendChild(a);
            }
            if (f.name) {
              const nm = document.createElement('span');
              nm.textContent = f.name;
              nm.style.cssText = 'font-size:10px;color:var(--muted);max-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
              cell.appendChild(nm);
            }
            grid.appendChild(cell);
          });
          d.appendChild(grid);
        }
      });
    } else {
      const emo2 = opts.noEmoji ? '•' : (itObj.emoji || '•');
      const mk = _gmRenderMarkup(_i18n(itObj.label) || '', emo2 !== '•' ? _gmMkEsc(emo2) + ' ' : '');
      d.innerHTML = mk.block ? mk.html : (opts.noEmoji ? '' : emo2 + ' ') + mk.html;
    }
    return d;
  }
}

/* Open full-screen overlay for a leaf node's items.
   parentNodes = the siblings array the leaf lives in (so "back" can return to the exact same panel).
   parentPath  = breadcrumb path TO that panel (not including the leaf itself).
   standalone  = true when this overlay was opened directly (e.g. a console
                 /მენიუ/.../N deep-link) without the person ever browsing the
                 menu themselves — closing it should return straight to the
                 map instead of revealing a menu panel they never opened. */
function _gmOpenOverlay(node, parentNodes, parentPath, standalone) {
  const ov   = document.getElementById('gmOverlay');
  const body = document.getElementById('gmOverlayBody');
  const titleEl = document.getElementById('gmOverlayTitle');
  titleEl.textContent = (node.icon ? node.icon + ' ' : '') + (_i18n(node.title) || '');
  body.innerHTML = '';
  (node.items || []).forEach(item => { body.appendChild(_gmRenderItem(_gmNormItem(item))); });
  ov.classList.add('open');
  document.getElementById('gameMenu').classList.add('ov-open');
  document.getElementById('gmOverlayClose').onclick = () => {
    ov.classList.remove('open');
    document.getElementById('gameMenu').classList.remove('ov-open');
    if (standalone) { toggleMenu(); } else { _gmShowPanel(parentNodes, parentPath); }
  };
}

/* Legacy stubs */
function toggleSection(el) {}
function buildItems(parent, items) {}
function buildSubs(parent, children, depth) {}
function buildMenu(cfg) { _gmCfg = cfg; _gmShowPanel((cfg.menu || []), []); }

// ── dialogue engine ──
let _dlgNodes = {}, _dlgObj = null, _dlgActive = null;

function _parseNodes(dialogue) {
  const nodes = {};
  (dialogue || []).forEach(n => { nodes[n.id] = n; });
  const first = dialogue && dialogue.length ? dialogue[0].id : null;
  return { nodes, first };
}
function _dlgShowNode(nodeId, selectedLabel) {
  const node = _dlgNodes[nodeId]; if (!node) return;
  // #if flag =>N — redirect on the first matching flag. A node may carry
  // several conditions (conditions[]); condition{} (singular) is kept as a
  // fallback for older saved dialogues that predate multi-condition support.
  if (typeof flagHas === 'function') {
    const conds = node.conditions || (node.condition ? [node.condition] : []);
    for (let i = 0; i < conds.length; i++) {
      if (flagHas(conds[i].flag)) { _dlgShowNode(conds[i].target, selectedLabel); return; }
    }
  }
  const body = document.getElementById('hsPopupBody');
  const btnWrap = document.getElementById('hsPopupBtns');
  if (btnWrap) { btnWrap.innerHTML = ''; btnWrap.classList.remove('visible'); }

  // append selected answer to history (no typewriter, italic)
  if (selectedLabel) {
    const nick = window.myDisplayName ? window.myDisplayName() : (localStorage.getItem('mdelo_nick') || 'მოგზაური');
    const ans = document.createElement('div');
    ans.style.cssText = 'font-style:italic;opacity:0.55;font-size:12px;margin:6px 0 2px; display:flex; justify-content:flex-end; text-align:right;';
    ans.textContent = nick + ': ' + selectedLabel;
    body.appendChild(ans);
  }

  const objTitle = _objDisplayName(_dlgObj);
  const _he = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const txt = (_i18n(node.text) || '')
    .replace(/\[\]/g, (window.myDisplayName ? window.myDisplayName() : (localStorage.getItem('mdelo_nick') || 'მოგზაური')) + ':')
    .replace(/__OBJ__([^<"]*)/g, (_, name) => (name.trim() || _he(objTitle)) + ':')
    .replace(/&lt;([^&<\n]*)&gt;/g, (_, name) => '<b>' + (name.trim() || _he(objTitle)) + ':</b>');

  // new node appended into fresh div — history above stays intact
  const nodeEl = document.createElement('div');
  body.appendChild(nodeEl);

  _typewriterHTML(nodeEl, parseLinks(txt), 35, () => {
    if (!btnWrap) return;
    (node.buttons || []).forEach(btn => {
      var btnLabel = _i18n(btn.label);
      if (!btnLabel) return;
      // tier-gated visibility: a button past the person's authorization
      // simply never renders — no disabled/greyed state, per the UI-gating model
      if (btn.minTier && !window._tierAtLeast(btn.minTier)) return;
      const b = document.createElement('button');
      b.textContent = btnLabel;
      b.style.cssText = 'width:100%;height:32px;background:rgba(22,27,34,0.2);border:1px solid rgba(88,166,255,0.4);color:#e6edf3;font-size:13px;border-radius:8px;cursor:pointer;text-align:center;';
      b.onclick = () => {
        if (btn.applyTier) {
          const targetTier = btn.applyTier;
          if (!window.isLoggedIn || !window.isLoggedIn()) {
            if (typeof toast === 'function') toast('⚠️ განაცხადისთვის საჭიროა შესვლა — სცადე /ლოგინი');
          } else {
            window.requestTierUp(targetTier).then(res => {
              if (res.ok) { if (typeof toast === 'function') toast('✓ განაცხადი გაგზავნილია — ხმის მიცემა იწყება'); }
              else if (res.reason === 'already_pending') { if (typeof toast === 'function') toast('⚠️ უკვე გაქვს გახსნილი განაცხადი — დაელოდე შედეგს'); }
              else { if (typeof toast === 'function') toast('✗ განაცხადი ვერ გაიგზავნა'); if (res.status) console.error('requestTierUp failed:', res.status, res.msg); }
            });
          }
        }
        if (btn.notify) {
          const sender = window.myDisplayName ? window.myDisplayName() : (localStorage.getItem('mdelo_sender') || 'ანონიმი');
          const notifyTxt = btn.notifyText || (sender + ' — ' + btnLabel);
          const nType = btn.notifyType || 'info';
          const nSymbol = { info: '💬', warning: '⚠️', danger: '🔴', project: '🚀', done: '✅' }[nType] || '💬';
          fetch(SUPA_URL + '/rest/v1/notifications', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHeaders()),
            body: JSON.stringify({ type: nType, symbol: nSymbol, text: notifyTxt, sender: sender, linked_area: btn.area || '' })
          }).catch(() => {});
          // push-fetch (Scope C) — non-blocking, independent of the notifications insert above
          // NOTE: send-push checks the NEW publishable key format (sb_publishable_...),
          // not the legacy anon JWT (SUPA_KEY) used for REST calls above.
          fetch(SUPA_URL + '/functions/v1/send-push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': 'sb_publishable_soE_2V-VW_fIu0DyM6QdzQ_TOvYNxF2' },
            body: JSON.stringify({ map_id: _MAP_ID, title: 'მდელო', body: notifyTxt, url: btn.area ? ('#area=' + encodeURIComponent(btn.area)) : '/' })
          }).catch(() => {});
        }
        if (btn.link) {
          if (btn.link.startsWith('menu:')) { _gmGoToSlug(btn.link.slice(5).trim()); }
          else { window.open(btn.link, '_blank'); }
        }
        if (btn.area) { closeHsPopup(); _gotoNamedLocation(btn.area); return; }
        // [^Xსახელი] marker effects
        if (btn.markers && btn.markers.length) {
          btn.markers.forEach(function(m) {
            var el = document.querySelector('.hotspot[data-title="' + m.title + '"]:not(.hs-area)');
            if (!el) return;
            _applyMarkerDom(el, m.mk);
            var _oi = el.dataset.oi;
            if (_oi != null && _OBJS && _OBJS[+_oi]) _OBJS[+_oi].marker = m.mk === '~' ? '...' : m.mk;
          });
        }
        // [+flag_name] button-level flag set
        if (btn.flags && btn.flags.length) {
          btn.flags.forEach(function(f) { if (typeof flagSet === 'function') flagSet(f); });
        }
        // [$macro_name] — run a saved console macro; a leading '/' instead
        // runs the raw command directly via window.tmRun (no wrapper macro
        // needed for commands that already have no tier restriction).
        if (btn.cmds && btn.cmds.length) {
          btn.cmds.forEach(function(c) {
            if (c.charAt(0) === '/') { if (typeof window.tmRun === 'function') window.tmRun(c); }
            else if (typeof window.runMacro === 'function') window.runMacro(c);
          });
        }
        if (btn.nextNode && _dlgNodes[btn.nextNode]) { _dlgShowNode(btn.nextNode, btnLabel); }
        else {
          if (_dlgActive && typeof completeDialog === 'function') completeDialog(_dlgActive);
          _dlgActive = null;
          closeHsPopup();
        }
      };
      btnWrap.appendChild(b);
    });
    setTimeout(() => { btnWrap.classList.add('visible'); }, 50);
  }, () => {
    const scroll = document.getElementById('hsPopupScroll');
    if (scroll) {
      const target = scroll.scrollHeight - scroll.clientHeight;
      const start = scroll.scrollTop, diff = target - start;
      if (diff <= 0) return;
      let t = 0; const dur = 150;
      const step = () => { t += 16; const p = Math.min(t / dur, 1); scroll.scrollTop = start + diff * (p < 0.5 ? 2 * p * p : (1 - (2 - 2 * p) * (2 - 2 * p) / 2)); if (t < dur) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    }
  });
}
function openHsPopup(el, title, raw, obj) {
  _dlgObj = obj || null;
  const popup = document.getElementById('hsPopup');
  document.getElementById('hsPopupTitle').textContent = title || '';
  document.getElementById('hsPopupBody').innerHTML = '';
  const bw = document.getElementById('hsPopupBtns');
  if (bw) bw.innerHTML = '';
  const pw = Math.min(window.innerWidth * 0.95), left = (window.innerWidth - pw) / 2, top = Math.max(60, (window.innerHeight - 200) / 2);
  popup.style.cssText = 'display:block;left:' + left + 'px;top:' + top + 'px;max-width:' + pw + 'px;';
  popup.classList.remove('panel-mode');   // panels re-add it in _panelShell
  popup.classList.add('show');
  wrap.style.overflow = 'hidden';
  if (el) _startObjBlink(el);
  if (obj && obj.dialogue && obj.dialogue.length > 0) {
    const parsed = _parseNodes(obj.dialogue);
    _dlgNodes = parsed.nodes;
    if (parsed.first) _dlgShowNode(parsed.first);
  } else {
    _typewriterHTML(document.getElementById('hsPopupBody'), parseLinks(raw || ''), 35);
  }
}

// ── typewriter ──
let _twTimer = null;
function _typewriter(el, text, speed, onDone) {
  if (_twTimer) { clearInterval(_twTimer); _twTimer = null; }
  el.textContent = '';
  if (!text) { if (onDone) onDone(); return; }
  let i = 0;
  _twTimer = setInterval(() => { el.textContent += text[i++]; if (i >= text.length) { clearInterval(_twTimer); _twTimer = null; if (onDone) onDone(); } }, speed);
}
function _twSpeed(type) {
  if (type === 'emergency' || type === 'danger') return 25;
  if (type === 'warning') return 45;
  return 35;
}
function _typewriterHTML(el, html, speed, onDone, onTick) {
  if (_twTimer) { clearInterval(_twTimer); _twTimer = null; }
  el.innerHTML = '';
  const tmp = document.createElement('div'); tmp.innerHTML = html;
  const nodes = Array.from(tmp.childNodes);
  let ni = 0, ci = 0, cur = null, _done = false;
  function next() {
    if (ni >= nodes.length) { if (!_done) { _done = true; if (onDone) onDone(); } return; }
    const node = nodes[ni];
    if (node.nodeType === 3) {
      if (!cur) { cur = document.createTextNode(''); el.appendChild(cur); }
      const full = node.textContent;
      if (ci < full.length) { cur.textContent += full[ci++]; if (onTick) onTick(); }
      else { ni++; ci = 0; cur = null; }
    } else { el.appendChild(node.cloneNode(true)); ni++; ci = 0; cur = null; if (onTick) onTick(); }
  }
  _twTimer = setInterval(() => { next(); if (ni >= nodes.length && !_done) { clearInterval(_twTimer); _twTimer = null; _done = true; if (onDone) onDone(); } }, speed);
}

// ── quest/legend ──
function toggleQuest() {
  const p = document.getElementById('questPopup'); if (!p) return;
  if (p.style.display === 'block') { p.style.display = 'none'; }
  else {
    p.style.display = 'block';
    if (p.dataset.fullRawKa == null) {
      // Nothing from Supabase yet (or an older export baked raw text in) —
      // derive the raw source from what's baked in the DOM (always Georgian,
      // export time). innerHTML→\n keeps any baked <br> line breaks intact
      // for the splitter.
      var derivedRaw = p.innerHTML.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      p.dataset.fullRawKa = derivedRaw;
      p.dataset.fullRawEn = '';
    }
    // Always re-resolve against the *current* flag state — flags can change
    // mid-session (/flag commands), so a cached resolution from an earlier
    // open would show a stale block instead of what the viewer's flags say now.
    var raw = _i18n({ ka: p.dataset.fullRawKa, en: p.dataset.fullRawEn });
    var full = (typeof _legendResolveText === 'function') ? _legendResolveText(raw) : raw;
    p.dataset.full = full;
    p.textContent = ''; _typewriter(p, full, 60);
  }
}

// ── spot link popup ──
let _slCell = { col: 0, row: 0 }, _slZoom = 1;
function openSlPopup(col, row, cx, cy) {
  _slCell = { col, row }; _slZoom = _snapZoom(scale);
  document.getElementById('slCoords').textContent = 'Col: ' + col + '   Row: ' + row;
  document.querySelectorAll('.slzBtn').forEach(b => b.classList.toggle('on', +b.dataset.z === _slZoom));
  const p = document.getElementById('spotLinkPopup');
  const pw = 200, ph = 130;
  let left = cx + 12, top = cy - ph / 2;
  left = Math.min(window.innerWidth - pw - 8, Math.max(8, left));
  top  = Math.max(8, Math.min(window.innerHeight - ph - 8, top));
  p.style.left = left + 'px'; p.style.top = top + 'px'; p.classList.add('show');
}
function closeSlPopup() { const p = document.getElementById('spotLinkPopup'); p.classList.remove('show'); p.style.display = ''; }
function setSlZoom(btn) { _slZoom = +btn.dataset.z; document.querySelectorAll('.slzBtn').forEach(b => b.classList.toggle('on', b === btn)); }
function _snapZoom(z) { const snaps = [0.5, 1, 2, 3]; return snaps.reduce((a, b) => Math.abs(b - z) < Math.abs(a - z) ? b : a); }
function copySlLink() {
  const base = window.location.href.split('#')[0];
  const link = base + '#spot=' + _slCell.col + ',' + _slCell.row + ',' + _slZoom;
  const done = () => {
    const p = document.getElementById('spotLinkPopup'), btn = p.querySelector('.slCopy'), orig = btn.textContent;
    btn.textContent = '✓ დაკოპირდა!'; setTimeout(() => { btn.textContent = orig; closeSlPopup(); }, 900);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(link).then(done).catch(() => { _slFb(link); done(); }); }
  else { _slFb(link); done(); }
}
function _slFb(text) { const ta = document.createElement('textarea'); ta.value = text; ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;'; document.body.appendChild(ta); ta.focus(); ta.select(); try { document.execCommand('copy'); } catch (e) {} document.body.removeChild(ta); }

// ── area draw mode (brush) ──
// /არე (terminal.js) starts it. A short HOLD starts a brush stroke (hold + release = one cell, hold +
// drag = every cell along the path); without the hold a swipe is the normal map pan and two fingers
// the normal pinch-zoom. Strokes accumulate into a single
// cell set, so strokes that touch or overlap simply merge. ✓ converts the set into rectangles
// (x2/y2 exclusive — the hotAreas convention) which all get the same name = one group; ↶ undoes
// the last stroke; ✕ cancels. There is no eraser: undo, or delete the area and draw it again.
var _AREA_MAX_RECTS = 120;   // safety cap: a scribble must not turn into hundreds of DB rows
var _areaDraw = null;        // live session: { mask, count, strokes, stroke, last, multi, on, listeners, cvs, cx, bar }

// Greedy decomposition: per row find horizontal runs; a run identical (same x-range) to one that
// ended on the previous row extends that rectangle downward, otherwise it opens a new one.
function _areaCellsToRects(mask, cols, rows) {
  var rects = [], open = {};
  for (var r = 0; r <= rows; r++) {
    var next = {};
    if (r < rows) {
      var c = 0;
      while (c < cols) {
        if (!mask[r * cols + c]) { c++; continue; }
        var s = c; while (c < cols && mask[r * cols + c]) c++;
        var k = s + ',' + c, o = open[k];
        if (o) { o.y2 = r + 1; next[k] = o; }
        else { o = { x1: s, y1: r, x2: c, y2: r + 1 }; rects.push(o); next[k] = o; }
      }
    }
    open = next;
  }
  return rects;
}
window._areaCellsToRects = _areaCellsToRects;

// Stop gesture handling (preview canvas stays — it is removed by areaPickClear).
function _areaDrawStop() {
  var d = _areaDraw; if (!d || !d.on) return;
  d.on = false; window._areaDrawActive = false;
  d.listeners.forEach(function (l) { wrap.removeEventListener(l[0], l[1], l[2]); });
  wrap.style.touchAction = 'pan-x pan-y';
}
function areaPickClear() {
  _areaDrawStop();
  if (_areaDraw) {
    if (_areaDraw.cvs) _areaDraw.cvs.remove();
    if (_areaDraw.bar) _areaDraw.bar.remove();
    _areaDraw = null;
  }
}

// onDone({ rects:[{x1,y1,x2,y2}], cells:N }) after ✓; onCancel() if ✕ is tapped.
function areaPickStart(onDone, onCancel) {
  if (typeof closeTerm === 'function' && typeof _tmOpen !== 'undefined' && _tmOpen) closeTerm();
  areaPickClear();
  var cols = (_CFG && _CFG.cols) || 1, rows = (_CFG && _CFG.rows) || 1, T = _TS;
  var d = _areaDraw = { mask: new Uint8Array(cols * rows), count: 0, strokes: [], stroke: null, last: null,
                        multi: false, mid: null, on: true, listeners: [], cvs: null, cx: null, bar: null };

  // preview: one canvas pixel per cell, scaled up crisp, sitting on the map inside `inner`
  var cvs = d.cvs = document.createElement('canvas');
  cvs.width = cols; cvs.height = rows;
  cvs.style.cssText = 'position:absolute;left:0;top:0;z-index:6;pointer-events:none;image-rendering:pixelated;' +
    'width:' + (cols * T) + 'px;height:' + (rows * T) + 'px;';
  inner.appendChild(cvs);
  var cx = d.cx = cvs.getContext('2d'); cx.fillStyle = 'rgba(255,210,63,.5)';

  // control bar
  var bar = d.bar = document.createElement('div');
  bar.style.cssText = 'position:fixed;top:56px;left:50%;transform:translateX(-50%);z-index:35;display:flex;flex-wrap:wrap;' +
    'align-items:center;justify-content:center;gap:8px 12px;max-width:94vw;padding:8px 12px;border-radius:10px;' +
    'background:rgba(13,17,23,.92);border:1px solid rgba(255,210,63,.55);color:#ffd23f;font:13px sans-serif;';
  var msg = document.createElement('span');
  function mkBtn(txt, fn) {
    var b = document.createElement('button');
    b.textContent = txt;
    b.style.cssText = 'background:rgba(255,210,63,.14);border:1px solid rgba(255,210,63,.5);border-radius:8px;color:#ffd23f;' +
      'font-size:18px;line-height:1;padding:6px 12px;cursor:pointer;';
    b.onclick = fn; return b;
  }
  var flashT = null;
  function status() { msg.textContent = '🖌 ' + d.count + ' უჯრა · ხანგრძლივი შეხება — ხატვა, სვიპი — გადაადგილება'; }
  function flash(t) { msg.textContent = t; clearTimeout(flashT); flashT = setTimeout(status, 2600); }
  bar.appendChild(msg);
  bar.appendChild(mkBtn('↶', function () {
    if (d.stroke) return;
    var s = d.strokes.pop(); if (s) undoStroke(s); status();
  }));
  bar.appendChild(mkBtn('✓', function () {
    if (!d.count) { flash('ჯერ დახატე არეალი'); return; }
    var rects = _areaCellsToRects(d.mask, cols, rows);
    if (rects.length > _AREA_MAX_RECTS) { flash('ფორმა ძალიან რთულია (' + rects.length + ' ნაწილი, მაქს. ' + _AREA_MAX_RECTS + ') — გაამარტივე'); return; }
    _areaDrawStop();
    bar.remove(); d.bar = null;
    if (navigator.vibrate) { try { navigator.vibrate(30); } catch (e) {} }
    if (onDone) onDone({ rects: rects, cells: d.count });
  }));
  bar.appendChild(mkBtn('✕', function () { areaPickClear(); if (onCancel) onCancel(); }));
  document.body.appendChild(bar);
  status();

  // ── painting ──
  function cellAt(t) {
    var r = wrap.getBoundingClientRect(), s = T * scale;
    var c = Math.floor((t.clientX - r.left + wrap.scrollLeft) / s), rw = Math.floor((t.clientY - r.top + wrap.scrollTop) / s);
    return [Math.max(0, Math.min(cols - 1, c)), Math.max(0, Math.min(rows - 1, rw))];
  }
  function paint(c, r) {
    var i = r * cols + c; if (d.mask[i]) return;
    d.mask[i] = 1; d.count++; d.stroke.push(i); cx.fillRect(c, r, 1, 1);
  }
  // Bresenham between two touch samples (a fast swipe skips cells); 4-connected so the stroke has no diagonal gaps
  function line(c0, r0, c1, r1) {
    var dx = Math.abs(c1 - c0), dy = -Math.abs(r1 - r0), sx = c0 < c1 ? 1 : -1, sy = r0 < r1 ? 1 : -1, err = dx + dy;
    for (;;) {
      paint(c0, r0);
      if (c0 === c1 && r0 === r1) break;
      var e2 = 2 * err, mx = false, my = false;
      if (e2 >= dy) { err += dy; c0 += sx; mx = true; }
      if (e2 <= dx) { err += dx; r0 += sy; my = true; }
      if (mx && my) paint(c0, r0 - sy);
    }
  }
  function redraw() {
    cx.clearRect(0, 0, cols, rows);
    for (var i = 0; i < d.mask.length; i++) if (d.mask[i]) cx.fillRect(i % cols, (i / cols) | 0, 1, 1);
  }
  // a stroke entry is an array of painted cell indexes; an erase entry is the same shape with .erased = true
  function undoStroke(s) {
    if (s.erased) s.forEach(function (i) { if (!d.mask[i]) { d.mask[i] = 1; d.count++; } });
    else s.forEach(function (i) { if (d.mask[i]) { d.mask[i] = 0; d.count--; } });
    redraw();
  }
  function mid(e) { var a = e.touches[0], b = e.touches[1]; return [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2]; }

  // Gesture model: a plain swipe is the map's own pan (native scroll, untouched) and two fingers are
  // the map's own pinch. Painting starts only after a short HOLD (finger down, not moving); from
  // then on the touch is ours (preventDefault stops the scroll) and every cell it passes is painted.
  var HOLD_MS = 350, SLOP = 6;                    // hold time (spot-link long-press is 600ms) / px that count as "moved"
  var holdT = null, sx = 0, sy = 0;
  function cancelHold() { if (holdT) { clearTimeout(holdT); holdT = null; } }

  function onStart(e) {
    cancelHold();
    if (e.touches.length >= 2) {                  // pinch: never a stroke; drop one that was just started
      if (d.stroke) { undoStroke(d.stroke); d.stroke = null; d.last = null; status(); }
      d.multi = true; return;
    }
    if (d.multi) return;
    var t = e.touches[0]; sx = t.clientX; sy = t.clientY;
    holdT = setTimeout(function () {
      holdT = null;
      if (!d.on) return;
      var p = cellAt({ clientX: sx, clientY: sy });
      var pi = p[1] * cols + p[0];
      if (d.mask[pi]) {                           // long-press on an already painted cell: erase just that one cell (no stroke)
        d.mask[pi] = 0; d.count--; redraw();
        var er1 = [pi]; er1.erased = true; d.strokes.push(er1); status();
        if (navigator.vibrate) { try { navigator.vibrate([15, 40, 15]); } catch (er) {} }
        return;
      }
      d.stroke = []; paint(p[0], p[1]); d.last = p; status();
      if (navigator.vibrate) { try { navigator.vibrate(25); } catch (er) {} }
    }, HOLD_MS);
  }
  function onMove(e) {
    if (e.touches.length >= 2 || d.multi) return;
    var t = e.touches[0];
    if (!d.stroke) {                              // no hold yet: moving means "pan" — leave it to native scroll
      if (holdT && Math.hypot(t.clientX - sx, t.clientY - sy) > SLOP) cancelHold();
      return;
    }
    if (e.cancelable) e.preventDefault();         // painting: keep the map from scrolling under the brush
    var p = cellAt(t);
    if (p[0] === d.last[0] && p[1] === d.last[1]) return;
    line(d.last[0], d.last[1], p[0], p[1]); d.last = p; status();
  }
  function onEnd(e) {
    cancelHold();
    if (e.touches.length === 0) {
      if (d.stroke) { if (d.stroke.length) d.strokes.push(d.stroke); d.stroke = null; d.last = null; if (e.cancelable) e.preventDefault(); }
      d.multi = false;
    }
  }
  function noClick(e) { e.stopPropagation(); e.preventDefault(); }   // a tap-paint must not open area popups
  [['touchstart', onStart, { passive: false }], ['touchmove', onMove, { passive: false }],
   ['touchend', onEnd, { passive: false }], ['touchcancel', onEnd, { passive: false }],
   ['click', noClick, true], ['contextmenu', noClick, true]].forEach(function (l) { d.listeners.push(l); wrap.addEventListener(l[0], l[1], l[2]); });
  window._areaDrawActive = true;
}
window.areaPickStart = areaPickStart;
window.areaPickClear = areaPickClear;

// ── object placement (drag-and-drop, /ობიექტი დადება) ──
// Drags a footprint-sized "carpet" — the exact same visual language as .hs-area,
// just at .25 opacity instead of the area fill's .5 — that follows the finger,
// snapped to the grid, turning red where the object doesn't fit. Deliberately NOT
// a canvas ghost-sprite pass (that would need a new render mode); a plain absolute
// DOM overlay is enough, same as areas already are.
//
// Collision = bounding-box overlap, checked against BOTH baked _CFG.objects AND
// other console object_overrides rows, plus the map's own COLS/ROWS bounds.
function _objFootprint(o) { return { x1: o.x, y1: o.y, x2: o.x + (o.cols || 1), y2: o.y + (o.rows || 1) }; }
function _objAllFootprints(excludeId) {
  var list = (_CFG.objects || []).map(_objFootprint);
  (_objOvRows || []).forEach(function (o) { if (!excludeId || o.object_id !== excludeId) list.push(_objFootprint(o)); });
  return list;
}
function _objFits(x, y, cols, rows, excludeId) {
  var COLS = _CFG.cols, ROWS = _CFG.rows;
  if (x < 0 || y < 0 || x + cols > COLS || y + rows > ROWS) return false;
  return !_objAllFootprints(excludeId).some(function (f) {
    return x < f.x2 && f.x1 < x + cols && y < f.y2 && f.y1 < y + rows;
  });
}
window._objFits = _objFits;

var _objDraw = null; // { cols, rows, ghost, bar, listeners, x, y, valid }
function _objDrawStop() {
  var d = _objDraw; if (!d) return;
  d.listeners.forEach(function (l) { wrap.removeEventListener(l[0], l[1], l[2]); });
}
function objectPickClear() {
  if (!_objDraw) return;
  _objDrawStop();
  if (_objDraw.ghost) _objDraw.ghost.remove();
  if (_objDraw.bar) _objDraw.bar.remove();
  _objDraw = null;
  window._objDrawActive = false;
}
window.objectPickClear = objectPickClear;

// tile = catalog custom-tile def ({id, lb, cols, rows, ...}, from _CFG.custom).
// onDone({x,y}) fires only on a valid ✓ confirm; onCancel() on ✕.
function objectPickStart(tile, onDone, onCancel) {
  if (typeof closeTerm === 'function' && typeof _tmOpen !== 'undefined' && _tmOpen) closeTerm();
  objectPickClear();
  var T = _TS, cols = tile.cols || 1, rows = tile.rows || 1;
  var d = _objDraw = { cols: cols, rows: rows, listeners: [], x: 0, y: 0, valid: false };
  window._objDrawActive = true;

  var ghost = d.ghost = document.createElement('div');
  ghost.style.cssText = 'position:absolute;z-index:6;pointer-events:none;border-radius:4px;' +
    'width:' + (cols * T) + 'px;height:' + (rows * T) + 'px;';
  inner.appendChild(ghost);

  var bar = d.bar = document.createElement('div');
  bar.style.cssText = 'position:fixed;top:56px;left:50%;transform:translateX(-50%);z-index:35;display:flex;' +
    'align-items:center;justify-content:center;gap:10px;padding:8px 12px;border-radius:10px;' +
    'background:rgba(13,17,23,.92);border:1px solid rgba(255,210,63,.55);color:#ffd23f;font:13px sans-serif;';
  var msg = document.createElement('span');
  msg.textContent = '🖐 ' + (tile.lb || tile.id) + ' — დაიჭირე და გადაათრიე, ✓ დასადებად';
  function mkBtn(txt) {
    var b = document.createElement('button');
    b.textContent = txt;
    b.style.cssText = 'background:rgba(255,210,63,.14);border:1px solid rgba(255,210,63,.5);border-radius:8px;' +
      'color:#ffd23f;font-size:18px;line-height:1;padding:6px 12px;cursor:pointer;';
    return b;
  }
  var okBtn = mkBtn('✓'), noBtn = mkBtn('✕');
  okBtn.onclick = function () {
    if (!d.valid) { msg.textContent = '✗ ეს ადგილი არ ჯდება — გადაათრიე'; return; }
    var pos = { x: d.x, y: d.y };
    objectPickClear();
    if (onDone) onDone(pos);
  };
  noBtn.onclick = function () { objectPickClear(); if (onCancel) onCancel(); };
  bar.appendChild(msg); bar.appendChild(okBtn); bar.appendChild(noBtn);
  document.body.appendChild(bar);

  function place(cx, cy) {
    d.x = cx; d.y = cy;
    d.valid = _objFits(cx, cy, cols, rows);
    ghost.style.left = (cx * T) + 'px'; ghost.style.top = (cy * T) + 'px';
    ghost.style.background = d.valid ? 'rgba(255,210,63,.25)' : 'rgba(255,60,60,.35)';
    ghost.style.border = '2px solid ' + (d.valid ? 'rgba(255,210,63,.7)' : 'rgba(255,60,60,.85)');
  }
  place(Math.max(0, ((_CFG.cols || 1) - cols) >> 1), Math.max(0, ((_CFG.rows || 1) - rows) >> 1));

  function cellFromTouch(t) {
    var r = wrap.getBoundingClientRect(), s = T * scale;
    return [
      Math.round((t.clientX - r.left + wrap.scrollLeft) / s - cols / 2),
      Math.round((t.clientY - r.top + wrap.scrollTop) / s - rows / 2)
    ];
  }

  // Same gesture model as areaPickStart's brush: a plain swipe is the map's own
  // pan (native scroll, untouched) and two fingers are its own pinch — dragging
  // the ghost only takes over the touch after a short HOLD, exactly like painting
  // an area does. This is what lets you pan/zoom to the right spot before dropping.
  var HOLD_MS = 350, SLOP = 6;
  var holdT = null, sx = 0, sy = 0, dragging = false, multi = false;
  function cancelHold() { if (holdT) { clearTimeout(holdT); holdT = null; } }

  function onStart(e) {
    cancelHold();
    if (e.touches.length >= 2) { multi = true; return; }
    if (multi) return;
    var t = e.touches[0]; sx = t.clientX; sy = t.clientY;
    holdT = setTimeout(function () {
      holdT = null; dragging = true;
      place.apply(null, cellFromTouch({ clientX: sx, clientY: sy }));
      if (navigator.vibrate) { try { navigator.vibrate(25); } catch (er) {} }
    }, HOLD_MS);
  }
  function onMove(e) {
    if (e.touches.length >= 2 || multi) return;
    var t = e.touches[0];
    if (!dragging) {                                // no hold yet: moving means "pan" — leave it to native scroll
      if (holdT && Math.hypot(t.clientX - sx, t.clientY - sy) > SLOP) cancelHold();
      return;
    }
    if (e.cancelable) e.preventDefault();            // dragging the ghost: keep the map from scrolling under it
    place.apply(null, cellFromTouch(t));
  }
  function onEnd(e) {
    cancelHold();
    if (e.touches.length === 0) { dragging = false; multi = false; }
  }
  function swallowClick(e) { e.stopPropagation(); e.preventDefault(); }
  [['touchstart', onStart, { passive: false }], ['touchmove', onMove, { passive: false }],
   ['touchend', onEnd, { passive: false }], ['touchcancel', onEnd, { passive: false }],
   ['click', swallowClick, true]].forEach(function (l) { d.listeners.push(l); wrap.addEventListener(l[0], l[1], l[2]); });
}
window.objectPickStart = objectPickStart;

// ── long-press for spot link ──
(function () {
  const TS2 = _TS;
  let _ltTimer = null, _ltSuppress = false;
  wrap.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || window._areaDrawActive || window._objDrawActive) return;
    const t = e.touches[0], sx = t.clientX, sy = t.clientY;
    _ltTimer = setTimeout(() => {
      _ltTimer = null; _ltSuppress = true;
      const rect = wrap.getBoundingClientRect();
      const mx = sx - rect.left + wrap.scrollLeft, my = sy - rect.top + wrap.scrollTop;
      const pc = Math.max(0, Math.floor(mx / (TS2 * scale))), pr = Math.max(0, Math.floor(my / (TS2 * scale)));
      openSlPopup(pc, pr, sx, sy);
    }, 600);
  }, { passive: true });
  wrap.addEventListener('touchmove', e => { if (_ltTimer) { clearTimeout(_ltTimer); _ltTimer = null; } }, { passive: true });
  wrap.addEventListener('touchend', e => {
    if (_ltTimer) { clearTimeout(_ltTimer); _ltTimer = null; }
    if (_ltSuppress) { _ltSuppress = false; e.preventDefault && e.preventDefault(); }
  }, { passive: false });
  wrap.addEventListener('click', e => { if (document.getElementById('spotLinkPopup').classList.contains('show')) { if (!e.target.closest('#spotLinkPopup')) closeSlPopup(); } });
})();

// ── hash navigation ──
function applySpotHash() {
  const h = window.location.hash;
  if (!h.startsWith('#spot=')) return;
  const parts = h.slice(6).split(',');
  if (parts.length < 2) return;
  const col = parseInt(parts[0]), row = parseInt(parts[1]), z = parts.length >= 3 ? parseFloat(parts[2]) : 1;
  if (isNaN(col) || isNaN(row) || isNaN(z)) return;
  scale = Math.max(0.2, Math.min(8, z));
  inner.style.transform = 'scale(' + scale + ')';
  sizer.style.width  = (_W * scale) + 'px';
  sizer.style.height = (_H * scale) + 'px';
  const sx = Math.max(0, col * _TS * scale - wrap.clientWidth  / 2);
  const sy = Math.max(0, row * _TS * scale - wrap.clientHeight / 2);
  let n = 0;
  (function go() { wrap.scrollLeft = sx; wrap.scrollTop = sy; if (++n < 8) setTimeout(go, 150); })();
}
function applyAreaHash() {
  const h = window.location.hash;
  if (!h.startsWith('#area=')) return;
  const title = decodeURIComponent(h.slice(6).replace(/\+/g, ' '));
  if (!title) return;
  function tryFit(n) {
    const els = document.querySelectorAll('.hs-area[data-title="' + title + '"]');
    if (els.length) { fitAreas(title); return; }
    if (n > 0) setTimeout(() => tryFit(n - 1), 300);
  }
  setTimeout(() => tryFit(10), 200);
}

// ── notifications ──
const TYPE_LABELS = {
  info:      { ka: 'ინფო',           en: 'Info' },
  warning:   { ka: 'გაფრთხილება',     en: 'Warning' },
  danger:    { ka: 'საფრთხე',        en: 'Danger' },
  emergency: { ka: 'განგაში',        en: 'Emergency' },
  done:      { ka: 'მზადაა',         en: 'Done' },
  project:   { ka: 'პროექტი',        en: 'Project' },
  consensus: { ka: 'კონსენსუსი',     en: 'Consensus' }
};
let _notifs = [], _curNotif = null;

async function loadNotifs() {
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/notifications?order=created_at.desc&limit=20', { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } });
    if (!r.ok) return;
    _notifs = await r.json(); renderNotifBar();
    if (navigator.setAppBadge && _notifs.length) { navigator.setAppBadge(_notifs.length); }
    else if (navigator.clearAppBadge) { navigator.clearAppBadge(); }
  } catch (e) {}
}
function renderNotifBar() {
  const bar = document.getElementById('notifBar'); if (!bar) return;
  bar.innerHTML = ''; if (!_notifs.length) return;
  const MAX = 4;
  _notifs.slice(0, MAX).forEach(n => {
    const c = document.createElement('div');
    c.className = 'ncard' + (n.type === 'emergency' ? ' pulse' : '');
    c.dataset.type = n.type || 'info'; c.title = n.text || ''; c.textContent = n.symbol || '💬';
    c.onclick = () => { if (['consensus','project','done'].includes(n.type) && n.quorum_count) openConsensusPopup(n); else openNotifPopup(n); };
    let _lt = null;
    c.addEventListener('touchstart', e => {
      _lt = setTimeout(() => {
        _lt = null;
        if (navigator.vibrate) navigator.vibrate(40);
        _ncardDeleteConfirm(c, n);
      }, 600);
    }, { passive: true });
    c.addEventListener('touchmove',  () => { if (_lt) { clearTimeout(_lt); _lt = null; } }, { passive: true });
    c.addEventListener('touchend',   () => { if (_lt) { clearTimeout(_lt); _lt = null; } }, { passive: true });
    bar.appendChild(c);
  });
  if (_notifs.length > MAX) {
    const more = document.createElement('div');
    more.style.cssText = 'width:44px;height:44px;border-radius:10px;background:rgba(13,17,23,0.65);backdrop-filter:blur(8px);border:1px solid #30363d;color:#8b949e;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:0.82;';
    more.textContent = '+' + (_notifs.length - MAX); more.onclick = () => openNotifList(); bar.appendChild(more);
  }
}

async function _ncardDeleteConfirm(card, n) {
  if (n.type === 'consensus' && n.quorum_count) {
    const total = await _consensusVoteCount(n.id);
    if (total < n.quorum_count) {
      const ov = _ncardOverlay(card, '🔒', '#8b949e');
      ov.style.flexDirection = 'column'; ov.style.gap = '2px'; ov.innerHTML = '';
      const lockIcon = document.createElement('div'); lockIcon.textContent = '🔒'; lockIcon.style.fontSize = '16px';
      const lockMsg = document.createElement('div');
      lockMsg.style.cssText = 'font-size:9px;color:#fff;text-align:center;padding:0 4px;';
      lockMsg.textContent = 'ხმის მიცემა არ დასრულებულა (' + total + '/' + n.quorum_count + ')';
      ov.appendChild(lockIcon); ov.appendChild(lockMsg);
      setTimeout(() => ov.remove(), 1600);
      return;
    }
  }
  const type = n.type || 'info';
  if (type === 'emergency') {
    const ov = _ncardOverlay(card, '🔒', '#8b949e');
    setTimeout(() => ov.remove(), 1200);
    return;
  }
  if (type === 'danger' || type === 'warning') {
    const color = { danger: '#fb8f44', warning: '#f0a500' }[type];
    // dialog floats above the notif bar, not crammed inside the 44px card
    const dlg = document.createElement('div');
    dlg.style.cssText = [
      'position:fixed',
      'left:50%',
      'bottom:70px',
      'transform:translateX(-50%)',
      'z-index:200',
      'background:#1c2128',
      'border:1px solid ' + color,
      'border-radius:12px',
      'padding:14px 18px 12px',
      'display:flex',
      'flex-direction:column',
      'align-items:center',
      'gap:10px',
      'min-width:180px',
      'box-shadow:0 4px 24px rgba(0,0,0,0.6)'
    ].join(';');

    const msg = document.createElement('div');
    msg.style.cssText = 'font-size:13px;font-weight:700;color:#e6edf3;text-align:center;line-height:1.4;';
    msg.textContent = 'ნოტიფიკაცია წაიშალოს?';

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;';

    const yes = document.createElement('button');
    yes.style.cssText = 'background:#f85149;border:none;color:#fff;border-radius:8px;padding:6px 18px;font-size:13px;font-weight:700;cursor:pointer;';
    yes.textContent = 'კი';

    const no = document.createElement('button');
    no.style.cssText = 'background:transparent;border:1px solid #444;color:#ccc;border-radius:8px;padding:6px 18px;font-size:13px;font-weight:700;cursor:pointer;';
    no.textContent = 'გაუქმება';

    btnRow.appendChild(yes); btnRow.appendChild(no);
    dlg.appendChild(msg); dlg.appendChild(btnRow);
    document.body.appendChild(dlg);

    const cleanup = () => dlg.remove();
    yes.addEventListener('click', async e => { e.stopPropagation(); cleanup(); await _ncardDoDelete(null, n); });
    no.addEventListener('click',  e => { e.stopPropagation(); cleanup(); });
    // tap outside also closes
    setTimeout(() => {
      function outside(e) { if (!dlg.contains(e.target)) { cleanup(); document.removeEventListener('touchstart', outside); } }
      document.addEventListener('touchstart', outside, { passive: true });
    }, 100);
    return;
  }
  const ov = _ncardOverlay(card, '🗑', '#f85149');
  ov.addEventListener('click', async e => { e.stopPropagation(); await _ncardDoDelete(ov, n); });
  setTimeout(() => {
    function cancel(e) { if (!card.contains(e.target)) { ov.remove(); document.removeEventListener('touchstart', cancel); } }
    document.addEventListener('touchstart', cancel, { passive: true });
  }, 100);
}

function _ncardOverlay(card, icon, color) {
  const ov = document.createElement('div');
  ov.style.cssText = 'position:absolute;inset:0;border-radius:10px;background:' + color + 'dd;display:flex;align-items:center;justify-content:center;font-size:18px;cursor:pointer;z-index:2;';
  ov.textContent = icon;
  card.style.position = 'relative';
  card.appendChild(ov);
  return ov;
}

async function _ncardDoDelete(ov, n) {
  if (ov) ov.textContent = '…';
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/notifications?id=eq.' + n.id, {
      method: 'DELETE',
      headers: _authHeaders()
    });
    if (r.ok) await loadNotifs();
    else if (ov) ov.remove();
  } catch (e) { if (ov) ov.remove(); }
}

async function _consensusVoteCount(notifId) {
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/consensus_votes?notification_id=eq.' + notifId + '&select=id',
      { headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY } });
    if (!r.ok) return 0;
    const rows = await r.json();
    return rows.length;
  } catch (e) { return 0; }
}

function _startRealtime() {
  if (typeof supabase === 'undefined') return;
  try {
    const client = supabase.createClient(SUPA_URL, SUPA_KEY);
    // notifications channel
    client.channel('notif-live')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, () => loadNotifs())
      .subscribe();
    // dialogue overrides channel — realtime patch for all viewers
    client.channel('dlg-overrides')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'dialogue_overrides' }, payload => {
        if (payload.new && payload.new.map_id === _MAP_ID) _applyDlgOverride(payload.new);
      })
      .subscribe();
    // area overrides channel — every viewer sees /არე changes live. Events that happened while
    // the socket was down are lost, so every RE-subscribe (not the first) refetches the table.
    var _areaRtSeen = false;
    client.channel('area-overrides')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'area_overrides' }, _areaRtEvent)
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED') { if (_areaRtSeen) loadAreaOverrides(); _areaRtSeen = true; }
      });
    // object overrides channel — every viewer sees /ობიექტი changes live, same
    // reconnect-refetch pattern as area-overrides above.
    var _objRtSeen = false;
    client.channel('object-overrides')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'object_overrides' }, _objRtApply)
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED') { if (_objRtSeen) loadObjectOverrides(); _objRtSeen = true; }
      });
  } catch (e) {}
}

function openNotifPopup(n) {
  _curNotif = n;
  const p = document.getElementById('notifPopup');
  p.style.setProperty('--nc', { info: '#58a6ff', warning: '#f0a500', danger: '#fb8f44', emergency: '#f85149', done: '#4ade80', project: '#c084fc' }[n.type] || '#58a6ff');
  document.getElementById('npType').textContent = (_i18n(TYPE_LABELS[n.type]) || n.type).toUpperCase();
  document.getElementById('npSender').textContent = n.sender ? ('👤 ' + n.sender) : '';
  const textEl = document.getElementById('npText'); textEl.textContent = '';
  const detEl = document.getElementById('npDetail'); detEl.style.display = 'none'; detEl.textContent = '';
  const ar = document.getElementById('npArea'); ar.style.display = 'none';
  const spd = _twSpeed(n.type);
  _typewriter(textEl, n.text || '', spd, () => { if (n.detail) { detEl.style.display = 'block'; _typewriter(detEl, n.detail, spd); } });
  if (n.linked_area) { ar.style.display = 'block'; ar.textContent = '🗺 ' + n.linked_area + _i18n({ ka: ' — რუკაზე ნახვა →', en: ' — view on map →' }); }
  const pw = Math.min(window.innerWidth * 0.9, 360);
  p.style.cssText = 'display:block;left:' + ((window.innerWidth - pw) / 2) + 'px;bottom:72px;max-width:' + pw + 'px;';
  p.classList.add('show');
}
function openNotifList() {
  closeNotifPopup();
  const p = document.getElementById('notifPopup');
  p.style.setProperty('--nc', '#58a6ff');
  document.getElementById('npType').textContent = _i18n({ ka: 'ყველა შეტყობინება', en: 'All notifications' });
  document.getElementById('npSender').textContent = '';
  const body = document.getElementById('npText'); body.innerHTML = '';
  _notifs.forEach(n => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(48,54,61,0.4);cursor:pointer;';
    row.innerHTML = '<span style="font-size:16px;">' + (n.symbol || '💬') + '</span><span style="font-size:12px;color:#e6edf3;flex:1;">' + (n.text || '') + '</span>';
    row.onclick = () => { if (['consensus','project','done'].includes(n.type) && n.quorum_count) openConsensusPopup(n); else openNotifPopup(n); }; body.appendChild(row);
  });
  document.getElementById('npDetail').textContent = ''; document.getElementById('npDetail').style.display = 'none';
  document.getElementById('npArea').style.display = 'none';
  const pw = Math.min(window.innerWidth * 0.9, 360);
  p.style.cssText = 'display:block;left:' + ((window.innerWidth - pw) / 2) + 'px;bottom:72px;max-width:' + pw + 'px;';
  p.classList.add('show');
}
function closeNotifPopup() { const p = document.getElementById('notifPopup'); p.classList.remove('show'); p.style.display = 'none'; }

// ── consensus notification ("talking circle") ──
// Dynamic quorum: shadow_admin is a permanent voter alongside every resident
// (not just a bootstrap fallback) — quorum = residentCount + shadowAdminCount
// at every stage: 0 residents -> quorum = shadow_admin count (bootstrap,
// normally 1); n residents -> quorum = n + shadowAdminCount (unanimous, all
// residents + shadow_admin(s) must agree). Used for every consensus-type
// notification (tier-change requests and plain /შეტყობინება^ alike).
window.consensusQuorumCount = async function () {
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/user_tiers?tier=in.(resident,shadow_admin)&select=user_id', { headers: _authHeaders() });
    if (!r.ok) return 1;
    const rows = await r.json();
    return rows.length || 1;
  } catch (e) { return 1; }
};

// ── self-nomination (tier-up requests) ──
// Both self-service tiers use consensus: visitor→caretaker AND
// caretaker→resident. resident/shadow_admin have no self-service next tier.
window.nextTierFor = function (tier) {
  const order = ['visitor', 'caretaker', 'resident', 'shadow_admin'];
  const idx = order.indexOf(tier);
  if (idx === -1 || idx >= order.length - 2) return null;
  return order[idx + 1];
};

// Shared self-nomination logic — used by the applyTier dialogue button AND
// the /დაწინაურება terminal command, so the notification shape / quorum
// logic lives in exactly one place (avoids the two-places-to-fix drift that
// hit the quorum formula before). Creates a consensus notification tagged
// with subject_type='tier_change' (consumed server-side by
// resolve_tier_change), with a terminal_cmd that self-triggers on quorum.
// Blocks a second request while the person already has one open — per topic
// (tier_change), not globally.
window.requestTierUp = async function (targetTier, requestText, detail) {
  if (!window.isLoggedIn || !window.isLoggedIn()) return { ok: false, reason: 'not_logged_in' };
  const uid = window.myUserId();
  const name = window.myDisplayName();

  try {
    const dupR = await fetch(
      SUPA_URL + '/rest/v1/notifications?subject_type=eq.tier_change&subject_data->>user_id=eq.' + encodeURIComponent(uid) + '&select=id',
      { headers: _authHeaders() }
    );
    if (dupR.ok) {
      const dupRows = await dupR.json();
      if (dupRows && dupRows.length) return { ok: false, reason: 'already_pending' };
    }
    // if the dup-check itself fails (e.g. missing GRANT on notifications
    // SELECT), fail OPEN here — the insert below will surface the real
    // permission error clearly instead of masking it as "already_pending"
  } catch (e) { /* fail open — worst case a duplicate slips through, harmless */ }

  const label = targetTier === 'caretaker' ? 'მეურვე' : (targetTier === 'resident' ? 'მაცხოვრებელი' : targetTier);
  // requestText already IS the full message when it comes from a popup that
  // pre-filled the "<name>-ს სურს გახდეს <tier>" template (terminal command
  // path) — used verbatim. Only auto-generate it here when nothing was
  // supplied at all (the dialogue-button path, which has no popup).
  const text = (requestText && requestText.trim()) ? requestText.trim() : (name + '-ს სურს გახდეს ' + label);
  const quorum = typeof window.consensusQuorumCount === 'function' ? await window.consensusQuorumCount() : 1;

  try {
    const notifBody = {
      type: 'consensus', symbol: '🌱', text: text, sender: name, quorum_count: quorum,
      subject_type: 'tier_change',
      subject_data: { user_id: uid, from: window.myRealTier(), to: targetTier }
    };
    if (detail && detail.trim()) notifBody.detail = detail.trim();
    const r = await fetch(SUPA_URL + '/rest/v1/notifications', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, _authHeaders()),
      body: JSON.stringify(notifBody)
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      return { ok: false, reason: 'insert_failed', status: r.status, msg: errBody.slice(0, 200) };
    }
    const rows = await r.json();
    const row = rows && rows[0];
    if (!row) return { ok: false, reason: 'no_row' };

    await fetch(SUPA_URL + '/rest/v1/notifications?id=eq.' + row.id, {
      method: 'PATCH',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHeaders()),
      body: JSON.stringify({ terminal_cmd: '/სტატუსი ' + row.id })
    });

    if (typeof loadNotifs === 'function') loadNotifs();

    // OS-level push (Scope C) — was missing here, unlike the regular
    // notify-button path. Without it, anyone whose app is closed never
    // finds out a tier-change request is waiting for their vote.
    fetch(SUPA_URL + '/functions/v1/send-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': 'sb_publishable_soE_2V-VW_fIu0DyM6QdzQ_TOvYNxF2' },
      body: JSON.stringify({ map_id: _MAP_ID, title: 'მდელო', body: text, url: '/' })
    }).catch(() => {});

    return { ok: true, id: row.id };
  } catch (e) { return { ok: false, reason: 'exception', msg: e.message }; }
};

let _curConsensusNotif = null, _consensusVotes = [], _consensusChannel = null, _voteWritePending = false;
const _executedTerminalCmds = new Set(); // prevent re-firing on realtime re-evaluations

function openConsensusPopup(n) {
  closeNotifPopup();
  _curConsensusNotif = n;
  _consensusVotes = [];
  const p = document.getElementById('consensusPopup');
  
  const logoEl = document.getElementById('cpLogo');
  if (n.type === 'consensus') {
    logoEl.innerHTML = '<img src="logo.png" alt="Logo" style="width: 144px; height: 144px; object-fit: contain; vertical-align: middle;">';
  } else {
    logoEl.innerHTML = '';
    logoEl.textContent = n.symbol;
  }
  
  document.getElementById('cpQuestion').textContent = n.text || '';
  const detEl = document.getElementById('cpDetail');
  if (n.detail) { detEl.textContent = n.detail; detEl.style.display = 'block'; }
  else { detEl.textContent = ''; detEl.style.display = 'none'; }
  document.getElementById('cpStatus').textContent = '';
  _setConsensusToggle(null);
  document.getElementById('cpFeed').innerHTML = '';
  // voting itself is resident+ only — caretaker/visitor see the topic and
  // the live feed, but the yes/no buttons simply aren't there for them
  const canVote = typeof window._tierAtLeast === 'function' && window._tierAtLeast('resident');
  const yesBtn = document.getElementById('cpYes'), noBtn = document.getElementById('cpNo');
  if (yesBtn) yesBtn.style.display = canVote ? '' : 'none';
  if (noBtn) noBtn.style.display = canVote ? '' : 'none';
  p.style.display = 'flex';
  requestAnimationFrame(() => p.classList.add('show'));
  loadConsensusVotes(n.id);
  _subscribeConsensusVotes(n.id);
}


function closeConsensusPopup() {
  const n = _curConsensusNotif;
  const p = document.getElementById('consensusPopup');
  p.classList.remove('show');
  setTimeout(() => { if (!p.classList.contains('show')) p.style.display = 'none'; }, 200);
  if (_consensusChannel) { try { _consensusChannel.unsubscribe(); } catch (e) {} _consensusChannel = null; }
  _curConsensusNotif = null;
  // if voting was complete when user closed — auto-delete the notification,
  // but ONLY when there's no terminal_cmd. A terminal_cmd (e.g. tier_change's
  // /სტატუსი) is already responsible for deleting the row itself on success —
  // deleting it here too would race that async call and could delete the
  // notification BEFORE resolve_tier_change finds it, silently discarding
  // the outcome while still looking like it worked (card just disappears).
  if (n && n._allVoted && !n.terminal_cmd) _autoDeleteVotingNotif(n);
}

async function _autoDeleteVotingNotif(n) {
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/notifications?id=eq.' + n.id, {
      method: 'DELETE',
      headers: _authHeaders()
    });
    if (r.ok) loadNotifs();
  } catch (e) {}
}

function _setConsensusToggle(vote) {
  const yes = document.getElementById('cpYes'), no = document.getElementById('cpNo');
  yes.classList.toggle('sel', vote === true);
  no.classList.toggle('sel', vote === false);
}

async function loadConsensusVotes(notifId) {
  if (_voteWritePending) return;
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/consensus_votes?notification_id=eq.' + notifId + '&order=voted_at.asc',
      { headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY } });
    if (!r.ok) return;
    _consensusVotes = await r.json();
    _renderConsensusFeed();
    _evaluateConsensusState();
  } catch (e) {}
}

function _renderConsensusFeed() {
  const feed = document.getElementById('cpFeed');
  feed.innerHTML = '';
  if (!_consensusVotes.length) {
    feed.innerHTML = '<div class="cp-feed-empty">' + _i18n({ ka: 'ჯერ ხმა არავის მიუცია', en: 'No votes yet' }) + '</div>';
  } else {
    _consensusVotes.forEach(v => {
      const row = document.createElement('div');
      row.className = 'cp-feed-row';
      row.innerHTML = '<span>' + (v.vote ? '🔘' : '❌') + '</span><span>' + (v.voter_name || '') + '</span>';
      feed.appendChild(row);
    });
  }
  const myName = window.myDisplayName ? window.myDisplayName() : localStorage.getItem('mdelo_sender');
  const myUid  = window.myUserId ? window.myUserId() : null;
  const mine = myUid && _consensusVotes.find(v => v.user_id === myUid);
  _setConsensusToggle(mine ? mine.vote : null);
}

// Voting requires login now — RLS enforces auth.uid() = user_id on write, and
// per the tier decisions, voting itself is resident+ only (caretaker never
// gets this UI surfaced in the first place — see cpYes/cpNo gating upstream).
async function castConsensusVote(vote) {
  if (!_curConsensusNotif) return;
  if (typeof window.isLoggedIn !== 'function' || !window.isLoggedIn()) {
    if (typeof toast === 'function') toast('⚠️ ხმის მისაცემად საჭიროა შესვლა — სცადე /ლოგინი');
    return;
  }
  if (typeof window._tierAtLeast !== 'function' || !window._tierAtLeast('resident')) {
    if (typeof toast === 'function') toast('⚠️ ხმის მიცემა resident-ის და უფრო მაღალი tier-ისთვისაა');
    return;
  }
  const uid = window.myUserId();
  const name = window.myDisplayName();

  // Mark the write as pending BEFORE the optimistic evaluate below: _evaluateConsensusState
  // must not fire terminal_cmd (e.g. /სტატუსი → resolve_tier_change) until this vote is
  // actually in the DB, otherwise the server counts one vote fewer and refuses.
  _voteWritePending = true;

  // optimistic: update local array immediately, no flicker
  const existing = _consensusVotes.findIndex(v => v.user_id === uid);
  if (existing >= 0) {
    _consensusVotes[existing] = { ..._consensusVotes[existing], vote: vote, voted_at: new Date().toISOString() };
  } else {
    _consensusVotes.push({ notification_id: _curConsensusNotif.id, user_id: uid, voter_name: name, vote: vote, voted_at: new Date().toISOString() });
  }
  _renderConsensusFeed();
  _evaluateConsensusState();

  // persist to Supabase in background (_voteWritePending is already set above)
  try {
    await fetch(SUPA_URL + '/rest/v1/consensus_votes?on_conflict=notification_id,user_id', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: JSON.stringify({
        notification_id: _curConsensusNotif.id,
        user_id: uid,
        voter_name: name,
        vote: vote,
        voted_at: new Date().toISOString()
      })
    });
    // wait for DB to commit before allowing realtime/fetch to overwrite local state
    setTimeout(() => {
      _voteWritePending = false;
      if (_curConsensusNotif) loadConsensusVotes(_curConsensusNotif.id);
    }, 800);
  } catch (e) { _voteWritePending = false; }
}

function _evaluateConsensusState() {
  const n = _curConsensusNotif;
  if (!n) return;
  const statusEl = document.getElementById('cpStatus');
  const total = _consensusVotes.length;
  const quorum = n.quorum_count || 0;
  const quorumMet = !!quorum && total >= quorum;
  n._allVoted = quorumMet;

  const extra = quorum ? (total + '/' + quorum + ' ' + _i18n({ ka: 'ხმა', en: 'votes' })) : (total + ' ' + _i18n({ ka: 'ხმა', en: 'votes' }));
  let label, color;
  if (quorumMet) {
    const allAgree = _consensusVotes.every(v => v.vote === true);
    const RESULTS = {
      project: [
        { ka: '✅ პროექტი მხარდაჭერილია!', en: '✅ Project approved!' },
        { ka: '🚫 პროექტი უარყოფილია!',    en: '🚫 Project rejected!' }
      ],
      done: [
        { ka: '✅ პროექტი შესრულდა!', en: '✅ Project completed!' },
        { ka: '🚫 პროექტი შეჩერდა!',  en: '🚫 Project halted!' }
      ]
    };
    const pair = RESULTS[n.type] || [
      { ka: '✅ კონსენსუსი შედგა!',    en: '✅ Consensus reached!' },
      { ka: '🚫 კონსენსუსი არ შედგა!', en: '🚫 Consensus not reached!' }
    ];
    label = _i18n(allAgree ? pair[0] : pair[1]);
    color = allAgree ? '#4ade80' : '#f85149';
    // fire terminal_cmd once on positive outcome
    // (skipped while our own vote is still being written; loadConsensusVotes re-evaluates afterwards)
    if (allAgree && n.terminal_cmd && !_executedTerminalCmds.has(n.id) && !_voteWritePending) {
      _executedTerminalCmds.add(n.id);
      if (typeof window.tmRun === 'function') window.tmRun(n.terminal_cmd);
      else if (typeof window.runMacro === 'function') window.runMacro(n.terminal_cmd);
    }
  } else {
    label = _i18n({ ka: '📜 განხილვა მიმდინარეობს', en: '📜 Discussion in progress' });
    color = '#55aa33';
  }
  statusEl.style.color = color;
  statusEl.textContent = label + ' · ' + extra;
}

function _subscribeConsensusVotes(notifId) {
  if (typeof supabase === 'undefined') return;
  if (_consensusChannel) { try { _consensusChannel.unsubscribe(); } catch (e) {} _consensusChannel = null; }
  try {
    const client = supabase.createClient(SUPA_URL, SUPA_KEY);
    _consensusChannel = client.channel('consensus-' + notifId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'consensus_votes', filter: 'notification_id=eq.' + notifId },
        () => loadConsensusVotes(notifId))
      .subscribe();
  } catch (e) {}
}
window.onConsensusResolved = function (notifId) {
  if (_curConsensusNotif && _curConsensusNotif.id === notifId) {
    setTimeout(() => { if (_curConsensusNotif && _curConsensusNotif.id === notifId) closeConsensusPopup(); }, 1500);
  }
};
window.openConsensusPopup = openConsensusPopup;
window.closeConsensusPopup = closeConsensusPopup;
window.castConsensusVote = castConsensusVote;

function goToArea() {
  if (!_curNotif || !_curNotif.linked_area) return;
  closeNotifPopup();
  _gotoNamedLocation(_curNotif.linked_area);
}

// ── dialogue overrides (Supabase) ──
// Allows admin to edit dialogue via terminal; all viewers get updates via realtime.

const _MAP_ID = (_CFG && _CFG.title) ? _CFG.title : 'map';

// ── local "last synced" snapshot (dialogue/menu/legend overrides) ──────
// Every successful load of these three override tables gets mirrored into
// localStorage. If a later page load happens fully offline (no network at
// all — not just a slow one, which fetch would still eventually resolve or
// reject on its own), the corresponding load*Overrides() function below
// falls back to this cached copy instead of leaving _OBJS / _CFG.menu /
// #questPopup on their stale export-time baked content. This is separate
// from the pending-edit queue (which holds NOT-YET-SYNCED local edits) —
// this snapshot holds the last state we know Supabase actually agreed on.
function _syncSnapKey(part) { return 'mdelo_sync_' + part + '_' + _MAP_ID; }
function _syncSnapSave(part, rows) {
  try { localStorage.setItem(_syncSnapKey(part), JSON.stringify(rows)); } catch (e) {}
}
function _syncSnapRestore(part, applyFn) {
  try {
    var raw = localStorage.getItem(_syncSnapKey(part));
    if (!raw) return;
    var rows = JSON.parse(raw);
    if (rows) applyFn(rows);
  } catch (e) {}
}

// Find _OBJS index by hotspot data-title
function _findOiByTitle(title) {
  var hs = document.querySelector('.hotspot[data-title="' + title.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]:not(.hs-area):not(.no-interact)');
  return (hs && hs.dataset.oi != null) ? +hs.dataset.oi : -1;
}

// Unified dialogue-target lookup by title — a baked object (_OBJS[oi]) or a
// console-placed one (window._consoleObjs, by object_id), behind one shape so the
// dialogue pipeline (openHsPopup via the click dispatcher, _applyDlgOverride,
// dlgGetCurrentDsl, _tmSaveDlg in terminal.js) never needs to know which kind it is.
function _dlgTargetByTitle(title) {
  var oi = _findOiByTitle(title);
  if (oi >= 0 && typeof _OBJS !== 'undefined' && _OBJS[oi]) {
    return { oi: oi, cid: null, obj: _OBJS[oi], dlgId: 'dlg_' + oi,
      hs: document.querySelector('.hotspot[data-oi="' + oi + '"]:not(.hs-area)') };
  }
  var hs = document.querySelector('.hotspot.hs-object[data-title="' + title.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]');
  var cid = hs && hs.dataset.objId;
  if (!cid) return null;
  if (!window._consoleObjs.has(cid)) window._consoleObjs.set(cid, { lb: title, title: title, dialogue: [] });
  return { oi: -1, cid: cid, obj: window._consoleObjs.get(cid), dlgId: 'dlg_obj_' + cid, hs: hs };
}
window._dlgTargetByTitle = _dlgTargetByTitle;

// Every dialogue target that carries this title: the baked object (first match, as before)
// plus ALL console-placed objects sharing the name — a name is one shared dialogue group.
function _dlgTargetsByTitle(title) {
  var out = [];
  var oi = _findOiByTitle(title);
  if (oi >= 0 && typeof _OBJS !== 'undefined' && _OBJS[oi]) {
    out.push({ oi: oi, cid: null, obj: _OBJS[oi], dlgId: 'dlg_' + oi,
      hs: document.querySelector('.hotspot[data-oi="' + oi + '"]:not(.hs-area)') });
  }
  var esc = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  document.querySelectorAll('.hotspot.hs-object[data-title="' + esc + '"]').forEach(function (hs) {
    var cid = hs.dataset.objId; if (!cid) return;
    if (!window._consoleObjs.has(cid)) window._consoleObjs.set(cid, { lb: title, title: title, dialogue: [] });
    out.push({ oi: -1, cid: cid, obj: window._consoleObjs.get(cid), dlgId: 'dlg_obj_' + cid, hs: hs });
  });
  return out;
}
window._dlgTargetsByTitle = _dlgTargetsByTitle;

// Update hotspot DOM marker element.
// mk = internal marker string: '!' | '?' | '💬' | ''
// Creates .hs-marker if missing; hides/shows .hs-dot accordingly.
function _applyMarkerDom(hsEl, mk) {
  if (!hsEl) return;
  var dotEl = hsEl.querySelector('.hs-dot');
  var mkEl  = hsEl.querySelector('.hs-marker');
  if (mk) {
    if (!mkEl) {
      mkEl = document.createElement('div');
      hsEl.appendChild(mkEl);
    }
    // must set color class — without it the element is invisible
    mkEl.className   = mk === '!' ? 'hs-marker exc' : mk === '?' ? 'hs-marker q' : 'hs-marker chat';
    mkEl.textContent = mk === '💬' ? '...' : mk;
    mkEl.style.display = '';
    if (dotEl) dotEl.style.display = 'none';
  } else {
    if (mkEl)  mkEl.style.display  = 'none';
    if (dotEl) dotEl.style.display = '';
  }
  // persist by oi (unique per object, avoids title collisions)
  if (!_mkRestoring) {
    var _oi = hsEl.dataset.oi;
    if (_oi != null) _markerSave(_oi, mk || '');
  }
}

// ── marker persistence (keyed by oi, not title) ──────────────
var _MK_KEY = 'mdelo_mk_' + ((_CFG && _CFG.title) ? _CFG.title : 'map').replace(/[^a-zA-Z0-9ა-ჿ_-]/g, '_');
var _mkRestoring = false;
function _markerSave(oi, mk) {
  try {
    var s = JSON.parse(localStorage.getItem(_MK_KEY) || '{}');
    if (mk === '') delete s[oi]; else s[oi] = mk;
    localStorage.setItem(_MK_KEY, JSON.stringify(s));
  } catch(e) {}
}
function _markerRestore() {
  try {
    var s = JSON.parse(localStorage.getItem(_MK_KEY) || '{}');
    _mkRestoring = true;
    Object.keys(s).forEach(function(oi) {
      var el = document.querySelector('.hotspot[data-oi="' + oi + '"]:not(.hs-area)');
      if (el) _applyMarkerDom(el, s[oi]);
    });
    _mkRestoring = false;
  } catch(e) { _mkRestoring = false; }
}

// Patch a dialogue target (baked _OBJS[oi] OR console window._consoleObjs entry) with
// data from a Supabase dialogue_overrides row. One code path for both — see
// _dlgTargetByTitle above for why a console-placed object can share this at all.
function _applyDlgOverride(row) {
  if (!row || !row.obj_title || !row.nodes_json) return;
  window._dlgRowByTitle[row.obj_title] = row;
  _dlgTargetsByTitle(row.obj_title).forEach(function (tgt) { _applyDlgToTarget(tgt, row); });
}
function _applyDlgToTarget(tgt, row) {

  var _dedupeObjPrefix = function (s) { return typeof s === 'string' ? s.replace(/__OBJ___OBJ__/g, '__OBJ__') : s; };
  var nodes = (Array.isArray(row.nodes_json) ? row.nodes_json : []).map(function(node) {
    if (!node || !node.text) return node;
    var fixedText = (typeof node.text === 'string')
      ? _dedupeObjPrefix(node.text)
      : { ka: _dedupeObjPrefix(node.text.ka), en: _dedupeObjPrefix(node.text.en) };
    return Object.assign({}, node, { text: fixedText });
  });
  tgt.obj.dialogue = nodes;

  if (row.dsl && typeof parseBulkDSL === 'function') {
    try {
      var dslRaw = row.dsl;
      if (typeof parseUnlockHeaders === 'function') {
        var unlockData = parseUnlockHeaders(dslRaw);
        dslRaw = unlockData.dsl;
        tgt.obj.requires    = unlockData.requires;
        tgt.obj.on_complete = unlockData.on_complete;
        if (unlockData.on_complete && unlockData.on_complete.set_markers) {
          unlockData.on_complete.set_markers.forEach(function(m) {
            var el = document.querySelector('.hotspot[data-title="' + m.title + '"]:not(.hs-area)');
            if (el) _applyMarkerDom(el, m.mk);
            var tOi = el ? el.dataset.oi : null;
            if (tOi != null && _OBJS[+tOi]) _OBJS[+tOi].marker = m.mk === '~' ? '...' : m.mk;
            var tCid = el ? el.dataset.objId : null;
            if (tCid && window._consoleObjs.has(tCid)) window._consoleObjs.get(tCid).marker = m.mk === '~' ? '...' : m.mk;
          });
        }
      }
      var parsed = parseBulkDSL(dslRaw.trim() || '@0\n');
      var mk = parsed.marker === '...' ? '💬' : (parsed.marker || '');
      if (mk) tgt.obj.marker = mk;
      if (parsed.title) {
        // dsl is always the ka-canonical structure (see _tmSaveDlg), so
        // parsed.title is always the ka name here — title_en travels
        // separately since it never lives inside dsl.
        var oldLb = tgt.obj.lb;
        var oldTitleEn = (oldLb && typeof oldLb === 'object') ? (oldLb.en || '') : '';
        var newLb = { ka: parsed.title, en: (row.title_en != null ? row.title_en : oldTitleEn) };
        tgt.obj.lb = newLb;
        tgt.obj.title = newLb;
      }
      var hsEl = tgt.hs;
      // only apply Supabase marker if: has marker AND user has no local override
      // (console objects don't participate in the oi-keyed local marker override at all)
      var _mkStored = JSON.parse(localStorage.getItem(_MK_KEY) || '{}');
      if (mk && (tgt.oi < 0 || !_mkStored.hasOwnProperty(String(tgt.oi)))) {
        _applyMarkerDom(hsEl, mk);
      }
      if (hsEl && tgt.oi < 0) hsEl.setAttribute('data-dialog-id', tgt.dlgId);
      // sync window.DIALOGS so completeDialog/canTrigger see updated requires/on_complete —
      // baked objects already have a dlg_N entry from data.js; console ones get one here.
      if (window.DIALOGS) {
        if (!window.DIALOGS[tgt.dlgId]) window.DIALOGS[tgt.dlgId] = { id: tgt.dlgId };
        window.DIALOGS[tgt.dlgId].requires    = tgt.obj.requires;
        window.DIALOGS[tgt.dlgId].on_complete = tgt.obj.on_complete;
        window.DIALOGS[tgt.dlgId].dialogue    = tgt.obj.dialogue;
      }
    } catch(e) {}
  }
}

// Load all overrides for this map on startup
// ── menu todo checkbox state (persisted in Supabase, table: menu_todo_state) ──
var _gmTodoState = new Map(); // todo_id -> checked (bool)
var _gmValueState = new Map(); // slider id -> 0..100 (menu_todo_state.value; see todo-value-migration.sql)
var _gmClaimState = new Map(); // todo_id -> { by: uuid, name, at, linked } (menu_todo_state.claimed_*/linked_id; see todo-claim-migration.sql, todo-claim-link-migration.sql)
// twin mirror: a claimed shared row reads its progress from the twin todo in the claimer's own branch.
var _gmTwinMap = new Map();    // shared leaf id -> twin leaf node (same position in the copied subtree)
var _gmTwinStat = new Map();   // claimed shared id -> 'ok' | 'orphan' (twin gone) | 'drift' (twin shape changed)
var _gmTwinDirty = true;       // rebuilt lazily on next read

function _todoSnapKey() { return 'mdelo_todo_snap_' + _MAP_ID; }
// ticks + slider values + claims. Online: server rows (saved as a copy). Offline: the last saved copy.
// Either way, ticks/sliders still waiting in the pending queue are laid on top (kind 'todo').
async function loadTodoState() {
  var rows = null;
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/menu_todo_state?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (r.ok) {
      rows = await r.json();
      try { localStorage.setItem(_todoSnapKey(), JSON.stringify(rows)); } catch (e) {}
    }
  } catch (e) { /* offline */ }
  if (!rows) { try { rows = JSON.parse(localStorage.getItem(_todoSnapKey()) || 'null'); } catch (e) { rows = null; } }
  try {
    if (Array.isArray(rows)) {
      _gmClaimState.clear();
      rows.forEach(function(row) {
        _gmTodoState.set(row.todo_id, !!row.checked);
        if (row.value != null) _gmValueState.set(row.todo_id, row.value);
        if (row.claimed_by) _gmClaimState.set(row.todo_id, { by: row.claimed_by, name: row.claimed_by_name || '', at: row.claimed_at || null, linked: row.linked_id || null });
      });
    }
    _pendingPayloads('todo').forEach(function (pl) {   // payload { todoId, checked, value? }
      if (!pl.todoId) return;
      _gmTodoState.set(pl.todoId, !!pl.checked);
      if (pl.value != null) _gmValueState.set(pl.todoId, pl.value);
    });
    _gmTwinDirty = true;
  } catch (e) {}
}

async function _gmSaveTodoState(todoId, checked, value) {   // value (optional): slider 0..100
  try {
    const r = await fetch(SUPA_URL + '/rest/v1/menu_todo_state?on_conflict=map_id,todo_id', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: JSON.stringify(Object.assign({
        map_id: _MAP_ID,
        todo_id: todoId,
        checked: checked,
        updated_at: new Date().toISOString()
      }, value != null ? { value: value } : {}))
    });
    if (r.ok) return true;
    const errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
}

// ── slider = a todo WITHOUT children: one value 0..100, changed by caretaker+ ──
// The value lives in menu_todo_state.value (one row per id, like todo checks — editing it never rewrites the
// menu node). `checked` follows it (value >= 100) so counts / old code keep working. Legacy "progress" items
// fall back to their stored items_json value until the first change.
function _gmClampPct(x) { return Math.max(0, Math.min(100, Math.round(Number(x) || 0))); }
function _gmBarColor(v) { return v > 80 ? '#4ade80' : v > 60 ? '#a3e635' : v > 40 ? '#facc15' : v > 20 ? '#fb923c' : '#f87171'; }  // 5 steps every 20%: red, orange, yellow, lime, green
function _gmIsSlider(it) { return !!it && (it.type === 'todo' || it.type === 'progress') && !(it.children && it.children.length); }
function _gmSliderValue(it) {
  const tw = it && it.id ? _gmTwinLeafOf(it.id) : null; if (tw) it = tw;   // claimed: progress comes from the twin
  if (it && it.id && _gmValueState.has(it.id)) return _gmClampPct(_gmValueState.get(it.id));
  if (it && it.id && _gmTodoState.get(it.id)) return 100;   // an old single checkbox that was checked
  return _gmClampPct(it && it.value);
}
function _gmSliderLocal(id, v) {
  _gmValueState.set(id, v); _gmTodoState.set(id, v >= 100);
  if (window.hudRefreshSoon) window.hudRefreshSoon(); else if (window.hudRefresh) window.hudRefresh();   // a drag fires many events: one redraw per frame
}
// persist (offline-safe, same queue as todo checks). true | 'queued'
async function _gmSaveTodoValueSafe(id, v) {
  const q = function () { window.pendingAdd('todo', id, 'todo item', { todoId: id, checked: v >= 100, value: v }); return 'queued'; };
  if (!navigator.onLine) return q();
  let res;
  try { res = await _gmSaveTodoState(id, v >= 100, v); } catch (e) { res = { ok: false }; }
  return res === true ? true : q();
}
function _gmSetSliderValue(id, value) {   // local apply + immediate save (terminal / macros)
  if (_gmTwinLeafOf(id)) return 'locked';   // claimed: change it from the twin
  const v = _gmClampPct(value);
  _gmSliderLocal(id, v);
  return _gmSaveTodoValueSafe(id, v);
}
function _gmEnsureSliderStyles() {
  if (document.getElementById('gmSliderStyles')) return;
  const st = document.createElement('style'); st.id = 'gmSliderStyles';
  st.textContent =
    '.gm-slider-view{padding:10px 4px;}' +
    '.gm-sl-title{font-size:15px;margin-bottom:8px;}' +
    '.gm-sl-bar{position:relative;height:24px;border-radius:6px;background:rgba(48,54,61,.6);overflow:hidden;margin:8px 0 14px;}' +
    '.gm-sl-fill{height:100%;border-radius:6px;transition:width .12s;}' +
    '.gm-sl-num{position:absolute;left:0;right:0;top:0;bottom:0;display:flex;align-items:center;justify-content:center;font:13px/1 sans-serif;color:rgba(220,228,236,.95);text-shadow:0 0 3px rgba(0,0,0,.9),0 0 1px rgba(0,0,0,.9);}' +
    '.gm-sl-range{width:100%;margin:4px 0 12px;}' +
    '.gm-sl-note{font-size:11px;opacity:.65;text-align:center;margin-top:8px;min-height:14px;}';
  document.head.appendChild(st);
}
// the opened view of a slider. opts.skipRoot: the title is already in the title bar.
function _gmSliderView(itObj, opts) {
  opts = opts || {};
  _gmEnsureSliderStyles();
  const id = itObj.id;
  const locked = !!id && !!_gmTwinLeafOf(id);
  const can = !locked && !!id && typeof window._tierAtLeast === 'function' && window._tierAtLeast('caretaker');
  let v = _gmSliderValue(itObj), timer = null;
  const root = document.createElement('div'); root.className = 'gm-slider-view';
  if (!opts.skipRoot) {
    const t = document.createElement('div'); t.className = 'gm-sl-title';
    t.textContent = (itObj.emoji || '📊') + ' ' + _gmPlainTitle(_i18n(itObj.label) || '');
    root.appendChild(t);
  }
  const bar = document.createElement('div'); bar.className = 'gm-sl-bar';
  const fill = document.createElement('div'); fill.className = 'gm-sl-fill';
  const num = document.createElement('span'); num.className = 'gm-sl-num';
  bar.appendChild(fill); bar.appendChild(num); root.appendChild(bar);   // % in the middle of the bar, like the list row
  const note = document.createElement('div'); note.className = 'gm-sl-note';
  const paint = function () { num.textContent = v + '%'; fill.style.width = v + '%'; fill.style.background = _gmBarColor(v); };
  paint();
  if (!can) {
    note.textContent = locked ? '🔒 აღებულია — პროგრესი ტყუპიდან მოდის' : (id ? 'მნიშვნელობას caretaker+ ცვლის' : 'id აკლია — /რედ-ით ერთხელ შეინახე');
    root.appendChild(note); return root;
  }
  const range = document.createElement('input');
  range.type = 'range'; range.min = '0'; range.max = '100'; range.step = '1'; range.value = String(v); range.className = 'gm-sl-range';
  // local state follows every move; the save is queued once the finger stops (350 ms after the last change)
  const queue = function () {
    clearTimeout(timer);
    timer = setTimeout(async function () {
      const res = await _gmSaveTodoValueSafe(id, v);
      note.textContent = res === true ? '✓ შეინახა' : '⚠ queue-შია (ოფლაინ/ქსელის შეცდომა)';
    }, 350);
  };
  range.addEventListener('input', function () { v = _gmClampPct(range.value); paint(); _gmSliderLocal(id, v); });
  range.addEventListener('change', function () { v = _gmClampPct(range.value); paint(); _gmSliderLocal(id, v); queue(); });
  root.appendChild(range);
  root.appendChild(note);
  return root;
}
// open the burger menu straight on the leaf that holds the item with this id (a HUD emoji tap):
// a checklist todo opens its list, a slider opens its slider view
function _gmFindItemNode(id) {
  let hit = null;
  const cfg = _gmCfg || _CFG;
  (function walk(nodes, path) {
    for (let k = 0; k < nodes.length && !hit; k++) {
      const node = nodes[k];
      const idx = (node.items || []).findIndex(function (it) { return it && typeof it === 'object' && it.id === id; });
      if (idx >= 0) { hit = { node: node, nodes: nodes, path: path, idx: idx }; return; }
      if (node.children && node.children.length) walk(node.children, [...path, _gmPathEntry(node)]);
    }
  })((cfg && cfg.menu) || [], []);
  return hit;
}
function _gmOpenItemById(id) {
  const hit = _gmFindItemNode(id);
  if (!hit) { toast('⚠️ ფოთოლი ვერ მოიძებნა'); return; }
  const gm = document.getElementById('gameMenu');
  if (!gm.classList.contains('open')) {   // same opening steps as _gmGoToSlug
    gm.classList.add('open');
    wrap.style.overflow = 'hidden';
    if (!window._cfgLoaded) { window._cfgLoaded = true; _gmCfg = _CFG; }
  }
  _gmOpenLeaf(hit.node, hit.nodes, hit.path, false, hit.idx);
}
window.menuOpenItem = _gmOpenItemById;

window.menuIsSlider = _gmIsSlider;
window.menuSliderValue = _gmSliderValue;
window.menuSliderSet = _gmSetSliderValue;

// ── nested todo lists (children live INSIDE one todo item; unrelated to the menu tree) ──
// Only leaf state is stored (menu_todo_state, one row per leaf id). A parent's
// state is derived: done when every descendant leaf is done. A todo without
// children is a slider (see above); its checked flag is value >= 100.
function _gmTodoLeaves(n) {
  var out = [];
  (function walk(x) {
    if (x.children && x.children.length) x.children.forEach(walk);
    else out.push(x);
  })(n);
  return out;
}
function _gmTodoLeafOn(n) {
  const tw = n.id ? _gmTwinLeafOf(n.id) : null; if (tw) n = tw;   // claimed: read the twin's leaf
  return _gmTodoState.has(n.id) ? _gmTodoState.get(n.id) : !!n.checked;
}
// ── twin mirror (stage B). A claim with linked_id points at a copy of the claimed subtree in the
// claimer's own branch; shared leaf i reads twin leaf i (same order). Parent counts / HUD follow for free.
function _gmTodoIndex() {   // every todo node anywhere in the menu tree: id -> node
  var m = new Map();
  (function walkMenu(nodes) {
    (nodes || []).forEach(function (nd) {
      (nd.items || []).forEach(function (it) {
        if (it && typeof it === 'object' && it.type === 'todo') (function w(x) { if (x.id) m.set(x.id, x); (x.children || []).forEach(w); })(it);
      });
      walkMenu(nd.children);
    });
  })(_CFG.menu || []);
  return m;
}
function _gmTwinEnsure() {
  if (!_gmTwinDirty) return;
  _gmTwinDirty = false;
  _gmTwinMap.clear(); _gmTwinStat.clear();
  var idx = null;
  _gmClaimState.forEach(function (c, sharedId) {
    if (!c.linked) return;
    if (!idx) idx = _gmTodoIndex();
    var sh = idx.get(sharedId), tw = idx.get(c.linked);
    if (!sh || !tw) { _gmTwinStat.set(sharedId, 'orphan'); return; }
    var sl = _gmTodoLeaves(sh), tl = _gmTodoLeaves(tw);
    if (sl.length !== tl.length) { _gmTwinStat.set(sharedId, 'drift'); return; }
    sl.forEach(function (l, i) { if (l.id) _gmTwinMap.set(l.id, tl[i]); });
    _gmTwinStat.set(sharedId, 'ok');
  });
}
function _gmTwinLeafOf(id) { _gmTwinEnsure(); return _gmTwinMap.get(id) || null; }
function _gmTodoCount(n) {
  var leaves = _gmTodoLeaves(n), done = 0;
  leaves.forEach(function (l) { if (_gmTodoLeafOn(l)) done++; });
  return { done: done, total: leaves.length };
}
function _gmTodoIsDone(n) { var c = _gmTodoCount(n); return c.total > 0 && c.done === c.total; }

// Bulk upsert: one request for a cascade over many leaves.
async function _gmSaveTodoStateBulk(ids, checked) {
  try {
    const now = new Date().toISOString();
    const r = await fetch(SUPA_URL + '/rest/v1/menu_todo_state?on_conflict=map_id,todo_id', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: JSON.stringify(ids.map(function (id) {
        return { map_id: _MAP_ID, todo_id: id, checked: checked, updated_at: now };
      }))
    });
    if (r.ok) return true;
    const errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
}

// Set many leaf ids at once: local state first, then persist (offline-safe,
// same pendingAdd('todo', ...) queue as single toggles). Returns true | 'queued'.
async function _gmTodoSetMany(ids, checked) {
  if (!ids || !ids.length) return true;
  const before = ids.length;
  ids = ids.filter(function (id) { return !_gmTwinLeafOf(id); });   // claimed leaves change only through the twin
  if (!ids.length) return before ? 'locked' : true;
  ids.forEach(function (id) { _gmTodoState.set(id, checked); });
  if (window.hudRefresh) window.hudRefresh();
  function queueAll() {
    ids.forEach(function (id) { window.pendingAdd('todo', id, 'todo item', { todoId: id, checked: checked }); });
    return 'queued';
  }
  if (!navigator.onLine) return queueAll();
  var res;
  try { res = ids.length === 1 ? await _gmSaveTodoState(ids[0], checked) : await _gmSaveTodoStateBulk(ids, checked); }
  catch (e) { res = { ok: false, status: 0, msg: e.message }; }
  return res === true ? true : queueAll();
}

// ── todo claims: "who took this row" (UI-level gating only, RLS does not check tier) ──
// A claim covers the node and everything below it. Stored on menu_todo_state
// (claimed_by uuid, claimed_by_name text snapshot, claimed_at). Parents get a row only when claimed.
// root = the todo item that owns the tree (has id + children); id = the node to claim/release.
function _gmClaimPath(root, id) {
  var out = null;
  (function walk(n, trail) {
    if (out) return;
    var t = trail.concat(n);
    if (n.id === id) { out = t; return; }
    (n.children || []).forEach(function (c) { walk(c, t); });
  })(root, []);
  return out;
}
function _gmClaimDescendants(n) {
  var out = [];
  (function walk(x) { (x.children || []).forEach(function (c) { out.push(c); walk(c); }); })(n);
  return out;
}
// fresh read of all claims on this map (conflict checks must not trust a stale startup copy)
async function _gmClaimsReload() {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/menu_todo_state?map_id=eq.' + encodeURIComponent(_MAP_ID) +
      '&claimed_by=not.is.null&select=todo_id,claimed_by,claimed_by_name,claimed_at,linked_id',
      { headers: _authHeaders() }
    );
    if (!r.ok) return false;
    var rows = await r.json();
    _gmClaimState.clear();
    rows.forEach(function (row) {
      _gmClaimState.set(row.todo_id, { by: row.claimed_by, name: row.claimed_by_name || '', at: row.claimed_at || null, linked: row.linked_id || null });
    });
    _gmTwinDirty = true;
    return true;
  } catch (e) { return false; }
}
function _gmClaimPre(root, id) {   // shared login/offline/path checks -> { fail } | { path, node, labels }
  if (typeof window.isLoggedIn !== 'function' || !window.isLoggedIn()) return { fail: { ok: false, reason: 'login' } };
  if (!navigator.onLine) return { fail: { ok: false, reason: 'offline' } };
  var path = id ? _gmClaimPath(root, id) : null;
  if (!path) return { fail: { ok: false, reason: 'notfound' } };
  return { path: path, node: path[path.length - 1], labels: path.map(function (n) { return _i18n(n.label) || ''; }) };
}
// -> { ok:true, labels } | { ok:false, reason, by?, at? }
// reasons: login offline notfound network already taken ancestor_taken descendant_taken own_descendant save
async function _gmTodoClaim(root, id, opts) {   // opts.linkedId = id of the twin todo created for this claim
  var pre = _gmClaimPre(root, id); if (pre.fail) return pre.fail;
  if (!(await _gmClaimsReload())) return { ok: false, reason: 'network' };
  var me = window.myUserId(), path = pre.path, last = path.length - 1;
  for (var i = 0; i <= last; i++) {                       // the node itself + every ancestor
    var c = _gmClaimState.get(path[i].id);
    if (!c) continue;
    if (c.by === me) return { ok: false, reason: 'already', by: c.name, at: pre.labels[i] };
    return { ok: false, reason: i === last ? 'taken' : 'ancestor_taken', by: c.name, at: pre.labels[i] };
  }
  var desc = _gmClaimDescendants(pre.node);               // every descendant
  for (var j = 0; j < desc.length; j++) {
    var d = _gmClaimState.get(desc[j].id);
    if (!d) continue;
    return { ok: false, reason: d.by === me ? 'own_descendant' : 'descendant_taken', by: d.name, at: _i18n(desc[j].label) || '' };
  }
  var name = window.myDisplayName(), now = new Date().toISOString();
  // checked is sent as the current local value so a first-time row can't violate NOT NULL
  // and an existing leaf's checked state is not reset by the upsert.
  var isLeaf = !(pre.node.children && pre.node.children.length);
  try {
    var r = await fetch(SUPA_URL + '/rest/v1/menu_todo_state?on_conflict=map_id,todo_id', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }, _authHeaders()),
      body: JSON.stringify({
        map_id: _MAP_ID, todo_id: id, checked: isLeaf ? _gmTodoLeafOn(pre.node) : false,
        claimed_by: me, claimed_by_name: name, claimed_at: now, linked_id: (opts && opts.linkedId) || null, updated_at: now
      })
    });
    if (!r.ok) {
      var eb = r.text ? await r.text().catch(function () { return ''; }) : '';
      return { ok: false, reason: 'save', status: r.status, msg: eb.slice(0, 150) };
    }
  } catch (e) { return { ok: false, reason: 'save', status: 0, msg: e.message }; }
  _gmClaimState.set(id, { by: me, name: name, at: now, linked: (opts && opts.linkedId) || null });
  _gmTwinDirty = true;
  return { ok: true, labels: pre.labels };
}
// release: the claimer (any tier), the todo's initiator, or resident+. -> { ok:true, by, labels } | { ok:false, reason, by?, at? }
// reasons: login offline notfound network not_claimed inherited forbidden save
async function _gmTodoRelease(root, id) {
  var pre = _gmClaimPre(root, id); if (pre.fail) return pre.fail;
  if (!(await _gmClaimsReload())) return { ok: false, reason: 'network' };
  var c = _gmClaimState.get(id);
  if (!c) {
    for (var i = pre.path.length - 2; i >= 0; i--) {
      var a = _gmClaimState.get(pre.path[i].id);
      if (a) return { ok: false, reason: 'inherited', by: a.name, at: pre.labels[i] };
    }
    return { ok: false, reason: 'not_claimed' };
  }
  var mine = c.by === window.myUserId();
  var isInit = !!(root && root.init && root.init.id && root.init.id === window.myUserId());   // creator of this todo
  if (!mine && !isInit && !(typeof window._tierAtLeast === 'function' && window._tierAtLeast('resident'))) {
    return { ok: false, reason: 'forbidden', by: c.name };
  }
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/menu_todo_state?map_id=eq.' + encodeURIComponent(_MAP_ID) + '&todo_id=eq.' + encodeURIComponent(id),
      {
        method: 'PATCH',
        headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHeaders()),
        body: JSON.stringify({ claimed_by: null, claimed_by_name: null, claimed_at: null, linked_id: null, updated_at: new Date().toISOString() })
      }
    );
    if (!r.ok) {
      var eb = r.text ? await r.text().catch(function () { return ''; }) : '';
      return { ok: false, reason: 'save', status: r.status, msg: eb.slice(0, 150) };
    }
  } catch (e) { return { ok: false, reason: 'save', status: 0, msg: e.message }; }
  _gmClaimState.delete(id);
  _gmTwinDirty = true;
  return { ok: true, by: c.name, labels: pre.labels };
}

// Tree renderer for a todo item that has children: nested containers, so CSS can
// draw the connector lines (vertical guide + elbow into each child's checkbox).
// Self-contained gm-tt-* classes — no dependency on the export-generated index.html CSS.
function _gmBuildTodoTree(root, opts) {
  const wrap = document.createElement('div'); wrap.className = 'gm-todo-tree';
  const nodes = [];
  function refresh() {
    nodes.forEach(function (r) {
      const c = _gmTodoCount(r.n);
      r.el.classList.toggle('done', c.total > 0 && c.done === c.total);
      if (r.cnt) r.cnt.textContent = c.done + '/' + c.total;
      const cl = r.n.id ? _gmClaimState.get(r.n.id) : null;
      _gmTwinEnsure();
      const ts = cl && cl.linked ? _gmTwinStat.get(r.n.id) : null;
      const iniTxt = r.n.init && r.n.init.name ? '⭐ ' + r.n.init.name : '';
      const clTxt = cl ? ((cl.name || '?') + (ts && ts !== 'ok' ? ' ⚠' : '')) : '';
      r.by.textContent = iniTxt && clTxt ? iniTxt + ' · ' + clTxt : (iniTxt || clTxt);
    });
  }
  function toggle(n) {
    const ids = _gmTodoLeaves(n).map(function (l) { return l.id; });
    _gmTodoSetMany(ids, !_gmTodoIsDone(n));
    refresh();
  }
  function build(n, isSub) {
    const hasKids = !!(n.children && n.children.length);
    const el = document.createElement('div');
    el.className = 'gm-tt-n' + (isSub ? ' gm-tt-sub' : '') + (hasKids ? ' gm-tt-parent' : '');
    const row = document.createElement('div'); row.className = 'gm-tt-row';
    const box = document.createElement('span'); box.className = 'gm-tt-box'; box.textContent = '✓';
    const lbl = document.createElement('span'); lbl.className = 'gm-tt-lbl';
    lbl.innerHTML = parseLinks(_i18n(n.label) || '');
    row.appendChild(box); row.appendChild(lbl);
    let cnt = null;
    if (hasKids) { cnt = document.createElement('span'); cnt.className = 'gm-tt-cnt'; row.appendChild(cnt); }
    const by = document.createElement('span'); by.className = 'gm-tt-by'; row.appendChild(by);   // claimer name; hidden when empty
    row.onclick = function (e) { if (e.target.closest('a')) return; toggle(n); };
    el.appendChild(row);
    if (hasKids) {
      const kids = document.createElement('div'); kids.className = 'gm-tt-kids';
      n.children.forEach(function (c) { kids.appendChild(build(c, true)); });
      el.appendChild(kids);
    }
    nodes.push({ n: n, el: el, cnt: cnt, by: by });
    return el;
  }
  if (opts && opts.skipRoot) root.children.forEach(function (c) { wrap.appendChild(build(c, false)); });
  else wrap.appendChild(build(root, false));
  refresh();
  return wrap;
}

// Terminal-facing API (terminal.js never touches _gmTodoState directly).
window.menuTodoSetMany  = _gmTodoSetMany;
window._gmPathEntry     = _gmPathEntry;
window._gmOpenLeaf      = _gmOpenLeaf;
window.menuTodoIsDone   = _gmTodoIsDone;
window.menuTodoCount    = _gmTodoCount;
window.menuTodoClaim    = _gmTodoClaim;     // (rootNode, id) -> Promise<{ok,...}>
window.menuTodoRelease  = _gmTodoRelease;   // (rootNode, id) -> Promise<{ok,...}>
window.menuTodoClaims   = function () { return new Map(_gmClaimState); };   // todo_id -> { by, name, at, linked }
window.menuTwinDirty    = function () { _gmTwinDirty = true; if (window.hudRefresh) window.hudRefresh(); };   // call after the menu tree changed
window.menuTwinStatus   = function (id) { _gmTwinEnsure(); return _gmTwinStat.get(id) || null; };   // 'ok'|'orphan'|'drift'|null
window.menuTodoLeafIds  = function (n) { return _gmTodoLeaves(n).map(function (l) { return l.id; }); };

// Styles for nested rows — injected here because index.html is regenerated by the editor export.
(function () {
  if (document.getElementById('gmTodoTreeStyles')) return;
  var st = document.createElement('style');
  st.id = 'gmTodoTreeStyles';
  st.textContent =
    '.gm-todo-tree{margin:2px 0;}' +
    '.gm-tt-row{display:flex;align-items:flex-start;gap:8px;padding:4px 0;cursor:pointer;border-radius:6px;font:14px/20px sans-serif;color:rgba(180,190,200,0.88);}' +
    '.gm-tt-row:hover{background:rgba(255,255,255,0.04);}' +
    '.gm-tt-box{flex:none;box-sizing:border-box;width:18px;height:18px;margin-top:5px;border:1.5px solid rgba(180,190,200,0.55);border-radius:4px;display:flex;align-items:center;justify-content:center;font:12px/1 sans-serif;color:transparent;}' +
    '.gm-tt-lbl{flex:1;min-width:0;}' +
    '.gm-tt-parent>.gm-tt-row .gm-tt-lbl{font-weight:600;}' +
    '.gm-tt-cnt{flex-shrink:0;margin:0 6px 0 6px;font-size:12px;color:rgba(180,190,200,0.6);white-space:nowrap;}' +
    '.gm-tt-n.done>.gm-tt-row .gm-tt-box{background:rgba(80,200,120,0.18);border-color:rgba(80,200,120,0.7);color:#6fdc8c;}' +
    '.gm-tt-n.done>.gm-tt-row .gm-tt-lbl{color:rgba(140,150,160,0.6);text-decoration:line-through;}' +
    '.gm-tt-by{flex-shrink:0;align-self:center;max-width:40%;margin:0 4px 0 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:rgba(140,150,160,0.75);}' +
    '.gm-tt-by:empty{display:none;}' +
    '.gm-tt-kids{margin-left:9px;}' +
    '.gm-tt-sub{position:relative;padding-left:16px;}' +
    '.gm-tt-sub::before{content:\'\';position:absolute;left:0;top:0;width:14px;height:14px;border-left:1px solid rgba(180,190,200,0.28);border-bottom:1px solid rgba(180,190,200,0.28);}' +
    '.gm-tt-sub::after{content:\'\';position:absolute;left:0;top:14px;bottom:0;border-left:1px solid rgba(180,190,200,0.28);}' +
    '.gm-tt-sub:last-child::after{display:none;}';
  document.head.appendChild(st);
})();

// ── queued (not yet synced) changes must be visible right after a reload ──
// A page load shows server rows (online) or the last saved copy (offline). Changes made offline sit in the
// pending queue until they sync, so every loader lays them on top, the same way the server would after sync.
function _pendingPayloads(kind) {
  var q = []; try { q = window.pendingList(); } catch (e) {}
  return q.filter(function (e) { return e.kind === kind && e.payload; }).map(function (e) { return e.payload; });
}
function _upsertBy(out, keyField, keyVal, base, extra) {
  var i = out.findIndex(function (r) { return r[keyField] === keyVal; });
  var merged = Object.assign({}, i >= 0 ? out[i] : base, extra);
  if (i >= 0) out[i] = merged; else out.push(merged);
}
function _menuOverlayPending(rows) {   // payload { nodeId, fields } -> menu_overrides row
  var out = Array.isArray(rows) ? rows.slice() : [];
  _pendingPayloads('menuItem').forEach(function (pl) {
    if (pl.nodeId) _upsertBy(out, 'node_id', pl.nodeId, { map_id: _MAP_ID, node_id: pl.nodeId }, pl.fields || {});
  });
  return out;
}
function _dlgOverlayPending(rows) {    // payload { title, nodes, dsl, titleEn } -> dialogue_overrides row
  var out = Array.isArray(rows) ? rows.slice() : [];
  _pendingPayloads('dlg').forEach(function (pl) {
    if (pl.title) _upsertBy(out, 'obj_title', pl.title, { map_id: _MAP_ID, obj_title: pl.title },
      { nodes_json: pl.nodes, dsl: pl.dsl, title_en: pl.titleEn });
  });
  return out;
}
function _legendOverlayPending(rows) { // payload { textKa, textEn } -> the single legend row
  var p = _pendingPayloads('legend');
  if (!p.length) return rows;
  var last = p[p.length - 1];
  return [Object.assign({}, (rows && rows[0]) || { map_id: _MAP_ID }, { text: last.textKa, text_en: last.textEn })];
}
// restore the saved copy and lay the queue on top; with no saved copy yet the queue alone is applied
function _syncRestoreOverlay(part, applyFn, overlayFn) {
  var done = false;
  _syncSnapRestore(part, function (rows) { done = true; applyFn(overlayFn(rows)); });
  if (!done) applyFn(overlayFn([]));
}

async function loadDialogueOverrides() {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/dialogue_overrides?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (!r.ok) { _syncRestoreOverlay('dialogue', function (rows) { rows.forEach(_applyDlgOverride); }, _dlgOverlayPending); return; }
    var rows = await r.json();
    _dlgOverlayPending(rows).forEach(_applyDlgOverride);
    _syncSnapSave('dialogue', rows);
  } catch (e) {
    // No network at all (offline page load) — fall back to whatever the
    // last successful online load left cached, so a reload while offline
    // doesn't silently revert every object to its stale export-time
    // dialogue.
    _syncRestoreOverlay('dialogue', function (rows) { rows.forEach(_applyDlgOverride); }, _dlgOverlayPending);
  }
}

// Save/update a dialogue override — called from terminal.js
window.dlgOverrideSave = async function(objTitle, nodesJson, dsl, titleEn) {
  try {
    var body = JSON.stringify({
      map_id: _MAP_ID,
      obj_title: objTitle,
      nodes_json: nodesJson,
      dsl: dsl,
      title_en: (titleEn != null ? titleEn : ''),
      updated_at: new Date().toISOString()
    });
    var r = await fetch(SUPA_URL + '/rest/v1/dialogue_overrides', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: body
    });
    if (r.ok) {
      // reuse _applyDlgOverride for nodes + marker + lb — single source of truth
      _applyDlgOverride({ obj_title: objTitle, nodes_json: nodesJson, dsl: dsl, title_en: titleEn });
      return true;
    }
    var errBody = r.text ? await r.text().catch(function(){return "";}) : "";
    return { ok: false, status: r.status, msg: errBody.slice(0,150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// Get current DSL string for an object — called from terminal.js
window.dlgGetCurrentDsl = function(objTitle, lang) {
  var tgt = _dlgTargetByTitle(objTitle);
  if (!tgt) return '';
  var obj = tgt.obj;
  var dsl = '';
  if (obj.dialogue && obj.dialogue.length && typeof unparseDialogue === 'function') {
    dsl = unparseDialogue({ lb: obj.lb || objTitle, dialogue: obj.dialogue, marker: obj.marker || '' }, lang);
  }
  if (typeof unparseUnlockHeaders === 'function') {
    var headers = unparseUnlockHeaders(obj);
    if (headers) dsl = headers + '\n' + dsl;
  }
  return dsl;
};

// ── menu overrides (Supabase) ──
// Allows community members to extend the burger menu via the terminal's
// /cd /md /ფოთოლი /rm commands (see terminal.js). All viewers get the same
// merged structure on every page load — there is no realtime channel for this,
// just a fetch+merge into _CFG.menu before the burger menu is ever opened.
//
// Table: menu_overrides (map_id, node_id) unique
//   node_id    — Fixed ID of the node being touched (matches node.id in _CFG.menu,
//                survives re-export since menu-builder.js never regenerates ids)
//   parent_id  — only set when node_id is a brand-new node created via /md;
//                null means either "root-level" or "not a new node" (existing baked node)
//   icon/title — only meaningful for brand-new nodes
//   items_json — the CURRENT full items[] array for that node (snapshot, not a delta —
//                mirrors how dialogue_overrides stores the full nodes_json each time)
//   deleted    — tombstone; true means this node (and anything still hanging under it)
//                should be removed from the tree on load

// Find a node anywhere in _CFG.menu by its Fixed ID.
function _mnFindNode(id, nodes) {
  nodes = nodes || (_CFG.menu || []);
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) return nodes[i];
    if (nodes[i].children && nodes[i].children.length) {
      var f = _mnFindNode(id, nodes[i].children);
      if (f) return f;
    }
  }
  return null;
}

// Remove a node anywhere in _CFG.menu by its Fixed ID (used for `deleted` tombstones).
function _mnRemoveNodeById(id, nodes) {
  nodes = nodes || (_CFG.menu || []);
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) { nodes.splice(i, 1); return true; }
    if (nodes[i].children && nodes[i].children.length) {
      if (_mnRemoveNodeById(id, nodes[i].children)) return true;
    }
  }
  return false;
}

// Apply fetched menu_overrides rows onto _CFG.menu in place.
// Pass 1 attaches brand-new nodes — iteratively, since a new node's parent may
// itself be another new node that appears later/earlier in the unordered rows.
// Pass 2 applies items snapshots + deletions to every touched node (including
// ones just attached in pass 1).
function _applyMenuOverrides(rows) {
  if (!_CFG.menu) _CFG.menu = [];

  var pending = rows.filter(function (r) { return r.parent_id !== null && !r.deleted; });
  for (var pass = 0; pass < 50 && pending.length; pass++) {
    var stillPending = [];
    pending.forEach(function (r) {
      if (_mnFindNode(r.node_id)) return; // already attached
      var parentList;
      if (!r.parent_id) { parentList = _CFG.menu; }
      else {
        var parentNode = _mnFindNode(r.parent_id);
        parentList = parentNode ? (parentNode.children || (parentNode.children = [])) : null;
      }
      if (!parentList) { stillPending.push(r); return; }
      parentList.push({ id: r.node_id, icon: r.icon || '📁', title: r.title || '', items: [], children: [] });
    });
    pending = stillPending;
  }

  _gmTwinDirty = true;
  rows.forEach(function (r) {
    if (r.deleted) { _mnRemoveNodeById(r.node_id); return; }
    var node = _mnFindNode(r.node_id);
    if (!node) return;
    if (Array.isArray(r.items_json)) node.items = r.items_json;
    // Only touch title if this row actually carries one — an items-only
    // save never sets the title column, and PostgREST's partial upsert
    // leaves it null/undefined in that row rather than empty-stringing it,
    // so this correctly skips nodes that have never had a /სექცია save.
    if (r.title != null && r.title !== '') {
      var oldTitle = node.title;
      var oldEn = (oldTitle && typeof oldTitle === 'object') ? (oldTitle.en || '') : '';
      node.title = { ka: r.title, en: (r.title_en != null ? r.title_en : oldEn) };
    }
    if (r.icon) node.icon = r.icon;
  });
}

// Load all menu overrides for this map on startup.
async function loadMenuOverrides() {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/menu_overrides?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (!r.ok) { _syncRestoreOverlay('menu', _applyMenuOverrides, _menuOverlayPending); return; }
    var rows = await r.json();
    _applyMenuOverrides(_menuOverlayPending(rows));
    _syncSnapSave('menu', rows);
  } catch (e) {
    _syncRestoreOverlay('menu', _applyMenuOverrides, _menuOverlayPending);
  }
}

// ── area overrides (Supabase area_overrides) ──
// Row: { map_id, area_id, x1, y1, x2, y2, label, label_en, tooltip, tooltip_en, deleted,
//        fill_tile_id, fill_days, filled_at }.
// area_id equal to a baked (editor) area's id  -> non-null columns REPLACE that area's values,
//                                                deleted=true hides it;
// any other area_id                            -> a console-created area (needs full geometry).
// NULL columns inherit. Soft delete only (no DELETE policy, same as menu_overrides).
var _areaOvRows = [];
function _mergedAreas(rows) {
  var baked = (_CFG.hotAreas || []).map(function (a) { return Object.assign({}, a); });
  var byId = {};
  baked.forEach(function (a) { if (a.id) byId[a.id] = a; });
  var added = [];
  (rows || []).forEach(function (r) {
    var b = byId[r.area_id];
    if (b) {
      if (r.deleted) { b._deleted = true; return; }
      ['x1', 'y1', 'x2', 'y2', 'label', 'tooltip', 'label_en', 'tooltip_en', 'fill_tile_id', 'fill_days', 'filled_at'].forEach(function (k) {
        if (r[k] != null) b[k] = r[k];
      });
    } else if (!r.deleted && r.x1 != null && r.y1 != null && r.x2 != null && r.y2 != null) {
      added.push({ id: r.area_id, x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2,
        label: r.label || '', tooltip: r.tooltip || '', label_en: r.label_en || '', tooltip_en: r.tooltip_en || '',
        fill_tile_id: r.fill_tile_id || null, fill_days: r.fill_days || null, filled_at: r.filled_at || null });
    }
  });
  // console-created areas go after the baked ones (=> on top), oldest first (area_<timestamp> ids sort by time)
  added.sort(function (x, y) { return x.id < y.id ? -1 : x.id > y.id ? 1 : 0; });
  return baked.filter(function (a) { return !a._deleted; }).concat(added);
}
// ── area fill overlays (fill_tile_id / fill_days / filled_at) ──
// A fill is active from filled_at until filled_at + fill_days days. Expiry is evaluated here on
// the client, so an expired fill disappears on time even before the server-side cleanup
// (expire_area_fills) has nulled the columns.
function _areaFillExpiry(a) {
  if (!a || !a.fill_tile_id || !a.filled_at || !(a.fill_days > 0)) return null;
  var t = Date.parse(a.filled_at);
  return isNaN(t) ? null : t + a.fill_days * 86400000;
}
function _areaFillActive(a) {
  var e = _areaFillExpiry(a);
  return e != null && Date.now() < e;
}
window._areaFillExpiry = _areaFillExpiry;
window._areaFillActive = _areaFillActive;

var _areaFillTimer = null;
function _mdeloSyncFills(list) {
  window._areaFills = list.filter(_areaFillActive).map(function (a) {
    return { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, tile: a.fill_tile_id };
  });
  if (typeof window.redrawMap === 'function') window.redrawMap();

  // A fill that just expired takes its own rectangle down with it — an expired fill
  // shouldn't leave an empty patch shell sitting on the map, it should disappear
  // entirely, same as a manual /არე წაშ (deleted:true, no fill-field nulling needed —
  // _mergedAreas already drops deleted rows before _mdeloSyncFills ever sees them).
  // Per-ROW, not per-name: a group (shared label) can hold patches filled at different
  // times (one /არე <name> შევსება run only fills the group's not-yet-active rows — see
  // terminal.js), so one patch's expiry must not take a sibling patch's still-running
  // timer down with it.
  if (typeof areaOverrideSaveRows === 'function') {
    var toDelete = list.filter(function (a) { return a.fill_tile_id && a.filled_at && a.fill_days > 0 && !_areaFillActive(a); })
      .map(function (a) { return { id: a.id, fields: { deleted: true } }; });
    if (toDelete.length) areaOverrideSaveRows(toDelete);
  }

  // repaint once the earliest active fill expires (setTimeout max ~24.8 days — clamp, re-arms itself)
  clearTimeout(_areaFillTimer); _areaFillTimer = null;
  var next = null;
  list.forEach(function (a) {
    var e = _areaFillExpiry(a);
    if (e != null && e > Date.now() && (next == null || e < next)) next = e;
  });
  if (next != null) {
    _areaFillTimer = setTimeout(function () { _applyAreaOverrides(_areaOvRows); },
      Math.min(next - Date.now() + 1000, 2147000000));
  }
}

function _applyAreaOverrides(rows) {
  _areaOvRows = _areaOverlayPending(rows || []);   // + changes still waiting in the offline queue
  var merged = _mergedAreas(_areaOvRows);
  _mdeloRenderAreas(merged);
  _mdeloSyncFills(merged);
}
async function loadAreaOverrides() {
  _areaOvReady = false;   // realtime events that arrive mid-fetch wait, so an older fetch can't overwrite them
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/area_overrides?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (!r.ok) { _syncSnapRestore('areas', _applyAreaOverrides); return; }
    var rows = await r.json();
    _applyAreaOverrides(rows);
    _syncSnapSave('areas', rows);
  } catch (e) {
    _syncSnapRestore('areas', _applyAreaOverrides);
  } finally {
    _areaOvReady = true;
    var q = _areaOvQueue; _areaOvQueue = [];
    q.forEach(_areaRtApply);
  }
}

// ── area_overrides realtime (channel is set up in _startRealtime) ──
// Every change made by anyone (console /არე, SQL) reaches every open viewer live. Rows are
// replaced whole (the payload carries all columns; NULL = inherit the baked value). A
// DELETE event (manual SQL cleanup) carries only the primary key — enough to drop the row,
// which un-hides a baked area that a deleted=true row was covering.
var _areaOvReady = false, _areaOvQueue = [];
function _areaRtApply(payload) {
  var isDel = payload.eventType === 'DELETE';
  var row = isDel ? payload.old : payload.new;
  if (!row || row.map_id !== _MAP_ID || !row.area_id) return;
  var i = _areaOvRows.findIndex(function (x) { return x.area_id === row.area_id; });
  if (isDel) { if (i >= 0) _areaOvRows.splice(i, 1); else return; }
  else if (i >= 0) _areaOvRows[i] = row;
  else _areaOvRows.push(row);
  _areaApplySoon();
}
// A bulk write (brush area, group delete) fires one realtime event per row; rebuild once, not per event.
var _areaApplyT = null;
function _areaApplySoon() {
  if (_areaApplyT) return;
  _areaApplyT = setTimeout(function () {
    _areaApplyT = null;
    _syncSnapSave('areas', _areaOvRows);
    _applyAreaOverrides(_areaOvRows);
  }, 60);
}
function _areaRtEvent(payload) {
  if (!_areaOvReady) { _areaOvQueue.push(payload); return; }
  _areaRtApply(payload);
}
window._areaRtEvent = _areaRtEvent;
window._mergedAreas = _mergedAreas;
window._applyAreaOverrides = _applyAreaOverrides;
window.loadAreaOverrides = loadAreaOverrides;

// Partial upsert — called from terminal.js (/არე). `fields` may include any of:
// x1, y1, x2, y2, label, label_en, tooltip, tooltip_en, deleted, fill_tile_id, fill_days,
// filled_at (null clears). Only the given keys are
// written (merge-duplicates leaves every other column alone). One request covers all the
// ids (a single bulk upsert = all-or-nothing), which is how a same-named group of
// rectangles is edited or deleted together. On success the local rows, the offline
// snapshot and the DOM are updated at once — no reload needed.
function _areaLocalApply(items) {
  items.forEach(function (it) {
    var row = _areaOvRows.find(function (x) { return x.area_id === it.id; });
    if (!row) { row = { map_id: _MAP_ID, area_id: it.id }; _areaOvRows.push(row); }
    Object.assign(row, it.fields);
  });
  _syncSnapSave('areas', _areaOvRows);
  _applyAreaOverrides(_areaOvRows);
}
function _areaSaveQueued(items) {
  items.forEach(function (it) {
    var cur = _pendingPayloadOf('area', it.id);
    var merged = Object.assign({}, cur ? cur.fields : {}, it.fields);
    window.pendingAdd('area', it.id, 'არე ' + (merged.label || it.id), { map_id: _MAP_ID, area_id: it.id, fields: merged });
  });
  _areaLocalApply(items);
  _queuedNote();
  return true;
}
// items = [{ id, fields }]; one bulk request = all-or-nothing online. Offline (or no answer from the
// server) every item goes into the pending queue and the local copy/DOM is updated at once.
async function _areaSaveItems(items) {
  if (!navigator.onLine) return _areaSaveQueued(items);
  var now = new Date().toISOString();
  var rows = items.map(function (it) {
    return Object.assign({ map_id: _MAP_ID, area_id: it.id, updated_at: now }, it.fields);
  });
  var r;
  try {
    r = await fetch(SUPA_URL + '/rest/v1/area_overrides', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }, _authHeaders()),
      body: JSON.stringify(rows)
    });
  } catch (e) { return _areaSaveQueued(items); }
  try {
    if (r.ok) { _areaLocalApply(items); return true; }
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
}
window.areaOverrideSaveMany = function (areaIds, fields) {
  return _areaSaveItems(areaIds.map(function (id) { return { id: id, fields: fields }; }));
};
window.areaOverrideSave = function (areaId, fields) { return window.areaOverrideSaveMany([areaId], fields); };

// Same as SaveMany but every row has its own fields: items = [{ id, fields }]. One request, so a
// brush-drawn area (many rectangles) is saved all-or-nothing. All rows MUST carry the same keys
// (PostgREST bulk-insert requirement) — terminal.js builds them that way.
window.areaOverrideSaveRows = function (items) { return _areaSaveItems(items); };

// Soft-deleted areas, for /არე აღდგენა: [{ id, label, en, x1, y1, x2, y2, baked }] ordered by id.
// A deleted baked area keeps its baked values plus any text/geometry overrides made before the
// delete; an unnamed grouped member borrows its group master's name (as the DOM does).
window.areaDeletedList = function () {
  var bakedList = _CFG.hotAreas || [], baked = {};
  bakedList.forEach(function (a) { if (a.id) baked[a.id] = a; });
  var out = [];
  _areaOvRows.forEach(function (r) {
    if (!r.deleted) return;
    var b = baked[r.area_id], a;
    if (b) {
      a = Object.assign({}, b);
      ['x1', 'y1', 'x2', 'y2', 'label', 'label_en'].forEach(function (k) { if (r[k] != null) a[k] = r[k]; });
    } else if (r.x1 != null && r.y1 != null && r.x2 != null && r.y2 != null) {
      a = { id: r.area_id, x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2, label: r.label, label_en: r.label_en };
    } else return;
    var label = _mdeloTxt(a.label);
    if (!label && a.groupId) {
      var m = bakedList.find(function (x) { return x.groupId === a.groupId && x.label; });
      if (m) label = _mdeloTxt(m.label);
    }
    out.push({ id: a.id, label: label, en: _mdeloTxt(a.label_en), x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, baked: !!b });
  });
  out.sort(function (x, y) { return x.id < y.id ? -1 : x.id > y.id ? 1 : 0; });
  return out;
};

// ── object overrides (Supabase object_overrides) — console-placed catalog objects ──
// Row: { map_id, object_id, tile_id, x, y, cols, rows, title, title_en }. Pure additions
// on top of baked _CFG.objects (never merges/overrides one) — hard delete only, unlike
// areas' soft-delete pattern (a removed console object is just re-placed if needed again).
var _objOvRows = [];

async function loadObjectOverrides() {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/object_overrides?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (!r.ok) { _syncSnapRestore('objects', _objApply); return; }
    var rows = await r.json();
    _objApply(rows);
    _syncSnapSave('objects', _objOvRows);
  } catch (e) {
    _syncSnapRestore('objects', _objApply);
  }
}
// rows from the server (or the offline copy) + changes still waiting in the queue, then draw
function _objApply(rows) {
  _objOvRows = _objOverlayPending(rows || []);
  _mdeloRenderObjects(_objOvRows);
}
window.loadObjectOverrides = loadObjectOverrides;

// ── object_overrides realtime (channel set up in _startRealtime) ──
function _objRtApply(payload) {
  var isDel = payload.eventType === 'DELETE';
  var row = isDel ? payload.old : payload.new;
  if (!row || row.map_id !== _MAP_ID || !row.object_id) return;
  var i = _objOvRows.findIndex(function (x) { return x.object_id === row.object_id; });
  if (isDel) {
    if (i >= 0) _objOvRows.splice(i, 1); else return;
    window._consoleObjs.delete(row.object_id);
  } else if (i >= 0) _objOvRows[i] = row;
  else _objOvRows.push(row);
  _objOvRows = _objOverlayPending(_objOvRows);   // a queued local change wins over an older server echo
  _syncSnapSave('objects', _objOvRows);
  _mdeloRenderObjects(_objOvRows);
}
window._objRtApply = _objRtApply;

// Insert/upsert one console object — called from terminal.js (/ობიექტი დადება).
function _objSaveQueued(objectId, fields) {
  var cur = _pendingPayloadOf('object', objectId);
  var merged = Object.assign({}, cur && cur.op === 'save' ? cur.fields : {}, fields);   // a queued delete is replaced by the new save
  window.pendingAdd('object', objectId, 'ობიექტი ' + (merged.title || objectId), { op: 'save', map_id: _MAP_ID, object_id: objectId, fields: merged });
  var row = Object.assign({ map_id: _MAP_ID, object_id: objectId, updated_at: new Date().toISOString() }, fields);
  var i = _objOvRows.findIndex(function (x) { return x.object_id === objectId; });
  if (i >= 0) Object.assign(_objOvRows[i], row); else _objOvRows.push(row);
  _syncSnapSave('objects', _objOvRows);
  _mdeloRenderObjects(_objOvRows);
  _queuedNote();
  return true;
}
function _objDeleteQueued(objectId) {
  window.pendingAdd('object', objectId, 'ობიექტის წაშლა', { op: 'delete', map_id: _MAP_ID, object_id: objectId });
  var i = _objOvRows.findIndex(function (x) { return x.object_id === objectId; });
  if (i >= 0) _objOvRows.splice(i, 1);
  window._consoleObjs.delete(objectId);
  _syncSnapSave('objects', _objOvRows);
  _mdeloRenderObjects(_objOvRows);
  _queuedNote();
  return true;
}
window.objectOverrideSave = async function (objectId, fields) {
  if (!navigator.onLine) return _objSaveQueued(objectId, fields);
  var row = Object.assign({ map_id: _MAP_ID, object_id: objectId, updated_at: new Date().toISOString() }, fields);
  var r;
  try {
    r = await fetch(SUPA_URL + '/rest/v1/object_overrides', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }, _authHeaders()),
      body: JSON.stringify([row])
    });
  } catch (e) { return _objSaveQueued(objectId, fields); }
  try {
    if (r.ok) {
      var i = _objOvRows.findIndex(function (x) { return x.object_id === objectId; });
      if (i >= 0) Object.assign(_objOvRows[i], row); else _objOvRows.push(row);
      _syncSnapSave('objects', _objOvRows);
      _mdeloRenderObjects(_objOvRows);
      return true;
    }
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// Hard delete — called from terminal.js (/ობიექტი წაშ). Offline: queued as a DELETE.
window.objectOverrideDelete = async function (objectId) {
  if (!navigator.onLine) return _objDeleteQueued(objectId);
  var r;
  try {
    r = await fetch(
      SUPA_URL + '/rest/v1/object_overrides?map_id=eq.' + encodeURIComponent(_MAP_ID) + '&object_id=eq.' + encodeURIComponent(objectId),
      { method: 'DELETE', headers: Object.assign({ 'Prefer': 'return=minimal' }, _authHeaders()) }
    );
  } catch (e) { return _objDeleteQueued(objectId); }
  try {
    if (r.ok) {
      var i = _objOvRows.findIndex(function (x) { return x.object_id === objectId; });
      if (i >= 0) _objOvRows.splice(i, 1);
      window._consoleObjs.delete(objectId);
      _syncSnapSave('objects', _objOvRows);
      _mdeloRenderObjects(_objOvRows);
      return true;
    }
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// Partial upsert — called from terminal.js. `fields` may include any of:
// parent_id, icon, title, items_json, deleted. Only the given keys are written;
// PostgREST's merge-duplicates upsert leaves every other column untouched.
window.menuOverrideSave = async function (nodeId, fields) {
  try {
    var body = Object.assign({ map_id: _MAP_ID, node_id: nodeId, updated_at: new Date().toISOString() }, fields);
    var r = await fetch(SUPA_URL + '/rest/v1/menu_overrides', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: JSON.stringify(body)
    });
    if (r.ok) return true;
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// ── shared terminal macros (Supabase) ──
// Personal ("local") macros never leave the device — see terminal.js localStorage.
// Shared ("საერთო") macros are visible to every viewer; cached in window._tmMacroShared
// (name -> {commands: [...], min_tier: null|'visitor'|'caretaker'|'resident'})
// so terminal.js can resolve them with zero network latency once boot has
// finished. min_tier is set ONLY by shadow_admin (enforced server-side by a
// DB trigger, not just this client) — it's the sole mechanism that lets a
// lower tier run a specific whitelisted macro without granting standalone
// access to the raw commands inside it.
window._tmMacroShared = {};

async function loadMacroOverrides() {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/terminal_macros?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (!r.ok) return;
    var rows = await r.json();
    var shared = {};
    rows.forEach(function (row) { shared[row.name] = { commands: row.commands_json || [], min_tier: row.min_tier || null }; });
    window._tmMacroShared = shared;
  } catch (e) {}
}

window.macroOverrideSave = async function (name, commands, minTier) {
  try {
    var body = { map_id: _MAP_ID, name: name, commands_json: commands, min_tier: minTier || null, updated_at: new Date().toISOString() };
    var r = await fetch(SUPA_URL + '/rest/v1/terminal_macros', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: JSON.stringify(body)
    });
    if (r.ok) { window._tmMacroShared[name] = { commands: commands, min_tier: minTier || null }; return true; }
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

window.macroOverrideDelete = async function (name) {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/terminal_macros?map_id=eq.' + encodeURIComponent(_MAP_ID) + '&name=eq.' + encodeURIComponent(name),
      { method: 'DELETE', headers: _authHeaders() }
    );
    if (r.ok) { delete window._tmMacroShared[name]; return true; }
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// ── legend "?" text: >>flag block splitter ──
// Splits raw legend text into blocks on lines that start with '>>flag'.
// Everything before the first '>>flag' line is the default/fallback block.
// Mirrors the dialogue engine's conditions[] convention (see _dlgShowNode):
// first matching flag wins, order-of-appearance breaks ties for non-tier flags.
function _legendSplitBlocks(raw) {
  const lines = String(raw || '').split('\n');
  const reFlag = /^\s*>>\s*(\S+)\s*$/;
  const blocks = [{ flag: null, lines: [] }];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(reFlag);
    if (m) blocks.push({ flag: m[1], lines: [] });
    else blocks[blocks.length - 1].lines.push(lines[i]);
  }
  return blocks.map(b => ({ flag: b.flag, text: b.lines.join('\n').trim() }));
}
function _legendResolveText(raw) {
  const blocks = _legendSplitBlocks(raw);
  const defaultText = (blocks.find(b => b.flag === null) || {}).text || '';
  if (typeof flagHas === 'function') {
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].flag && flagHas(blocks[i].flag)) return blocks[i].text;
    }
  }
  return defaultText;
}
window._legendResolveText = _legendResolveText;

// ── main "?" legend override (Supabase) ──
// The legend's baked-in text (export time) lives in #questPopup. A single row
// per map_id is enough — there's only one legend, not a tree like the menu.
function _applyLegendOverrideRows(rows) {
  if (rows && rows[0] && rows[0].text != null) {
    var p = document.getElementById('questPopup');
    if (p) {
      p.dataset.fullRawKa = rows[0].text || '';
      p.dataset.fullRawEn = rows[0].text_en || '';
      var resolved = _legendResolveText(_i18n({ ka: p.dataset.fullRawKa, en: p.dataset.fullRawEn }));
      p.dataset.full = resolved;
      if (p.style.display === 'block') p.textContent = resolved;
      // Button visibility was frozen at export time (hidden if the map had
      // no description then) — every fresh page load should reflect the
      // live override, not just the session that saved it.
      var btn = document.getElementById('questBtn');
      if (btn) btn.style.display = resolved ? '' : 'none';
    }
  }
}
async function loadLegendOverride() {
  try {
    var r = await fetch(
      SUPA_URL + '/rest/v1/legend_overrides?map_id=eq.' + encodeURIComponent(_MAP_ID),
      { headers: { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY } }
    );
    if (!r.ok) { _syncRestoreOverlay('legend', _applyLegendOverrideRows, _legendOverlayPending); return; }
    var rows = await r.json();
    _applyLegendOverrideRows(_legendOverlayPending(rows));
    _syncSnapSave('legend', rows);
  } catch (e) {
    _syncRestoreOverlay('legend', _applyLegendOverrideRows, _legendOverlayPending);
  }
}

window.legendOverrideSave = async function (textKa, textEn) {
  try {
    var body = { map_id: _MAP_ID, text: textKa, text_en: (textEn != null ? textEn : ''), updated_at: new Date().toISOString() };
    var r = await fetch(SUPA_URL + '/rest/v1/legend_overrides', {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      }, _authHeaders()),
      body: JSON.stringify(body)
    });
    if (r.ok) return true;
    var errBody = r.text ? await r.text().catch(function () { return ''; }) : '';
    return { ok: false, status: r.status, msg: errBody.slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// ── offline pending-edit queue ──────────────────────────────────────────
// Dialogue/menu-item/legend saves normally go straight to Supabase
// (dlgOverrideSave / menuOverrideSave / legendOverrideSave above). When the
// device is offline at save time, terminal.js pushes the same payload here
// instead of calling those functions directly. Each entry is a FULL
// snapshot, not a delta — same convention as the override tables
// themselves — so a second offline edit to the same target simply replaces
// the first in the queue rather than stacking two edits to be replayed in
// order.
var _PENDING_KEY = 'mdelo_pending_queue';

function _pendingGet() {
  try { return JSON.parse(localStorage.getItem(_PENDING_KEY) || '[]'); } catch (e) { return []; }
}
function _pendingSet(arr) {
  try { localStorage.setItem(_PENDING_KEY, JSON.stringify(arr)); } catch (e) {}
}
function _pendingKeyFor(kind, key) { return kind + '::' + (key || ''); }

// Add/replace a pending entry. `kind` is 'dlg' | 'menuItem' | 'legend'.
// `key` identifies the target within that kind (obj title / node id / fixed
// '__legend__'). `payload` is whatever the matching *OverrideSave function
// needs at flush time — see _pendingFlushOne.
window.pendingAdd = function (kind, key, label, payload) {
  var arr = _pendingGet();
  var pk = _pendingKeyFor(kind, key);
  var entry = { pk: pk, kind: kind, key: key, label: label, payload: payload, ts: Date.now() };
  var idx = arr.findIndex(function (e) { return e.pk === pk; });
  if (idx >= 0) arr[idx] = entry; else arr.push(entry);
  _pendingSet(arr);
  if (typeof _gmUpdateSyncStatus === 'function') _gmUpdateSyncStatus();
  return arr.length;
};
window.pendingList  = function () { return _pendingGet(); };
window.pendingCount = function () { return _pendingGet().length; };
window.pendingRemove = function (pk) {
  _pendingSet(_pendingGet().filter(function (e) { return e.pk !== pk; }));
  if (typeof _gmUpdateSyncStatus === 'function') _gmUpdateSyncStatus();
};
window.pendingClear  = function () {
  _pendingSet([]);
  if (typeof _gmUpdateSyncStatus === 'function') _gmUpdateSyncStatus();
};

// Dispatches one queued entry to its real Supabase save function. Returns
// whatever that function returns: `true` on success, or an { ok:false,
// status, msg } error object.
async function _pendingFlushOne(entry) {
  if (entry.kind === 'dlg') return await window.dlgOverrideSave(entry.payload.title, entry.payload.nodes, entry.payload.dsl, entry.payload.titleEn);
  if (entry.kind === 'menuItem') return await window.menuOverrideSave(entry.payload.nodeId, entry.payload.fields);
  if (entry.kind === 'legend') return await window.legendOverrideSave(entry.payload.textKa, entry.payload.textEn);
  if (entry.kind === 'todo') return await _gmSaveTodoState(entry.payload.todoId, entry.payload.checked, entry.payload.value);
  if (entry.kind === 'scn') return await _scnFlushOne(entry.payload);        // interior scenes: inventory_nodes / interior_hotspots / interior_scenes
  if (entry.kind === 'area') return await _areaFlushOne(entry.payload);       // area_overrides (one merged row per area_id)
  if (entry.kind === 'object') return await _objectFlushOne(entry.payload);   // object_overrides (save or delete)
  if (entry.kind === 'panel') return await _panelFlushOne(entry.payload);   // table `panels`: list panels AND hexagon rings
  if (entry.kind === 'hud') {   // shared HUD row (hud.js exposes the upsert); until it does, treat as transient
    if (typeof window.hudUpsertShared !== 'function') return { ok: false, status: 0, msg: 'hud.js ვერ მოიძებნა' };
    var hr = await window.hudUpsertShared(entry.payload);
    return hr === true ? true : { ok: false, status: (hr && hr.status) || 0, msg: (hr && hr.error) || 'HUD' };
  }
  return { ok: false, status: 0, msg: 'უცნობი queue ტიპი: ' + entry.kind };
}

// ── `panels` writes from the queue (kind 'panel') ──
// payload = { op:'save', row:{ panel_id, map_id, layout, title, title_en, icon, buttons, config? } }
//         | { op:'delete', panel_id }
// panel_id is generated on the client (crypto.randomUUID) so replaying a save is an idempotent
// upsert (POST + merge-duplicates), never a duplicate row. A delete of a row that is already gone
// is a success (PostgREST answers 204 either way). RLS (owner only) still decides on the server.
async function _panelFlushOne(pl) {
  try {
    if (pl.op === 'delete') {
      var d = await fetch(SUPA_URL + '/rest/v1/panels?panel_id=eq.' + encodeURIComponent(pl.panel_id),
        { method: 'DELETE', headers: _authHeaders() });
      if (d.ok) return true;
      return { ok: false, status: d.status, msg: (await d.text().catch(function () { return ''; })).slice(0, 150) };
    }
    var row = Object.assign({}, pl.row, { updated_at: new Date().toISOString() });
    if (pl.exists) {
      // the row is already on the server: PATCH (not an upsert), because the server's per-user limit check
      // fires on INSERT even for an upsert that ends up updating. 0 rows back = gone/not ours -> permanent 404.
      var pb = { title: row.title, title_en: row.title_en, icon: row.icon, buttons: row.buttons, updated_at: row.updated_at };
      if (row.config !== undefined) pb.config = row.config;
      var u = await fetch(SUPA_URL + '/rest/v1/panels?panel_id=eq.' + encodeURIComponent(row.panel_id), {
        method: 'PATCH',
        headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, _authHeaders()),
        body: JSON.stringify(pb)
      });
      var ut = await u.text().catch(function () { return ''; });
      if (!u.ok) return { ok: false, status: u.status, msg: ut.slice(0, 150) };
      var ua = []; try { ua = JSON.parse(ut); } catch (e) {}
      if (!ua || !ua.length) return { ok: false, status: 404, msg: 'პანელი სერვერზე აღარ არსებობს (ან უფლება არ გაქვს)' };
      return true;
    }
    var r = await fetch(SUPA_URL + '/rest/v1/panels?on_conflict=panel_id', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }, _authHeaders()),
      body: JSON.stringify(row)
    });
    if (r.ok) return true;
    return { ok: false, status: r.status, msg: (await r.text().catch(function () { return ''; })).slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
}

// ── offline helpers shared by panels (runtime.js) and hexagons (hexagon.js) ──
function _panelNewId() {
  try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
  });
}
// p = { panel_id?, title, title_en?, icon?, buttons, config? }; exists = the row is already on the server.
// Queues the save (key = panel_id: a later edit of the same panel replaces the earlier one) and returns the local row.
window.panelQueueSave = function (layout, p, exists) {
  var id = p.panel_id || _panelNewId();
  var row = { panel_id: id, map_id: _MAP_ID, layout: layout, title: p.title, title_en: p.title_en || null,
    icon: p.icon || null, buttons: p.buttons, updated_at: new Date().toISOString() };
  if (p.config !== undefined) row.config = p.config;
  window.pendingAdd('panel', id, (layout === 'ring' ? 'ჰექსაგონი ' : 'პანელი ') + p.title, { op: 'save', exists: !!exists, row: row });
  return row;
};
// A panel created offline and deleted before it ever synced just disappears from the queue.
window.panelQueueDelete = function (id, title) {
  var pk = _pendingKeyFor('panel', id);
  var cur = _pendingGet().find(function (e) { return e.pk === pk; });
  if (cur && cur.payload && cur.payload.op === 'save' && cur.payload.exists === false) { window.pendingRemove(pk); return; }
  window.pendingAdd('panel', id, 'წაშლა: ' + (title || ''), { op: 'delete', panel_id: id });
};
// Server rows + what is still waiting in the queue = what the user should see (never throws).
window.panelsOverlayPending = function (rows, layout) {
  var out = Array.isArray(rows) ? rows.slice() : [];
  var q = []; try { q = window.pendingList(); } catch (e) {}
  q.forEach(function (e) {
    if (e.kind !== 'panel' || !e.payload) return;
    var pl = e.payload;
    if (pl.op === 'delete') { out = out.filter(function (x) { return x.panel_id !== pl.panel_id; }); return; }
    var row = pl.row;
    if (!row || row.layout !== layout || row.map_id !== _MAP_ID) return;
    var i = out.findIndex(function (x) { return x.panel_id === row.panel_id; });
    if (i >= 0) out[i] = Object.assign({}, out[i], row); else out.push(Object.assign({}, row));
  });
  out.sort(function (a, b) { return a.title < b.title ? -1 : a.title > b.title ? 1 : 0; });
  return out;
};

// ── area_overrides / object_overrides in the offline queue ──
// Writes are PARTIAL upserts (only the given columns), so a queued entry per area_id/object_id keeps the
// merged union of all fields written offline (a later write must not drop an earlier one). One row per
// request at flush time, so differing key sets never meet in one bulk insert.
function _queuedNote() {   // terminal feedback: the command printed "✓ saved", but the change is only queued
  setTimeout(function () {
    try { if (typeof _tmL === 'function') _tmL('tdm', '📴 ოფლაინ — ცვლილება რიგშია, ინტერნეტით დასინქრონდება'); } catch (e) {}
  }, 0);
}
function _pendingPayloadOf(kind, key) {
  var pk = _pendingKeyFor(kind, key);
  var cur = _pendingGet().find(function (e) { return e.pk === pk; });
  return cur && cur.payload ? cur.payload : null;
}
async function _postRow(table, row) {
  try {
    var r = await fetch(SUPA_URL + '/rest/v1/' + table, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }, _authHeaders()),
      body: JSON.stringify([row])
    });
    if (r.ok) return true;
    return { ok: false, status: r.status, msg: (await r.text().catch(function () { return ''; })).slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
}
// pl = { table, id, method:'POST'|'PATCH'|'DELETE', body? } (interior-scenes.js). POST = insert with the id made on the
// phone (merge-duplicates: a replay can't duplicate); PATCH of a row that no longer exists = permanent 404.
async function _scnFlushOne(pl) {
  var base = SUPA_URL + '/rest/v1/' + pl.table;
  try {
    var r;
    if (pl.method === 'DELETE') {
      r = await fetch(base + '?id=eq.' + encodeURIComponent(pl.id), { method: 'DELETE', headers: Object.assign({ 'Prefer': 'return=minimal' }, _authHeaders()) });
    } else if (pl.method === 'PATCH') {
      r = await fetch(base + '?id=eq.' + encodeURIComponent(pl.id), {
        method: 'PATCH',
        headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, _authHeaders()),
        body: JSON.stringify(pl.body || {})
      });
      var t = await r.text().catch(function () { return ''; });
      if (!r.ok) return { ok: false, status: r.status, msg: t.slice(0, 150) };
      var arr = []; try { arr = JSON.parse(t); } catch (e) {}
      if (!arr || !arr.length) return { ok: false, status: 404, msg: 'ჩანაწერი სერვერზე აღარ არსებობს' };
      return true;
    } else {
      r = await fetch(base + '?on_conflict=id', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' }, _authHeaders()),
        body: JSON.stringify(Object.assign({ id: pl.id }, pl.body || {}))
      });
    }
    if (r.ok) return true;
    return { ok: false, status: r.status, msg: (await r.text().catch(function () { return ''; })).slice(0, 150) };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
}
async function _areaFlushOne(pl) {
  return _postRow('area_overrides', Object.assign({ map_id: pl.map_id, area_id: pl.area_id, updated_at: new Date().toISOString() }, pl.fields));
}
async function _objectFlushOne(pl) {
  if (pl.op === 'delete') {   // a row that is already gone is fine (DELETE answers 204 either way)
    try {
      var d = await fetch(SUPA_URL + '/rest/v1/object_overrides?map_id=eq.' + encodeURIComponent(pl.map_id) + '&object_id=eq.' + encodeURIComponent(pl.object_id),
        { method: 'DELETE', headers: Object.assign({ 'Prefer': 'return=minimal' }, _authHeaders()) });
      if (d.ok) return true;
      return { ok: false, status: d.status, msg: (await d.text().catch(function () { return ''; })).slice(0, 150) };
    } catch (e) { return { ok: false, status: 0, msg: e.message }; }
  }
  return _postRow('object_overrides', Object.assign({ map_id: pl.map_id, object_id: pl.object_id, updated_at: new Date().toISOString() }, pl.fields));
}
// server rows + still-queued local changes (never throws)
function _areaOverlayPending(rows) {
  var out = Array.isArray(rows) ? rows.slice() : [];
  var q = []; try { q = window.pendingList(); } catch (e) {}
  q.forEach(function (e) {
    var pl = e.payload;
    if (e.kind !== 'area' || !pl || pl.map_id !== _MAP_ID) return;
    var i = out.findIndex(function (x) { return x.area_id === pl.area_id; });
    var merged = Object.assign({}, i >= 0 ? out[i] : { map_id: _MAP_ID, area_id: pl.area_id }, pl.fields);
    if (i >= 0) out[i] = merged; else out.push(merged);
  });
  return out;
}
function _objOverlayPending(rows) {
  var out = Array.isArray(rows) ? rows.slice() : [];
  var q = []; try { q = window.pendingList(); } catch (e) {}
  q.forEach(function (e) {
    var pl = e.payload;
    if (e.kind !== 'object' || !pl || pl.map_id !== _MAP_ID) return;
    if (pl.op === 'delete') { out = out.filter(function (x) { return x.object_id !== pl.object_id; }); return; }
    var i = out.findIndex(function (x) { return x.object_id === pl.object_id; });
    var merged = Object.assign({}, i >= 0 ? out[i] : { map_id: _MAP_ID, object_id: pl.object_id }, pl.fields);
    if (i >= 0) out[i] = merged; else out.push(merged);
  });
  return out;
}

// ── rejected entries ──
// A failure is PERMANENT when the server understood the request and said no (400/403/404/409/422:
// RLS, bad data, constraint). Those must not block the whole queue forever, so the entry moves to a
// separate "rejected" list the user is told about. Everything else (no network, 401 expired token,
// 408/429, 5xx, or an error object without a status) is TRANSIENT: flush stops and retries later.
var _PENDING_REJ_KEY = 'mdelo_pending_rejected';
function _pendingRejGet() { try { return JSON.parse(localStorage.getItem(_PENDING_REJ_KEY) || '[]'); } catch (e) { return []; } }
function _pendingRejSet(a) { try { localStorage.setItem(_PENDING_REJ_KEY, JSON.stringify(a)); } catch (e) {} }
function _pendingIsPermanent(res) {
  var st = res && res.status;
  return st === 400 || st === 403 || st === 404 || st === 409 || st === 422;
}
window.pendingRejectedList = function () { return _pendingRejGet(); };
window.pendingRejectedClear = function () {
  _pendingRejSet([]);
  if (typeof _gmUpdateSyncStatus === 'function') _gmUpdateSyncStatus();
};
// after a flush that changed the server: re-read what the server now says (never throws)
function _pendingRefreshAfterFlush() {
  try { if (typeof window.scenesPrefetch === 'function') { var sp = window.scenesPrefetch(true); if (sp && sp.catch) sp.catch(function () {}); } } catch (e) {}
  ['hexagonsLoad', 'panelsLoad', 'hudLoadShared', 'loadAreaOverrides', 'loadObjectOverrides'].forEach(function (fn) {
    try { if (typeof window[fn] === 'function') { var r = window[fn](); if (r && r.catch) r.catch(function () {}); } } catch (e) {}
  });
}

// Replays the whole queue in arrival order (oldest first). Stops at the
// first failure — e.g. still offline, or a genuine server error — so the
// remaining entries stay queued for the next attempt instead of every one
// of them failing in a burst. Persists to localStorage after every step,
// so a page reload mid-flush never loses progress already made.
window.pendingFlush = async function () {
  var arr = _pendingGet();
  if (!arr.length) return { flushed: 0, remaining: 0, rejected: 0, error: null };
  var flushed = 0, rejected = 0;
  while (arr.length) {
    var entry = arr[0];
    var res;
    try { res = await _pendingFlushOne(entry); } catch (e) { res = { ok: false, status: 0, msg: e.message }; }
    if (res === true) {
      arr.shift();
      flushed++;
      _pendingSet(arr);
    } else if (_pendingIsPermanent(res)) {
      // the server said no for good: park it in the rejected list and carry on with the rest
      var rej = _pendingRejGet();
      rej.push({ entry: entry, status: res.status, msg: res.msg || '', ts: Date.now() });
      _pendingRejSet(rej);
      arr.shift();
      rejected++;
      _pendingSet(arr);
    } else {
      _pendingSet(arr);
      if (flushed || rejected) _pendingRefreshAfterFlush();
      return { flushed: flushed, remaining: arr.length, rejected: rejected, error: res };
    }
  }
  if (flushed || rejected) _pendingRefreshAfterFlush();
  if (typeof _gmUpdateSyncStatus === 'function') _gmUpdateSyncStatus();
  return { flushed: flushed, remaining: 0, rejected: rejected, error: null };
};

// ── /შენახვა /ჩატვირთვა — portable JSON snapshot of the pending queue ──
// The localStorage queue survives a page reload but not a dead access
// token: if the refresh_token itself expires while still offline (long
// trip, dead zone), pendingFlush() will keep failing with an auth error
// forever on THIS device. Exporting the queue to a JSON file lets it be
// carried to any browser/device with a fresh login and flushed from there
// — the file format is just { map_id, exported_at, entries[] }, and
// entries[] is exactly what pendingAdd() already stores, so importing is a
// straight merge into the local queue using the same pk-replace semantics.
window.pendingExportDownload = function (filename) {
  var arr = _pendingGet();
  if (!arr.length) return { ok: false, count: 0 };
  var snapshot = {
    map_id: (typeof _MAP_ID !== 'undefined' ? _MAP_ID : null),
    exported_at: new Date().toISOString(),
    entries: arr
  };
  var blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  return { ok: true, count: arr.length };
};

// Opens the OS file picker, parses the chosen JSON, and merges its entries
// into the local pending-queue (pk-replace — an imported entry overwrites
// a same-target local one, mirroring the merge-duplicates upsert the
// override tables themselves use once the entry actually reaches Supabase).
window.pendingImportPrompt = function () {
  return new Promise(function (resolve) {
    var inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'application/json,.json';
    inp.style.display = 'none';
    inp.addEventListener('change', function () {
      var f = inp.files && inp.files[0];
      if (inp.parentNode) document.body.removeChild(inp);
      if (!f) { resolve({ ok: false, msg: 'ფაილი არჩეული არ არის' }); return; }
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var data = JSON.parse(reader.result);
          var entries = (data && Array.isArray(data.entries)) ? data.entries : [];
          if (!entries.length) { resolve({ ok: false, msg: 'ფაილში ცვლილებები არ არის' }); return; }
          var arr = _pendingGet();
          entries.forEach(function (e) {
            if (!e || !e.pk) return;
            var idx = arr.findIndex(function (x) { return x.pk === e.pk; });
            if (idx >= 0) arr[idx] = e; else arr.push(e);
          });
          _pendingSet(arr);
          resolve({ ok: true, count: entries.length, mapId: data.map_id || null });
        } catch (err) { resolve({ ok: false, msg: 'JSON ვერ დაიპარსა: ' + err.message }); }
      };
      reader.onerror = function () { resolve({ ok: false, msg: 'ფაილის წაკითხვა ვერ მოხერხდა' }); };
      reader.readAsText(f);
    });
    document.body.appendChild(inp);
    inp.click();
  });
};

// ── init ──
// Toggle handler for the legend-tree static todo items (exportMenuHTML output).
// Visual-only for now — no persistence; resets on reload.
window.toggleTodoInExport = function(todoId) {
  const elements = document.querySelectorAll('[data-todo-id="' + todoId + '"] .todo-sym');
  elements.forEach(function(el) {
    el.textContent = (el.textContent.trim() === '⬜') ? '✅' : '⬜';
  });
};

window.addEventListener('load', async () => {
  await _authBoot();
  loadNotifs();
  // object overrides MUST render before dialogue overrides are applied — dialogue
  // lookup for a console object finds it by its .hs-object DOM element (see
  // _dlgTargetByTitle), which only exists once loadObjectOverrides() has run.
  loadObjectOverrides().then(function () { loadDialogueOverrides().then(_markerRestore); });
  // HUD (hud.js) draws from the menu tree + todo state: redraw once each has loaded
  loadTodoState().then(function () { if (window.hudRefresh) window.hudRefresh(); });
  loadMenuOverrides().then(function () { if (window.hudRefresh) window.hudRefresh(); });
  if (window.hudLoadShared) window.hudLoadShared();   // shared HUDs (table huds); caretaker+ only, handled inside
  loadMacroOverrides();
  loadLegendOverride();
  loadAreaOverrides();
  _startRealtime();
  applySpotHash();
  applyAreaHash();
  _tmInit();
  // Access tokens expire ~1h after issue (Supabase default). _authBoot()
  // only catches a near-expiry token at the moment the page loads — a tab
  // left open longer than that would otherwise silently drop to
  // isLoggedIn() === false with a perfectly good refresh_token sitting
  // unused. Recheck every 4 min (comfortably inside the 60s pre-expiry
  // refresh window) so a long-lived tab stays logged in.
  setInterval(() => { _authMaybeRefresh().then(() => { if (window.isLoggedIn()) _applyTierFlag(); }); }, 4 * 60 * 1000);
  // A queue can survive from a previous session (tab closed offline, or
  // reopened before ever regaining connection) — try it once at boot too,
  // not just on the 'online' event below, in case the tab loads already
  // connected. Same refresh-before-flush ordering as the 'online' handler.
  if (navigator.onLine && window.pendingCount() > 0) {
    _authMaybeRefresh().then(() => { if (window.isLoggedIn()) window.pendingFlush(); });
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then(reg => {
      if ('periodicSync' in reg) { reg.periodicSync.register('notif-check', { minInterval: 5 * 60 * 1000 }).catch(() => {}); }
      setInterval(() => { if (reg.active) reg.active.postMessage('CHECK_NOTIFS'); }, 5 * 60 * 1000);
    }).catch(() => {});
    navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'NOTIF_UPDATE') loadNotifs(); });
  }
});
window.addEventListener('hashchange', () => { applySpotHash(); applyAreaHash(); });

// ── reconnect sequencing ──
// Order matters here: the access token can go stale WHILE offline (it's
// just a timer, it doesn't know or care about connectivity), so the very
// first thing to do on reconnect is refresh the session — flushing the
// queue against a dead token would just fail every entry with the same
// auth error. Only once isLoggedIn() is confirmed fresh do we attempt the
// queue. If the refresh itself fails (refresh_token also expired — a long
// enough outage), the queue is left untouched for /შენახვა to rescue.
window.addEventListener('online', () => {
  _authMaybeRefresh().then(() => {
    if (!window.isLoggedIn()) {
      if (typeof toast === 'function') toast('კავშირი დაბრუნდა, მაგრამ სესია ამოიწურა — /ლოგინი ხელახლა, ან /შენახვა queue-ს შესანარჩუნებლად');
      return;
    }
    if (window.pendingCount() === 0) return;
    window.pendingFlush().then((res) => {
      if (typeof toast !== 'function') return;
      if (res.flushed) toast('✓ ' + res.flushed + ' ცვლილება დასინქრონდა');
      if (res.rejected) toast('⚠ ' + res.rejected + ' ცვლილება სერვერმა უარყო (მენიუს სინქ-ზოლზე დააჭირე)');
      if (res.remaining) toast('⚠ კიდევ ' + res.remaining + ' queue-ში — /შენახვა შესანახად');
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ── personal panels (stage I) ─────────────────────────────────────────────
// A panel = a titled window of buttons; each button runs ONE terminal command
// ("/...") or ONE saved macro. Stored in Supabase table `panels` (RLS: owner only),
// cached in localStorage for offline; offline edits go through the pending queue (kind 'panel'). The window reuses the dialogue
// popup shell (#hsPopup) but has its own content model.
//
// No tier logic runs at press time in this file: execution goes through
// window.tmRun / window.runMacro, which already check the presser's tier.
// The only tier check here is the add-time block in _panelCheckAction (UX help).
// Button shape: { id, type:'cmd', label:{ka,en?}, icon:'🌿', action:'/cmd...' | 'macroName' }
// ══════════════════════════════════════════════════════════════════════════
window._panels = [];
window._panelsStale = false;   // true when the list came from the offline snapshot
var _PANEL_MAX_BTNS = 30;

// Snapshot key is per USER + map (the editor-override snapshots are per map only —
// reusing that would show one person's panels to another on a shared device).
function _panelsSnapKey() { return 'mdelo_panels_' + (window.myUserId() || 'anon') + '_' + _MAP_ID; }

window.panelsLoad = async function () {
  var uid = window.myUserId();
  window._panelsStale = false;
  if (!uid) { window._panels = []; return window._panels; }
  try {
    var r = await fetch(SUPA_URL + '/rest/v1/panels?map_id=eq.' + encodeURIComponent(_MAP_ID) + '&layout=eq.list&select=*&order=title.asc',
      { headers: _authHeaders() });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    var rows = await r.json();
    window._panels = window.panelsOverlayPending(rows, 'list');   // server rows + not-yet-synced local changes
    try { localStorage.setItem(_panelsSnapKey(), JSON.stringify(window._panels)); } catch (e) {}
  } catch (e) {
    var snap = null;
    try { snap = JSON.parse(localStorage.getItem(_panelsSnapKey()) || 'null'); } catch (e2) {}
    window._panels = window.panelsOverlayPending(Array.isArray(snap) ? snap : [], 'list');
    window._panelsStale = true;   // came from the offline copy (edits are queued and sync later)
  }
  return window._panels;
};

// Find by 1-based number (as listed by /პანელი) or exact title (ka, or en case-insensitive).
window.panelFind = function (q) {
  q = (q || '').trim();
  if (!q) return null;
  var list = window._panels || [];
  if (/^\d+$/.test(q)) return list[+q - 1] || null;
  var lq = q.toLowerCase();
  for (var i = 0; i < list.length; i++) {
    if (list[i].title === q) return list[i];
    if (list[i].title_en && list[i].title_en.toLowerCase() === lq) return list[i];
  }
  return null;
};

function _panelErr(r, body) { return { ok: false, status: r.status, msg: (body || '').slice(0, 150) }; }

// same title already used by a panel or hexagon of this user (the server enforces it too; this is the offline pre-check)
function _panelDupTitle(title, selfId) {
  var hit = function (x) { return x && x.title === title && x.panel_id !== selfId; };
  if ((window._panels || []).some(hit)) return true;
  if (typeof window.hexagonFind === 'function' && !/^\d+$/.test(title)) { var h = window.hexagonFind(title); if (hit(h)) return true; }
  return false;
}
async function _panelSaveQueued(p) {
  if (_panelDupTitle(p.title, p.panel_id)) return { ok: false, status: 409, msg: 'duplicate' };
  var list = window._panels || [];
  var self = p.panel_id ? list.find(function (x) { return x.panel_id === p.panel_id; }) : null;
  var row = window.panelQueueSave('list', { panel_id: p.panel_id, title: p.title, title_en: p.title_en, icon: p.icon, buttons: p.buttons }, !!(self && self.owner));
  var i = list.findIndex(function (x) { return x.panel_id === row.panel_id; });
  if (i >= 0) list[i] = Object.assign({}, list[i], row); else list.push(row);
  list.sort(function (a, b) { return a.title < b.title ? -1 : a.title > b.title ? 1 : 0; });
  window._panels = list;
  try { localStorage.setItem(_panelsSnapKey(), JSON.stringify(list)); } catch (e) {}
  return { ok: true, row: row, queued: true };
}
async function _panelDeleteQueued(panelId) {
  var list = window._panels || [];
  var self = list.find(function (x) { return x.panel_id === panelId; });
  window.panelQueueDelete(panelId, self && self.title);
  window._panels = list.filter(function (x) { return x.panel_id !== panelId; });
  try { localStorage.setItem(_panelsSnapKey(), JSON.stringify(window._panels)); } catch (e) {}
  return { ok: true, queued: true };
}

// p = { panel_id?, title, title_en?, icon?, buttons[] } → { ok:true, row, queued? } | { ok:false, status, msg }
// Offline (or no answer from the server) the save goes into the pending queue and the local copy is updated.
window.panelSave = async function (p) {
  if (!navigator.onLine) return _panelSaveQueued(p);
  var body = {
    title: p.title, title_en: p.title_en || null, icon: p.icon || null,
    buttons: p.buttons, updated_at: new Date().toISOString()
  };
  var url = SUPA_URL + '/rest/v1/panels', method = 'POST';
  if (p.panel_id) { method = 'PATCH'; url += '?panel_id=eq.' + encodeURIComponent(p.panel_id); }
  else body.map_id = _MAP_ID;   // owner comes from the column default auth.uid()
  var r;
  try {
    r = await fetch(url, {
      method: method,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, _authHeaders()),
      body: JSON.stringify(body)
    });
  } catch (e) { return _panelSaveQueued(p); }   // no answer at all = offline in practice
  try {
    var txt = await r.text().catch(function () { return ''; });
    if (!r.ok) return _panelErr(r, txt);
    var rows = []; try { rows = JSON.parse(txt); } catch (e) {}
    var row = rows && rows[0];
    if (!row) return { ok: false, status: r.status, msg: 'ცარიელი პასუხი (უფლება/RLS?)' };
    await window.panelsLoad();   // refresh list + offline snapshot
    return { ok: true, row: row };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

window.panelDelete = async function (panelId) {
  if (!navigator.onLine) return _panelDeleteQueued(panelId);
  var r;
  try {
    r = await fetch(SUPA_URL + '/rest/v1/panels?panel_id=eq.' + encodeURIComponent(panelId),
      { method: 'DELETE', headers: _authHeaders() });
  } catch (e) { return _panelDeleteQueued(panelId); }
  try {
    if (!r.ok) return _panelErr(r, await r.text().catch(function () { return ''; }));
    await window.panelsLoad();
    return { ok: true };
  } catch (e) { return { ok: false, status: 0, msg: e.message }; }
};

// ── add-time block (simplified): checks only the TOP-LEVEL command key against the
// presser's tier (+ a macro's min_tier). Sub-command tiers (e.g. "/არე ... შევსება")
// are not inspected here; they are still enforced inside the command at press time.
// Returns { ok, action (normalized), msg?, warn? }.
function _panelCheckAction(raw) {
  var a = (raw || '').trim();
  var m = a.match(/^\[\$(.+)\]$/) || a.match(/^\$(.+)$/);
  if (m) a = m[1].trim();
  if (!a) return { ok: false, msg: 'ბრძანება ან მაკრო ცარიელია' };
  var tierOf = function (key) { return (typeof _TM_MIN_TIER !== 'undefined' && _TM_MIN_TIER[key]) || null; };
  var firstDenied = function (cmds) {
    for (var i = 0; i < cmds.length; i++) {
      var c = (cmds[i] || '').trim(); if (!c) continue;
      var key = (typeof _tmCmdKeyFor === 'function') ? _tmCmdKeyFor(c) : c.replace(/^\//, '').split(/\s+/)[0];
      var need = tierOf(key);
      if (need && !window._tierAtLeast(need)) return { key: key, need: need };
    }
    return null;
  };
  if (a.charAt(0) === '/') {
    var parts = (typeof _tmSplitChain === 'function') ? _tmSplitChain(a.slice(1)) : [a];
    var d = firstDenied(parts);
    if (d) return { ok: false, msg: '✗ „/' + d.key + '" საჭიროებს „' + d.need + '" tier-ს' };
    return { ok: true, action: a };
  }
  if (typeof _tmMacroResolve !== 'function') return { ok: true, action: a };
  var hit = _tmMacroResolve(a);
  if (!hit) return { ok: false, msg: '✗ მაკრო ვერ მოიძებნა: ' + a };
  if (hit.minTier) {
    if (!window._tierAtLeast(hit.minTier)) return { ok: false, msg: '✗ მაკრო საჭიროებს „' + hit.minTier + '" tier-ს' };
  } else {
    var d2 = firstDenied(hit.commands || []);
    if (d2) return { ok: false, msg: '✗ მაკროს ბრძანება „/' + d2.key + '" საჭიროებს „' + d2.need + '" tier-ს' };
  }
  var warn = '';
  try { if (typeof _tmMacroLocalAll === 'function' && _tmMacroLocalAll()[a]) warn = '⚠ ლოკალური მაკროა — მხოლოდ ამ მოწყობილობაზე იმუშავებს'; } catch (e) {}
  return { ok: true, action: a, warn: warn };
}
window._panelCheckAction = _panelCheckAction;

// ── window shell (reuses #hsPopup) ──
// Panel look lives in one injected <style> (the viewer's index.html is generated by the
// editor, so viewer-side CSS is kept here). #hsPopup.panel-mode: no fade/mask, no
// transitions, height follows content (scroll only if it cannot fit the screen),
// framed title bar. Selectors rely on ids used by openHsPopup; everything is !important
// because the template's own rules are not visible from this repo.
function _panelEnsureStyle() {
  if (document.getElementById('panelStyles')) return;
  var st = document.createElement('style'); st.id = 'panelStyles';
  st.textContent =
    '#hsPopup.panel-mode, #hsPopup.panel-mode *{transition:none !important;animation:none !important;}' +
    '#hsPopup.panel-mode{height:auto !important;max-height:none !important;}' +
    '#hsPopup.panel-mode #hsPopupScroll{height:auto !important;max-height:calc(100vh - 150px) !important;overflow-y:auto !important;' +
      '-webkit-mask-image:none !important;mask-image:none !important;}' +
    '#hsPopup.panel-mode #hsPopupScroll::before,#hsPopup.panel-mode #hsPopupScroll::after,' +
    '#hsPopup.panel-mode #hsPopupBody::before,#hsPopup.panel-mode #hsPopupBody::after{display:none !important;content:none !important;}' +
    '#hsPopup.panel-mode #hsPopupBody{opacity:1 !important;max-height:none !important;overflow:visible !important;' +
      '-webkit-mask-image:none !important;mask-image:none !important;padding-top:0 !important;}' +
    '#hsPopup.panel-mode #hsPopupBtns{display:none !important;}' +
    '#hsPopup.panel-mode #hsPopupScroll{padding-bottom:0 !important;}' +
    '#hsPopup.panel-mode #hsPopupBody > button:last-child{margin-bottom:0 !important;}' +
    '#hsPopup.panel-mode #hsPopupTitle{display:flex !important;align-items:center;gap:8px;box-sizing:border-box;' +
      'border:1px solid rgba(88,166,255,0.5);border-radius:8px;background:rgba(88,166,255,0.08);' +
      'padding:5px 5px 5px 12px;margin:0 0 10px !important;}' +
    '#hsPopup.panel-mode #hsPopupTitle .pn-text{flex:1;min-width:0;overflow-wrap:anywhere;}' +
    '#hsPopup.panel-mode #hsPopupTitle .pn-actions{display:flex;gap:5px;flex:none;}' +
    '#hsPopup.panel-mode #hsClose{display:none !important;}' +
    '#hsPopup.panel-mode{padding:12px 14px !important;}';   // template pads 34px on the right for #hsClose
  document.head.appendChild(st);
}
// Panels are anchored at the top: 3px below the bottom edge of the burger button (#menuBtn),
// so the map stays visible underneath. Falls back to 68px if the button is not measurable.
function _panelFit() {
  var popup = document.getElementById('hsPopup');
  if (!popup || !popup.classList.contains('panel-mode')) return;
  var mb = document.getElementById('menuBtn');
  var top = 68;
  if (mb) { var rc = mb.getBoundingClientRect(); if (rc.height > 0) top = Math.round(rc.bottom) + 3; }
  popup.style.setProperty('top', top + 'px', 'important');   // template: top:20% !important
  var sc = document.getElementById('hsPopupScroll');
  if (sc) {   // scroll only if the content cannot fit between the anchor and the screen bottom
    var t = document.getElementById('hsPopupTitle');
    var room = window.innerHeight - top - (t ? t.offsetHeight + 10 : 50) - 36;
    sc.style.setProperty('max-height', Math.max(120, room) + 'px', 'important');
  }
}
// Title-bar action buttons: specs = [{ glyph | svg, label, onclick }] → returns the created buttons.
var _PANEL_ICON_CSS = 'min-width:34px;height:32px;padding:0 6px;box-sizing:border-box;background:transparent;border:1px solid rgba(88,166,255,0.4);' +
  'color:#e6edf3;border-radius:6px;font-size:16px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;';
function _panelSetBar(specs) {
  var t = document.getElementById('hsPopupTitle');
  var old = t.querySelector('.pn-actions'); if (old) old.remove();
  var box = document.createElement('span'); box.className = 'pn-actions';
  var out = specs.map(function (s) {
    var b = document.createElement('button');
    b.style.cssText = _PANEL_ICON_CSS;
    if (s.svg) b.innerHTML = s.svg; else b.textContent = s.glyph;
    if (s.label) { b.title = s.label; b.setAttribute('aria-label', s.label); }
    b.onclick = s.onclick;
    box.appendChild(b); return b;
  });
  t.appendChild(box);
  return out;
}
function _panelShell(title) {
  _panelEnsureStyle();
  openHsPopup(null, title, '', null);
  if (_twTimer) { clearInterval(_twTimer); _twTimer = null; }   // openHsPopup starts a typewriter on empty text
  var popup = document.getElementById('hsPopup');
  popup.classList.add('panel-mode');
  var t = document.getElementById('hsPopupTitle');
  t.textContent = '';
  var tx = document.createElement('span'); tx.className = 'pn-text'; tx.textContent = title || ''; t.appendChild(tx);
  var body = document.getElementById('hsPopupBody');
  body.innerHTML = '';
  var bw = document.getElementById('hsPopupBtns'); if (bw) bw.innerHTML = '';
  return body;
}
var _PANEL_BTN_CSS = 'width:100%;min-height:36px;background:rgba(22,27,34,0.2);border:1px solid rgba(88,166,255,0.4);color:#e6edf3;font-size:13px;border-radius:8px;cursor:pointer;text-align:center;margin:0 0 6px;padding:4px 8px;';
var _PANEL_IN_CSS = 'width:100%;box-sizing:border-box;background:rgba(22,27,34,0.5);border:1px solid rgba(88,166,255,0.3);color:#e6edf3;font-size:13px;border-radius:6px;padding:6px;margin:0 0 4px;';
function _panelTitle(p) { return _i18n({ ka: p.title, en: p.title_en }) || p.title || ''; }
function _panelBtnEl(css, text, onclick) {
  var b = document.createElement('button'); b.textContent = text; b.style.cssText = css; b.onclick = onclick; return b;
}

// view mode: one full-width button per panel button, in order
window.panelOpen = function (p) {
  if (!p) return;
  var body = _panelShell(((p.icon || '') + ' ' + _panelTitle(p)).trim());
  if (window._panelsStale) {
    var st = document.createElement('div');
    st.style.cssText = 'font-size:11px;opacity:0.6;margin:0 0 6px;';
    st.textContent = '⚠ ქეშიდან (ოფლაინ) — ცვლილებები რიგში დადგება და ინტერნეტით დასინქრონდება';
    body.appendChild(st);
  }
  var btns = p.buttons || [];
  if (!btns.length) {
    var em = document.createElement('div'); em.style.cssText = 'opacity:0.6;font-size:13px;margin:0 0 8px;';
    em.textContent = 'ღილაკები ჯერ არ არის — დააჭირე ✎';
    body.appendChild(em);
  }
  btns.forEach(function (btn) {
    var label = ((btn.icon || '') + ' ' + (_i18n(btn.label) || '')).trim();
    if (!label || !btn.action) return;
    body.appendChild(_panelBtnEl(_PANEL_BTN_CSS, label, function () { _panelPress(btn, this); }));
  });
  _panelSetBar([
    { glyph: '✎', label: 'რედაქტირება', onclick: function () { window.panelEdit(p); } },
    { glyph: '✕', label: 'დახურვა', onclick: function () { closeHsPopup(); } }
  ]);
  _panelFit();
};

// press: delegate to the terminal (command) or the macro runner; tier is re-checked THERE
function _panelPress(btn, el) {
  var a = (btn.action || '').trim();
  var ok = true;
  if (a.charAt(0) === '/') { if (typeof window.tmRun === 'function') window.tmRun(a); else ok = false; }
  else if (typeof window.runMacro === 'function') ok = window.runMacro(a) !== false;
  else ok = false;
  if (typeof toast === 'function') toast(ok ? '▶ გაიგზავნა' : '⚠ ვერ გაეშვა');
  if (el) { var o = el.style.background; el.style.background = ok ? 'rgba(63,185,80,0.35)' : 'rgba(248,81,73,0.35)'; setTimeout(function () { el.style.background = o; }, 350); }
}

// edit mode (also used for a NEW panel: p = null)
window.panelEdit = function (p) {
  var isNew = !p;
  var work = p ? JSON.parse(JSON.stringify(p)) : { title: '', title_en: '', icon: '', buttons: [] };
  var rows = (work.buttons || []).map(function (b) {
    return { id: b.id || ('b' + Math.random().toString(36).slice(2, 8)), icon: b.icon || '',
      ka: (b.label && (b.label.ka != null ? b.label.ka : b.label)) || '', en: (b.label && b.label.en) || '', action: b.action || '' };
  });
  var body = _panelShell(isNew ? 'ახალი პანელი' : 'რედაქტირება');
  var msgEl = document.createElement('div'); msgEl.style.cssText = 'font-size:12px;margin:0 0 4px;min-height:14px;color:#f85149;'; body.appendChild(msgEl);

  var inTitle = document.createElement('input'); inTitle.style.cssText = _PANEL_IN_CSS; inTitle.placeholder = 'სათაური'; inTitle.value = work.title || '';
  var inTitleEn = document.createElement('input'); inTitleEn.style.cssText = _PANEL_IN_CSS; inTitleEn.placeholder = 'title (EN, არასავალდებულო)'; inTitleEn.value = work.title_en || '';
  var inIcon = document.createElement('input'); inIcon.style.cssText = _PANEL_IN_CSS; inIcon.placeholder = 'ემოჯი (არასავალდებულო)'; inIcon.value = work.icon || '';
  body.appendChild(inTitle); body.appendChild(inTitleEn); body.appendChild(inIcon);

  var listEl = document.createElement('div'); body.appendChild(listEl);

  function drawRows() {
    listEl.innerHTML = '';
    rows.forEach(function (r, idx) {
      var card = document.createElement('div');
      card.style.cssText = 'border:1px solid rgba(88,166,255,0.2);border-radius:8px;padding:6px;margin:0 0 6px;';
      var l1 = document.createElement('div'); l1.style.cssText = 'display:flex;gap:4px;';
      var ic = document.createElement('input'); ic.style.cssText = _PANEL_IN_CSS + 'width:44px;flex:none;text-align:center;'; ic.placeholder = '🌿'; ic.value = r.icon;
      ic.oninput = function () { r.icon = ic.value; };
      var ka = document.createElement('input'); ka.style.cssText = _PANEL_IN_CSS; ka.placeholder = 'წარწერა'; ka.value = r.ka;
      ka.oninput = function () { r.ka = ka.value; };
      l1.appendChild(ic); l1.appendChild(ka);
      var en = document.createElement('input'); en.style.cssText = _PANEL_IN_CSS; en.placeholder = 'label (EN, არასავალდებულო)'; en.value = r.en;
      en.oninput = function () { r.en = en.value; };
      var l3 = document.createElement('div'); l3.style.cssText = 'display:flex;gap:4px;';
      var ac = document.createElement('input'); ac.style.cssText = _PANEL_IN_CSS; ac.placeholder = '/ბრძანება  ან  მაკროს სახელი'; ac.value = r.action;
      var note = document.createElement('div'); note.style.cssText = 'font-size:11px;min-height:12px;';
      function validate() {
        var res = _panelCheckAction(ac.value);
        r.valid = res.ok;
        if (res.ok) { r.action = res.action; note.style.color = '#d29922'; note.textContent = res.warn || ''; }
        else { r.action = ac.value; note.style.color = '#f85149'; note.textContent = res.msg; }
        return res.ok;
      }
      ac.onchange = validate;
      var del = _panelBtnEl(_PANEL_BTN_CSS + 'width:44px;flex:none;margin:0 0 4px;', '✕', function () { rows.splice(idx, 1); drawRows(); });
      l3.appendChild(ac); l3.appendChild(del);
      card.appendChild(l1); card.appendChild(en); card.appendChild(l3); card.appendChild(note);
      listEl.appendChild(card);
      if (r.action) validate();
    });
    _panelFit();
  }
  drawRows();

  var add = _panelBtnEl(_PANEL_BTN_CSS, '+', function () {
    if (rows.length >= _PANEL_MAX_BTNS) { msgEl.textContent = 'მაქსიმუმ ' + _PANEL_MAX_BTNS + ' ღილაკი'; return; }
    rows.push({ id: 'b' + Math.random().toString(36).slice(2, 8), icon: '', ka: '', en: '', action: '', valid: false });
    drawRows();
  });
  body.appendChild(add);

  var save;
  async function doSave() {
    msgEl.style.color = '#f85149';
    var title = inTitle.value.trim();
    if (!title) { msgEl.textContent = 'სათაური სავალდებულოა'; return; }
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var res = _panelCheckAction(r.action);   // re-validate: tier/macros may have changed since typing
      if (!r.ka.trim()) { msgEl.textContent = 'ღილაკი №' + (i + 1) + ': წარწერა ცარიელია'; return; }
      if (!res.ok) { msgEl.textContent = 'ღილაკი №' + (i + 1) + ': ' + res.msg; return; }
      var label = { ka: r.ka.trim() };
      var en = r.en.trim();
      if (en && en !== label.ka) label.en = en;   // en only when it really differs (untouched-field rule)
      out.push({ id: r.id, type: 'cmd', label: label, icon: r.icon.trim(), action: res.action });
    }
    var tEn = inTitleEn.value.trim();
    var payload = { panel_id: work.panel_id, title: title, title_en: (tEn && tEn !== title) ? tEn : null,
      icon: inIcon.value.trim() || null, buttons: out };
    save.disabled = true; msgEl.style.color = '#8b949e'; msgEl.textContent = '⏳ ინახება...';
    var sres = await window.panelSave(payload);
    save.disabled = false;
    if (!sres.ok) {
      msgEl.style.color = '#f85149';
      msgEl.textContent = (sres.status === 409 || /duplicate|unique/i.test(sres.msg || '')) ? 'ამ სახელით პანელი უკვე გაქვს'
        : (/limit/i.test(sres.msg || '') ? 'პანელების ლიმიტი (20) ამოიწურა' : ('✗ ვერ შეინახა — ' + (sres.msg || sres.status)));
      return;
    }
    if (typeof toast === 'function') toast(sres.queued ? '✓ შენახულია ოფლაინ — ინტერნეტით დასინქრონდება' : '✓ პანელი შენახულია');
    window.panelOpen(sres.row);
  }
  var bar = _panelSetBar([
    { glyph: '✓', label: 'შენახვა', onclick: doSave },
    { glyph: '✕', label: 'გაუქმება', onclick: function () { if (isNew) closeHsPopup(); else window.panelOpen(p); } }
  ]);
  save = bar[0];
  _panelFit();
};
