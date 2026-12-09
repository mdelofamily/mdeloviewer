// interior-scenes.js — mdeloviewer: point-and-click interior scenes (Sub-scope 2)
// Static file (mdeloviewer/js/interior-scenes.js), loaded via <script src> from
// index.html, AFTER runtime.js — uses SUPA_URL / SUPA_KEY / _MAP_ID / _mdeloLang /
// openHsPopup / closeHsPopup, all plain top-level bindings in runtime.js that are
// shared across classic <script> tags on the same page (no ES modules, per
// INSTRUCTION.md rule #1).
//
// Scope covered here (per interior-scenes architecture + DB-schema scope docs):
//   - Entry trigger: terminal command "/<name> შესვლა" (added in terminal.js),
//     matched by interior_scenes.title_ka === <name> — NOT objects.interior_scene_id
//     (that FK link is a separate, not-yet-built sub-scope; this name-match is the
//     v1 stand-in the user confirmed).
//   - Render: background image, default "cover" fit (fills the screen,
//     crops overflow) with pinch-to-zoom and drag-to-pan (Pointer Events).
//   - Hit-testing: manual point-in-polygon (ray casting) against interior_hotspots
//     .polygon_points, no visible outlines drawn during normal browsing —
//     smallest-polygon-wins when two hotspots overlap (per user decision).
//   - Item popup: reuses the EXISTING #hsPopup via openHsPopup(null, title, body,
//     null) / closeHsPopup() — "one design line" per user request, no new popup UI.
//   - Hotspot placement (Sub-scope 4/5, merged): "/წერტილი დადება ..." arms
//     placement, then a single-finger freehand stroke on the stage draws the
//     hotspot's exact polygon (closed automatically start-to-end); a dashed
//     preview of existing hotspots plus the live stroke render via an SVG
//     overlay (_refreshPlaceOverlay) while armed. Delete-picking stays a
//     plain tap (point-in-polygon).
//
//   - Tap glow (_glowFlash): tapping an 'item' hotspot briefly lights up the real
//     object (clipped, brightened copy of the background) before the popup shows.
//
// Explicitly OUT of scope here (left for later sub-scopes, not decided yet):
//   - interior_hotspots.node_id nesting vs. inventory_nodes.parent_id (open question
//     #4 in the architecture doc) — a kind='item' hotspot just shows its target
//     inventory_nodes row directly; no tree drill-down / breadcrumb UI.
//   - Any polygon-drawing tool — polygon_points is a JSON array of [x, y] pixel
//     pairs in the background image's own natural pixel space, produced now by
//     the freehand stroke above (see _drawPath/_onPointerUp).
//   - Realtime sync while a visitor is inside a scene (DB publication exists per the
//     schema scope, but no subscribe/rebuild wiring here yet).

