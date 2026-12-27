/* =========================================================================
   NOVA SEARCH — search.js
   Nova's own instant search engine with an Everything-class query language:
   plain words (AND), "quoted phrases", wildcards * ?, NOT / -term, OR,
   ext: size: dm:/date: path: file: folder: regex: case: wholeword:
   matchpath: — plus regex / match-case / whole-word / match-path toggles.

   Pure logic, no DOM: loads in the browser (attaches to window.Nova) and in
   Node (module.exports) so tests/*.test.mjs exercise the exact shipped code.
   No result or index caps anywhere: every match is returned; the UI windows
   rendering with virtualWindow() instead of truncating results.
   ========================================================================= */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.Nova = root.Nova || {};
    root.Nova.search = api;
  }
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  /* ---------------------------- normalisation ----------------------------- */
  const foldCache = new Map();
  function foldChar(ch) {
    let f = foldCache.get(ch);
    if (f === undefined) {
      f = ch.normalize ? ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '')[0] || ch : ch;
      if (f === 'ø' || f === 'Ø') f = 'o';
      if (f === 'æ' || f === 'Æ') f = 'a';
      if (f === 'œ' || f === 'Œ') f = 'o';
      if (f === 'ß') f = 's';
      if (f === 'ł' || f === 'Ł') f = 'l';
      foldCache.set(ch, f);
    }
    return f;
  }
  function normalize(str) {
    const s = String(str == null ? '' : str);
    if (/^[\x00-\x7F]*$/.test(s)) return s.toLowerCase(); // fast path, most paths
    let out = '';
    for (let i = 0; i < s.length; i++) out += foldChar(s[i]);
    return out.toLowerCase();
  }
  const escHtml = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /* ---------------------------- size parsing ------------------------------ */
  const UNITS = { b: 1, kb: 1024, k: 1024, mb: 1048576, m: 1048576, gb: 1073741824, g: 1073741824, tb: 1099511627776, t: 1099511627776 };
  /** "100mb" -> {bytes, step} where step is one unit (for bare-size buckets). */
  function parseSizeValue(raw) {
    const m = /^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m|gb|g|tb|t)?$/i.exec(String(raw || '').trim());
    if (!m) return null;
    const unit = (m[2] || 'b').toLowerCase();
    return { bytes: Math.round(parseFloat(m[1]) * UNITS[unit]), step: UNITS[unit] };
  }
  /** size:>100mb | size:<=1gb | size:1mb..10mb | size:100mb (that bucket). */
  function parseSize(raw) {
    const s = String(raw || '').trim().toLowerCase();
    const range = s.split('..');
    if (range.length === 2) {
      const a = parseSizeValue(range[0]); const b = parseSizeValue(range[1]);
      if (!a || !b) return null;
      return [{ op: '>=', value: Math.min(a.bytes, b.bytes) }, { op: '<=', value: Math.max(a.bytes, b.bytes) }];
    }
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(s);
    const v = parseSizeValue(m[2]);
    if (!v) return null;
    if (!m[1] || m[1] === '=') return [{ op: '>=', value: v.bytes }, { op: '<', value: v.bytes + v.step }];
    return [{ op: m[1], value: v.bytes }];
  }

  /* ---------------------------- date parsing ------------------------------ */
  function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  function parseDateToken(raw, now) {
    const s = String(raw || '').trim().toLowerCase();
    const today = startOfDay(now);
    const DAY = 86400000;
    switch (s) {
      case 'today': return { after: today.getTime(), before: today.getTime() + DAY - 1 };
      case 'yesterday': return { after: today.getTime() - DAY, before: today.getTime() - 1 };
      case 'thisweek': { const d = new Date(today); d.setDate(d.getDate() - d.getDay()); return { after: d.getTime(), before: d.getTime() + 7 * DAY - 1 }; }
      case 'lastweek': { const d = new Date(today); d.setDate(d.getDate() - d.getDay() - 7); return { after: d.getTime(), before: d.getTime() + 7 * DAY - 1 }; }
      case 'thismonth': { const d = new Date(today.getFullYear(), today.getMonth(), 1); const e = new Date(today.getFullYear(), today.getMonth() + 1, 1); return { after: d.getTime(), before: e.getTime() - 1 }; }
      case 'thisyear': { const d = new Date(today.getFullYear(), 0, 1); const e = new Date(today.getFullYear() + 1, 0, 1); return { after: d.getTime(), before: e.getTime() - 1 }; }
      default: break;
    }
    let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (m) {
      const d = new Date(+m[1], +m[2] - 1, +m[3]);
      if (d.getFullYear() !== +m[1] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3]) return null;
      return { after: d.getTime(), before: d.getTime() + DAY - 1 };
    }
    m = /^(\d{4})-(\d{2})$/.exec(s);
    if (m) {
      const d = new Date(+m[1], +m[2] - 1, 1); const e = new Date(+m[1], +m[2], 1);
      if (d.getMonth() !== +m[2] - 1) return null;
      return { after: d.getTime(), before: e.getTime() - 1 };
    }
    m = /^(\d{4})$/.exec(s);
    if (m) { const d = new Date(+m[1], 0, 1); const e = new Date(+m[1] + 1, 0, 1); return { after: d.getTime(), before: e.getTime() - 1 }; }
    return null;
  }
  /** dm:today | date:2026-01-01..2026-12-31 | dm:>2026-01-01 | dm:<2026-06-01 */
  function parseDateRange(raw, now = Date.now()) {
    const s = String(raw || '').trim();
    const range = s.split('..');
    if (range.length === 2) {
      const a = parseDateToken(range[0], now); const b = parseDateToken(range[1], now);
      if (!a || !b) return null;
      return { after: Math.min(a.after, b.after), before: Math.max(a.before, b.before) };
    }
    const m = /^(>=|<=|>|<)(.+)$/.exec(s);
    if (m) {
      const t = parseDateToken(m[2], now);
      if (!t) return null;
      if (m[1] === '>') return { after: t.before + 1, before: Infinity };
      if (m[1] === '>=') return { after: t.after, before: Infinity };
      if (m[1] === '<') return { after: -Infinity, before: t.after - 1 };
      return { after: -Infinity, before: t.before };
    }
    return parseDateToken(s, now);
  }

  /* ---------------------------- query parsing ----------------------------- */
  const OPERATORS = ['ext', 'size', 'dm', 'date', 'path', 'file', 'folder', 'regex', 'case', 'wholeword', 'matchpath', 'ww', 'mp'];
  const SYNTAX_HELP = [
    ['report', 'words must all match (name or path)'],
    ['"annual report"', 'exact phrase'],
    ['ext:pdf,mp4', 'only these extensions'],
    ['size:>100mb', 'size — also size:1mb..10mb'],
    ['dm:today', 'modified — today, yesterday, thisweek, 2026-01-01..2026-12-31'],
    ['path:projects', 'match inside the folder path'],
    ['file:budget', 'files only, name match'],
    ['folder:photos', 'folders only'],
    ['*.mp4', 'wildcards * and ?'],
    ['-draft  ·  NOT draft', 'exclude a term'],
    ['cat OR dog', 'either side matches'],
    ['regex:^IMG_\\d+', 'regular expression'],
    ['case:Report', 'match case for this search'],
    ['wholeword:cat', 'whole words only'],
    ['matchpath:docs', 'also match the full path'],
  ];

  function lex(query) {
    const tokens = [];
    const s = String(query || '');
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /\s/.test(s[i])) i++;
      if (i >= s.length) break;
      if (s[i] === '"') {
        const end = s.indexOf('"', i + 1);
        if (end === -1) { tokens.push({ raw: s.slice(i + 1), quoted: true }); break; }
        tokens.push({ raw: s.slice(i + 1, end), quoted: true });
        i = end + 1;
        continue;
      }
      let j = i;
      while (j < s.length && !/\s/.test(s[j])) {
        if (s[j] === '"' && s[j - 1] === ':') {
          const end = s.indexOf('"', j + 1);
          j = end === -1 ? s.length : end + 1;
          break;
        }
        j++;
      }
      tokens.push({ raw: s.slice(i, j), quoted: false });
      i = j;
    }
    return tokens;
  }

  /**
   * Parse a query into OR-groups of AND-terms.
   * opts: {regex, caseSensitive, wholeWord, matchPath} toggle defaults.
   * Never throws: bad operators land in `errors` as honest hints and are
   * ignored (the rest of the query still runs).
   */
  function parseQuery(query, opts = {}) {
    const toggles = {
      regex: !!opts.regex,
      caseSensitive: !!opts.caseSensitive,
      wholeWord: !!opts.wholeWord,
      matchPath: opts.matchPath !== false, // Nova default: name or path
    };
    const errors = [];
    const groups = [[]];
    let negateNext = false;
    const push = (term) => { term.negated = negateNext; negateNext = false; groups[groups.length - 1].push(term); };

    for (const tok of lex(query)) {
      const raw = tok.raw;
      if (!raw) continue;
      if (!tok.quoted && raw === 'OR') { groups.push([]); negateNext = false; continue; }
      if (!tok.quoted && (raw === 'NOT' || raw === '!')) { negateNext = true; continue; }
      if (tok.quoted) { push({ type: 'phrase', value: raw, raw }); continue; }

      let body = raw;
      let neg = false;
      if (body.length > 1 && body[0] === '-' && !/^\d/.test(body[1])) { neg = true; body = body.slice(1); }
      const savedNeg = negateNext;
      negateNext = negateNext || neg;

      const opMatch = /^([a-z]+):(.*)$/i.exec(body);
      const op = opMatch ? opMatch[1].toLowerCase() : null;
      if (op && OPERATORS.includes(op)) {
        let value = opMatch[2];
        if (value.startsWith('"') && value.endsWith('"') && value.length > 1) value = value.slice(1, -1);
        if (op === 'ext') {
          const exts = value.split(/[,;]/).map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
          if (!exts.length) { errors.push('ext: needs an extension, like ext:pdf,mp4'); negateNext = savedNeg; continue; }
          push({ type: 'ext', value: exts, raw });
        } else if (op === 'size') {
          const sizes = parseSize(value);
          if (!sizes) { errors.push(`size:${value} is not a size — try size:>100mb or size:1mb..10mb`); negateNext = savedNeg; continue; }
          push({ type: 'size', value: sizes, raw });
        } else if (op === 'dm' || op === 'date') {
          const range = parseDateRange(value, opts.now);
          if (!range) { errors.push(`${op}:${value} is not a date — try ${op}:today or ${op}:2026-01-01..2026-12-31`); negateNext = savedNeg; continue; }
          push({ type: 'date', value: range, raw });
        } else if (op === 'path') {
          if (!value) { errors.push('path: needs a word, like path:projects'); negateNext = savedNeg; continue; }
          push({ type: 'path', value, raw });
        } else if (op === 'file') {
          push({ type: 'file', value, raw });
        } else if (op === 'folder') {
          push({ type: 'folder', value, raw });
        } else if (op === 'regex') {
          if (!value) { errors.push('regex: needs a pattern, like regex:^IMG_\\d+'); negateNext = savedNeg; continue; }
          push({ type: 'regex', value, raw });
        } else if (op === 'case' || op === 'wholeword' || op === 'ww' || op === 'matchpath' || op === 'mp') {
          const key = op === 'case' ? 'caseSensitive' : (op === 'wholeword' || op === 'ww') ? 'wholeWord' : 'matchPath';
          const low = value.toLowerCase();
          if (['on', 'true', 'yes', '1'].includes(low)) { toggles[key] = true; negateNext = savedNeg; continue; }
          if (['off', 'false', 'no', '0'].includes(low)) { toggles[key] = false; negateNext = savedNeg; continue; }
          if (!value) { toggles[key] = true; negateNext = savedNeg; continue; }
          toggles[key] = true;
          push({ type: 'word', value, raw, force: { [key]: true } });
        }
        continue;
      }
      if (op && /^[a-z]+$/i.test(op) && body.includes(':') && !/^[a-z]:[\\/]/i.test(body)) {
        errors.push(`Unknown operator “${op}:” — searching it as plain text. Known: ext: size: dm: path: file: folder: regex:`);
      }
      push({ type: toggles.regex ? 'regex' : 'word', value: body, raw });
    }
    if (negateNext) errors.push('NOT needs a term after it');
    const cleanGroups = groups.filter((g) => g.length);
    return { groups: cleanGroups.length ? cleanGroups : [[]], errors, toggles, empty: !cleanGroups.length };
  }

  /* Back-compat: plain token list (folded), used by palette highlighting. */
  function tokenize(query) {
    return lex(query).map((t) => normalize(t.raw)).filter(Boolean);
  }

  /* ---------------------------- entry fields ------------------------------ */
  const folded = new WeakMap();
  function fields(entry) {
    let f = folded.get(entry);
    // Entries mutate (rename, watcher update): re-fold when identity changes.
    if (f && f._name === entry.name && f._path === entry.path && f._dir === entry.dir) return f;
    const name = entry.name || '';
    const dir = entry.dir || '';
    const path = entry.path || (dir ? dir + '/' + name : name);
    f = {
      _name: entry.name, _path: entry.path, _dir: entry.dir,
      name, dir, path,
      nName: normalize(name), nDir: normalize(dir), nPath: normalize(path),
      ext: String(entry.ext != null ? entry.ext : (name.includes('.') ? name.split('.').pop() : '')).toLowerCase(),
      isDir: !!(entry.isDir || entry.kind === 'folder'),
    };
    folded.set(entry, f);
    return f;
  }

  /* ---------------------------- term matching ----------------------------- */
  function wordRegex(value, toggles, force) {
    const cs = (force && force.caseSensitive) || toggles.caseSensitive;
    const ww = (force && force.wholeWord) || toggles.wholeWord;
    const hasWild = /[*?]/.test(value);
    if (!hasWild && !ww) return null;
    let pattern = '';
    for (const ch of value) {
      if (ch === '*') pattern += '.*';
      else if (ch === '?') pattern += '.';
      else pattern += escRe(cs ? ch : normalize(ch));
    }
    if (ww) pattern = `(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`;
    try { return new RegExp(pattern, cs ? 'gu' : 'giu'); } catch { return null; }
  }

  /** Match one text term against one haystack; returns match spans or null. */
  function matchText(term, rawHay, foldedHay, toggles) {
    const cs = (term.force && term.force.caseSensitive) || toggles.caseSensitive;
    if (term.type === 'regex') {
      let re;
      try { re = new RegExp(term.value, cs ? 'g' : 'gi'); } catch { return null; }
      const spans = [];
      let m;
      let guard = 0;
      while ((m = re.exec(rawHay)) && guard++ < 64) {
        if (m[0].length) spans.push([m.index, m.index + m[0].length]);
        if (re.lastIndex === m.index) re.lastIndex++;
      }
      return spans.length ? spans : null;
    }
    const re = wordRegex(term.value, toggles, term.force);
    if (re) {
      const hay = cs ? rawHay : foldedHay;
      const spans = [];
      let m;
      let guard = 0;
      while ((m = re.exec(hay)) && guard++ < 64) {
        if (m[0].length) spans.push([m.index, m.index + m[0].length]);
        if (re.lastIndex === m.index) re.lastIndex++;
      }
      return spans.length ? spans : null;
    }
    const needle = cs ? term.value : normalize(term.value);
    const hay = cs ? rawHay : foldedHay;
    if (!needle) return [];
    const spans = [];
    let at = hay.indexOf(needle);
    while (at !== -1 && spans.length < 64) {
      spans.push([at, at + needle.length]);
      at = hay.indexOf(needle, at + Math.max(1, needle.length));
    }
    return spans.length ? spans : null;
  }

  function compare(op, a, b) {
    switch (op) {
      case '>': return a > b;
      case '<': return a < b;
      case '>=': return a >= b;
      case '<=': return a <= b;
      default: return a === b;
    }
  }

  /** One term vs one entry. Returns {ok, spans} (spans = name highlights). */
  function matchTerm(entry, getF, term, toggles) {
    let ok = false;
    let spans = [];
    // Cheap operators never pay for string folding over a huge index.
    if (term.type === 'ext') {
      const ext = String(entry.ext != null ? entry.ext : '').toLowerCase();
      ok = !(entry.isDir || entry.kind === 'folder') && term.value.includes(ext);
      return { ok: term.negated ? !ok : ok, spans: [] };
    }
    if (term.type === 'size') {
      ok = term.value.every((c) => compare(c.op, entry.size || 0, c.value));
      return { ok: term.negated ? !ok : ok, spans: [] };
    }
    if (term.type === 'date') {
      const t = entry.modified || 0;
      ok = t >= term.value.after && t <= term.value.before;
      return { ok: term.negated ? !ok : ok, spans: [] };
    }
    const F = getF();
    switch (term.type) {
      case 'word':
      case 'phrase': {
        const mp = (term.force && term.force.matchPath) || toggles.matchPath;
        const inName = matchText(term, F.name, F.nName, toggles);
        if (inName) { ok = true; spans = inName; }
        else if (mp && matchText(term, F.path, F.nPath, toggles)) ok = true;
        break;
      }
      case 'regex': {
        const inName = matchText(term, F.name, F.nName, toggles);
        if (inName) { ok = true; spans = inName; }
        else if (toggles.matchPath && matchText(term, F.path, F.nPath, toggles)) ok = true;
        break;
      }
      case 'path':
        ok = !!matchText({ type: 'word', value: term.value }, F.dir || F.path, F.nDir || F.nPath, toggles);
        break;
      case 'file':
        ok = !F.isDir && (!term.value || !!matchText({ type: 'word', value: term.value }, F.name, F.nName, toggles));
        if (ok && term.value) spans = matchText({ type: 'word', value: term.value }, F.name, F.nName, toggles) || [];
        break;
      case 'folder':
        ok = F.isDir && (!term.value || !!matchText({ type: 'word', value: term.value }, F.name, F.nName, toggles));
        if (ok && term.value) spans = matchText({ type: 'word', value: term.value }, F.name, F.nName, toggles) || [];
        break;
      case 'ext':
        ok = !F.isDir && term.value.includes(F.ext);
        break;
      case 'size':
        ok = term.value.every((c) => compare(c.op, entry.size || 0, c.value));
        break;
      case 'date': {
        const t = entry.modified || 0;
        ok = t >= term.value.after && t <= term.value.before;
        break;
      }
      default:
        ok = false;
    }
    return { ok: term.negated ? !ok : ok, spans: term.negated ? [] : spans };
  }

  /** Full parsed query vs entry. Returns highlight indices or null. */
  function matchParsed(entry, parsed) {
    if (parsed.empty) return [];
    let F = null;
    const getF = () => (F || (F = fields(entry)));
    for (const group of parsed.groups) {
      const indices = [];
      let all = true;
      for (const term of group) {
        const r = matchTerm(entry, getF, term, parsed.toggles);
        if (!r.ok) { all = false; break; }
        for (const [a, b] of r.spans) for (let i = a; i < b; i++) indices.push(i);
      }
      if (all) return indices;
    }
    return null;
  }

  /* ---------------------------- filters ----------------------------------- */
  const SIZE_PRESETS = {
    tiny: [{ op: '<', value: 100 * 1024 }],
    small: [{ op: '>=', value: 100 * 1024 }, { op: '<', value: 10 * 1048576 }],
    big: [{ op: '>=', value: 10 * 1048576 }, { op: '<', value: 500 * 1048576 }],
    huge: [{ op: '>=', value: 500 * 1048576 }],
  };

  function passesFilters(entry, f, opts) {
    if (f) {
      for (const x of f.sizes || []) if (!compare(x.op, entry.size || 0, x.value)) return false;
      if (f.after && (entry.modified || 0) < f.after) return false;
      if (f.before && (entry.modified || 0) > f.before) return false;
      for (const flag of f.flags || []) {
        if (flag === 'starred' && !entry.starred) return false;
        if (flag === 'pinned' && !entry.pinned) return false;
        if (flag === 'thumb' && !entry.thumb) return false;
        if (flag === 'recent' && !(opts.runCounts && opts.runCounts[entry.path])) return false;
      }
      for (const dir of f.dirs || []) {
        if (normalize(entry.dir || entry.path || '').indexOf(dir) === -1) return false;
      }
    }
    if (opts.showHidden === false && /(^|[\\/])\./.test(entry.name || '')) return false;
    if (opts.recentOnly && !(opts.runCounts && opts.runCounts[entry.path])) return false;
    return true;
  }

  /* ---------------------------- sorting ----------------------------------- */
  function runOf(entry, opts) {
    const rc = opts && opts.runCounts && opts.runCounts[entry.path];
    if (rc) return typeof rc === 'number' ? { count: rc, last: 0 } : rc;
    return { count: entry.runCount || 0, last: entry.lastOpened || 0 };
  }
  const cmpStr = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  const byName = (a, b) => cmpStr(fields(a).nName, fields(b).nName);
  const SORTS = {
    name: byName,
    nameDesc: (a, b) => byName(b, a),
    path: (a, b) => cmpStr(fields(a).nPath, fields(b).nPath) || byName(a, b),
    pathDesc: (a, b) => cmpStr(fields(b).nPath, fields(a).nPath) || byName(a, b),
    date: (a, b) => (b.modified || 0) - (a.modified || 0) || byName(a, b),
    dateAsc: (a, b) => (a.modified || 0) - (b.modified || 0) || byName(a, b),
    size: (a, b) => (b.size || 0) - (a.size || 0) || byName(a, b),
    sizeAsc: (a, b) => (a.size || 0) - (b.size || 0) || byName(a, b),
    kind: (a, b) => cmpStr(String(a.kind || ''), String(b.kind || '')) || byName(a, b),
    kindDesc: (a, b) => cmpStr(String(b.kind || ''), String(a.kind || '')) || byName(a, b),
    recent: (a, b, opts) => {
      const ra = runOf(a, opts); const rb = runOf(b, opts);
      return (rb.last || 0) - (ra.last || 0) || (rb.count || 0) - (ra.count || 0) || byName(a, b);
    },
    runCount: (a, b, opts) => {
      const ra = runOf(a, opts); const rb = runOf(b, opts);
      return (rb.count || 0) - (ra.count || 0) || (rb.last || 0) - (ra.last || 0) || byName(a, b);
    },
  };

  /* ---------------------------- engine ------------------------------------ */
  /**
   * Run a query over entries. No caps: every match is returned.
   * opts: {sort, showHidden, scopeKinds, kindsAny, filters,
   *        regex, caseSensitive, wholeWord, matchPath, runCounts, recentOnly, now}
   */
  function run(entries, query, opts = {}) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const parsed = parseQuery(query, opts);
    // Invalid regex patterns: honest hint, term dropped, search still runs.
    for (const group of parsed.groups) {
      for (let i = group.length - 1; i >= 0; i--) {
        if (group[i].type === 'regex') {
          try { new RegExp(group[i].value); } catch {
            parsed.errors.push(`regex:${group[i].value} is not a valid pattern — ignored`);
            group.splice(i, 1);
          }
        }
      }
    }
    parsed.empty = parsed.groups.every((g) => !g.length);
    const sort = opts.sort && SORTS[opts.sort] ? opts.sort : 'date';
    const facets = new Map();
    const matched = [];
    let scanned = 0;
    for (const entry of entries) {
      scanned++;
      if (opts.scopeKinds && !opts.scopeKinds.includes(entry.kind)) continue;
      if (!passesFilters(entry, opts.filters || null, opts)) continue;
      const indices = matchParsed(entry, parsed);
      if (indices === null) continue;
      matched.push({ entry, indices });
      facets.set(entry.kind, (facets.get(entry.kind) || 0) + 1);
    }
    const results = opts.kindsAny && opts.kindsAny.length
      ? matched.filter((h) => opts.kindsAny.includes(h.entry.kind))
      : matched;
    const cmp = SORTS[sort];
    results.sort((a, b) => cmp(a.entry, b.entry, opts));
    const took = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const kindList = Array.from(facets.entries())
      .map(([kind, count]) => ({ kind, count }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.count - a.count);
    return {
      results, took, scanned, facets: kindList, total: results.length,
      tokens: tokenize(query), parsed, errors: parsed.errors, toggles: parsed.toggles,
    };
  }

  function highlight(text, indices) {
    if (!text) return '';
    if (!indices || !indices.length) return escHtml(text);
    const set = new Set(indices);
    let out = ''; let open = false;
    for (let i = 0; i < text.length; i++) {
      const on = set.has(i);
      if (on && !open) { out += '<mark>'; open = true; }
      if (!on && open) { out += '</mark>'; open = false; }
      out += escHtml(text[i]);
    }
    if (open) out += '</mark>';
    return out;
  }

  /* ------------------------- virtualization ------------------------------- */
  /** Window math for rendering 100k+ rows: only [start,end) hit the DOM. */
  function virtualWindow({ scrollTop = 0, viewportHeight = 600, rowHeight = 56, count = 0, overscan = 8 } = {}) {
    const rh = Math.max(1, rowHeight);
    const totalHeight = count * rh;
    const first = Math.floor(Math.max(0, scrollTop) / rh);
    const visible = Math.ceil(Math.max(0, viewportHeight) / rh);
    const start = Math.max(0, Math.min(count, first - overscan));
    const end = Math.max(start, Math.min(count, first + visible + overscan));
    return { start, end, offsetTop: start * rh, totalHeight, rowHeight: rh, count };
  }

  /* ------------------------- index state (pure) --------------------------- */
  const pathKey = (p) => { const s = String(p || ''); return (s.includes('\\') ? s.replace(/\\/g, '/') : s).toLowerCase(); };
  function entryIdFor(path) {
    let h = 2166136261;
    const s = pathKey(path);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return 'n-' + (h >>> 0).toString(36);
  }
  /** Canonical entry shape used across the whole app. */
  function canonicalEntry(raw, describeKind) {
    if (!raw || !raw.path) return null;
    const path = String(raw.path);
    const name = raw.name || path.split(/[\\/]/).filter(Boolean).pop() || path;
    const dir = raw.dir != null ? String(raw.dir)
      : path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))) || '';
    const isDir = !!(raw.isDir || raw.kind === 'folder');
    const ext = isDir ? '' : String(raw.ext != null ? raw.ext : (name.includes('.') ? name.split('.').pop() : '')).toLowerCase();
    let kind = raw.kind;
    if (isDir) kind = 'folder';
    else if (!kind || kind === 'folder' || kind === 'other') { const d = describeKind ? describeKind(name) : null; kind = d && d !== 'other' ? d : (kind || 'other'); }
    return {
      id: raw.id || entryIdFor(path),
      name, path, dir, ext, kind, isDir,
      size: raw.size || 0,
      modified: raw.modified || 0,
      created: raw.created || 0,
      root: raw.root || '', rootPath: raw.rootPath || '',
      source: raw.source || 'native',
      tags: raw.tags || [], starred: !!raw.starred, pinned: !!raw.pinned,
      thumb: raw.thumb || '', meta: raw.meta || {},
      ...(raw.url ? { url: raw.url } : {}),
      ...(raw.content != null ? { content: raw.content } : {}),
      ...(raw.badge ? { badge: raw.badge } : {}),
      ...(raw.iconUrl ? { iconUrl: raw.iconUrl } : {}),
    };
  }

  /**
   * Merge incoming entries into the index (dedupe by path, refresh metadata,
   * keep user data: stars/pins/tags). No cap — the whole batch lands.
   * Mutates and returns `entries` plus counts, for 100k+ entry speed.
   */
  const mergeCache = new WeakMap();
  function mergeEntries(entries, incoming, describeKind) {
    // Rebuilding the path map per streamed batch is O(n^2) over a whole-PC
    // scan; cache it on the index array and invalidate on watcher edits.
    let cached = mergeCache.get(entries);
    if (!cached || cached.length !== entries.length) {
      const map = new Map();
      for (let i = 0; i < entries.length; i++) map.set(pathKey(entries[i].path), i);
      cached = { map, length: entries.length };
      mergeCache.set(entries, cached);
    }
    const byPath = cached.map;
    let added = 0; let updated = 0;
    for (const raw of incoming || []) {
      const next = canonicalEntry(raw, describeKind);
      if (!next) continue;
      const at = byPath.get(pathKey(next.path));
      if (at === undefined) {
        byPath.set(pathKey(next.path), entries.length);
        entries.push(next);
        added++;
      } else {
        const prev = entries[at];
        entries[at] = {
          ...next, id: prev.id,
          starred: prev.starred, pinned: prev.pinned,
          tags: prev.tags && prev.tags.length ? prev.tags : next.tags,
          thumb: next.thumb || prev.thumb,
          url: next.url || prev.url, content: next.content != null ? next.content : prev.content,
          meta: { ...prev.meta, ...next.meta },
          root: next.root || prev.root, rootPath: next.rootPath || prev.rootPath,
        };
        updated++;
      }
    }
    cached.length = entries.length;
    return { entries, added, updated, total: entries.length };
  }

  /**
   * Watcher reducer: apply add / change / delete / rename (or a batch) to the
   * in-memory index. Accepts the shapes a desktop watcher plausibly sends:
   * {type|kind|event, entry, path, from, to, oldPath, newPath, events:[...]}.
   */
  function applyIndexEvent(entries, event, describeKind) {
    if (!event) return { entries, changed: 0 };
    const list = Array.isArray(event) ? event : (event.events || event.batch || [event]);
    let changed = 0;
    for (const ev of list) {
      if (!ev) continue;
      const type = String(ev.type || ev.kind || ev.event || '').toLowerCase();
      if (type === 'batch' && (ev.events || ev.batch)) {
        changed += applyIndexEvent(entries, ev.events || ev.batch, describeKind).changed;
        continue;
      }
      if (['add', 'added', 'create', 'created', 'upsert', 'change', 'changed', 'modify', 'modified', 'update', 'updated'].includes(type)) {
        const raw = ev.entry || ev;
        if (raw && raw.path) { mergeEntries(entries, [raw], describeKind); changed++; }
        continue;
      }
      if (['delete', 'deleted', 'remove', 'removed', 'unlink'].includes(type)) {
        const target = pathKey(ev.path || (ev.entry && ev.entry.path));
        if (!target) continue;
        for (let i = entries.length - 1; i >= 0; i--) {
          const k = pathKey(entries[i].path);
          if (k === target || k.startsWith(target + '/')) { entries.splice(i, 1); changed++; }
        }
        continue;
      }
      if (['rename', 'renamed', 'move', 'moved'].includes(type)) {
        const from = ev.from || ev.oldPath || ev.old_path || (ev.entry && ev.entry.oldPath);
        const to = ev.to || ev.newPath || ev.new_path || (ev.entry && ev.entry.path);
        if (!from || !to) continue;
        const fromKey = pathKey(from);
        const sep = String(to).includes('\\') && !String(to).includes('/') ? '\\' : '/';
        let touched = 0;
        for (const entry of entries) {
          const k = pathKey(entry.path);
          if (k === fromKey || k.startsWith(fromKey + '/')) {
            const suffix = entry.path.slice(String(from).length).replace(/^[\\/]+/, '');
            entry.path = suffix ? String(to).replace(/[\\/]+$/, '') + sep + suffix.split(/[\\/]/).join(sep) : String(to);
            entry.dir = entry.path.slice(0, Math.max(entry.path.lastIndexOf('/'), entry.path.lastIndexOf('\\'))) || '';
            if (!suffix) {
              entry.name = entry.path.split(/[\\/]/).filter(Boolean).pop() || entry.name;
              entry.ext = entry.isDir || entry.kind === 'folder' ? '' : (entry.name.includes('.') ? entry.name.split('.').pop().toLowerCase() : '');
              if (describeKind && entry.kind !== 'folder') entry.kind = describeKind(entry.name);
              if (ev.entry) Object.assign(entry, { size: ev.entry.size != null ? ev.entry.size : entry.size, modified: ev.entry.modified || entry.modified });
            }
            touched++;
          }
        }
        if (!touched && ev.entry && ev.entry.path) mergeEntries(entries, [ev.entry], describeKind);
        changed += Math.max(touched, 1);
        continue;
      }
      // Unknown shape with an entry attached: treat as upsert, never crash.
      if (ev.entry && ev.entry.path) { mergeEntries(entries, [ev.entry], describeKind); changed++; }
    }
    if (changed) mergeCache.delete(entries);
    return { entries, changed };
  }

  /** Serialize the whole index (no truncation) for persistence. */
  function serializeIndex(entries, meta = {}) {
    return JSON.stringify({ v: 1, savedAt: Date.now(), meta, entries });
  }
  function deserializeIndex(json) {
    try {
      const data = typeof json === 'string' ? JSON.parse(json) : json;
      if (!data || !Array.isArray(data.entries)) return { entries: [], meta: {} };
      return { entries: data.entries, meta: data.meta || {} };
    } catch { return { entries: [], meta: {} }; }
  }

  /* ------------------- bookmarks / history / run counts ------------------- */
  function makeBookmark(input = {}) {
    return {
      id: input.id || 'bm-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      name: input.name || input.query || 'Saved search',
      query: input.query || '',
      scope: input.scope || 'everything',
      sort: input.sort || 'date',
      chipKind: input.chipKind || null,
      dirFilter: input.dirFilter || '',
      filters: input.filters || { sizes: [], dates: [], flags: [] },
      toggles: input.toggles || {},
      created: input.created || Date.now(),
    };
  }
  function addBookmark(list, bookmark) {
    const bm = makeBookmark(bookmark);
    const rest = (list || []).filter((b) => !(b.query === bm.query && b.scope === bm.scope && b.name === bm.name));
    return [bm, ...rest];
  }
  function removeBookmark(list, id) { return (list || []).filter((b) => b.id !== id); }

  function addHistory(list, record, limit = 60) {
    if (!record || !String(record.query || '').trim()) return list || [];
    const rest = (list || []).filter((h) => h.query !== record.query);
    return [{ ...record, id: record.id || 'h-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), ts: record.ts || Date.now() }, ...rest].slice(0, limit);
  }

  /** Record an open: run count + last-opened, keyed by path. Mutates map. */
  function recordRun(runCounts, path, ts = Date.now()) {
    if (!path) return runCounts;
    const prev = runCounts[path];
    const count = (prev ? (typeof prev === 'number' ? prev : prev.count || 0) : 0) + 1;
    runCounts[path] = { count, last: ts };
    return runCounts;
  }
  function recentPaths(runCounts, limit = 50) {
    return Object.entries(runCounts || {})
      .map(([path, v]) => ({ path, count: typeof v === 'number' ? v : v.count || 0, last: typeof v === 'number' ? 0 : v.last || 0 }))
      .sort((a, b) => b.last - a.last || b.count - a.count)
      .slice(0, limit);
  }

  /* ------------------------- idle warm-up --------------------------------- */
  const warmState = new WeakSet();
  function warm(entries, opts = {}) {
    if (!Array.isArray(entries) || !entries.length) return Promise.resolve(0);
    if (warmState.has(entries) && !opts.force) return Promise.resolve(0);
    warmState.add(entries);
    let i = 0;
    const total = entries.length;
    const idle = (typeof window !== 'undefined' && window.requestIdleCallback)
      || ((fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 24));
    return new Promise((resolve) => {
      const slice = () => {
        const end = Math.min(total, i + 400);
        while (i < end) fields(entries[i++]);
        if (i < total) return idle(slice);
        resolve(total);
      };
      idle(slice);
    });
  }

  return {
    normalize, tokenize, parseQuery, parseSize, parseSizeValue, parseDateRange,
    run, highlight, warm, SORTS, SIZE_PRESETS, SYNTAX_HELP, OPERATORS,
    virtualWindow, canonicalEntry, mergeEntries, applyIndexEvent,
    serializeIndex, deserializeIndex, entryIdFor, pathKey,
    makeBookmark, addBookmark, removeBookmark, addHistory, recordRun, recentPaths,
    _fields: fields, _matchParsed: matchParsed,
  };
});
