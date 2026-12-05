/**
 * The board page of `basou view`, served verbatim at `GET /board`. In
 * portfolio mode it is opened for one workspace with `?ws=<key>`, reads that
 * workspace's routes (`/api/ws/<key>/board...`) and keeps `ws` in its links.
 * It draws one record of the board (`GET /api/board`, or
 * `/api/board/<ULID>` with `?record=<ULID>`) in sections, from the record and
 * the one before it alone, with the fixed strings the server sends in the
 * workspace's language.
 * With no record to draw, or with `?live=1`, it draws what basou measures of
 * the workspace now (`GET /api/board/live`): the period and effort, the
 * repositories, the trail and the components, with nothing judged.
 * The page records nothing: where the workspace has records, it says when the
 * board was recorded and gives the request that has an agent record it anew,
 * in the workspace's language and apart from those words, to copy into a
 * session of the workspace. Beside the link to measure now, it says what
 * measuring now counts.
 * Everything is put in with createElement / textContent (never innerHTML): a
 * record's prose is the judge's text, and a script running on this origin
 * could call the view's POST routes. Only a span between backticks in prose
 * becomes a <code> element, built as a node. The embedded script uses no
 * template literals, no backslashes and no backticks (this file is itself a
 * template literal).
 */
export const BOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>basou board</title>
<style>
  :root {
    color-scheme: light;
    --bg: #fcfcfb; --fg: #0b0b0b; --fg-2: #52514e; --border: #d9d8d3; --grid: #e7e6e1;
    --fill: #efeeea; --s1: #2a78d6; --s2: #eb6834;
    --done: #15803d; --warn: #b45309; --info: #2563eb; --err: #dc2626;
    --chip-live: #dcfce7; --chip-blocked: #fef3c7; --chip-unverified: #dbeafe;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      color-scheme: dark;
      --bg: #1a1a19; --fg: #ffffff; --fg-2: #c3c2b7; --border: #3b3b38; --grid: #2d2d2b;
      --fill: #262624; --s1: #3987e5; --s2: #d95926;
      --done: #4ade80; --warn: #fbbf24; --info: #60a5fa; --err: #f87171;
      --chip-live: #14532d; --chip-blocked: #78350f; --chip-unverified: #1e3a8a;
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --bg: #1a1a19; --fg: #ffffff; --fg-2: #c3c2b7; --border: #3b3b38; --grid: #2d2d2b;
    --fill: #262624; --s1: #3987e5; --s2: #d95926;
    --done: #4ade80; --warn: #fbbf24; --info: #60a5fa; --err: #f87171;
    --chip-live: #14532d; --chip-blocked: #78350f; --chip-unverified: #1e3a8a;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.6 system-ui, -apple-system, Segoe UI, sans-serif; }
  /* The page's frame only: a cell of class wrap keeps the padding of a cell. */
  div.wrap { max-width: 1100px; margin: 0 auto; padding: 16px; }
  nav.records { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; font-size: 13px; margin-bottom: 8px; }
  nav.records a { color: inherit; }
  nav.records select { font: inherit; max-width: 100%; }
  h1 { font-size: 22px; margin: 4px 0; }
  h2 { font-size: 17px; margin: 28px 0 8px; padding-bottom: 4px; border-bottom: 1px solid var(--border); }
  h3 { font-size: 15px; margin: 12px 0 4px; }
  .stamp { font-size: 13px; color: var(--fg-2); }
  .reported { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 6px; border: 1px dashed var(--fg-2); font-size: 11px; font-weight: 400; vertical-align: middle; color: var(--fg-2); }
  .prose { white-space: pre-wrap; overflow-wrap: anywhere; }
  .prose code, td code { font-size: 12px; padding: 0 3px; border-radius: 4px; background: var(--fill); }
  .tiles { display: flex; flex-wrap: wrap; gap: 10px; margin: 12px 0; }
  .tile { border: 1px solid var(--border); border-radius: 8px; padding: 8px 14px; min-width: 150px; flex: 1 1 150px; }
  .tile .v { font-size: 24px; font-weight: 700; }
  .tile .k, .tile .s { font-size: 12px; color: var(--fg-2); }
  table { border-collapse: collapse; }
  th, td { text-align: left; vertical-align: top; padding: 4px 10px 4px 0; }
  td.n, th.n { text-align: right; font-variant-numeric: tabular-nums; }
  /* A number is never broken across lines, so a part of it cannot pass for another number. */
  td.n { white-space: nowrap; }
  table.grid td, table.grid th { border-bottom: 1px solid var(--grid); }
  /* Where a table is wider than its box, a shade at an edge says there is
     more that way, also where scrollbars are drawn over the content and
     hidden: each shade stays at its edge, and a cover of the page's color,
     moving with the content, hides it while that end is in view. */
  .scroll {
    overflow-x: auto; max-width: 100%;
    background:
      linear-gradient(to right, var(--bg) 40%, transparent) left center / 28px 100% no-repeat local,
      linear-gradient(to left, var(--bg) 40%, transparent) right center / 28px 100% no-repeat local,
      radial-gradient(farthest-side at 0 50%, color-mix(in srgb, var(--fg-2) 40%, transparent), transparent) left center / 12px 100% no-repeat scroll,
      radial-gradient(farthest-side at 100% 50%, color-mix(in srgb, var(--fg-2) 40%, transparent), transparent) right center / 12px 100% no-repeat scroll;
  }
  /* Lane names, and the heads of the repos' table, break between words, not
     inside one (a name in Japanese is one word). */
  td.lanes, table.repos th { word-break: keep-all; }
  table.matrix th.stage { font-weight: 400; font-size: 12px; text-align: center; min-width: 64px; }
  table.matrix th.stage b { display: block; font-size: 13px; }
  table.matrix td.cell { text-align: center; font-size: 18px; line-height: 1; }
  /* How many lanes are done at each stage, under the lanes. */
  table.matrix tr.reached th, table.matrix td.reached { border-top: 1px solid var(--border); font-size: 12px; }
  table.matrix td.reached { text-align: center; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .stage-meanings { display: none; list-style: none; padding: 0; margin: 6px 0 0; font-size: 12px; color: var(--fg-2); }
  /* Drawn only below about 600px, by the rule below. */
  tr.source { display: none; }
  tr.source td { padding-top: 0; }
  /* Six stages do not fit beside their meanings below about 600px: each is
     drawn by its id, the meanings are listed under the matrix, and a lane
     name wraps. After the rules above, which it overrides. */
  @media (max-width: 600px) {
    table.matrix th.stage { min-width: 0; padding: 4px 2px; }
    table.matrix th.stage .meaning { display: none; }
    table.matrix td.cell { font-size: 16px; padding: 4px 2px; }
    table.matrix td.reached { padding: 4px 2px; white-space: normal; }
    table.matrix th:first-child { max-width: 10em; overflow-wrap: anywhere; }
    .stage-meanings { display: block; }
    /* A table wider than the page scrolls; its notes wrap at the width of
       the scroll they are in (100vw where container units are not known,
       which counts a page scrollbar too) and stay at its left edge, so none
       is cut off. The cell keeps no right padding, which a sticky note could
       not cross. */
    .scroll { container-type: inline-size; }
    tr.notes td, tr.source td { padding-right: 0; }
    tr.notes ul.sub, tr.source div.sub { position: sticky; left: 0; max-width: calc(100vw - 32px); max-width: 100cqw; }
    /* An observation's source is drawn in a row of its own under it, where
       it wraps at the width in view, not in a column off the screen that
       makes its row tall. */
    th.source, td.source { display: none; }
    tr.source { display: table-row; }
  }
  .st::before { display: inline-block; width: 1.2em; }
  .st.done::before { content: "\\25CF"; color: var(--done); }
  .st.part::before { content: "\\25D0"; color: var(--done); }
  .st.blocked::before { content: "\\25A0"; color: var(--warn); }
  .st.shelved::before { content: "\\2298"; color: var(--fg-2); }
  .st.none::before { content: "\\25CB"; color: var(--fg-2); }
  .st.unverified::before { content: "?"; color: var(--info); font-weight: 700; }
  .st.part.unconfirmed::after { content: "?"; color: var(--info); font-weight: 700; }
  .st.other { font-size: 11px; color: var(--fg-2); }
  td.moved, .moved-key { outline: 2px solid var(--info); outline-offset: -3px; border-radius: 6px; }
  .moved-key { display: inline-block; width: 1.2em; height: 1.2em; margin-right: 4px; vertical-align: -0.3em; }
  ul.moved { margin: 6px 0 0; padding-left: 18px; font-size: 12px; }
  .legend { font-size: 12px; color: var(--fg-2); display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; }
  .swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
  .swatch.s1 { background: var(--s1); }
  .swatch.s2 { background: var(--s2); }
  .anomalies { font-size: 13px; color: var(--warn); }
  .lane { border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; margin: 10px 0; }
  .lane h3 { margin-top: 0; }
  .chip { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 6px; font-size: 12px; background: var(--fill); }
  .chip.live { background: var(--chip-live); }
  .chip.blocked { background: var(--chip-blocked); }
  .chip.unverified { background: var(--chip-unverified); }
  .chip.method { background: var(--chip-blocked); font-weight: 400; }
  .muted { color: var(--fg-2); }
  .sub { font-size: 12px; color: var(--fg-2); overflow-wrap: anywhere; }
  ul.sub { margin: 0; padding-left: 18px; }
  td.wrap { overflow-wrap: anywhere; min-width: 10em; }
  tr.notes td { padding-top: 0; }
  .chip.changed { margin-left: 0; margin-right: 6px; background: var(--chip-unverified); }
  .chip.added { margin-left: 0; margin-right: 6px; background: var(--chip-live); }
  .bar { height: 10px; background: var(--fill); border-radius: 5px; min-width: 120px; position: relative; overflow: hidden; }
  .bar span { position: absolute; left: 0; top: 0; bottom: 0; background: var(--s1); }
  figure { margin: 16px 0; }
  figcaption { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
  svg.chart { display: block; width: 100%; min-width: 560px; height: auto; overflow: visible; }
  svg.chart text { fill: var(--fg-2); font-size: 11px; }
  svg.chart .grid { stroke: var(--grid); stroke-width: 1; }
  svg.chart .axis { stroke: var(--border); stroke-width: 1; }
  svg.chart .claude { fill: var(--s1); }
  svg.chart .other { fill: var(--s2); }
  svg.chart .line { fill: none; stroke: var(--s1); stroke-width: 2; }
  svg.chart .ms { stroke: var(--fg-2); stroke-width: 1; stroke-dasharray: 3 3; }
  svg.chart .dot { fill: var(--s1); stroke: var(--bg); stroke-width: 2; }
  svg.chart .start { fill: var(--fg-2); stroke: var(--bg); stroke-width: 2; }
  svg.chart text.ms-label { fill: var(--fg); }
  svg.chart .hit { fill: transparent; }
  svg.chart .hit:hover { fill: var(--grid); fill-opacity: .6; }
  ol.turns li { margin-bottom: 8px; }
  /* The course: each stream's line of milestones wraps on a narrow screen,
     and so does every text of a milestone. */
  .course-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 0; overflow-wrap: anywhere; }
  .course-line .step.closed { color: var(--fg-2); }
  .course-line .step.current { font-weight: 700; }
  .course-line .arrow { color: var(--fg-2); padding: 0 6px; }
  .chip.now { background: var(--chip-live); font-weight: 400; }
  .milestone { border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; margin: 8px 0; overflow-wrap: anywhere; }
  .milestone.current { border: 2px solid var(--s1); }
  .milestone h4 { margin: 0 0 4px; }
  .milestone p { margin: 4px 0; }
  .chip.state { margin-left: 0; margin-right: 6px; }
  .chip.state.current { background: var(--chip-live); }
  .chip.state.closed { background: var(--fill); }
  .chip.state.dropped { background: transparent; border: 1px dashed var(--fg-2); }
  ul.conditions { margin: 4px 0; padding-left: 0; list-style: none; }
  ul.conditions li { margin: 2px 0; }
  ul.conditions .mark { display: inline-block; margin-right: 6px; padding: 0 6px; border-radius: 6px; font-size: 12px; background: var(--fill); }
  ul.conditions li.met .mark { background: var(--chip-live); }
  ul.conditions li.unverified .mark { background: var(--chip-unverified); }
  .foot { font-size: 13px; }
  #status.err { color: var(--err); }
  /* The request to copy stands apart from the words before it, and breaks
     anywhere, so that a narrow screen keeps all of it in view. */
  .ask { font-size: 13px; color: var(--fg-2); margin-bottom: 8px; }
  .ask p { margin: 0 0 4px; }
  .ask .request { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
  .ask code { color: var(--fg); overflow-wrap: anywhere; padding: 4px 8px; border-radius: 4px; background: var(--fill); }
  .ask button { font: inherit; }
</style>
</head>
<body>
<div class="wrap">
  <nav class="records" id="records"></nav>
  <div class="ask" id="ask"></div>
  <div id="status"></div>
  <div id="board"></div>
</div>
<script>
(function () {
  var S = null;
  var lang = 'en';
  // The workspace of a portfolio the page is opened for (?ws=<key>), set
  // before anything is fetched: its board is read from its scoped routes, and
  // the page's links keep it. Null in single mode.
  var WS = null;
  function apiPath(sub) {
    return (WS === null ? '/api/' : '/api/ws/' + encodeURIComponent(WS) + '/') + sub;
  }
  function boardHref(query) {
    var parts = WS === null ? [] : ['ws=' + encodeURIComponent(WS)];
    if (query) parts.push(query);
    return '/board' + (parts.length > 0 ? '?' + parts.join('&') : '');
  }
  function $(id) { return document.getElementById(id); }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'class') node.className = attrs[k];
        else if (k === 'onchange') node.addEventListener('change', attrs[k]);
        else if (k === 'onclick') node.addEventListener('click', attrs[k]);
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }
  // Fill each {name} of a fixed string, in one pass over the fixed string, so
  // that what a value holds is never filled in itself. A test lifts this function.
  function fill(template, values) {
    var t = String(template);
    var given = values || {};
    var out = '';
    var i = 0;
    while (i < t.length) {
      var open = t.indexOf('{', i);
      var close = open === -1 ? -1 : t.indexOf('}', open + 1);
      if (close === -1) { out += t.slice(i); break; }
      var key = t.slice(open + 1, close);
      out += t.slice(i, open);
      out += Object.prototype.hasOwnProperty.call(given, key) ? String(given[key]) : t.slice(open, close + 1);
      i = close + 1;
    }
    return out;
  }
  // Split prose into text and the spans between backticks, which become code.
  // An unmatched backtick, and a pair with nothing between, stay as written.
  // A test lifts this function.
  function codeSpans(text) {
    var tick = String.fromCharCode(96);
    var parts = String(text).split(tick);
    var out = [];
    var plain = function (s) {
      if (s === '') return;
      var last = out.length > 0 ? out[out.length - 1] : null;
      if (last !== null && !last.code) last.text += s;
      else out.push({ code: false, text: s });
    };
    for (var i = 0; i < parts.length; i++) {
      if (i % 2 === 0) plain(parts[i]);
      else if (i === parts.length - 1) plain(tick + parts[i]);
      else if (parts[i] === '') plain(tick + tick);
      else out.push({ code: true, text: parts[i] });
    }
    return out;
  }
  function prose(text, tag) {
    var node = el(tag || 'div', { class: 'prose' });
    codeSpans(text).forEach(function (p) {
      node.appendChild(p.code ? el('code', { text: p.text }) : document.createTextNode(p.text));
    });
    return node;
  }
  function reported() { return el('span', { class: 'reported', text: S.reported }); }
  function num(n) {
    if (n === null || n === undefined) return S.tiles.notMeasured;
    if (typeof n !== 'number') return String(n);
    return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  }
  function hm(ms) {
    if (ms === null || ms === undefined) return S.effort.notMeasured;
    var minutes = Math.floor(ms / 60000);
    var m = minutes % 60;
    return Math.floor(minutes / 60) + 'h ' + (m < 10 ? '0' : '') + m + 'm';
  }
  function when(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(lang === 'ja' ? 'ja-JP' : 'en-US');
  }
  function shown(value) {
    if (typeof value === 'string') return value;
    return JSON.stringify(value);
  }
  // An http value with each of its words beside what it says of it, in the
  // order declared. Written out, not built as an object: an object would put a
  // word that reads as a number first.
  function withWords(value, words) {
    return '{' + Object.keys(value).map(function (k) {
      var v = k === 'words'
        ? '{' + words.map(function (w) { return JSON.stringify(w.word) + ':' + JSON.stringify(w.found); }).join(',') + '}'
        : JSON.stringify(value[k]);
      return JSON.stringify(k) + ':' + v;
    }).join(',') + '}';
  }
  // The parts of a value drawn on one line, and what an http value says of each word.
  var DOT = ' ' + String.fromCharCode(183) + ' ';
  var FOUND = String.fromCharCode(10003);
  var NOT_FOUND = String.fromCharCode(10007);
  // Whether a final_url is where the declared url points: the same origin and
  // path, and nothing more. A final_url written from basou 0.73.0 holds no
  // query, fragment, user or password; one in a record written before may, and
  // is then drawn, as what it holds can be what moved. A test lifts this function.
  function landsAsDeclared(url, finalUrl) {
    try {
      var a = new URL(url);
      var b = new URL(finalUrl);
      return a.origin === b.origin && a.pathname === b.pathname &&
        b.search === '' && b.hash === '' && b.username === '' && b.password === '';
    } catch (e) {
      return false;
    }
  }
  // An http value read as its parts: the status, the redirects, where it
  // landed (left out where it is the url declared, which is drawn under the
  // name), and what it read off the body (when the status is 2xx) or that it
  // did not. Numbers and strings are drawn as they are.
  function httpText(h, url) {
    var parts = [String(h.status), fill(S.observed.redirects, { n: h.redirects })];
    if (!url || !landsAsDeclared(url, h.final_url)) parts.push(h.final_url);
    if (h.body === null) parts.push(S.observed.bodyNotRead);
    else if (h.body) {
      if (h.body.words) {
        parts.push(h.body.words.map(function (w) { return w.word + ' ' + (w.found ? FOUND : NOT_FOUND); }).join('  '));
      }
      if (h.body.count !== undefined) parts.push(fill(S.observed.count, { n: h.body.count }));
      if (h.body.capture !== undefined) {
        parts.push(h.body.capture === null ? S.observed.captureNone : fill(S.observed.capture, { value: JSON.stringify(h.body.capture) }));
      }
      if (h.body.json_count !== undefined) {
        parts.push(h.body.json_count === null ? S.observed.jsonCountNone : fill(S.observed.jsonCount, { n: h.body.json_count }));
      }
      if (h.body.json_capture !== undefined) {
        parts.push(h.body.json_capture === null ? S.observed.jsonCaptureNone : fill(S.observed.jsonCapture, { value: JSON.stringify(h.body.json_capture) }));
      }
    }
    return parts.join(DOT);
  }
  // A value of an observation as the page draws it: an http value in its
  // shape read as its parts, one with words beside what it says of each, and
  // any other as it is (a string) or as JSON. url: the url its declaration
  // gives, or null. A test lifts this function.
  function observedText(value, words, http, url) {
    if (http) return httpText(http, url);
    if (words) return withWords(value, words);
    return shown(value);
  }
  // The url an http observation's declaration gives, or null.
  function declaredUrl(o) {
    return o.kind === 'http' && o.looks_at && o.looks_at.length > 0 ? o.looks_at[0] : null;
  }
  // When an observation was made, as the page draws a time; a day alone (a
  // manual observation may give one) is drawn as it is, not as its midnight.
  // A test lifts this function.
  function observedAtText(at) {
    return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(at)) ? String(at) : when(at);
  }
  // The value of an observation that moved, and what the previous record
  // held: a value whose type alone moved ("12" and 12) is drawn as JSON, so
  // that the two do not read the same. A test lifts this function.
  function movedText(o) {
    var m = o.moved;
    var url = declaredUrl(o);
    var now = observedText(o.value, o.words, o.http, url);
    if (m.status === 'none') return { now: now, then: S.observed.beforeNone };
    if (m.value === null) {
      return { now: now, then: S.observed.beforeNotObserved + (m.error ? '  (' + m.error + ')' : '') };
    }
    var then = observedText(m.value, m.words, m.http, url);
    if ((typeof m.value === 'string') !== (typeof o.value === 'string')) {
      then = JSON.stringify(m.value);
      if (then === now) now = JSON.stringify(o.value);
    }
    return { now: now, then: fill(S.observed.before, { value: then }) + (m.error ? '  (' + m.error + ')' : '') };
  }
  // A measure's value: the paths of a file_paths by how many, a number with
  // its unit, and a string (a file's name, a capture), which is no amount,
  // without it.
  function measureText(m) {
    if (Array.isArray(m.value)) return num(m.value.length) + ' ' + m.unit;
    return num(m.value) + (typeof m.value === 'number' ? ' ' + m.unit : '');
  }
  function signed(n) { return (n > 0 ? '+' : '') + num(n); }
  // A ratio as a percentage, to a tenth of a percent: one too small to show
  // so is said to be under a tenth.
  function percent(r) {
    if (r === null || r === undefined) return S.tiles.notMeasured;
    var p = r * 100;
    if (p !== 0 && Math.abs(p) < 0.1) return (p < 0 ? '>-0.1' : '<0.1') + '%';
    return p.toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
  }
  // The sections of a record's measurement whose method changed since the
  // previous record, by name (none for the board measured now).
  function methodsChanged(b) {
    var out = Object.create(null);
    ((b.footnotes && b.footnotes.methods_changed) || []).forEach(function (m) { out[m.section] = m; });
    return out;
  }
  // The mark on a section's heading when its method changed.
  function methodChip(b, name) {
    return methodsChanged(b)[name] ? el('span', { class: 'chip method', text: S.record.methodChanged }) : null;
  }
  // A state's name in the page's language, or the state as it is written when
  // the page does not know it (one a later basou gives): a name such as
  // toString is a state like any other, not a key of every object.
  function stateName(state) {
    return Object.prototype.hasOwnProperty.call(S.states, state) ? S.states[state] : String(state);
  }
  function setStatus(message, isErr) {
    var s = $('status');
    s.textContent = message || '';
    s.className = isErr ? 'err' : '';
  }
  // mark: a node beside the title (a chip), or null.
  function section(title, isReported, children, mark) {
    var h = el('h2', { text: title });
    if (isReported) h.appendChild(reported());
    if (mark) h.appendChild(mark);
    return el('section', null, [h].concat(children));
  }

  function records(d) {
    var nav = $('records');
    clear(nav);
    var page = d.page;
    var list = page.records || [];
    if (list.length > 0) recordLinks(nav, page, list);
    // What measuring now counts, said before it is followed.
    nav.appendChild(el('a', { href: boardHref('live=1'), text: S.live.measureNow }));
    nav.appendChild(el('span', { class: 'muted', text: S.live.measureNowNote }));
    askToRecord(list.length > 0 ? recordLead(page, S.ask.lead) : null);
  }
  // The words before the request: when the record was recorded, as it says,
  // where it was read and drawn; where it was not, no time is named.
  function recordLead(page, lead) {
    return page.status === 'ok' ? fill(lead, { at: when(page.board.heading.recorded_at) }) : S.ask.leadUndated;
  }

  // The page records nothing, measuring now included: an agent judges the
  // board and records it. lead: the words before the request to copy into a
  // session of the workspace, or null where the workspace has no record and
  // nothing is said. The request stands apart from them.
  function askToRecord(lead) {
    var box = $('ask');
    clear(box);
    if (lead === null) return;
    var result = el('span', { role: 'status' });
    var copy = el('button', { type: 'button', text: S.ask.copy, onclick: function () { copyRequest(result); } });
    box.appendChild(el('p', { text: lead }));
    box.appendChild(el('div', { class: 'request' }, [el('code', { text: S.ask.request }), copy, result]));
  }
  // A browser gives the clipboard to a page of 127.0.0.1, which it counts as
  // secure, but it can refuse the permission to write to it, as a browser
  // built into an app does. Then the request is copied as a selection is,
  // which the click still allows. Where neither copies, say so: the request
  // stays on the page to select.
  function copyRequest(result) {
    var say = function (text) { result.textContent = text; };
    var bySelection = function () { say(copySelected(S.ask.request) ? S.ask.copied : S.ask.copyFailed); };
    var clip = typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null;
    if (clip === null) {
      bySelection();
      return;
    }
    try {
      clip.writeText(S.ask.request).then(function () { say(S.ask.copied); }, bySelection);
    } catch (err) {
      bySelection();
    }
  }
  // Copy text as a selection is copied, from a field put in for it and taken
  // out again. False where the browser does not say it copied.
  function copySelected(text) {
    if (typeof document.execCommand !== 'function' || !document.body) return false;
    var field = el('textarea', { readonly: '', 'aria-hidden': 'true' });
    field.value = text;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    var copied = false;
    try {
      field.select();
      copied = document.execCommand('copy') === true;
    } catch (err) {
      copied = false;
    }
    document.body.removeChild(field);
    return copied;
  }

  function recordLinks(nav, page, list) {
    var link = function (id, label) {
      return el('a', { href: boardHref('record=' + encodeURIComponent(id)), text: label });
    };
    // Around the record asked for, whether or not it could be drawn.
    if (page.older) nav.appendChild(link(page.older, S.older));
    if (page.newer) nav.appendChild(link(page.newer, S.newer));
    nav.appendChild(el('a', { href: boardHref(''), text: S.latest }));
    var select = el('select', {
      onchange: function () { location.href = boardHref('record=' + encodeURIComponent(select.value)); }
    });
    var listed = list.some(function (r) { return r.id === page.id; });
    if (!listed) {
      var none = el('option', { value: '', text: '-' });
      none.selected = true;
      none.disabled = true;
      select.appendChild(none);
    }
    list.slice().reverse().forEach(function (r) {
      var option = el('option', { value: r.id, text: when(r.at) + '  ' + r.id });
      if (r.id === page.id) option.selected = true;
      select.appendChild(option);
    });
    nav.appendChild(select);
  }

  function heading(b) {
    var h = b.heading;
    var measured = h.complete ? S.heading.complete : fill(S.heading.incomplete, { n: h.not_found });
    var judged = el('span', { text: fill(S.heading.judgedBy, { model: h.model }) }, [reported()]);
    return el('header', null, [
      el('h1', { text: h.title }),
      el('div', { class: 'stamp' }, [
        fill(S.heading.recordedAt, { at: when(h.recorded_at) }) + '  /  ',
        judged,
        '  /  ' + measured
      ])
    ]);
  }

  function summary(b) {
    var s = b.summary;
    var tiles = el('div', { class: 'tiles' });
    var labels = {
      live_lanes: S.tiles.liveLanes, blocked: S.tiles.blocked, shelved: S.tiles.shelved,
      part: S.tiles.part, unverified: S.tiles.unverified, open_tracks: S.tiles.openTracks,
      decisions: S.tiles.decisions, sessions: S.tiles.sessions, turns: S.tiles.turns
    };
    // The section of the measurement each tile measured by, when its method
    // changed since the previous record.
    var changed = methodsChanged(b);
    var methodOf = { open_tracks: 'trail', decisions: 'trail', sessions: 'integrity' };
    s.tiles.forEach(function (t) {
      var subs = [];
      if (t.key === 'live_lanes') subs.push(fill(S.tiles.liveLanesOf, { n: t.detail }));
      if (t.key === 'sessions' && t.detail !== null && t.detail !== undefined) {
        subs.push(fill(S.tiles.sessionsNotVerified, { n: num(t.detail) }));
      }
      if (t.key === 'decisions' && t.detail !== null && t.detail !== undefined) {
        subs.push(fill(S.tiles.decisionsLive, { n: num(t.detail) }));
      }
      if (typeof t.delta === 'number') subs.push(fill(S.tiles.sincePrevious, { delta: signed(t.delta) }));
      if (methodOf[t.key] && changed[methodOf[t.key]]) subs.push(S.record.methodChanged);
      var k = el('div', { class: 'k', text: labels[t.key] || t.key });
      if (t.reported) k.appendChild(reported());
      tiles.appendChild(el('div', { class: 'tile', 'data-tile': t.key }, [
        k, el('div', { class: 'v', text: num(t.value) }), subs.length === 0 ? null : el('div', { class: 's', text: subs.join(DOT) })
      ]));
    });
    return section(S.sections.summary, false, [el('div', null, [prose(s.text), reported()]), tiles]);
  }

  // An observation's value as the page draws it, marked new or changed since
  // the previous record (with what that held), or, when it was not made, with
  // the previous record's value: in the table of observations, and in the
  // section of each lane that draws it.
  function observedValue(o) {
    var nodes = [];
    var value;
    if (o.value !== null && o.moved && o.moved.status === 'none') {
      // Declared since the previous record: new, which is not a change.
      nodes.push(el('span', { class: 'chip added', text: S.observed.added }));
      value = observedText(o.value, o.words, o.http, declaredUrl(o));
      nodes.push(el('span', { text: value + (o.error ? '  (' + o.error + ')' : '') }));
    } else if (o.value !== null && o.moved) {
      var pair = movedText(o);
      nodes.push(el('span', { class: 'chip changed', text: S.observed.changed }));
      nodes.push(el('span', { text: pair.now + (o.error ? '  (' + o.error + ')' : '') }));
      nodes.push(el('div', { class: 'sub', text: pair.then }));
    } else {
      if (o.value !== null) value = observedText(o.value, o.words, o.http, declaredUrl(o));
      else if (o.previous && o.previous.status === 'value') value = fill(S.observed.missing, { value: shown(o.previous.value) });
      else if (o.previous && o.previous.status === 'unreadable') value = S.observed.missingPreviousUnreadable;
      else value = S.observed.missingNoPrevious;
      if (o.error) value += '  (' + o.error + ')';
      nodes.push(el('span', { text: value }));
    }
    return nodes;
  }

  // The observations outside, which the record holds in its summary, in a
  // section of their own after the lanes.
  function observations(b) {
    var s = b.summary;
    var groups = s.observe_groups || [];
    var observed;
    if (s.observed.length === 0) {
      observed = el('p', { class: 'muted', text: S.observed.none });
    } else {
      var rows = [];
      s.observed.forEach(function (o) {
        var cell = el('td', { class: 'wrap' }, observedValue(o));
        // What the record's declaration says it is and looks at, under its
        // name, with the lanes that draw it too and the groups that name it.
        var what = o.kind ? [o.kind].concat(o.looks_at || []).join(DOT) : null;
        var lanesLine = o.lanes && o.lanes.length > 0 ? fill(S.observed.lanes, { list: o.lanes.join(', ') }) : null;
        var marks = (o.groups || []).map(function (i) { return fill(S.observed.groupMark, { n: i + 1 }); });
        rows.push(el('tr', null, [
          el('td', null, [
            el('div', { text: o.name }),
            what === null ? null : el('div', { class: 'sub', text: what }),
            lanesLine === null ? null : el('div', { class: 'sub', text: lanesLine }),
            marks.length === 0 ? null : el('div', { class: 'sub', text: marks.join(DOT) })
          ]),
          cell,
          el('td', { text: observedAtText(o.observed_at), title: o.observed_at }),
          el('td', { class: 'wrap source', text: o.source })
        ]));
        // Its source again, drawn only on a narrow screen, where its column is not.
        rows.push(el('tr', { class: 'source' }, [el('td', { colspan: '4' }, [
          el('div', { class: 'sub', text: S.observed.source + ': ' + o.source })
        ])]));
        if (o.notes && o.notes.length > 0) {
          rows.push(el('tr', { class: 'notes' }, [el('td', { colspan: '4' }, [
            el('ul', { class: 'sub' }, o.notes.map(function (n) { return el('li', null, [prose(n, 'span')]); }))
          ])]));
        }
      });
      observed = el('div', { class: 'scroll' }, [el('table', { class: 'grid' }, [
        el('tr', null, [
          el('th', { text: S.observed.name }), el('th', { text: S.observed.value }),
          el('th', { text: S.observed.observedAt }), el('th', { class: 'source', text: S.observed.source })
        ])
      ].concat(rows))]);
    }
    var children = [observed];
    // The notes a group gives the observations it names, once each, numbered
    // as the rows mark them.
    if (groups.length > 0) {
      children.push(el('div', { class: 'muted', text: S.observed.groups }));
      children.push(el('ol', { class: 'sub groups' }, groups.map(function (g) {
        return el('li', null, [
          el('div', { text: g.keys.join(', ') }),
          el('ul', { class: 'sub' }, g.notes.map(function (n) { return el('li', null, [prose(n, 'span')]); }))
        ]);
      })));
    }
    if (s.previous_record === 'unreadable' && s.observed.length > 0) {
      children.push(el('p', { class: 'muted', text: S.observed.previousUnreadable }));
    }
    return section(S.observed.heading, true, children);
  }

  var SVGNS = 'http://www.w3.org/2000/svg';
  // An SVG element, built as a node like every other.
  function svg(tag, attrs, children) {
    var node = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else node.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }
  // A step of hours for an axis that draws at most five lines. A test lifts this function.
  function hourStep(maxHours) {
    var steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
    for (var i = 0; i < steps.length; i++) {
      if (maxHours / steps[i] <= 5) return steps[i];
    }
    return 1000 * Math.ceil(maxHours / 5000);
  }
  // The days a month starts on, and the first day, as labels for an x axis.
  function monthTicks(days) {
    var out = [];
    days.forEach(function (d, i) {
      if (i === 0 || d.date.slice(8) === '01') {
        out.push({ i: i, label: Number(d.date.slice(5, 7)) + '/' + Number(d.date.slice(8)) });
      }
    });
    return out;
  }
  var CHART = { w: 760, left: 44, right: 10 };
  function plotWidth() { return CHART.w - CHART.left - CHART.right; }
  function dayX(i, n) { return CHART.left + (i + 0.5) * plotWidth() / n; }
  function hours(ms) { return (ms || 0) / 3600000; }
  function yAxis(top, base, max, step, label) {
    var nodes = [];
    for (var v = 0; v <= max + 1e-9; v += step) {
      var y = base - (v / max) * (base - top);
      nodes.push(svg('line', { class: v === 0 ? 'axis' : 'grid', x1: CHART.left, x2: CHART.w - CHART.right, y1: y, y2: y }));
      nodes.push(svg('text', { x: CHART.left - 6, y: y + 4, 'text-anchor': 'end', text: label(v) }));
    }
    return nodes;
  }
  // The month labels under a chart, leaving out one too close to the one before.
  function xAxis(days, base) {
    var last = -Infinity;
    var out = [];
    monthTicks(days).forEach(function (t) {
      var x = dayX(t.i, days.length);
      if (x - last < 40) return;
      last = x;
      out.push(svg('text', { x: x, y: base + 16, 'text-anchor': 'middle', text: t.label }));
    });
    return out;
  }
  // About how wide a label is drawn: a wide character (CJK) counts as two narrow ones.
  function labelWidth(text) {
    var w = 0;
    for (var i = 0; i < text.length; i++) w += text.charCodeAt(i) > 11903 ? 11 : 6.2;
    return w;
  }
  // Where labels beside marks go: each kept inside the chart, centred on its mark
  // or just after it, and in the first of the rows where it does not run into
  // another. Where no row has room for a label, its short form (the
  // milestone's number in the list under the charts) goes in the first row
  // with room for that; where none has room even for that, it is not drawn
  // (row -1), never drawn over another: the title of its mark (on the running
  // total, of its day) names it, and the list keeps it. A test lifts this
  // function.
  function placeLabels(items, rows, centred) {
    var min = CHART.left;
    var max = CHART.w - CHART.right;
    var taken = [];
    for (var r = 0; r < rows; r++) taken.push([]);
    var put = function (x, text) {
      var w = labelWidth(text);
      var x0 = centred ? x - w / 2 : x + 4;
      if (x0 + w > max) x0 = centred ? max - w : x - 4 - w;
      if (x0 < min) x0 = min;
      for (var k = 0; k < rows; k++) {
        var free = taken[k].every(function (s) { return x0 + w + 6 <= s[0] || x0 >= s[1] + 6; });
        if (free) {
          taken[k].push([x0, x0 + w]);
          return { x: x0, row: k, text: text };
        }
      }
      return null;
    };
    return items.map(function (it) {
      return put(it.x, it.text) || (it.short === undefined ? null : put(it.x, it.short)) || { x: it.x, row: -1, text: it.text };
    });
  }
  function dayIndex(days, date) {
    for (var i = 0; i < days.length; i++) if (days[i].date === date) return i;
    return -1;
  }

  // Milestones on a line from the first day to the last.
  function timelineChart(days, milestones) {
    var h = 100;
    var mid = 50;
    var nodes = [svg('line', { class: 'axis', x1: CHART.left, x2: CHART.w - CHART.right, y1: mid, y2: mid })];
    monthTicks(days).forEach(function (t) {
      var x = dayX(t.i, days.length);
      nodes.push(svg('line', { class: 'grid', x1: x, x2: x, y1: mid - 4, y2: mid + 4 }));
    });
    nodes.push(svg('circle', { class: 'start', cx: dayX(0, days.length), cy: mid, r: 5 }, [
      svg('title', { text: days[0].date })
    ]));
    var marks = [];
    // Each milestone by its number in the list under the charts, too.
    milestones.forEach(function (m, n) {
      var i = dayIndex(days, m.date);
      if (i === -1) return;
      var x = dayX(i, days.length);
      marks.push({ x: x, text: m.label, short: String(n + 1) });
      nodes.push(svg('circle', { class: 'dot', cx: x, cy: mid, r: 5 }, [
        svg('title', { text: (n + 1) + '. ' + m.date + '  ' + m.label + '  ' + m.ref })
      ]));
    });
    // Rows above and below the line, nearest first.
    var rowY = [mid - 12, mid + 22, mid - 26, mid + 36];
    placeLabels(marks, rowY.length, true).forEach(function (p) {
      if (p.row !== -1) nodes.push(svg('text', { class: 'ms-label', x: p.x, y: rowY[p.row], text: p.text }));
    });
    return el('figure', null, [
      el('figcaption', { text: S.effort.milestones }),
      el('div', { class: 'scroll' }, [svg('svg', { class: 'chart', viewBox: '0 0 ' + CHART.w + ' ' + h, role: 'img', 'aria-label': S.effort.milestones }, nodes)])
    ]);
  }

  // Each day's active time: Claude's, then the part of Codex's not at the same time.
  function dailyChart(days) {
    var h = 200;
    var top = 10;
    var base = h - 26;
    var maxH = 0;
    days.forEach(function (d) { maxH = Math.max(maxH, hours(d.union)); });
    var step = hourStep(Math.max(maxH, 1));
    var max = Math.ceil(Math.max(maxH, 1) / step) * step;
    var scale = (base - top) / max;
    var band = plotWidth() / days.length;
    var width = Math.max(1, band - (band > 4 ? 2 : 0));
    var nodes = yAxis(top, base, max, step, function (v) { return v + 'h'; });
    days.forEach(function (d, i) {
      var x = CHART.left + i * band + (band - width) / 2;
      var ch = hours(d.claude) * scale;
      var oh = hours(d.not_claude) * scale;
      // The gap between the two comes out of the upper one, so the top is the total.
      var gap = ch > 0 && oh > 2 && band > 4 ? 2 : 0;
      if (ch > 0) nodes.push(svg('rect', { class: 'claude', x: x, y: base - ch, width: width, height: ch }));
      if (oh > 0) nodes.push(svg('rect', { class: 'other', x: x, y: base - ch - oh, width: width, height: oh - gap }));
      nodes.push(svg('rect', { class: 'hit', x: CHART.left + i * band, y: top, width: band, height: base - top }, [
        svg('title', { text: fill(S.effort.dayDetail, {
          date: d.date, active: hm(d.union), claude: hm(d.claude), other: hm(d.not_claude), commits: num(d.commits)
        }) })
      ]));
    });
    nodes = nodes.concat(xAxis(days, base));
    var legend = el('div', { class: 'legend' }, [
      el('span', null, [el('span', { class: 'swatch s1' }), S.effort.claude]),
      el('span', null, [el('span', { class: 'swatch s2' }), S.effort.notClaude])
    ]);
    return el('figure', null, [
      el('figcaption', { text: S.effort.dailyTitle }),
      legend,
      el('div', { class: 'scroll' }, [svg('svg', { class: 'chart', viewBox: '0 0 ' + CHART.w + ' ' + h, role: 'img', 'aria-label': S.effort.dailyTitle }, nodes)])
    ]);
  }

  // The running total of active time, with the milestones as dashed lines.
  // Their labels go in a band over the plot, which the line never enters, and
  // each day's title names the milestones on it, for a label not drawn.
  function cumulativeChart(days, milestones) {
    var marks = [];
    var onDay = Object.create(null);
    milestones.forEach(function (m, n) {
      var i = dayIndex(days, m.date);
      if (i === -1) return;
      marks.push({ x: dayX(i, days.length), text: m.label, short: String(n + 1) });
      onDay[i] = (onDay[i] || '') + '  /  ' + (n + 1) + '. ' + m.label + '  ' + m.ref;
    });
    var labelRows = 4;
    var labelBand = marks.length === 0 ? 0 : labelRows * 13 + 6;
    var h = 200 + labelBand;
    var top = 10 + labelBand;
    var base = h - 26;
    var last = 0;
    days.forEach(function (d) { if (d.cumulative !== null) last = Math.max(last, hours(d.cumulative)); });
    var step = hourStep(Math.max(last, 1));
    var max = Math.ceil(Math.max(last, 1) / step) * step;
    var y = function (ms) { return base - hours(ms) / max * (base - top); };
    var nodes = yAxis(top, base, max, step, function (v) { return v + 'h'; });
    marks.forEach(function (mk) {
      nodes.push(svg('line', { class: 'ms', x1: mk.x, x2: mk.x, y1: top, y2: base }));
    });
    placeLabels(marks, labelRows, false).forEach(function (p) {
      if (p.row !== -1) nodes.push(svg('text', { class: 'ms-label', x: p.x, y: 20 + p.row * 13, text: p.text }));
    });
    var path = '';
    for (var i = 0; i < days.length; i++) {
      if (days[i].cumulative === null) break;
      path += (i === 0 ? 'M' : 'L') + dayX(i, days.length).toFixed(1) + ' ' + y(days[i].cumulative).toFixed(1) + ' ';
    }
    if (path !== '') nodes.push(svg('path', { class: 'line', d: path }));
    var band = plotWidth() / days.length;
    days.forEach(function (d, i) {
      nodes.push(svg('rect', { class: 'hit', x: CHART.left + i * band, y: top, width: band, height: base - top }, [
        svg('title', { text: fill(S.effort.cumulativeDetail, { date: d.date, total: hm(d.cumulative) }) + (onDay[i] || '') })
      ]));
    });
    nodes = nodes.concat(xAxis(days, base));
    return el('figure', null, [
      el('figcaption', { text: S.effort.cumulativeTitle }),
      el('div', { class: 'scroll' }, [svg('svg', { class: 'chart', viewBox: '0 0 ' + CHART.w + ' ' + h, role: 'img', 'aria-label': S.effort.cumulativeTitle }, nodes)])
    ]);
  }

  function weeksTable(weeks, noCodex) {
    var head = el('tr', null, [
      el('th', { text: S.effort.week }), el('th', { class: 'n', text: S.effort.active }),
      el('th', { class: 'n', text: S.effort.claude }), el('th', { class: 'n', text: S.effort.codex }),
      el('th', { class: 'n', text: S.effort.activeDays }), el('th', { class: 'n', text: S.effort.commitColumn })
    ]);
    var rows = weeks.map(function (w) {
      return el('tr', null, [
        el('td', { text: fill(S.effort.weekOf, { date: w.week }) }), el('td', { class: 'n', text: hm(w.union) }),
        el('td', { class: 'n', text: hm(w.claude) }), el('td', { class: 'n', text: noCodex ? '-' : hm(w.codex) }),
        el('td', { class: 'n', text: num(w.active_days) }), el('td', { class: 'n', text: num(w.commits) })
      ]);
    });
    return el('figure', null, [
      el('figcaption', { text: S.effort.weeksTitle }),
      el('div', { class: 'scroll' }, [el('table', { class: 'grid' }, [head].concat(rows))])
    ]);
  }

  // live: the board measured now, which reads no declaration.
  function effort(b, live) {
    var e = b.effort;
    var tile = function (k, v, sub) {
      return el('div', { class: 'tile' }, [
        el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v }),
        sub ? el('div', { class: 's', text: sub }) : null
      ]);
    };
    var union = e.active_ms.union;
    // Over the daily rows, today's included (one more than the days elapsed),
    // so that the first day is a day; the sub-text names the divisor.
    var perDay = union === null || !e.period_days ? null : union / e.period_days;
    var perWorked = union === null || !e.active_days ? null : union / e.active_days;
    var perDaySub = [
      perDay === null ? null : fill(S.effort.perDayOver, { days: num(e.period_days) }),
      perWorked === null ? null : fill(S.effort.perDayWorked, { time: hm(perWorked) })
    ].filter(function (part) { return part !== null; }).join(DOT);
    var tokens = e.sessions_without_tokens ? fill(S.effort.withoutTokens, { n: e.sessions_without_tokens }) : null;
    // Each tool's time is the union of its sessions' intervals, as Active is.
    var unionOf = function (ms) { return ms === null ? null : S.effort.toolUnion; };
    var tiles = el('div', { class: 'tiles' }, [
      tile(S.effort.elapsed, e.elapsed_days === null ? S.effort.notMeasured : fill(S.effort.days, { days: e.elapsed_days }),
        e.time_zone === null ? fill(S.effort.from, { date: e.start }) : fill(S.effort.fromZone, { date: e.start, zone: e.time_zone })),
      tile(S.effort.active, hm(union), e.active_days === null ? null : fill(S.effort.daysWorked, { n: e.active_days })),
      tile(S.effort.claude, hm(e.active_ms.claude), unionOf(e.active_ms.claude)),
      tile(S.effort.codex, e.active_ms.codex === null && union !== null ? S.effort.noCodex : hm(e.active_ms.codex), unionOf(e.active_ms.codex)),
      tile(S.effort.perDay, hm(perDay), perDaySub),
      tile(S.effort.outputTokens, num(e.output_tokens), tokens)
    ]);
    // A repo by its name, as the repos table draws it: a workspace that is
    // one repo is at the path '.'. The board measured on the spot holds its
    // repos as a list, a record as { list } or null.
    var names = Object.create(null);
    var repos = !b.repos ? [] : Array.isArray(b.repos) ? b.repos : b.repos.list;
    repos.forEach(function (r) {
      if (r.name !== null) names[r.path] = r.name;
    });
    var commits = e.commits === null ? S.effort.notMeasured : e.commits.map(function (c) {
      var name = Object.prototype.hasOwnProperty.call(names, c.repo) ? names[c.repo] : c.repo;
      return name + ' ' + num(c.count);
    }).join('  /  ');
    var children = [tiles, el('p', { class: 'muted', text: fill(S.effort.commits, { list: commits }) })];
    var days = e.daily || [];
    if (days.length === 0) {
      children.push(el('p', { class: 'muted', text: S.effort.noDays }));
    } else {
      children.push(timelineChart(days, e.milestones));
      children.push(dailyChart(days));
      children.push(cumulativeChart(days, e.milestones));
    }
    children.push(live
      ? el('p', { class: 'muted', text: S.effort.milestonesNotRead })
      : e.milestones.length === 0
      ? el('p', { class: 'muted', text: S.effort.noMilestones })
      : el('ol', { class: 'milestones' }, e.milestones.map(function (m) {
          return el('li', null, [m.date + '  ', el('b', { text: m.label }), el('span', { class: 'muted', text: '  ' + m.ref })]);
        })));
    // With no Codex session at all, its column is not a measurement that failed.
    var noCodex = e.active_ms.codex === null && union !== null;
    if (e.weeks && e.weeks.length > 0) children.push(weeksTable(e.weeks, noCodex));
    return section(S.sections.effort, false, children, live ? null : methodChip(b, 'effort'));
  }

  function matrix(b) {
    var x = b.matrix;
    var children = [];
    if (x.anomalies.length > 0) {
      children.push(el('div', { class: 'anomalies' }, [el('b', { text: S.matrix.anomalies })].concat(
        x.anomalies.map(function (a) {
          return el('div', { text: fill(S.matrix.anomaly, { lane: a.lane, stage: a.stage, state: stateName(a.state), before: a.before }) });
        })
      )));
    }
    // The meaning is the head's title too, as a screen reader reads it and a
    // pointer that hovers shows it, and the text beside the id is left out of
    // what a screen reader reads, so that it is read once.
    var head = el('tr', null, [el('th', { text: S.matrix.lane })].concat(x.stages.map(function (s) {
      return el('th', { class: 'stage', title: s.meaning }, [
        el('b', { text: s.id }), el('span', { class: 'meaning', 'aria-hidden': 'true', text: s.meaning })
      ]);
    })));
    var rows = x.lanes.map(function (lane) {
      return el('tr', null, [el('th', { text: lane.name })].concat(lane.cells.map(function (c) {
        var title = stateName(c.state) + (c.reason ? ': ' + c.reason : '');
        if (c.unconfirmed) title += '  (' + fill(S.matrix.unconfirmed, { text: c.unconfirmed }) + ')';
        if (c.moved_from) title += '  (' + fill(S.matrix.moved, { state: stateName(c.moved_from) }) + ')';
        // A state the page knows is drawn by its mark; one it does not, by
        // its name as it is written, which a class could not carry. A part
        // cell with what is left to confirm is marked so.
        var mark = Object.prototype.hasOwnProperty.call(S.states, c.state)
          ? el('span', { class: 'st ' + c.state + (c.unconfirmed ? ' unconfirmed' : '') })
          : el('span', { class: 'st other', text: String(c.state) });
        return el('td', { class: 'cell' + (c.moved_from ? ' moved' : ''), title: title, 'data-state': c.state }, [mark]);
      })));
    });
    // How many lanes are done at each stage, with those partly done beside
    // them: what the summary's tiles count of one stage, here of each.
    if (x.reached && x.reached.length === x.stages.length) {
      rows.push(el('tr', { class: 'reached' }, [el('th', { text: S.matrix.reached })].concat(x.reached.map(function (r) {
        return el('td', { class: 'reached', 'data-stage': r.stage, title: fill(S.matrix.reachedTitle, { stage: r.stage, done: r.done, part: r.part }) }, [
          String(r.done),
          r.part > 0 ? el('span', { class: 'muted' }, [' +' + r.part, el('span', { class: 'st part' })]) : null
        ]);
      }))));
    }
    children.push(el('div', { class: 'scroll' }, [el('table', { class: 'matrix' }, [head].concat(rows))]));
    // What each stage means, drawn where a narrow screen gives a stage its id
    // alone (and hidden where the heads say it).
    children.push(el('ul', { class: 'stage-meanings' }, x.stages.map(function (s) {
      return el('li', null, [el('b', { text: s.id }), ' ' + s.meaning]);
    })));
    var legend = el('div', { class: 'legend' });
    ['done', 'part', 'blocked', 'shelved', 'none', 'unverified'].forEach(function (s) {
      legend.appendChild(el('span', null, [el('span', { class: 'st ' + s }), stateName(s)]));
    });
    legend.appendChild(el('span', null, [el('span', { class: 'st part unconfirmed' }), S.matrix.unconfirmedKey]));
    // The cells that moved since the previous record: their mark in the
    // legend, and each with the state it had, which a cell's title alone says
    // only to a pointer that hovers.
    var moved = [];
    x.lanes.forEach(function (lane) {
      lane.cells.forEach(function (c, i) {
        if (c.moved_from) moved.push({ lane: lane.name, stage: x.stages[i] ? x.stages[i].id : '', before: c.moved_from, after: c.state });
      });
    });
    if (moved.length > 0) legend.appendChild(el('span', null, [el('span', { class: 'moved-key' }), S.matrix.movedKey]));
    children.push(legend);
    if (moved.length > 0) {
      children.push(el('ul', { class: 'moved' }, moved.map(function (m) {
        return el('li', { text: fill(S.matrix.movedCell, { lane: m.lane, stage: m.stage, before: stateName(m.before), after: stateName(m.after) }) });
      })));
    }
    return section(S.sections.matrix, true, children);
  }

  function lanes(b) {
    return section(S.sections.lanes, false, b.lanes.map(function (lane) {
      var head = el('h3', { text: lane.name });
      // Every lane has a mark: in operation, or else the furthest stage done
      // or begun (none: not started), titled with what the stage means.
      if (lane.flags.live) head.appendChild(el('span', { class: 'chip live', text: S.lane.live }));
      else {
        head.appendChild(lane.now === null
          ? el('span', { class: 'chip stage', text: stateName('none') })
          : el('span', { class: 'chip stage', title: lane.now.meaning, text: lane.now.stage + ' ' + stateName(lane.now.state) }));
      }
      if (lane.flags.blocked) head.appendChild(el('span', { class: 'chip blocked', text: S.lane.blocked }));
      if (lane.flags.shelved) head.appendChild(el('span', { class: 'chip shelved', text: S.lane.shelved }));
      if (lane.flags.unverified) head.appendChild(el('span', { class: 'chip unverified', text: S.lane.unverified }));
      // The marks are counted from the cells, which the judge reported.
      head.appendChild(reported());
      var body = [head];
      if (lane.about) body.push(el('div', { class: 'muted', text: lane.about }));
      body.push(el('div', null, [
        lane.now === null ? S.lane.notStarted : fill(S.lane.now, { stage: lane.now.stage, meaning: lane.now.meaning, state: stateName(lane.now.state) }),
        reported()
      ]));
      if (lane.attention.length > 0) {
        body.push(el('div', null, [el('b', { text: S.lane.attention }), reported()]));
        body.push(el('ul', null, lane.attention.map(function (a) {
          return el('li', null, [a.stage + ' ' + stateName(a.state) + (a.reason ? ': ' : ''), a.reason ? prose(a.reason, 'span') : null]);
        })));
      }
      if (lane.prose !== null) body.push(el('div', null, [prose(lane.prose), reported()]));
      if (lane.measures.length > 0) {
        body.push(el('div', { class: 'muted', text: S.lane.measures }));
        body.push(el('ul', null, lane.measures.map(function (m) {
          // The paths of a file_paths measure: how many, with the list folded.
          if (Array.isArray(m.value)) {
            return el('li', null, [el('details', null, [
              el('summary', { text: m.id + ': ' + num(m.value.length) + ' ' + m.unit }),
              el('ul', null, m.value.map(function (p) { return el('li', { text: p }); }))
            ])]);
          }
          // A string (a file's name, a capture) is no amount: it takes no unit.
          return el('li', { text: m.id + ': ' + num(m.value) + (typeof m.value === 'number' ? ' ' + m.unit : '') });
        })));
      }
      // The observations drawn in the lane, after its measures, each with its
      // value as the table of observations draws it.
      var observed = (lane.observed || []).map(function (name) {
        return b.summary.observed.filter(function (o) { return o.name === name; })[0];
      }).filter(function (o) { return o !== undefined; });
      if (observed.length > 0) {
        body.push(el('div', { class: 'muted', text: S.lane.observed }));
        body.push(el('ul', null, observed.map(function (o) {
          return el('li', { 'data-observed': o.name }, [o.name + ': '].concat(observedValue(o)));
        })));
      }
      return el('div', { class: 'lane', 'data-lane': lane.id }, body);
    }));
  }

  // Every measure of the record, with the lanes it is drawn in and how much a
  // number moved since the previous record.
  function measures(b) {
    if (b.measures.length === 0) {
      return section(S.sections.measures, false, [el('p', { class: 'muted', text: S.measures.none })]);
    }
    // How much a number moved, right beside it: where the table is wider than
    // the screen, the lanes, which are words, are the column cut off.
    var head = el('tr', null, [
      el('th', { text: S.measures.id }), el('th', { text: S.measures.value }),
      el('th', { class: 'n', text: S.measures.delta }), el('th', { text: S.measures.lanes })
    ]);
    var rows = b.measures.map(function (m) {
      return el('tr', { 'data-measure': m.id }, [
        el('td', null, [el('code', { text: m.id })]),
        el('td', { class: 'wrap', text: measureText(m) }),
        el('td', { class: 'n', text: m.delta === null || m.delta === undefined ? '' : signed(m.delta) }),
        el('td', { class: 'lanes', text: m.lanes.length === 0 ? '-' : m.lanes.join(', ') })
      ]);
    });
    return section(S.sections.measures, false, [el('div', { class: 'scroll' }, [el('table', { class: 'grid' }, [head].concat(rows))])]);
  }

  function composition(b) {
    if (b.composition.length === 0) {
      return section(S.sections.composition, false, [el('p', { class: 'muted', text: S.composition.none })]);
    }
    var rows = b.composition.map(function (r) {
      var share = r.value === null ? 0 : Math.max(0, Math.min(1, r.value));
      var bar = el('div', { class: 'bar' }, [el('span', { style: 'width: ' + (share * 100) + '%' })]);
      var part = function (p) { return p.id + ' ' + num(p.value) + (p.unit ? ' ' + p.unit : ''); };
      return el('tr', null, [
        el('td', { text: r.label }), el('td', { class: 'n', title: r.value === null ? num(null) : String(r.value), text: percent(r.value) }), el('td', null, [bar]),
        el('td', { class: 'muted', text: part(r.numerator) + ' / ' + part(r.denominator) })
      ]);
    });
    return section(S.sections.composition, false, [el('div', { class: 'scroll' }, [el('table', { class: 'grid' }, rows)])]);
  }

  // A milestone's state, or a condition's, in the page's language, or as it is
  // written when the page does not know it (one a later basou gives).
  function courseWord(words, state) {
    return Object.prototype.hasOwnProperty.call(words, state) ? words[state] : String(state);
  }
  // The milestones the operator decided, as the record holds them: a copy of
  // the day it was recorded. Each stream is headed by its line (closed, now,
  // next), or a note when it has neither a current nor a next one, then each
  // milestone in detail. None drawn when the record holds none.
  function course(b, id) {
    var c = b.course;
    if (!c || c.status === 'none') return null;
    if (c.status === 'not_held') {
      return section(S.sections.course, false, [el('p', { class: 'muted', text: fill(S.course.notHeld, { basou: c.basou }) })]);
    }
    var since = c.same_since;
    var children = [
      el('p', { class: 'muted', text: fill(S.course.copyOf, { at: when(b.heading.recorded_at) }) }),
      el('p', { class: 'muted', text: since.record === id && since.known ? S.course.changedHere
        : fill(since.known ? S.course.sameSince : S.course.sameSinceUnknown, { at: when(since.recorded_at) }) })
    ];
    // A milestone in a state this page does not know is in no group: say so,
    // so that a current milestone moved to such a state is not read as none.
    if (c.unknown_states.length > 0) {
      children.push(el('p', { class: 'muted', text: fill(S.course.unknownStates, { states: c.unknown_states.join(', ') }) }));
    }
    // A heading for each stream only when one is named.
    var named = c.streams.some(function (st) { return st.name !== null; });
    c.streams.forEach(function (st) {
      var box = [];
      if (named) box.push(el('h3', { text: st.name === null ? S.course.noStream : fill(S.course.stream, { name: st.name }) }));
      var ahead = st.line.some(function (m) { return m.state === 'current' || m.state === 'next'; });
      if (!ahead) {
        box.push(el('p', { class: 'muted', text: S.course.noAhead }));
      } else {
        var line = el('p', { class: 'course-line', 'aria-label': S.course.lineLabel });
        st.line.forEach(function (m, i) {
          if (i > 0) line.appendChild(el('span', { class: 'arrow', 'aria-hidden': 'true', text: '\u2192' }));
          line.appendChild(el('span', { class: 'step ' + m.state }, [
            m.name,
            m.state === 'current' ? el('span', { class: 'chip now', text: S.course.states.current }) : null
          ]));
        });
        box.push(line);
      }
      st.milestones.forEach(function (m) { box.push(milestone(m)); });
      children.push(el('div', { class: 'stream' }, box));
    });
    return section(S.sections.course, true, children);
  }
  function milestone(m) {
    var parts = [el('h4', null, [
      el('span', { class: 'chip state ' + m.state, text: courseWord(S.course.states, m.state) }),
      prose(m.name, 'span')
    ])];
    if (m.closed_on !== null) {
      // Reached or not is read from the state: a state this basou does not
      // know says only that the milestone ended.
      var on = m.state === 'closed' ? S.course.closedOn : m.state === 'dropped' ? S.course.droppedOn : S.course.endedOn;
      parts.push(el('p', { class: 'muted', text: fill(on, { date: m.closed_on }) }));
    }
    if (m.why !== null) parts.push(el('p', null, [S.course.why, prose(m.why, 'span')]));
    if (m.done_when !== null) {
      parts.push(el('ul', { class: 'conditions' }, m.done_when.map(function (c) {
        return el('li', { class: c.state }, [
          el('span', { class: 'mark', text: courseWord(S.course.conditions, c.state) }),
          prose(c.text, 'span'),
          c.moved_from ? el('span', { class: 'chip changed', text: fill(S.course.movedFrom, { before: courseWord(S.course.conditions, c.moved_from) }) }) : null,
          c.note !== null ? el('div', { class: 'sub' }, [prose(c.note, 'span')]) : null
        ]);
      })));
      parts.push(el('p', { class: 'muted', text: fill(S.course.progress, { met: m.met, n: m.done_when.length }) }));
    } else if (m.state === 'current') {
      parts.push(el('p', { class: 'muted', text: S.course.noConditions }));
    }
    if (m.result !== null) {
      parts.push(el('p', null, [m.state === 'dropped' ? S.course.droppedResult : S.course.result, prose(m.result, 'span')]));
    }
    parts.push(el('div', { class: 'sub' }, [prose(fill(S.course.source, { source: m.source }), 'span')]));
    return el('div', { class: 'milestone ' + m.state }, parts);
  }

  function turns(b) {
    if (b.turns.length === 0) {
      return section(S.sections.turns, true, [el('p', { class: 'muted', text: S.turns.none })]);
    }
    return section(S.sections.turns, true, [el('ol', { class: 'turns' }, b.turns.map(function (t) {
      return el('li', null, [prose(t.text), el('div', { class: 'muted', text: fill(S.turns.source, { source: t.source }) })]);
    }))]);
  }

  function footnotes(b) {
    var f = b.footnotes;
    var items = f.notes.map(function (n) { return el('li', null, [prose(n, 'span'), reported()]); });
    var last = f.axis.last_review;
    // The last review and the need were measured before the record was
    // written: when it reviews the axis itself, they are the ones before it.
    var own = f.axis.this_review || null;
    var review = !f.axis.last_review_known ? (own ? S.footnotes.previousReviewUnknown : S.footnotes.reviewUnknown)
      : last === null ? (own ? S.footnotes.noPreviousReview : S.footnotes.noReview)
      : last.from === 'record' ? fill(own ? S.footnotes.previousReviewFromRecord : S.footnotes.lastReviewFromRecord, { date: last.date, model: last.model, record: last.record || '' })
      : fill(own ? S.footnotes.previousReview : S.footnotes.lastReview, { date: last.date, model: last.model });
    var answer = f.axis.review_needed === true ? S.footnotes.reviewNeededYes
      : f.axis.review_needed === false ? S.footnotes.reviewNeededNo : S.footnotes.reviewNeededUnknown;
    items.push(el('li', { text: fill(S.footnotes.axis, { version: f.axis.version }) + '  /  ' + review + '  /  ' + fill(own ? S.footnotes.reviewNeededBefore : S.footnotes.reviewNeeded, { answer: answer }) }));
    if (own) {
      items.push(el('li', null, [
        el('span', { text: fill(S.footnotes.thisReview, { triggers: own.triggers.join(', ') }) }),
        prose(own.summary, 'span'),
        reported()
      ]));
    }
    items.push(el('li', { text: fill(S.footnotes.judgedBy, { model: f.model }) }));
    items.push(el('li', { text: S.footnotes.reportedNote }));
    if (f.not_found.length > 0) {
      items.push(el('li', null, [el('b', { text: S.footnotes.notMeasured }), el('ul', null, f.not_found.map(function (n) {
        return el('li', { text: n.at + ': ' + n.reason });
      }))]));
    }
    // The sections measured another way since the previous record.
    var methods = f.methods_changed || [];
    if (methods.length > 0) {
      var version = function (v) { return v === null ? '-' : String(v); };
      items.push(el('li', { 'data-methods': 'changed', text: fill(S.footnotes.methodsChanged, {
        list: methods.map(function (m) {
          return fill(S.footnotes.methodEntry, { section: m.section, before: version(m.before), after: version(m.after) });
        }).join(', ')
      }) }));
    }
    var build = f.measured_with.build === null ? '' : ' (' + f.measured_with.build + ')';
    items.push(el('li', { text: fill(S.footnotes.measuredWith, { basou: f.measured_with.basou, build: build }) }));
    return section(S.sections.footnotes, false, [el('ul', { class: 'foot' }, items)]);
  }

  function draw(d) {
    S = d.strings;
    lang = d.language;
    document.documentElement.lang = lang;
    document.title = S.pageTitle;
    records(d);
    var root = $('board');
    clear(root);
    var page = d.page;
    if (page.status !== 'ok') {
      var messages = {
        no_board: S.unavailable.noBoard, no_records: S.unavailable.noRecords,
        records_not_directory: S.unavailable.recordsNotDirectory,
        records_unreadable: S.unavailable.recordsUnreadable,
        not_found: S.unavailable.notFound, not_json: S.unavailable.notJson,
        unknown_version: S.unavailable.unknownVersion, not_a_record: S.unavailable.notARecord
      };
      // With no board or no record yet, draw what basou measures now instead.
      if (page.why === 'no_board' || page.why === 'no_records') {
        loadLive(page.why);
        return;
      }
      setStatus(fill(messages[page.why] || page.why, { record: page.id || '', version: page.version }), true);
      return;
    }
    setStatus('', false);
    var b = page.board;
    // The board's own title, so that boards open in other tabs can be told apart.
    document.title = b.heading.title;
    // Where each lane stops, right under the summary's tiles, and the lanes,
    // before the observations and the charts of the effort; then the
    // operator's turns, which are read most, before the tables of every value.
    // The course right under the summary: where the work is heading, as the
    // operator decided it.
    [heading(b), summary(b), course(b, page.id), matrix(b), lanes(b), observations(b), effort(b, false), turns(b), measures(b),
      composition(b), recordRepos(b), recordComponents(b), footnotes(b)]
      .forEach(function (node) { if (node) root.appendChild(node); });
  }

  // The board measured now: the sections basou measures with nothing declared
  // or judged. why is the reason there was no record to draw, or null when
  // asked for with ?live=1.
  function liveTile(k, v, sub) {
    return el('div', { class: 'tile' }, [
      el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v }),
      sub ? el('div', { class: 's', text: sub }) : null
    ]);
  }
  function liveHeading(l, why) {
    var h = l.heading;
    var measured = h.complete ? S.heading.complete : fill(S.heading.incomplete, { n: h.not_found });
    var again = el('button', { type: 'button', text: S.live.remeasure, onclick: function () { loadLive(why); } });
    return el('header', null, [
      el('h1', { text: h.title }),
      el('div', { class: 'stamp' }, [fill(S.live.measuredAt, { at: when(h.measured_at) }) + '  /  ' + measured + '  ', again])
    ]);
  }
  // Whether the measurement says why the value at a place was not measured.
  function missingIn(l) {
    return function (at) { return l.footnotes.not_found.some(function (n) { return n.at === at; }); };
  }
  // The repositories as a table. older: a record of version 1 or 2, which
  // measured no base, ahead or fetch time (drawn as '-') and held the
  // commits behind as behind_main.
  function reposTable(list, missing, older) {
    var labels = [S.live.repo, S.live.branch, S.live.head, S.live.lastCommit, S.live.commits, S.live.files, S.live.uncommitted, S.live.base, S.live.behind, S.live.ahead, S.live.fetchedAt];
    var numeric = [4, 5, 6, 8, 9];
    var head = el('tr', null, labels.map(function (label, i) { return el('th', { class: numeric.indexOf(i) !== -1 ? 'n' : '', text: label }); }));
    var rows = list.map(function (r) {
      var at = 'repos[' + r.path + ']';
      // A null the measurement says it could not measure, or one that means
      // so (a detached HEAD, no commit yet, no base, no fetch of it on
      // record), drawn as '-'.
      var value = function (field, v, show) {
        if (v !== null) return show(v);
        return missing(at) || missing(at + '.' + field) ? S.tiles.notMeasured : '-';
      };
      var unmeasured = function (field, v, show) { return older ? '-' : value(field, v, show); };
      // A count, with how much it moved since the previous record (on a
      // record's page) in brackets after it, when it moved.
      var count = function (field) {
        var d = r.delta ? r.delta[field] : null;
        return el('td', { class: 'n', 'data-field': field, text: num(r[field]) }, [
          typeof d === 'number' && d !== 0 ? el('span', { class: 'muted', text: ' (' + signed(d) + ')' }) : null
        ]);
      };
      return el('tr', null, [
        el('td', { text: r.name === null ? r.path : r.name }),
        el('td', { text: value('branch', r.branch, String) }),
        el('td', { text: value('head', r.head, function (h) { return h.slice(0, 7); }) }),
        el('td', { text: value('last_commit', r.last_commit, when) }),
        count('commits'),
        count('files'),
        count('uncommitted'),
        el('td', { text: unmeasured('base', r.base, String) }),
        el('td', { class: 'n', text: value(older ? 'behind_main' : 'behind', r.behind, num) }),
        el('td', { class: 'n', text: unmeasured('ahead', r.ahead, num) }),
        el('td', { text: unmeasured('fetched_at', r.fetched_at, when) })
      ]);
    });
    return el('div', { class: 'scroll' }, [el('table', { class: 'grid repos' }, [head].concat(rows))]);
  }
  function liveRepos(l) {
    return section(S.live.repos, false, [reposTable(l.repos, missingIn(l), false)]);
  }
  // The repositories as the record measured them, by its version.
  function recordRepos(b) {
    var r = b.repos;
    if (!r) return section(S.live.repos, false, [el('p', { class: 'muted', text: S.record.reposUnread })], methodChip(b, 'repos'));
    var children = [reposTable(r.list, missingIn(b), !r.base_measured)];
    if (!r.base_measured) children.push(el('p', { class: 'muted', text: fill(S.record.notMeasuredByVersion, { version: r.record_version }) }));
    var moved = r.list.some(function (x) {
      return x.delta && ['commits', 'files', 'uncommitted'].some(function (f) { return typeof x.delta[f] === 'number' && x.delta[f] !== 0; });
    });
    if (moved) children.push(el('p', { class: 'muted', text: S.record.reposDelta }));
    return section(S.live.repos, false, children, methodChip(b, 'repos'));
  }
  // The components the record found, by the lanes its registry counts them
  // in, then those in no lane (folded), those not registered, and those gone.
  function recordComponents(b) {
    var c = b.components;
    if (!c) return section(S.live.components, false, [el('p', { class: 'muted', text: S.record.componentsUnread })], methodChip(b, 'components'));
    if (!c.measured) {
      return section(S.live.components, false, [
        el('p', { class: 'muted', text: S.record.componentsNotMeasured }),
        el('ul', null, c.reasons.map(function (reason) { return el('li', { text: reason }); }))
      ], methodChip(b, 'components'));
    }
    var item = function (x) {
      var kinds = x.kinds === null ? S.record.notFound : x.kinds.join(', ');
      var parts = [el('code', { text: x.key }), el('span', { class: 'muted', text: '  ' + kinds })];
      if (x.kind_changed) {
        parts.push(el('span', { class: 'chip changed', text: fill(S.record.kindChanged, { before: x.kind_changed.before.join(', ') }) }));
      }
      if (x.note) parts.push(el('div', { class: 'sub', text: x.note }));
      return el('li', { 'data-component': x.key }, parts);
    };
    var group = function (title, list, empty) {
      return [el('h3', { text: title }), list.length === 0 ? el('p', { class: 'muted', text: empty }) : el('ul', null, list.map(item))];
    };
    var children = [];
    c.lanes.forEach(function (lane) {
      children = children.concat(group(lane.name, lane.components, S.record.noComponentInLane));
    });
    // Those in no lane can be most of them: folded under how many they are.
    if (c.uncounted.length > 0) {
      children.push(el('details', null, [
        el('summary', { text: fill(S.record.uncountedFolded, { n: num(c.uncounted.length) }) }),
        el('ul', null, c.uncounted.map(item))
      ]));
    } else {
      children = children.concat(group(S.record.uncounted, c.uncounted, S.record.none));
    }
    children = children.concat(group(S.record.unacknowledged, c.unacknowledged, S.record.none));
    children.push(el('h3', { text: S.record.gone }));
    children.push(c.gone === null ? el('p', { class: 'muted', text: S.record.goneUnknown })
      : c.gone.length === 0 ? el('p', { class: 'muted', text: S.record.none })
      : el('ul', null, c.gone.map(function (key) { return el('li', null, [el('code', { text: key })]); })));
    return section(S.live.components, false, children, methodChip(b, 'components'));
  }
  function liveTrail(l) {
    var t = l.trail;
    var i = l.integrity;
    var f = l.freshness;
    var missing = missingIn(l);
    var newest = f.newest_session_at !== null ? when(f.newest_session_at)
      : missing('freshness.newest_session_at') ? S.tiles.notMeasured : S.live.noSession;
    var unimported = f.unimported === null ? S.live.unimportedNotMeasured : fill(S.live.unimported, {
      new: f.unimported.new, updated: f.unimported.updated, unverifiable: f.unimported.unverifiable
    });
    var counts = function (byKey) {
      if (byKey === null) return S.tiles.notMeasured;
      return Object.keys(byKey).map(function (k) { return k + ' ' + num(byKey[k]); }).join('  /  ');
    };
    var tiles = el('div', { class: 'tiles' }, [
      liveTile(S.live.decisions, num(t.decisions_live), t.decisions_all === null ? null : fill(S.live.decisionsAll, { n: num(t.decisions_all) })),
      liveTile(S.tiles.openTracks, t.tracks_open === null ? S.tiles.notMeasured : num(t.tracks_open.length), null),
      liveTile(S.tiles.sessions, num(i.sessions), i.not_verified === null ? null : fill(S.tiles.sessionsNotVerified, { n: num(i.not_verified) })),
      liveTile(S.live.reviewGaps, num(l.review_gaps.gaps), null),
      liveTile(S.live.newestSession, newest, unimported)
    ]);
    var tracks = t.tracks_open === null ? el('p', { class: 'muted', text: S.tiles.notMeasured })
      : t.tracks_open.length === 0 ? el('p', { class: 'muted', text: S.live.noTracks })
      : el('ul', null, t.tracks_open.map(function (tr) {
          return el('li', null, [el('span', { class: 'muted', text: tr.id + '  ' }), tr.title]);
        }));
    var breakdown = el('div', { class: 'muted' }, [
      el('div', { text: fill(S.live.byStatus, { list: counts(i.by_status) }) }),
      el('div', { text: fill(S.live.byVerdict, { list: counts(l.review_gaps.by_verdict) }) })
    ]);
    return section(S.live.trail, false, [tiles, breakdown, el('h3', { text: S.live.tracks }), tracks]);
  }
  function liveComponents(l) {
    var c = l.components;
    var body = c === null ? el('p', { class: 'muted', text: S.tiles.notMeasured })
      : c.length === 0 ? el('p', { class: 'muted', text: S.live.noComponents })
      : el('ul', null, c.map(function (x) {
          return el('li', null, [el('code', { text: x.key }), el('span', { class: 'muted', text: '  ' + x.kinds.join(', ') })]);
        }));
    return section(S.live.components, false, [body]);
  }
  // noRecord: whether to say how a record comes to be drawn, which is said
  // only where the workspace has no record.
  function liveFootnotes(l, why, noRecord) {
    var f = l.footnotes;
    var items = [el('li', { text: S.live.note })];
    if (noRecord) items.push(el('li', { text: S.live.judged }));
    if (why === 'no_board') items.push(el('li', { text: S.unavailable.noBoard }));
    if (f.not_found.length > 0) {
      items.push(el('li', null, [el('b', { text: S.footnotes.notMeasured }), el('ul', null, f.not_found.map(function (n) {
        return el('li', { text: n.at + ': ' + n.reason });
      }))]));
    }
    var build = f.measured_with.build === null ? '' : ' (' + f.measured_with.build + ')';
    items.push(el('li', { text: fill(S.footnotes.measuredWith, { basou: f.measured_with.basou, build: build }) }));
    return section(S.sections.footnotes, false, [el('ul', { class: 'foot' }, items)]);
  }
  var liveDrawn = 0;
  function drawLive(d, why) {
    S = d.strings;
    lang = d.language;
    document.documentElement.lang = lang;
    // As the heading names it, so that boards open in other tabs can be told apart.
    document.title = d.live.heading.title;
    var drawn = ++liveDrawn;
    var nav = $('records');
    clear(nav);
    askToRecord(null);
    var root = $('board');
    clear(root);
    setStatus('', false);
    var l = d.live;
    var foot = liveFootnotes(l, why, why !== null);
    [liveHeading(l, why), effort(l, true), liveRepos(l), liveTrail(l), liveComponents(l), foot]
      .forEach(function (node) { root.appendChild(node); });
    // Asked for with ?live=1: lead back to the records when there are any,
    // saying how to record the board again, and say how one comes to be
    // drawn when there are none.
    if (why === null) {
      getJson(apiPath('board')).then(function (b) {
        var list = b && b.page && b.page.records ? b.page.records : [];
        if (drawn !== liveDrawn) return;
        if (list.length > 0) {
          nav.appendChild(el('a', { href: boardHref(''), text: S.live.toRecords }));
          askToRecord(recordLead(b.page, S.ask.leadLatest));
        } else {
          root.removeChild(foot);
          root.appendChild(liveFootnotes(l, why, true));
        }
      }).catch(function () {});
    }
  }

  function getJson(url) {
    return fetch(url).then(function (res) {
      return res.json().then(function (body) {
        if (!res.ok) throw new Error(body && body.error ? body.error : String(res.status));
        return body;
      });
    });
  }
  function failed(err) { setStatus(S ? fill(S.loadFailed, { message: err.message }) : String(err.message), true); }
  // Measuring takes seconds, so the page says so until it is done.
  function loadLive(why) {
    setStatus(S ? S.live.measuring : '...', false);
    getJson(apiPath('board/live')).then(function (d) { drawLive(d, why); }).catch(failed);
  }

  var params = new URLSearchParams(location.search);
  WS = params.get('ws');
  var record = params.get('record');
  if (params.get('live') !== null) {
    loadLive(null);
  } else {
    setStatus('...', false);
    getJson(apiPath('board' + (record ? '/' + encodeURIComponent(record) : ''))).then(draw).catch(failed);
  }
})();
</script>
</body>
</html>
`;