(function (global) {
  'use strict';

  var _scene = null;      // current interior_scenes row
  var _nodes = new Map(); // id -> inventory_nodes row (current scene only)
  var _hots = [];         // [{ row, points:[[x,y],...], area }]
  var _dom = null;
  var _placeMode = null;    // null | {kind,target_id} (placing) | {del:true} (delete-picking)
  // read-only flag for hexagon.js: true while a point placement/deletion is armed (hides the launcher)
  Object.defineProperty(global, '_spotDrawActive', { get: function () { return !!_placeMode; }, configurable: true });
  var _drawing = false;      // true while a freehand placement stroke is in progress
  var _drawPath = [];        // [[x,y],...] accumulated stroke points, natural pixel space
  var _pending = null;       // {kind:'create',path} | {kind:'delete',hotspot} — awaiting ✓/✕ confirm
  var _reviewMode = false;   // resident-only toggle: show all hotspot outlines while just browsing

  // ── zoom/pan state ──
  // _zoom is a multiplier ON TOP OF the default "cover" fit (which already
  // fills the screen, cropping overflow, per user request) — 1 = default.
  var _zoom = 1, _stageX = 0, _stageY = 0;
  var MIN_ZOOM = 1, MAX_ZOOM = 4;
  var _pointers = new Map(); // pointerId -> {x,y} (live)
  var _pinch = null;         // {dist, zoom, midX, midY} while 2 fingers are down
  var HOLD_MS = 350;         // hold-still time before a single finger starts DRAWING (same as /არე brush)
  var _holdTimer = null;
  var _drag = null;          // {x,y,stageX,stageY,moved} while 1 finger/pointer is down

  // ── DOM (built once, lazily, on first scene entry — never touches index.html) ──
  function _build() {
    if (_dom) return _dom;

    var style = document.createElement('style');
    style.textContent =
      // z-index 6: above outdoor hotspots/areas (5/4, doesn't matter — opaque
      // anyway) but BELOW #topbar (10, has the "~" terminal toggle) and
      // #menuBtn (30, ☰) — both must stay reachable while a scene is open, or
      // there's no way back into the terminal/menu once inside. (Bug found
      // 2026-09-27: z-index:45 hid both.) No header/close button of our own —
      // fully fullscreen; #topbar's "~" label doubles as the breadcrumb
      // (see _setBreadcrumb) and exit is the "/გასვლა" terminal command.
      '#interiorScene{display:none;position:fixed;inset:0;z-index:6;background:#0d1117;overflow:hidden;}' +
      '#interiorScene.show{display:flex;}' +
      '#isStage{position:absolute;left:0;top:0;touch-action:none;}' +
      '#isImg{display:block;width:100%;height:100%;cursor:pointer;user-select:none;' +
        '-webkit-user-drag:none;image-rendering:auto;pointer-events:none;}' +
      // Tap glow: a second copy of the background, clipped to the tapped hotspot's
      // polygon and brightened, so the real object seems to light up. The outer
      // wrapper carries drop-shadow (a filter on the clipped element itself would
      // be clipped away, because clip-path is applied after filter).
      '#isGlowWrap{position:absolute;inset:0;pointer-events:none;opacity:0;' +
        'filter:drop-shadow(0 0 5px rgba(255,225,130,.95)) drop-shadow(0 0 14px rgba(255,190,70,.55));}' +
      '#isGlowWrap.flash{animation:isGlowPulse 1.5s ease-out forwards;}' +
      '#isGlow{display:block;width:100%;height:100%;pointer-events:none;user-select:none;' +
        '-webkit-user-drag:none;filter:brightness(1.5) saturate(1.25);}' +
      '#isGlowWrap.flash.long{animation-duration:2.8s;}' +
      '@keyframes isGlowPulse{0%{opacity:0}15%{opacity:1}55%{opacity:.85}100%{opacity:0}}';
    document.head.appendChild(style);

    var wrap = document.createElement('div');
    wrap.id = 'interiorScene';
    wrap.innerHTML = '<div id="isStage"><img id="isImg" draggable="false" alt="">' +
      '<div id="isGlowWrap"><img id="isGlow" draggable="false" alt="">' +
      // zero-size (NOT display:none, or url(#...) refs break) svg that only holds the
      // clipPath; one <polygon> per lit hotspot, coords as 0..1 fractions of the image
      '<svg width="0" height="0" style="position:absolute"><clipPath id="isGlowClip" clipPathUnits="objectBoundingBox"></clipPath></svg>' +
      '</div></div>';
    document.body.appendChild(wrap);

    var stage = document.getElementById('isStage');
    stage.addEventListener('pointerdown', _onPointerDown);
    stage.addEventListener('pointermove', _onPointerMove);
    stage.addEventListener('pointerup', _onPointerUp);
    stage.addEventListener('pointercancel', _onPointerUp);
    window.addEventListener('resize', _layout);

    _dom = wrap;
    return wrap;
  }

  // #topbar's "~" button (index.html) doubles as the breadcrumb while inside
  // a scene: "~მდელო" becomes "~მდელო/<სცენა>". Reset to plain "მდელო" on exit.
  function _setBreadcrumb(sceneTitle) {
    var base = (typeof _MAP_ID !== 'undefined' && _MAP_ID) ? _MAP_ID : 'მდელო';
    var btn = document.getElementById('termBtn');
    if (btn) {
      var tilde = btn.querySelector('.tm-tilde');
      while (btn.lastChild) btn.removeChild(btn.lastChild);
      if (tilde) btn.appendChild(tilde);
      btn.appendChild(document.createTextNode(sceneTitle ? (base + '/' + sceneTitle) : base));
    }
    // #mapTitle is the visible label outside standalone-PWA mode (no click
    // handler either way) — mirror the same text there so the breadcrumb
    // shows regardless of which of the two is actually on screen.
    var mt = document.getElementById('mapTitle');
    if (mt) mt.textContent = sceneTitle ? (base + '/' + sceneTitle) : base;
  }

  // Default fit is "cover" (fills the screen, crops overflow) per user
  // request — was "contain" (letterboxed) before. _zoom multiplies on top of
  // that; _stageX/_stageY are the stage's top-left in viewport px, clamped so
  // the image never leaves a gap at the edges.
  function _baseSize() {
    var img = document.getElementById('isImg');
    var nw = img.naturalWidth, nh = img.naturalHeight;
    if (!nw || !nh) return null;
    var vw = window.innerWidth, vh = window.innerHeight;
    var cover = Math.max(vw / nw, vh / nh);
    return { nw: nw, nh: nh, w: nw * cover * _zoom, h: nh * cover * _zoom };
  }
  function _clampStage(w, h) {
    var vw = window.innerWidth, vh = window.innerHeight;
    _stageX = Math.min(0, Math.max(vw - w, _stageX));
    _stageY = Math.min(0, Math.max(vh - h, _stageY));
  }
  function _layout() {
    if (!_dom || !_dom.classList.contains('show')) return;
    var sz = _baseSize(); if (!sz) return;
    _clampStage(sz.w, sz.h);
    var stage = document.getElementById('isStage');
    stage.style.width = Math.round(sz.w) + 'px';
    stage.style.height = Math.round(sz.h) + 'px';
    stage.style.transform = 'translate(' + Math.round(_stageX) + 'px,' + Math.round(_stageY) + 'px)';
  }
  function _resetZoomPan() {
    _zoom = 1; _stageX = 0; _stageY = 0;
    var sz = _baseSize();
    if (sz) { _stageX = (window.innerWidth - sz.w) / 2; _stageY = (window.innerHeight - sz.h) / 2; }
  }

  // ── point-in-polygon (ray casting) + shoelace area, for smallest-wins priority ──
  function _pointInPoly(x, y, pts) {
    var inside = false;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      var xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
      var hit = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
      if (hit) inside = !inside;
    }
    return inside;
  }
  function _polyArea(pts) {
    var a = 0;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    }
    return Math.abs(a / 2);
  }

  // ── pointer gestures: 1 finger = tap (hit-test/place) or drag-to-pan;
  //    2 fingers = pinch-to-zoom. A single pointer only pans once it has
  //    moved past a small threshold — short taps still activate hotspots. ──
  function _dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function _mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

  function _toImg(clientX, clientY) {
    var img = document.getElementById('isImg');
    var r = img.getBoundingClientRect();
    var nw = img.naturalWidth, nh = img.naturalHeight;
    return [(clientX - r.left) / r.width * nw, (clientY - r.top) / r.height * nh];
  }

  function _onPointerDown(evt) {
    document.getElementById('isStage').setPointerCapture(evt.pointerId);
    _pointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });

    // A second finger joining ALWAYS means pinch-zoom, even mid-stroke — a
    // bare "size===1 → draw" check misread the second finger's contact as
    // another point in the SAME freehand stroke, producing zig-zag lines
    // when the person actually meant to zoom (bug found 2026-09-27). Any
    // in-progress draw is aborted (discarded, not saved) the instant a
    // second pointer appears.
    if (_pointers.size === 2) {
      _clearHold();
      if (_drawing) { _drawing = false; _drawPath = []; _refreshPlaceOverlay(); }
      var pts = Array.from(_pointers.values());
      _pinch = { dist: _dist(pts[0], pts[1]), zoom: _zoom };
      _drag = null;
      return;
    }

    // Single finger. Always starts as a pan/tap candidate; while placing
    // (not deleting), holding still for HOLD_MS upgrades it to DRAWING
    // (same hold-then-drag model as the outdoor /არე brush), so a bare
    // swipe still pans and never leaves stray lines.
    _drag = { x: evt.clientX, y: evt.clientY, stageX: _stageX, stageY: _stageY, moved: false };
    if (_placeMode && !_placeMode.del && !_pending) {
      var pid = evt.pointerId;
      _clearHold();
      _holdTimer = setTimeout(function () {
        _holdTimer = null;
        var cur = _pointers.get(pid);
        if (!cur || _pointers.size !== 1 || !_drag || _drag.moved || !_placeMode || _pending) return;
        _drag = null;
        _drawing = true;
        _drawPath = [_toImg(cur.x, cur.y)];
        if (navigator.vibrate) { try { navigator.vibrate(15); } catch (e) {} }
        _refreshPlaceOverlay();
      }, HOLD_MS);
    }
  }
  function _clearHold() { if (_holdTimer) { clearTimeout(_holdTimer); _holdTimer = null; } }
  function _onPointerMove(evt) {
    if (!_pointers.has(evt.pointerId)) return;
    _pointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });
    if (_drawing) {
      var p = _toImg(evt.clientX, evt.clientY);
      var last = _drawPath[_drawPath.length - 1];
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= 6) {
        _drawPath.push(p);
        _refreshPlaceOverlay();
      }
      return;
    }
    if (_pinch && _pointers.size === 2) {
      var pts = Array.from(_pointers.values());
      var d = _dist(pts[0], pts[1]);
      _zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, _pinch.zoom * (d / _pinch.dist)));
      _layout();
    } else if (_drag && _pointers.size === 1) {
      var dx = evt.clientX - _drag.x, dy = evt.clientY - _drag.y;
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) { _drag.moved = true; _clearHold(); }
      if (_drag.moved) {
        _stageX = _drag.stageX + dx; _stageY = _drag.stageY + dy;
        var sz = _baseSize(); if (sz) { _clampStage(sz.w, sz.h); _layout(); }
      }
    }
  }
  function _onPointerUp(evt) {
    _clearHold();
    if (_drawing) {
      _pointers.delete(evt.pointerId);
      var path = _drawPath;
      _drawing = false; _drawPath = [];
      if (path.length < 3) { _refreshPlaceOverlay(); _say('ter', 'ძალიან პატარა — თავიდან სცადე'); return; }
      _pending = { kind: 'create', path: path };
      _refreshPlaceOverlay(); _renderBanner();
      return;
    }
    var wasDrag = _drag && !_pinch && _pointers.size === 1;
    var tapPos = _pointers.get(evt.pointerId);
    _pointers.delete(evt.pointerId);
    if (_pointers.size < 2) _pinch = null;
    if (_pointers.size === 0) {
      var isTap = wasDrag && _drag && !_drag.moved;
      _drag = null;
      if (isTap && tapPos) _handleTap(tapPos.x, tapPos.y);
    }
  }

  // Light up the tapped hotspot's object: clip the glow copy of the background
  // to the polygon (points are natural-pixel space -> percentages of the stage,
  // so it follows zoom/pan automatically) and restart the CSS pulse.
  // hs = array of hotspot entries ({points}); several polygons = one union clipPath
  // (a single <img>, so lighting every hotspot at once costs one layer, not N).
  function _glowFlash(hs, long) {
    var wrap = document.getElementById('isGlowWrap');
    var g = document.getElementById('isGlow');
    var clip = document.getElementById('isGlowClip');
    var img = document.getElementById('isImg');
    if (!wrap || !g || !clip || !img.naturalWidth || !hs || !hs.length) return false;
    if (g.getAttribute('src') !== img.getAttribute('src')) g.src = img.src;
    var nw = img.naturalWidth, nh = img.naturalHeight, svgNS = 'http://www.w3.org/2000/svg', n = 0;
    while (clip.lastChild) clip.removeChild(clip.lastChild);
    hs.forEach(function (h) {
      if (!h || h.points.length < 3) return;
      var poly = document.createElementNS(svgNS, 'polygon');
      poly.setAttribute('points', h.points.map(function (pt) {
        return (pt[0] / nw).toFixed(5) + ',' + (pt[1] / nh).toFixed(5);
      }).join(' '));
      clip.appendChild(poly); n++;
    });
    if (!n) return false;
    g.style.clipPath = 'url(#isGlowClip)';
    g.style.webkitClipPath = 'url(#isGlowClip)';
    wrap.classList.remove('flash', 'long');
    void wrap.offsetWidth; // force reflow so the animation restarts on repeat calls
    if (long) wrap.classList.add('long');
    wrap.classList.add('flash');
    return true;
  }

  // Terminal hooks. Names = node titles (ka or en); every hotspot pointing at a
  // named node lights up. Returns {msg} on hard failure, else a report object.
  function hotspotGlowNames(names) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var norm = function (v) { return String(v || '').trim().toLowerCase(); };
    var lit = [], noHot = [], missing = [], hs = [];
    (names || []).forEach(function (name) {
      var node = null;
      _nodes.forEach(function (n) {
        if (norm(n.title_ka) === norm(name) || (n.title_en && norm(n.title_en) === norm(name))) node = n;
      });
      if (!node) { missing.push(name); return; }
      var found = _hots.filter(function (h) { return h.row.kind === 'item' && h.row.target_id === node.id; });
      if (!found.length) { noHot.push(name); return; }
      found.forEach(function (h) { if (hs.indexOf(h) < 0) hs.push(h); });
      lit.push(name);
    });
    if (hs.length) _glowFlash(hs, true);
    return { lit: lit, noHot: noHot, missing: missing };
  }
  function hotspotGlowAll() {
    var err = _requireOpenScene(); if (err) return { msg: err };
    if (!_hots.length) return { msg: 'ამ სცენაზე წერტილი არ არის' };
    return _glowFlash(_hots, true) ? _hots.length : { msg: 'სურათი ჯერ არ ჩატვირთულა' };
  }

  function _handleTap(clientX, clientY) {
    var p = _toImg(clientX, clientY);
    var x = p[0], y = p[1];

    if (_pending) return; // awaiting ✓/✕ on the banner — ignore stray taps elsewhere
    if (_placeMode && _placeMode.del) { _handlePlaceTap(x, y); return; }
    if (_placeMode) return; // armed for create but not currently drawing

    var best = null;
    for (var i = 0; i < _hots.length; i++) {
      var h = _hots[i];
      if (_pointInPoly(x, y, h.points) && (!best || h.area < best.area)) best = h;
    }
    if (best) { _activate(best.row, best); return; }
    // No hotspot under the tap: just dismiss any open dialogue, same as
    // tapping empty ground on the outdoor map.
    if (typeof global.closeHsPopup === 'function') global.closeHsPopup();
  }

  function _say(cls, msg) { if (typeof global._tmL === 'function') global._tmL(cls, msg); }

  // Visible feedback while placing/deleting a hotspot: every existing
  // hotspot gets a dashed outline (so you can see what's already there and
  // avoid overlap), plus the in-progress freehand stroke as it's drawn.
  // Cleared the instant placement isn't active — normal browsing stays
  // outline-free per the original hit-testing design.
  function _placeOverlayEl() {
    var el = document.getElementById('isPlaceOverlay');
    if (!el) {
      el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      el.id = 'isPlaceOverlay';
      el.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;');
      document.getElementById('isStage').appendChild(el);
    }
    var img = document.getElementById('isImg');
    if (img.naturalWidth) el.setAttribute('viewBox', '0 0 ' + img.naturalWidth + ' ' + img.naturalHeight);
    return el;
  }
  function _refreshPlaceOverlay() {
    var el = _placeOverlayEl();
    while (el.lastChild) el.removeChild(el.lastChild);
    if (!_placeMode && !_reviewMode) return;
    var svgNS = 'http://www.w3.org/2000/svg';
    var img = document.getElementById('isImg');
    var sw = Math.max(1, (img.naturalWidth || 1000) / 400); // stroke scales with image resolution
    var pendingDelHots = (_pending && _pending.kind === 'delete') ? _pending.hotspot : null;
    _hots.forEach(function (h) {
      if (h === pendingDelHots) return; // drawn separately, highlighted, below
      var poly = document.createElementNS(svgNS, 'polygon');
      poly.setAttribute('points', h.points.map(function (pt) { return pt[0] + ',' + pt[1]; }).join(' '));
      poly.setAttribute('fill', 'rgba(88,166,255,.10)');
      poly.setAttribute('stroke', 'rgba(88,166,255,.65)');
      poly.setAttribute('stroke-width', sw);
      poly.setAttribute('stroke-dasharray', (sw * 4) + ',' + (sw * 3));
      el.appendChild(poly);
    });
    if (_drawing && _drawPath.length === 1) {
      var dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', _drawPath[0][0]);
      dot.setAttribute('cy', _drawPath[0][1]);
      dot.setAttribute('r', sw * 3);
      dot.setAttribute('fill', '#00ff88');
      el.appendChild(dot);
    }
    if (_drawing && _drawPath.length > 1) {
      var live = document.createElementNS(svgNS, 'polyline');
      live.setAttribute('points', _drawPath.map(function (pt) { return pt[0] + ',' + pt[1]; }).join(' '));
      live.setAttribute('fill', 'rgba(0,255,136,.15)');
      live.setAttribute('stroke', '#00ff88');
      live.setAttribute('stroke-width', sw);
      el.appendChild(live);
    }
    // Awaiting ✓/✕: the finished-but-unsaved shape (create), or the
    // hotspot targeted for removal (delete) — both drawn solid/highlighted
    // so it's unambiguous what the banner's buttons act on.
    if (_pending && _pending.kind === 'create') {
      var done = document.createElementNS(svgNS, 'polygon');
      done.setAttribute('points', _pending.path.map(function (pt) { return pt[0] + ',' + pt[1]; }).join(' '));
      done.setAttribute('fill', 'rgba(0,255,136,.22)');
      done.setAttribute('stroke', '#00ff88');
      done.setAttribute('stroke-width', sw * 1.5);
      el.appendChild(done);
    } else if (pendingDelHots) {
      var del = document.createElementNS(svgNS, 'polygon');
      del.setAttribute('points', pendingDelHots.points.map(function (pt) { return pt[0] + ',' + pt[1]; }).join(' '));
      del.setAttribute('fill', 'rgba(255,80,80,.25)');
      del.setAttribute('stroke', '#ff5050');
      del.setAttribute('stroke-width', sw * 1.5);
      el.appendChild(del);
    }
  }

  // ── confirm banner (✓/↶/✕) — mirrors the outdoor /არე brush's finish
  // panel, so placement always has an explicit start (arming a mode shows
  // this immediately) and an explicit end (nothing saves/deletes until ✓). ──
  function _bannerEl() {
    var el = document.getElementById('isBanner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'isBanner';
      el.style.cssText = 'display:none;position:fixed;left:50%;bottom:18px;transform:translateX(-50%);' +
        'z-index:7;align-items:center;gap:10px;padding:8px 14px;border-radius:10px;' +
        'background:rgba(13,17,23,.88);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);' +
        'border:1px solid rgba(48,54,61,.5);font:13px sans-serif;color:#e6edf3;white-space:nowrap;';
      document.body.appendChild(el);
    }
    return el;
  }
  function _bannerBtn(label, title, onClick) {
    var b = document.createElement('button');
    b.textContent = label;
    if (title) b.title = title;
    b.style.cssText = 'background:none;border:1px solid rgba(139,148,158,.45);color:#e6edf3;' +
      'border-radius:6px;padding:2px 10px;font-size:15px;line-height:1.4;cursor:pointer;';
    b.addEventListener('click', onClick);
    return b;
  }
  function _renderBanner() {
    var el = _bannerEl();
    while (el.lastChild) el.removeChild(el.lastChild);
    if (!_placeMode) { el.style.display = 'none'; return; }
    el.style.display = 'flex';
    var label = document.createElement('span');
    if (_pending) {
      label.textContent = _pending.kind === 'delete' ? 'წავშალო?' : 'შევინახო?';
      el.appendChild(label);
      if (_pending.kind === 'create') el.appendChild(_bannerBtn('↶', 'თავიდან დახატვა', _redoPending));
      el.appendChild(_bannerBtn('✓', 'დადასტურება', _confirmPending));
      el.appendChild(_bannerBtn('✕', 'გაუქმება', hotspotPlaceCancel));
    } else if (_placeMode.del) {
      label.textContent = 'წერტილის წაშლა';
      el.appendChild(label);
      el.appendChild(_bannerBtn('✕', 'გაუქმება', hotspotPlaceCancel));
    } else {
      label.textContent = 'წერტილის შექმნა';
      el.appendChild(label);
      el.appendChild(_bannerBtn('✕', 'გაუქმება', hotspotPlaceCancel));
    }
  }
  function _redoPending() {
    _pending = null;
    _refreshPlaceOverlay(); _renderBanner();
  }
  function _confirmPending() {
    if (!_pending) return;
    if (_pending.kind === 'create') {
      var mode = _placeMode, path = _pending.path;
      _placeMode = null; _pending = null; _refreshPlaceOverlay(); _renderBanner();
      _hotspotCreate(mode.kind, mode.target_id, path).then(function (res) {
        if (res === true) _say('tok', '✓ hotspot დაემატა');
        else _say('ter', '✗ ვერ შეინახა' + (res && res.msg ? (' — ' + res.msg) : ''));
      });
    } else if (_pending.kind === 'delete') {
      var hs = _pending.hotspot;
      _placeMode = null; _pending = null; _refreshPlaceOverlay(); _renderBanner();
      _hotspotDeleteRow(hs.row.id).then(function (res) {
        if (res === true) { _hots = _hots.filter(function (hh) { return hh !== hs; }); _say('tok', '✓ წაიშალა hotspot'); }
        else _say('ter', '✗ ვერ წაიშალა' + (res && res.msg ? (' — ' + res.msg) : ''));
      });
    }
  }

  // Delete-picking is still a plain tap (point-in-polygon against existing
  // hotspots) — finds the target, then waits for the ✓ on the banner
  // (mirrors the create flow, so nothing is destructive on a single tap).
  function _handlePlaceTap(x, y) {
    var best = null;
    for (var i = 0; i < _hots.length; i++) {
      var h = _hots[i];
      if (_pointInPoly(x, y, h.points) && (!best || h.area < best.area)) best = h;
    }
    if (!best) { _say('ter', 'ამ წერტილში hotspot ვერ მოიძებნა'); return; }
    _pending = { kind: 'delete', hotspot: best };
    _refreshPlaceOverlay(); _renderBanner();
  }

  function _activate(row, h) {
    if (row.kind === 'item') {
      _glowFlash(h ? [h] : null);
      var node = _nodes.get(row.target_id);
      if (node) { _showNode(node); return; }
      _fetchNodeById(row.target_id).then(function (n) { if (n) _showNode(n); });
    } else if (row.kind === 'link') {
      sceneEnterById(row.target_id);
    } else if (row.kind === 'canvas') {
      // exit straight to the outdoor canvas map — it was never unmounted, it's
      // sitting right under this overlay the whole time (see INSTRUCTION.md #12:
      // one canvas per viewer, so there is nothing else to pick between yet)
      interiorSceneClose();
    }
  }

  // Node / scene text is stored as bulk-DSL (see bulk-parser.js). Text with no
  // "@N" header is wrapped as a single @0 node, so plain text saved earlier
  // renders exactly as before. ka/en are two whole DSL documents — en is used
  // when the viewer language is en and an en version exists, else ka.
  function _openDialogue(title, ka, en) {
    var raw = _txt(ka, en);
    if (!raw) return;
    if (typeof global.closeHsPopup === 'function') global.closeHsPopup();
    if (typeof global.openHsPopup !== 'function') return;
    var nodes = null;
    if (typeof global.parseBulkDSL === 'function') {
      try { nodes = global.parseBulkDSL(/^@\d/m.test(raw) ? raw : '@0\n' + raw).nodes; } catch (e) { nodes = null; }
    }
    if (nodes && nodes.length) global.openHsPopup(null, title, raw, { title: title, lb: title, dialogue: nodes });
    else global.openHsPopup(null, title, raw, null);
  }
  function _showNode(node) {
    _openDialogue(_txt(node.title_ka, node.title_en), node.instruction_ka, node.instruction_en);
  }

  // Same ka/en fallback rule as runtime.js's _i18n, but for separate _ka/_en text
  // columns (interior_scenes/inventory_nodes) rather than one { ka, en } object.
  function _txt(ka, en) {
    if (typeof global._mdeloLang !== 'undefined' && global._mdeloLang === 'en') return en || ka || '';
    return ka || en || '';
  }

  // ── data loading (plain PostgREST fetch, same convention as loadAreaOverrides /
  //    loadObjectOverrides in runtime.js) ──
  function _headers() { return { 'apikey': SUPA_KEY, 'Authorization': 'Bearer ' + SUPA_KEY }; }

  // ── offline copy (READ-ONLY): every scene seen online is saved (scene row + nodes + hotspots) in
  //    localStorage, its background image in the Cache API (cache name must match sw.js). Opening a scene
  //    without network uses that copy. Writes (create/edit/delete) still need the network. ──
  var _MEDIA_CACHE = 'mdelo-media-v1';
  function _scnIdxKey() { return 'mdelo_scn_idx_' + _MAP_ID; }
  function _scnKey(id) { return 'mdelo_scn_' + id; }
  function _scnIdx() { try { return JSON.parse(localStorage.getItem(_scnIdxKey()) || '{}'); } catch (e) { return {}; } }
  function _scnLoad(id) { try { return JSON.parse(localStorage.getItem(_scnKey(id)) || 'null'); } catch (e) { return null; } }
  function _scnSave(scene, nodeRows, hotRows) {
    try {
      localStorage.setItem(_scnKey(scene.id), JSON.stringify({ scene: scene, nodes: nodeRows, hots: hotRows, ts: Date.now() }));
      var idx = _scnIdx(); idx[scene.id] = scene.title_ka;
      localStorage.setItem(_scnIdxKey(), JSON.stringify(idx));
    } catch (e) { /* storage full: the online path still works */ }
  }
  // filter is one of the two forms used below: "id=eq.<id>" or "map_id=eq.<map>&title_ka=eq.<name>"
  function _scnLocalRow(filter) {
    var m = /(?:^|&)id=eq\.([^&]+)/.exec(filter);
    if (m) { var s1 = _scnLoad(decodeURIComponent(m[1])); return (s1 && s1.scene) || null; }
    m = /(?:^|&)title_ka=eq\.([^&]+)/.exec(filter);
    if (m) {
      var name = decodeURIComponent(m[1]), idx = _scnIdx();
      for (var id in idx) if (idx[id] === name) { var s2 = _scnLoad(id); return (s2 && s2.scene) || null; }
    }
    return null;
  }
  // true when the image was newly stored. Tries a CORS fetch (cacheable); an opaque no-cors copy only
  // when CORS itself fails; an HTTP error is never cached.
  async function _cacheImage(url) {
    if (!url || !global.caches) return false;
    try {
      var c = await caches.open(_MEDIA_CACHE);
      if (await c.match(url, { ignoreVary: true })) return false;
      var res = null;
      try { res = await fetch(url, { mode: 'cors', credentials: 'omit' }); } catch (e) { res = null; }
      if (res && !res.ok) return false;
      if (!res) { try { res = await fetch(url, { mode: 'no-cors' }); } catch (e) { return false; } }
      await c.put(url, res);
      return true;
    } catch (e) { return false; }
  }

  async function _fetchSceneRow(filter) {
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_scenes?' + filter, { headers: _headers() });
      if (r.ok) { var rows = await r.json(); return _scnOverlayScene(rows[0] || null); }
    } catch (e) { /* offline: fall through to the saved copy */ }
    return _scnOverlayScene(_scnLocalRow(filter));   // null when the scene was never opened online
  }
  // null = the request failed (so the caller can fall back to the saved copy); [] = really empty
  async function _fetchNodes(sceneId) {
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/inventory_nodes?scene_id=eq.' + encodeURIComponent(sceneId), { headers: _headers() });
      return r.ok ? await r.json() : null;
    } catch (e) { return null; }
  }
  async function _fetchHotspots(sceneId) {
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_hotspots?scene_id=eq.' + encodeURIComponent(sceneId), { headers: _headers() });
      return r.ok ? await r.json() : null;
    } catch (e) { return null; }
  }
  // ── offline EDITING of scenes that already exist (nodes, hotspots, scene rename) ──
  // Changes are queued in runtime.js's pending queue (kind 'scn'), applied to the open scene at once, and
  // re-applied on top of the saved copy / server data whenever a scene is opened (_scnOverlay), so they
  // survive a reload until they sync. New ids are made on the phone (uuid): this needs uuid ids, which is
  // checked through the scene's own id (nodes/hotspots point at scenes AND nodes with one column, target_id).
  function _isUuid(x) { return typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x); }
  function _newId() {
    try { if (global.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
  }
  function _canQueue() { return typeof global.pendingAdd === 'function' && !!_scene && _isUuid(_scene.id); }
  function _offlineNow() { return navigator.onLine === false; }
  function _qNote() { setTimeout(function () { _say('tdm', '📴 ოფლაინ — ცვლილება რიგშია, ინტერნეტით დასინქრონდება'); }, 0); }
  function _scnPending() { try { return global.pendingList().filter(function (e) { return e.kind === 'scn' && e.payload; }); } catch (e) { return []; } }
  function _hasPending(table, id) { var pk = 'scn::' + table + ':' + id; return _scnPending().some(function (e) { return e.pk === pk; }); }
  // method: 'POST' (create, body = full row) | 'PATCH' (body = changed columns) | 'DELETE'. One entry per row.
  function _scnQueue(table, id, sceneId, method, body, label) {
    var key = table + ':' + id, pk = 'scn::' + key;
    var cur = null; _scnPending().forEach(function (e) { if (e.pk === pk) cur = e.payload; });
    if (method === 'DELETE') {
      if (cur && cur.method === 'POST') { global.pendingRemove(pk); return; }   // never reached the server: just forget it
      global.pendingAdd('scn', key, label, { table: table, id: id, scene_id: sceneId, method: 'DELETE' });
      return;
    }
    if (method === 'PATCH' && cur && (cur.method === 'POST' || cur.method === 'PATCH')) {   // merge, keep position in the queue
      global.pendingAdd('scn', key, label, { table: table, id: id, scene_id: sceneId, method: cur.method, body: Object.assign({}, cur.body, body) });
      return;
    }
    global.pendingAdd('scn', key, label, { table: table, id: id, scene_id: sceneId, method: method, body: body });
  }
  // server/saved rows + what is still waiting in the queue for this scene
  function _scnOverlay(sceneId, nodeRows, hotRows) {
    var lists = { inventory_nodes: nodeRows.slice(), interior_hotspots: hotRows.slice() };
    _scnPending().forEach(function (e) {
      var pl = e.payload, arr = lists[pl.table];
      if (!arr || pl.scene_id !== sceneId) return;
      var i = arr.findIndex(function (x) { return x.id === pl.id; });
      if (pl.method === 'DELETE') { if (i >= 0) arr.splice(i, 1); return; }
      var merged = Object.assign({}, i >= 0 ? arr[i] : { id: pl.id }, pl.body || {});
      if (i >= 0) arr[i] = merged; else arr.push(merged);
    });
    return { nodes: lists.inventory_nodes, hots: lists.interior_hotspots };
  }
  function _scnOverlayScene(row) {
    if (!row) return row;
    var out = row;
    _scnPending().forEach(function (e) {
      var pl = e.payload;
      if (pl.table === 'interior_scenes' && pl.id === row.id && pl.method === 'PATCH') out = Object.assign({}, out, pl.body);
    });
    return out;
  }
  // a node removed while hotspots made offline still point at it: those hotspots can never be inserted
  function _dropPendingHotspotsFor(nodeId) {
    _scnPending().forEach(function (e) {
      var pl = e.payload;
      if (pl.table === 'interior_hotspots' && pl.method === 'POST' && pl.body && pl.body.target_id === nodeId) {
        global.pendingRemove(e.pk);
        _hots = _hots.filter(function (h) { return h.row.id !== pl.id; });
      }
    });
  }

  function _netErr() { return { msg: navigator.onLine === false ? 'ოფლაინ — სცენებში ცვლილება ჯერ მხოლოდ ინტერნეტით შეიძლება' : 'ქსელის შეცდომა' }; }

  // Download every scene of this map (rows + nodes + hotspots + background image) for offline use.
  // Images already stored are skipped, so after the first run it only costs a few small requests.
  var _pfBusy = false;
  async function scenesPrefetch(force) {
    if (_pfBusy || navigator.onLine === false) return 0;
    var tsKey = 'mdelo_scn_pf_' + _MAP_ID;
    if (!force && Date.now() - (+localStorage.getItem(tsKey) || 0) < 5 * 60 * 1000) return 0;
    _pfBusy = true;
    var freshImgs = 0;
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_scenes?map_id=eq.' + encodeURIComponent(_MAP_ID), { headers: _headers() });
      if (!r.ok) return 0;
      var scenes = await r.json();
      if (!Array.isArray(scenes)) return 0;
      var keep = {};
      for (var i = 0; i < scenes.length; i++) {
        var sc = scenes[i];
        keep[sc.id] = 1;
        var nodes = await _fetchNodes(sc.id), hots = await _fetchHotspots(sc.id);
        if (nodes && hots) { var pov = _scnOverlay(sc.id, nodes, hots); _scnSave(_scnOverlayScene(sc), pov.nodes, pov.hots); }
        if (await _cacheImage(sc.background_image_url)) freshImgs++;
      }
      if (scenes.length) {   // drop copies of scenes that no longer exist (deleted/renamed elsewhere)
        var idx = _scnIdx();
        Object.keys(idx).forEach(function (id) { if (!keep[id]) { try { localStorage.removeItem(_scnKey(id)); } catch (e) {} delete idx[id]; } });
        try { localStorage.setItem(_scnIdxKey(), JSON.stringify(idx)); } catch (e) {}
      }
      try { localStorage.setItem(tsKey, String(Date.now())); } catch (e) {}
      if (freshImgs) _say('tdm', '📴 ოფლაინისთვის შენახულია ' + freshImgs + ' სცენის სურათი');
      return scenes.length;
    } catch (e) { return 0; } finally { _pfBusy = false; }
  }
  async function _fetchNodeById(id) {
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/inventory_nodes?id=eq.' + encodeURIComponent(id), { headers: _headers() });
      if (!r.ok) return null;
      var rows = await r.json();
      return rows[0] || null;
    } catch (e) { return null; }
  }

  async function _open(scene) {
    if (!scene) return false;
    _scene = scene;
    var nodeRows = await _fetchNodes(scene.id);
    var hotRows = await _fetchHotspots(scene.id);
    if (nodeRows && hotRows) {
      var ovOn = _scnOverlay(scene.id, nodeRows, hotRows);   // + edits still waiting in the queue
      nodeRows = ovOn.nodes; hotRows = ovOn.hots;
      _scnSave(scene, nodeRows, hotRows);   // keep the offline copy fresh
      _cacheImage(scene.background_image_url);
    } else {
      var snap = _scnLoad(scene.id);   // no network (or server trouble): use the saved copy
      var ovOff = _scnOverlay(scene.id, (snap && snap.nodes) || nodeRows || [], (snap && snap.hots) || hotRows || []);
      nodeRows = ovOff.nodes; hotRows = ovOff.hots;
      if (snap) _say('tdm', '📴 ოფლაინ — სცენა შენახული ასლიდან (ცვლილებები რიგში დგება)');
    }
    _nodes = new Map(nodeRows.map(function (n) { return [n.id, n]; }));
    _hots = hotRows.map(function (h) {
      var pts = Array.isArray(h.polygon_points) ? h.polygon_points : [];
      return { row: h, points: pts, area: _polyArea(pts) };
    });

    _build();
    _setBreadcrumb(_txt(scene.title_ka, scene.title_en));
    var img = document.getElementById('isImg');
    img.onload = function () { _resetZoomPan(); _layout(); };
    img.src = scene.background_image_url;
    _dom.classList.add('show');
    if (img.complete && img.naturalWidth) { _resetZoomPan(); _layout(); }
    _refreshPlaceOverlay();
    return true;
  }

  // ── CRUD (Sub-scope 4, resident+ gated in terminal.js — RLS itself stays
  //    open per the DB-schema scope's confirmed decision) ──
  function _authHdr() { return (typeof global._authHeaders === 'function') ? global._authHeaders() : _headers(); }
  function _requireOpenScene() { return _scene ? null : 'ჯერ შედი სცენაში: /<სახელი> შესვლა'; }

  async function sceneCreate(name) {
    name = String(name || '').trim();
    if (!name) return { msg: 'სახელი ცარიელია' };
    if (typeof global.mdMediaOpen !== 'function') return { msg: 'mdMediaOpen ვერ მოიძებნა (upload.js?)' };
    var files = await global.mdMediaOpen();
    var img = (files || []).find(function (f) { return f.type === 'image'; });
    if (!img) return { msg: 'სურათი არ აირჩა' };
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_scenes', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHdr()),
        body: JSON.stringify({ map_id: _MAP_ID, title_ka: name, background_image_url: img.url })
      });
      if (!r.ok) { var t = await r.text().catch(function () { return ''; }); return { msg: 'HTTP ' + r.status + ' ' + t.slice(0, 150) }; }
      return true;
    } catch (e) { return _netErr(); }
  }
  async function sceneDelete(name) {
    name = String(name || '').trim();
    var filter = 'map_id=eq.' + encodeURIComponent(_MAP_ID) + '&title_ka=eq.' + encodeURIComponent(name);
    try {
      // read the background URL(s) first — once the row is gone we can't.
      var g = await fetch(SUPA_URL + '/rest/v1/interior_scenes?' + filter + '&select=id,background_image_url', { headers: _authHdr() });
      var gone = g.ok ? await g.json() : [];
      var r = await fetch(SUPA_URL + '/rest/v1/interior_scenes?' + filter, { method: 'DELETE', headers: _authHdr() });
      if (!r.ok) return { msg: 'HTTP ' + r.status };
      if (_scene && _scene.title_ka === name) interiorSceneClose();
      // Best-effort storage cleanup (mdMediaDelete never throws): the file goes
      // with the scene, unless another scene still uses the same file (the
      // upload picker can re-pick an existing file). Other kinds of use
      // (e.g. a dialogue illustration) can't be checked from here.
      if (typeof global.mdMediaDelete === 'function') {
        var urls = [];
        for (var k = 0; k < gone.length; k++) {
          var u = gone[k].background_image_url;
          if (!u || urls.indexOf(u) >= 0) continue;
          var c = await fetch(SUPA_URL + '/rest/v1/interior_scenes?background_image_url=eq.' + encodeURIComponent(u) + '&select=id&limit=1', { headers: _authHdr() });
          var still = c.ok ? await c.json() : [{}]; // if the check fails, keep the file
          if (!still.length) urls.push(u);
        }
        if (urls.length) await global.mdMediaDelete(urls);
      }
      return true;
    } catch (e) { return _netErr(); }
  }
  async function sceneRename(oldName, newName) {
    var queued = function () {
      var row = _scnLocalRow('title_ka=eq.' + encodeURIComponent(oldName));
      if (!row) return { msg: 'სცენა ვერ მოიძებნა: ' + oldName };
      if (!_isUuid(row.id) || typeof global.pendingAdd !== 'function') return _netErr();
      if (_scnLocalRow('title_ka=eq.' + encodeURIComponent(newName))) return { msg: 'ასეთი სცენა უკვე არსებობს: ' + newName };
      _scnQueue('interior_scenes', row.id, row.id, 'PATCH', { title_ka: newName }, 'სცენა: ' + oldName + ' → ' + newName);
      var snap = _scnLoad(row.id);   // keep the saved copy and its name index in step
      if (snap) _scnSave(Object.assign({}, snap.scene, { title_ka: newName }), snap.nodes, snap.hots);
      if (_scene && _scene.id === row.id) _scene.title_ka = newName;
      _qNote();
      return true;
    };
    if (_offlineNow()) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_scenes?map_id=eq.' + encodeURIComponent(_MAP_ID) + '&title_ka=eq.' + encodeURIComponent(oldName), {
        method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHdr()),
        body: JSON.stringify({ title_ka: newName })
      });
      return r.ok ? true : { msg: 'HTTP ' + r.status };
    } catch (e) { return queued(); }
  }
  async function sceneSetBackground(name) {
    if (typeof global.mdMediaOpen !== 'function') return { msg: 'mdMediaOpen ვერ მოიძებნა (upload.js?)' };
    var files = await global.mdMediaOpen();
    var img = (files || []).find(function (f) { return f.type === 'image'; });
    if (!img) return { msg: 'სურათი არ აირჩა' };
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_scenes?map_id=eq.' + encodeURIComponent(_MAP_ID) + '&title_ka=eq.' + encodeURIComponent(name), {
        method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHdr()),
        body: JSON.stringify({ background_image_url: img.url })
      });
      if (!r.ok) return { msg: 'HTTP ' + r.status };
      if (_scene && _scene.title_ka === name) {
        _scene.background_image_url = img.url;
        var im = document.getElementById('isImg'); if (im) im.src = img.url;
      }
      return true;
    } catch (e) { return _netErr(); }
  }

  async function nodeAdd(name, instruction) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    name = String(name || '').trim();
    if (!name) return { msg: 'სახელი ცარიელია' };
    var row = { scene_id: _scene.id, title_ka: name, instruction_ka: instruction || null };
    if (_isUuid(_scene.id)) row.id = _newId();   // client-made id: a replay of the same insert can never duplicate
    var queued = function () {
      if (!_canQueue()) return _netErr();
      if (_findNode(name)) return { msg: 'ასეთი კვანძი უკვე არსებობს ამ სცენაში: ' + name };
      _nodes.set(row.id, row);
      _scnQueue('inventory_nodes', row.id, _scene.id, 'POST', row, 'კვანძი: ' + name);
      _qNote();
      return true;
    };
    if (_offlineNow()) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/inventory_nodes', {
        method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, _authHdr()),
        body: JSON.stringify(row)
      });
      if (!r.ok) return { msg: 'HTTP ' + r.status };
      var rows = await r.json();
      if (rows[0]) _nodes.set(rows[0].id, rows[0]);
      return true;
    } catch (e) { return queued(); }
  }
  // For "/კვანძი სია" — so the user can see what names already exist in the
  // open scene before running "ტექსტი"/"წაშ"/"წერტილი დადება კვანძი".
  function nodeList() {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var arr = [];
    _nodes.forEach(function (n) { arr.push({ title: n.title_ka, hasText: !!(n.instruction_ka || n.instruction_en) }); });
    return arr;
  }
  // ── multiline text editing support (terminal.js opens its text editor with
  //    these; ka is authoritative, en is an additive translation) ──
  function _findNode(name) {
    var node = null;
    _nodes.forEach(function (n) { if (n.title_ka === name) node = n; });
    return node;
  }
  function nodeGetText(name) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var node = _findNode(name);
    if (!node) return { msg: 'კვანძი ვერ მოიძებნა ამ სცენაში: ' + name };
    return { ka: node.instruction_ka || '', en: node.instruction_en || '' };
  }
  async function nodeSaveText(name, ka, en) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var node = _findNode(name);
    if (!node) return { msg: 'კვანძი ვერ მოიძებნა ამ სცენაში: ' + name };
    var patch = { instruction_ka: ka || null, instruction_en: en || null };
    var queued = function () {
      if (!_canQueue()) return _netErr();
      Object.assign(node, patch);
      _scnQueue('inventory_nodes', node.id, _scene.id, 'PATCH', patch, 'კვანძის ტექსტი: ' + name);
      _qNote();
      return true;
    };
    if (_offlineNow() || _hasPending('inventory_nodes', node.id)) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/inventory_nodes?id=eq.' + encodeURIComponent(node.id), {
        method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHdr()),
        body: JSON.stringify(patch)
      });
      if (!r.ok) return { msg: 'HTTP ' + r.status };
      node.instruction_ka = ka || null; node.instruction_en = en || null;
      return true;
    } catch (e) { return queued(); }
  }
  async function nodeDelete(name) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var node = _findNode(name);
    var queued = function () {
      if (!node) return { msg: 'კვანძი ვერ მოიძებნა ამ სცენაში: ' + name };
      if (!_canQueue()) return _netErr();
      _dropPendingHotspotsFor(node.id);
      _scnQueue('inventory_nodes', node.id, _scene.id, 'DELETE', null, 'კვანძის წაშლა: ' + name);
      _nodes.delete(node.id);
      _qNote();
      return true;
    };
    if (_offlineNow() || (node && _hasPending('inventory_nodes', node.id))) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/inventory_nodes?scene_id=eq.' + encodeURIComponent(_scene.id) + '&title_ka=eq.' + encodeURIComponent(name),
        { method: 'DELETE', headers: _authHdr() });
      if (!r.ok) return { msg: 'HTTP ' + r.status };
      if (node) _nodes.delete(node.id);
      return true;
    } catch (e) { return queued(); }
  }
  async function nodeEdit(name, instruction) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var node = _findNode(name);
    var queued = function () {
      if (!node) return { msg: 'კვანძი ვერ მოიძებნა ამ სცენაში: ' + name };
      if (!_canQueue()) return _netErr();
      node.instruction_ka = instruction;
      _scnQueue('inventory_nodes', node.id, _scene.id, 'PATCH', { instruction_ka: instruction }, 'კვანძის ტექსტი: ' + name);
      _qNote();
      return true;
    };
    if (_offlineNow() || (node && _hasPending('inventory_nodes', node.id))) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/inventory_nodes?scene_id=eq.' + encodeURIComponent(_scene.id) + '&title_ka=eq.' + encodeURIComponent(name), {
        method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, _authHdr()),
        body: JSON.stringify({ instruction_ka: instruction })
      });
      if (!r.ok) return { msg: 'HTTP ' + r.status };
      if (node) node.instruction_ka = instruction;
      return true;
    } catch (e) { return queued(); }
  }

  async function _hotspotCreate(kind, target_id, pts) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var row = { scene_id: _scene.id, kind: kind, target_id: target_id || null, polygon_points: pts };
    if (_isUuid(_scene.id)) row.id = _newId();
    var queued = function () {
      if (!_canQueue()) return _netErr();
      _hots.push({ row: row, points: pts, area: _polyArea(pts) });
      _scnQueue('interior_hotspots', row.id, _scene.id, 'POST', row, 'წერტილი');
      _qNote();
      return true;
    };
    if (_offlineNow()) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_hotspots', {
        method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, _authHdr()),
        body: JSON.stringify(row)
      });
      if (!r.ok) { var t = await r.text().catch(function () { return ''; }); return { msg: 'HTTP ' + r.status + ' ' + t.slice(0, 150) }; }
      var rows = await r.json();
      if (rows[0]) _hots.push({ row: rows[0], points: pts, area: _polyArea(pts) });
      return true;
    } catch (e) { return queued(); }
  }
  async function _hotspotDeleteRow(id) {
    var queued = function () {
      if (!_canQueue()) return _netErr();
      _scnQueue('interior_hotspots', id, _scene.id, 'DELETE', null, 'წერტილის წაშლა');   // the caller drops it from _hots
      _qNote();
      return true;
    };
    if (_offlineNow() || _hasPending('interior_hotspots', id)) return queued();
    try {
      var r = await fetch(SUPA_URL + '/rest/v1/interior_hotspots?id=eq.' + encodeURIComponent(id), { method: 'DELETE', headers: _authHdr() });
      return r.ok ? true : { msg: 'HTTP ' + r.status };
    } catch (e) { return queued(); }
  }

  // Arm placement mode; the NEXT one or two taps on the stage (see
  // _handlePlaceTap) supply the geometry. hotspotPlaceItem/Canvas resolve
  // synchronously (local lookup / no target); hotspotPlaceLink is async
  // (looks the target scene up by name first).
  function hotspotPlaceItem(nodeName) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var node = null;
    _nodes.forEach(function (n) { if (n.title_ka === nodeName) node = n; });
    if (!node) return { msg: 'კვანძი ვერ მოიძებნა ამ სცენაში: ' + nodeName };
    _placeMode = { kind: 'item', target_id: node.id }; _drawing = false; _drawPath = []; _pending = null;
    _refreshPlaceOverlay(); _renderBanner();
    return true;
  }
  async function hotspotPlaceLink(sceneName) {
    var err = _requireOpenScene(); if (err) return { msg: err };
    var target = await _fetchSceneRow('map_id=eq.' + encodeURIComponent(_MAP_ID) + '&title_ka=eq.' + encodeURIComponent(sceneName));
    if (!target) return { msg: 'სცენა ვერ მოიძებნა: ' + sceneName };
    _placeMode = { kind: 'link', target_id: target.id }; _drawing = false; _drawPath = []; _pending = null;
    _refreshPlaceOverlay(); _renderBanner();
    return true;
  }
  function hotspotPlaceCanvas() {
    var err = _requireOpenScene(); if (err) return { msg: err };
    _placeMode = { kind: 'canvas', target_id: null }; _drawing = false; _drawPath = []; _pending = null;
    _refreshPlaceOverlay(); _renderBanner();
    return true;
  }
  function hotspotPlaceDelete() {
    var err = _requireOpenScene(); if (err) return { msg: err };
    _placeMode = { del: true }; _drawing = false; _drawPath = []; _pending = null;
    _refreshPlaceOverlay(); _renderBanner();
    return true;
  }
  // "/წერტილი ნახვა" — resident-only debug toggle: show every hotspot's
  // outline even while just browsing (not placing). Doesn't affect what an
  // ordinary visitor sees; only this viewer's own overlay.
  function hotspotReviewToggle() {
    var err = _requireOpenScene(); if (err) return { msg: err };
    _reviewMode = !_reviewMode;
    _refreshPlaceOverlay();
    return _reviewMode;
  }

  function hotspotPlaceCancel() {
    _placeMode = null; _drawing = false; _drawPath = []; _pending = null;
    _refreshPlaceOverlay(); _renderBanner();
    return true;
  }

  // ── public API ──
  // Returns true (entered), false (no such scene), or { error } on a network failure.
  async function sceneEnterByTitle(name) {
    name = String(name || '').trim();
    if (!name) return false;
    try {
      var scene = await _fetchSceneRow(
        'map_id=eq.' + encodeURIComponent(_MAP_ID) + '&title_ka=eq.' + encodeURIComponent(name)
      );
      if (!scene) return false;
      return await _open(scene);
    } catch (e) { return { error: 'ქსელის შეცდომა' }; }
  }
  async function sceneEnterById(id) {
    try {
      var scene = await _fetchSceneRow('id=eq.' + encodeURIComponent(id));
      if (!scene) return false;
      return await _open(scene);
    } catch (e) { return { error: 'ქსელის შეცდომა' }; }
  }
  function interiorSceneClose() {
    if (_scene && _scnLoad(_scene.id)) {   // in-memory state includes edits made in this visit
      try { _scnSave(_scene, Array.from(_nodes.values()), _hots.map(function (h) { return h.row; })); } catch (e) {}
    }
    if (typeof global.closeHsPopup === 'function') global.closeHsPopup();
    if (_dom) _dom.classList.remove('show');
    var _gw = document.getElementById('isGlowWrap'); if (_gw) _gw.classList.remove('flash', 'long');
    _setBreadcrumb(null);
    _scene = null; _nodes = new Map(); _hots = [];
    _placeMode = null; _drawing = false; _drawPath = []; _pending = null; _reviewMode = false;
    _refreshPlaceOverlay(); _renderBanner();
  }

  setTimeout(function () { scenesPrefetch(false); }, 8000);
  window.addEventListener('online', function () { setTimeout(function () { scenesPrefetch(true); }, 2000); });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && _dom && _dom.classList.contains('show')) interiorSceneClose();
  });

  global.hotspotGlowNames = hotspotGlowNames;
  global.hotspotGlowAll = hotspotGlowAll;
  global.sceneEnterByTitle = sceneEnterByTitle;
  global.sceneEnterById = sceneEnterById;
  global.interiorSceneClose = interiorSceneClose;
  global.scenesPrefetch = scenesPrefetch;   // offline copy of all scenes (runs by itself after load / when the network returns)
  global.interiorSceneIsOpen = function () { return !!_scene; }; // used by terminal.js to route "/დიალოგი" while inside a scene
  global.sceneCreate = sceneCreate;
  global.sceneDelete = sceneDelete;
  global.sceneRename = sceneRename;
  global.sceneSetBackground = sceneSetBackground;
  global.nodeAdd = nodeAdd;
  global.nodeList = nodeList;
  global.nodeGetText = nodeGetText;
  global.nodeSaveText = nodeSaveText;
  global.nodeDelete = nodeDelete;
  global.nodeEdit = nodeEdit;
  global.hotspotPlaceItem = hotspotPlaceItem;
  global.hotspotPlaceLink = hotspotPlaceLink;
  global.hotspotPlaceCanvas = hotspotPlaceCanvas;
  global.hotspotPlaceDelete = hotspotPlaceDelete;
  global.hotspotPlaceCancel = hotspotPlaceCancel;
  global.hotspotReviewToggle = hotspotReviewToggle;

}(window));
