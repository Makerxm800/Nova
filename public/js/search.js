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
  /* Precomputed once per entry identity and cached in a WeakMap: the folded
     (lowercase, accent-stripped) name + path. Slim on purpose — at 500k-2M
     entries every duplicated string is real RAM/GC pressure. Raw name/dir
     are read off the entry itself; folded dir is derived from folded path
     only when a path: term actually needs it. */
  const folded = new WeakMap();
  function fields(entry) {
    let f = folded.get(entry);
    // Entries mutate (rename, watcher update): re-fold when identity changes.
    if (f && f._name === entry.name && f._path === entry.path) return f;
    const name = entry.name || '';
    const dir = entry.dir || '';
    const path = entry.path || (dir ? dir + '/' + name : name);
    f = {
      _name: entry.name, _path: entry.path,
      nName: normalize(name), nPath: normalize(path),
      ext: String(entry.ext != null ? entry.ext : (name.includes('.') ? name.split('.').pop() : '')).toLowerCase(),
      isDir: !!(entry.isDir || entry.kind === 'folder'),
    };
    folded.set(entry, f);
    return f;
  }
  function foldedDir(entry, F) {
    if (F.nDir !== undefined) return F.nDir;
    const dir = entry.dir || '';
    // Fast path: path is dir + sep + name, so folded dir is a prefix slice.
    if (dir && entry.path && entry.path.length > dir.length) {
      F.nDir = F.nPath.slice(0, Math.max(0, F.nPath.length - F.nName.length - 1));
    } else {
      F.nDir = normalize(dir);
    }
    return F.nDir;
  }

  /* ---------------------------- term matching ----------------------------- */
  /* Terms are COMPILED ONCE per query (needle folded, regex built, ext set),
     never per entry. The old code rebuilt a RegExp + re-folded the needle
     for every one of 500k entries on every keystroke — a wildcard query
     measured 12.5s. Matching during the scan is boolean-only; highlight
     spans are computed lazily for the ~30 rendered rows (highlightIndices). */
  function compileTerm(term, toggles) {
    const cs = !!((term.force && term.force.caseSensitive) || toggles.caseSensitive);
    const ww = !!((term.force && term.force.wholeWord) || toggles.wholeWord);
    const mp = !!((term.force && term.force.matchPath) || toggles.matchPath);
    const c = { type: term.type, negated: !!term.negated, value: term.value, cs, ww, mp, re: null, needle: null, extSet: null };
    if (term.type === 'ext') { c.extSet = new Set(term.value); return c; }
    if (term.type === 'size' || term.type === 'date') return c;
    if (term.type === 'regex') {
      try { c.re = new RegExp(term.value, cs ? 'g' : 'gi'); } catch { c.re = null; c.invalid = true; }
      return c;
    }
    // word / phrase / path / file / folder: plain text, maybe wildcard/ww.
    const value = term.value || '';
    const foldedValue = cs ? value : normalize(value);
    const hasWild = /[*?]/.test(value);
    if (hasWild && !ww && !value.includes('?')) {
      // Segment matcher (split on *): indexOf scans only. A unicode-flag
      // RegExp per entry made '*.mp4' the slowest query in the app.
      // Nova wildcards are unanchored (rep* matches 'Annual Report'), so
      // segments simply have to appear in order — no start/end anchoring.
      c.segments = foldedValue.split('*');
    } else if (hasWild || ww) {
      if (!hasWild && ww) {
        c.needle = foldedValue; // whole-word checked around indexOf hits
      } else {
        let pattern = '';
        for (const ch of value) {
          if (ch === '*') pattern += '.*';
          else if (ch === '?') pattern += '.';
          else pattern += escRe(cs ? ch : normalize(ch));
        }
        if (ww) pattern = `(?<![\p{L}\p{N}_])${pattern}(?![\p{L}\p{N}_])`;
        try { c.re = new RegExp(pattern, cs ? 'gu' : 'giu'); } catch { c.re = null; }
        if (!c.re) c.needle = foldedValue;
      }
    } else {
      c.needle = foldedValue;
    }
    return c;
  }
  function compileParsed(parsed) {
    return {
      empty: parsed.empty,
      toggles: parsed.toggles,
      groups: parsed.groups.map((g) => g.map((t) => compileTerm(t, parsed.toggles))),
    };
  }

  const WORD_CHAR = /[\p{L}\p{N}_]/u;
  /** Boolean text match (scan path — no span allocation). */
  function textMatches(c, rawHay, foldedHay) {
    const hay = c.cs || c.type === 'regex' ? rawHay : foldedHay;
    if (c.segments) {
      const segs = c.segments;
      let pos = 0;
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        if (!seg) continue;
        const at = hay.indexOf(seg, pos);
        if (at === -1) return false;
        pos = at + seg.length;
      }
      return true;
    }
    if (c.re) {
      c.re.lastIndex = 0;
      return c.re.test(hay);
    }
    if (!c.needle) return true;
    if (!c.ww) return hay.indexOf(c.needle) !== -1;
    let at = hay.indexOf(c.needle);
    while (at !== -1) {
      const before = at > 0 ? hay[at - 1] : '';
      const after = hay[at + c.needle.length] || '';
      if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
      at = hay.indexOf(c.needle, at + 1);
    }
    return false;
  }
  /** Span-collecting match (highlight path — rendered rows only). */
  function textSpans(c, rawHay, foldedHay) {
    if (c.segments || (c.ww && c.needle)) {
      // Highlight path only (~30 rows): build the equivalent regex once.
      if (!c._spanRe) {
        const pattern = c.segments
          ? c.segments.map((seg) => escRe(seg)).join('.*')
          : `(?<![\p{L}\p{N}_])${escRe(c.needle)}(?![\p{L}\p{N}_])`;
        try { c._spanRe = new RegExp(pattern, c.cs ? 'gu' : 'giu'); } catch { c._spanRe = null; }
      }
      if (c._spanRe) {
        const hay = c.cs ? rawHay : foldedHay;
        const spans = [];
        let m; let guard = 0;
        c._spanRe.lastIndex = 0;
        while ((m = c._spanRe.exec(hay)) && guard++ < 64) {
          if (m[0].length) spans.push([m.index, m.index + m[0].length]);
          if (c._spanRe.lastIndex === m.index) c._spanRe.lastIndex++;
        }
        return spans.length ? spans : null;
      }
    }
    if (c.re) {
      const hay = c.cs || c.type === 'regex' ? rawHay : foldedHay;
      const spans = [];
      let m; let guard = 0;
      c.re.lastIndex = 0;
      while ((m = c.re.exec(hay)) && guard++ < 64) {
        if (m[0].length) spans.push([m.index, m.index + m[0].length]);
        if (c.re.lastIndex === m.index) c.re.lastIndex++;
      }
      return spans.length ? spans : null;
    }
    if (!c.needle) return [];
    const hay = c.cs ? rawHay : foldedHay;
    const spans = [];
    let at = hay.indexOf(c.needle);
    while (at !== -1 && spans.length < 64) {
      spans.push([at, at + c.needle.length]);
      at = hay.indexOf(c.needle, at + Math.max(1, c.needle.length));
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

  /** One compiled term vs one entry, boolean only. getF folds lazily so
      cheap operators (ext/size/date) never pay for string folding. */
  function termMatches(entry, c) {
    let ok = false;
    switch (c.type) {
      case 'ext': {
        if (entry.isDir || entry.kind === 'folder') { ok = false; break; }
        const ext = entry.ext != null ? entry.ext : fields(entry).ext;
        ok = c.extSet.has(ext) || c.extSet.has(String(ext).toLowerCase());
        break;
      }
      case 'size':
        ok = c.value.every((x) => compare(x.op, entry.size || 0, x.value));
        break;
      case 'date': {
        const t = entry.modified || 0;
        ok = t >= c.value.after && t <= c.value.before;
        break;
      }
      case 'word':
      case 'phrase': {
        const F = fields(entry);
        // Match-path boolean only needs the path haystack: it ends with the
        // name, so a name match is always a path match. (Highlight spans
        // still come from the name.) Halves indexOf work per entry.
        ok = c.mp
          ? textMatches(c, entry.path || F.nPath, F.nPath)
          : textMatches(c, entry.name || '', F.nName);
        break;
      }
      case 'regex': {
        const F = fields(entry);
        ok = textMatches(c, entry.name || '', F.nName)
          || (c.mp && textMatches(c, entry.path || '', F.nPath));
        break;
      }
      case 'path': {
        const F = fields(entry);
        ok = textMatches(c, entry.dir || entry.path || '', foldedDir(entry, F) || F.nPath);
        break;
      }
      case 'file': {
        const F = fields(entry);
        ok = !F.isDir && (!c.value || textMatches(c, entry.name || '', F.nName));
        break;
      }
      case 'folder': {
        const F = fields(entry);
        ok = F.isDir && (!c.value || textMatches(c, entry.name || '', F.nName));
        break;
      }
      default:
        ok = false;
    }
    return c.negated ? !ok : ok;
  }

  function compiledMatches(entry, compiled) {
    if (compiled.empty) return true;
    for (const group of compiled.groups) {
      let all = true;
      for (const c of group) {
        if (!termMatches(entry, c)) { all = false; break; }
      }
      if (all) return true;
    }
    return false;
  }

  /** Highlight indices for ONE entry (rendered rows only). */
  function highlightIndices(entry, parsed) {
    if (!parsed || parsed.empty) return [];
    const compiled = parsed._compiled || (parsed._compiled = compileParsed(parsed));
    const F = fields(entry);
    for (const group of compiled.groups) {
      const indices = [];
      let all = true;
      for (const c of group) {
        if (!termMatches(entry, c)) { all = false; break; }
        if (c.negated) continue;
        let spans = null;
        if (c.type === 'word' || c.type === 'phrase' || c.type === 'regex') {
          spans = textSpans(c, entry.name || '', F.nName);
        } else if ((c.type === 'file' || c.type === 'folder') && c.value) {
          spans = textSpans(c, entry.name || '', F.nName);
        }
        if (spans) for (const [a, b] of spans) for (let i = a; i < b; i++) indices.push(i);
      }
      if (all) return indices;
    }
    return [];
  }

  /** Full parsed query vs entry. Returns highlight indices or null. */
  function matchParsed(entry, parsed) {
    if (parsed.empty) return [];
    const compiled = parsed._compiled || (parsed._compiled = compileParsed(parsed));
    return compiledMatches(entry, compiled) ? highlightIndices(entry, parsed) : null;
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
    if (opts.showHidden === false) {
      const n = entry.name || '';
      if (n.charCodeAt(0) === 46) return false; // '.'
    }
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
  /* Decorated sort keys: extracted ONCE per matched entry, so the comparator
     (n·log n calls) touches only primitives — never fields()/WeakMap lookups
     or run-count object building. dir: -1 = descending primary. */
  const SORT_KEYS = {
    name:     { dir: 1,  key: (e) => fields(e).nName },
    nameDesc: { dir: -1, key: (e) => fields(e).nName },
    path:     { dir: 1,  key: (e) => fields(e).nPath },
    pathDesc: { dir: -1, key: (e) => fields(e).nPath },
    date:     { dir: -1, key: (e) => e.modified || 0 },
    dateAsc:  { dir: 1,  key: (e) => e.modified || 0 },
    size:     { dir: -1, key: (e) => e.size || 0 },
    sizeAsc:  { dir: 1,  key: (e) => e.size || 0 },
    kind:     { dir: 1,  key: (e) => String(e.kind || '') },
    kindDesc: { dir: -1, key: (e) => String(e.kind || '') },
    recent:   { dir: -1, key: (e, o) => runOf(e, o).last || 0, key2: (e, o) => runOf(e, o).count || 0 },
    runCount: { dir: -1, key: (e, o) => runOf(e, o).count || 0, key2: (e, o) => runOf(e, o).last || 0 },
  };
  function hitCompare(a, b, dir) {
    let c = a._k < b._k ? -1 : a._k > b._k ? 1 : 0;
    if (c) return c * dir;
    c = (a._k2 || 0) < (b._k2 || 0) ? -1 : (a._k2 || 0) > (b._k2 || 0) ? 1 : 0;
    if (c) return c * dir;
    const an = a._n || (a._n = fields(a.entry).nName);
    const bn = b._n || (b._n = fields(b.entry).nName);
    c = an < bn ? -1 : an > bn ? 1 : 0;
    if (c) return c;
    return (a._i || 0) - (b._i || 0); // stable: scan order, like a full sort
  }

  /* ---------------------------- engine ------------------------------------ */
  /* One result row. indices (highlight spans) are computed lazily on first
     access — only rendered rows ever pay for them, not all 500k matches. */
  class Hit {
    constructor(entry, parsed) {
      this.entry = entry;
      this._parsed = parsed;
      this._indices = null;
      this._k = 0; this._k2 = 0; this._n = ''; this._i = 0;
    }
    get indices() {
      if (this._indices === null) this._indices = highlightIndices(this.entry, this._parsed);
      return this._indices;
    }
    set indices(v) { this._indices = v; }
  }

  /**
   * Run a query over entries. No result cap by default: every match is
   * returned, sorted. One pass computes matches + kind facets + total size.
   * opts: {sort, showHidden, scopeKinds, kindsAny, filters, regex,
   *        caseSensitive, wholeWord, matchPath, runCounts, recentOnly, now,
   *        limit, shouldContinue}
   * limit (top-K): only the first K sorted results are materialised (partial
   * selection via a bounded heap) while total/facets/totalSize still count
   * EVERY match — for the hero (top few) and the command palette (top 5),
   * which never need 500k sorted rows. limit:0 = counts only, no sort.
   * shouldContinue: checked periodically; returning false aborts with
   * {cancelled:true} so a stale run can never overwrite a newer one.
   */
  function run(entries, query, opts = {}) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const parsed = parseQuery(query, opts);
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
    const compiled = compileParsed(parsed);
    parsed._compiled = compiled;
    const sort = opts.sort && SORT_KEYS[opts.sort] ? opts.sort : 'date';
    const spec = SORT_KEYS[sort];
    const limit = opts.limit != null ? Math.max(0, opts.limit | 0) : Infinity;
    const scopeSet = opts.scopeKinds ? new Set(opts.scopeKinds) : null;
    const kindsSet = opts.kindsAny && opts.kindsAny.length ? new Set(opts.kindsAny) : null;
    const filters = opts.filters || null;
    const hasFilters = !!(filters && ((filters.sizes && filters.sizes.length)
      || filters.after || filters.before
      || (filters.flags && filters.flags.length) || (filters.dirs && filters.dirs.length)))
      || opts.showHidden === false || !!opts.recentOnly;
    const facets = new Map();
    const matched = [];
    let total = 0;
    let totalSize = 0;
    let scanned = 0;
    // Bounded max-heap (worst of the kept top-K at [0]) for partial selection.
    const heap = limit !== Infinity && limit > 0 ? [] : null;
    const heapPush = (hit) => {
      if (heap.length < limit) {
        heap.push(hit);
        let i = heap.length - 1;
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (hitCompare(heap[i], heap[p], spec.dir) <= 0) break;
          const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p;
        }
      } else if (hitCompare(hit, heap[0], spec.dir) < 0) {
        heap[0] = hit;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1; const r = l + 1; let worst = i;
          if (l < heap.length && hitCompare(heap[l], heap[worst], spec.dir) > 0) worst = l;
          if (r < heap.length && hitCompare(heap[r], heap[worst], spec.dir) > 0) worst = r;
          if (worst === i) break;
          const t = heap[i]; heap[i] = heap[worst]; heap[worst] = t; i = worst;
        }
      }
    };
    for (let idx = 0; idx < entries.length; idx++) {
      const entry = entries[idx];
      scanned++;
      if ((scanned & 8191) === 0 && opts.shouldContinue && !opts.shouldContinue()) {
        return {
          results: [], took: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
          scanned, facets: [], total: 0, totalSize: 0, cancelled: true,
          tokens: [], parsed, errors: parsed.errors, toggles: parsed.toggles,
        };
      }
      if (scopeSet && !scopeSet.has(entry.kind)) continue;
      if (hasFilters && !passesFilters(entry, filters, opts)) continue;
      if (!compiled.empty && !compiledMatches(entry, compiled)) continue;
      facets.set(entry.kind, (facets.get(entry.kind) || 0) + 1);
      if (kindsSet && !kindsSet.has(entry.kind)) continue;
      total++;
      totalSize += entry.size || 0;
      if (limit === 0) continue;
      const k = spec.key(entry, opts);
      const k2 = spec.key2 ? spec.key2(entry, opts) : 0;
      const nName = sort === 'kind' || sort === 'kindDesc' ? fields(entry).nName : '';
      if (heap && heap.length >= limit) {
        // Reject before allocating: most matches never enter the top-K.
        const w = heap[0];
        let c = k < w._k ? -1 : k > w._k ? 1 : 0;
        if (!c) c = k2 < w._k2 ? -1 : k2 > w._k2 ? 1 : 0;
        if (c) c *= spec.dir;
        else {
          const wn = w._n || (w._n = fields(w.entry).nName);
          const cn = nName || fields(entry).nName;
          c = cn < wn ? -1 : cn > wn ? 1 : idx - w._i;
        }
        if (c >= 0) continue;
      }
      const hit = new Hit(entry, parsed);
      hit._k = k; hit._k2 = k2; hit._n = nName; hit._i = idx;
      if (heap) heapPush(hit);
      else matched.push(hit);
    }
    const results = heap || matched;
    results.sort((a, b) => hitCompare(a, b, spec.dir));
    const took = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const kindList = Array.from(facets.entries())
      .map(([kind, count]) => ({ kind, count }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.count - a.count);
    return {
      results, took, scanned, facets: kindList, total, totalSize,
      tokens: tokenize(query), parsed, errors: parsed.errors, toggles: parsed.toggles,
    };
  }

  /* Latest-wins scheduler: debounce + cancellation token. Every schedule()
     supersedes the previous one; only the newest value ever executes, and a
     run that finishes after being superseded never delivers its result.
     This is what keeps fast typing (and watcher/ingest refresh storms) from
     rendering stale results over fresh ones. */
  function createLatestRunner({ delay = 75, execute, onResult } = {}) {
    let token = 0;
    let timer = null;
    let pending = null;
    const fire = () => {
      timer = null;
      const mine = token;
      const value = pending;
      pending = null;
      const out = execute(value, () => token === mine);
      if (out && typeof out.then === 'function') {
        out.then((r) => { if (token === mine && onResult) onResult(r, value); });
      } else if (token === mine && onResult) {
        onResult(out, value);
      }
    };
    return {
      schedule(value) {
        token++;
        pending = value;
        if (timer) clearTimeout(timer);
        timer = setTimeout(fire, delay);
        return token;
      },
      flush(value) {
        if (value !== undefined) { token++; pending = value; }
        if (timer) clearTimeout(timer);
        if (pending !== null) fire();
        return token;
      },
      cancel() { token++; pending = null; if (timer) clearTimeout(timer); timer = null; },
      get token() { return token; },
      get pending() { return pending !== null; },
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
  const EMPTY_TAGS = Object.freeze([]);
  /** Canonical entry shape used across the whole app. Slim: empty optional
      fields are omitted (callers already treat them as falsy) and the empty
      tags array is shared — at 500k+ entries, per-entry fat is lag. */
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
    const entry = {
      id: raw.id || entryIdFor(path),
      name, path, dir, ext, kind, isDir,
      size: raw.size || 0,
      modified: raw.modified || 0,
      source: raw.source || 'native',
      tags: raw.tags && raw.tags.length ? raw.tags : EMPTY_TAGS,
      starred: !!raw.starred, pinned: !!raw.pinned,
      meta: raw.meta || {},
    };
    if (raw.created) entry.created = raw.created;
    if (raw.root) entry.root = raw.root;
    if (raw.rootPath) entry.rootPath = raw.rootPath;
    if (raw.thumb) entry.thumb = raw.thumb;
    if (raw.url) entry.url = raw.url;
    if (raw.content != null) entry.content = raw.content;
    if (raw.badge) entry.badge = raw.badge;
    if (raw.iconUrl) entry.iconUrl = raw.iconUrl;
    return entry;
  }

  /**
   * Merge incoming entries into the index (dedupe by path, refresh metadata,
   * keep user data: stars/pins/tags). No cap — the whole batch lands.
   * The path map (pathKey -> entry object) is cached on the index array and
   * maintained incrementally by merge/watcher/prune, so a streamed batch is
   * O(batch), never O(index) — the old map stored array indices, so any
   * watcher delete invalidated it and the next batch rebuilt a 500k map.
   * Updates mutate the existing entry in place (identity + folded-field
   * cache survive; unchanged entries are not touched at all).
   * opts.deltas: also return addedEntries/updatedEntries for incremental
   * kind-count/size bookkeeping in the UI.
   */
  const mergeCache = new WeakMap();
  function indexMap(entries) {
    let map = mergeCache.get(entries);
    if (!map) {
      map = new Map();
      for (let i = 0; i < entries.length; i++) map.set(pathKey(entries[i].path), entries[i]);
      mergeCache.set(entries, map);
    }
    return map;
  }
  function mergeEntries(entries, incoming, describeKind, opts = {}) {
    const byPath = indexMap(entries);
    let added = 0; let updated = 0;
    const addedEntries = opts.deltas ? [] : null;
    const updatedEntries = opts.deltas ? [] : null;
    for (const raw of incoming || []) {
      const next = canonicalEntry(raw, describeKind);
      if (!next) continue;
      const key = pathKey(next.path);
      const prev = byPath.get(key);
      if (!prev) {
        byPath.set(key, next);
        entries.push(next);
        added++;
        if (addedEntries) addedEntries.push(next);
      } else {
        updated++;
        const unchanged = prev.size === next.size && prev.modified === next.modified
          && prev.name === next.name && prev.kind === next.kind && prev.ext === next.ext
          && prev.isDir === next.isDir && !next.thumb && !next.url && next.content == null;
        if (unchanged) continue;
        if (updatedEntries) updatedEntries.push({ entry: prev, prevKind: prev.kind, prevSize: prev.size || 0 });
        const keep = {
          id: prev.id, starred: prev.starred, pinned: prev.pinned,
          tags: prev.tags && prev.tags.length ? prev.tags : next.tags,
          thumb: next.thumb || prev.thumb,
          url: next.url || prev.url,
          content: next.content != null ? next.content : prev.content,
          meta: next.meta && Object.keys(next.meta).length ? { ...prev.meta, ...next.meta } : prev.meta,
          root: next.root || prev.root, rootPath: next.rootPath || prev.rootPath,
        };
        Object.assign(prev, next, keep);
        if (!prev.thumb) delete prev.thumb;
        if (!prev.url) delete prev.url;
        if (prev.content == null) delete prev.content;
        if (!prev.root) delete prev.root;
        if (!prev.rootPath) delete prev.rootPath;
      }
    }
    const out = { entries, added, updated, total: entries.length };
    if (addedEntries) { out.addedEntries = addedEntries; out.updatedEntries = updatedEntries; }
    return out;
  }

  /** Remove a set of entry objects in place (array identity preserved so
      the cached path map stays valid). Returns removed count. */
  function removeEntryObjects(entries, doomed) {
    if (!doomed.size) return 0;
    const map = mergeCache.get(entries);
    let w = 0;
    for (let r = 0; r < entries.length; r++) {
      const e = entries[r];
      if (doomed.has(e)) { if (map) map.delete(pathKey(e.path)); continue; }
      entries[w++] = e;
    }
    const removed = entries.length - w;
    entries.length = w;
    return removed;
  }

  /**
   * Watcher reducer: apply add / change / delete / rename (or a batch) to the
   * in-memory index. Delete/rename of a folder walks the cached path map's
   * already-normalised keys instead of re-lowering every path in the index.
   * Returns deltas so the UI can maintain counts incrementally.
   */
  function applyIndexEvent(entries, event, describeKind) {
    const delta = { entries, changed: 0, addedEntries: [], removedEntries: [], updatedEntries: [] };
    if (!event) return delta;
    const list = Array.isArray(event) ? event : (event.events || event.batch || [event]);
    const map = indexMap(entries);
    for (const ev of list) {
      if (!ev) continue;
      const type = String(ev.type || ev.kind || ev.event || '').toLowerCase();
      if (type === 'batch' && (ev.events || ev.batch)) {
        const sub = applyIndexEvent(entries, ev.events || ev.batch, describeKind);
        delta.changed += sub.changed;
        delta.addedEntries.push(...sub.addedEntries);
        delta.removedEntries.push(...sub.removedEntries);
        delta.updatedEntries.push(...sub.updatedEntries);
        continue;
      }
      if (['add', 'added', 'create', 'created', 'upsert', 'change', 'changed', 'modify', 'modified', 'update', 'updated'].includes(type)) {
        const raw = ev.entry || ev;
        if (raw && raw.path) {
          const r = mergeEntries(entries, [raw], describeKind, { deltas: true });
          delta.addedEntries.push(...r.addedEntries);
          delta.updatedEntries.push(...r.updatedEntries);
          delta.changed++;
        }
        continue;
      }
      if (['delete', 'deleted', 'remove', 'removed', 'unlink'].includes(type)) {
        const target = pathKey(ev.path || (ev.entry && ev.entry.path));
        if (!target) continue;
        const doomed = new Set();
        const exact = map.get(target);
        if (exact) doomed.add(exact);
        const prefix = target + '/';
        for (const [k, e] of map) if (k.startsWith(prefix)) doomed.add(e);
        if (doomed.size) {
          delta.removedEntries.push(...doomed);
          delta.changed += removeEntryObjects(entries, doomed);
        }
        continue;
      }
      if (['rename', 'renamed', 'move', 'moved'].includes(type)) {
        const from = ev.from || ev.oldPath || ev.old_path || (ev.entry && ev.entry.oldPath);
        const to = ev.to || ev.newPath || ev.new_path || (ev.entry && ev.entry.path);
        if (!from || !to) continue;
        const fromKey = pathKey(from);
        const prefix = fromKey + '/';
        const sep = String(to).includes('\\') && !String(to).includes('/') ? '\\' : '/';
        const hits = [];
        const exact = map.get(fromKey);
        if (exact) hits.push([fromKey, exact]);
        for (const [k, e] of map) if (k.startsWith(prefix)) hits.push([k, e]);
        if (!hits.length && ev.entry && ev.entry.path) {
          const r = mergeEntries(entries, [ev.entry], describeKind, { deltas: true });
          delta.addedEntries.push(...r.addedEntries);
          delta.updatedEntries.push(...r.updatedEntries);
          delta.changed++;
          continue;
        }
        for (const [k, entry] of hits) {
          map.delete(k);
          const prevKind = entry.kind;
          const prevSize = entry.size || 0;
          const suffix = entry.path.slice(String(from).length).replace(/^[\\/]+/, '');
          entry.path = suffix ? String(to).replace(/[\\/]+$/, '') + sep + suffix.split(/[\\/]/).join(sep) : String(to);
          entry.dir = entry.path.slice(0, Math.max(entry.path.lastIndexOf('/'), entry.path.lastIndexOf('\\'))) || '';
          if (!suffix) {
            entry.name = entry.path.split(/[\\/]/).filter(Boolean).pop() || entry.name;
            entry.ext = entry.isDir || entry.kind === 'folder' ? '' : (entry.name.includes('.') ? entry.name.split('.').pop().toLowerCase() : '');
            if (describeKind && entry.kind !== 'folder') entry.kind = describeKind(entry.name);
            if (ev.entry) Object.assign(entry, { size: ev.entry.size != null ? ev.entry.size : entry.size, modified: ev.entry.modified || entry.modified });
          }
          map.set(pathKey(entry.path), entry);
          delta.updatedEntries.push({ entry, prevKind, prevSize });
          delta.changed++;
        }
        continue;
      }
      if (ev.entry && ev.entry.path) {
        const r = mergeEntries(entries, [ev.entry], describeKind, { deltas: true });
        delta.addedEntries.push(...r.addedEntries);
        delta.updatedEntries.push(...r.updatedEntries);
        delta.changed++;
      }
    }
    return delta;
  }

  /* ------------------------- scan scope (pure) ---------------------------- */
  /* What Nova indexes: 'all' drives, 'folders' (only chosen paths), or null
     (never chosen — first run must ASK, never auto-scan a whole PC). */
  function normalizeScanPath(p) {
    let s = String(p || '').trim();
    if (!s) return '';
    // Strip trailing separators, but keep a drive/filesystem root intact.
    if (!/^[a-z]:[\\/]?$/i.test(s) && s !== '/' && s !== '\\') s = s.replace(/[\\/]+$/, '');
    return s;
  }
  function sanitizeScanSettings(settings) {
    const s = settings || {};
    const scope = s.scanScope === 'all' || s.scanScope === 'folders' ? s.scanScope : null;
    return { scanScope: scope, scanPaths: addScanPaths([], Array.isArray(s.scanPaths) ? s.scanPaths : []) };
  }
  /** Add paths, deduped case/separator-insensitively, order preserved.
      A path already covered by a chosen parent is dropped as redundant. */
  function addScanPaths(list, paths) {
    const out = [];
    const keys = [];
    const push = (p) => {
      const clean = normalizeScanPath(p);
      if (!clean) return;
      const key = pathKey(clean);
      if (keys.some((k) => key === k || key.startsWith(k + '/'))) return;
      // A new parent makes previously-chosen children redundant.
      for (let i = keys.length - 1; i >= 0; i--) {
        if (keys[i].startsWith(key + '/')) { keys.splice(i, 1); out.splice(i, 1); }
      }
      keys.push(key);
      out.push(clean);
    };
    for (const p of list || []) push(p);
    for (const p of paths || []) push(p);
    return out;
  }
  function removeScanPath(list, path) {
    const key = pathKey(normalizeScanPath(path));
    return (list || []).filter((p) => pathKey(normalizeScanPath(p)) !== key);
  }
  function pathUnderAny(path, roots) {
    const key = pathKey(path);
    for (const root of roots || []) {
      const rk = pathKey(normalizeScanPath(root));
      if (rk && (key === rk || key.startsWith(rk + '/'))) return true;
    }
    return false;
  }
  /**
   * Prune the in-memory index to the chosen folders (scope switch all ->
   * folders, or a folder removed). Native entries outside every chosen path
   * go; manual/browser imports the user added by hand stay. In place.
   */
  function pruneToScanPaths(entries, paths) {
    const doomed = new Set();
    for (const e of entries) {
      if (e.source && e.source !== 'native') continue;
      if (!pathUnderAny(e.path, paths)) doomed.add(e);
    }
    const removedEntries = [...doomed];
    const removed = removeEntryObjects(entries, doomed);
    return { entries, removed, removedEntries };
  }
  /**
   * Decide what launch does. Existing users (an index already exists, scope
   * never stored) keep what they have: desktop defaults to 'all' reflecting
   * the current whole-PC index; browser defaults to 'folders' (it can only
   * ever have granted folders). No index + no choice = ask, do not scan.
   */
  function resolveScanScope({ scope = null, paths = [], hasIndex = false, isDesktop = false, rootPaths = [] } = {}) {
    const cleanPaths = addScanPaths([], paths);
    if (scope === 'all' || scope === 'folders') {
      const finalPaths = scope === 'folders' && !cleanPaths.length ? addScanPaths([], rootPaths) : cleanPaths;
      if (hasIndex) return { scope, paths: finalPaths, action: 'use-index', migrated: false };
      if (scope === 'all') return { scope, paths: finalPaths, action: isDesktop ? 'scan-all' : 'choose', migrated: false };
      return { scope, paths: finalPaths, action: finalPaths.length ? 'scan-folders' : 'choose', migrated: false };
    }
    if (hasIndex) {
      return isDesktop
        ? { scope: 'all', paths: cleanPaths, action: 'use-index', migrated: true }
        : { scope: 'folders', paths: addScanPaths(cleanPaths, rootPaths), action: 'use-index', migrated: true };
    }
    return { scope: null, paths: cleanPaths, action: 'choose', migrated: false };
  }
  /** Per-chosen-path entry counts from the index (settings list). One pass. */
  function countUnderPaths(entries, paths) {
    const keys = (paths || []).map((p) => pathKey(normalizeScanPath(p)));
    const counts = keys.map(() => 0);
    if (!keys.length) return counts;
    for (const e of entries) {
      const key = pathKey(e.path);
      for (let i = 0; i < keys.length; i++) {
        if (key === keys[i] || key.startsWith(keys[i] + '/')) { counts[i]++; break; }
      }
    }
    return counts;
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
      const slice = (deadline) => {
        // Time-budgeted slices (not fixed 400): folding 500k entries at
        // 400/idle-callback never finished, so the first keystroke paid.
        const budget = deadline && deadline.timeRemaining ? Math.max(4, deadline.timeRemaining()) : 8;
        const until = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + budget;
        while (i < total) {
          const end = Math.min(total, i + 2000);
          while (i < end) fields(entries[i++]);
          if ((typeof performance !== 'undefined' ? performance.now() : Date.now()) >= until) break;
        }
        if (i < total) return idle(slice);
        resolve(total);
      };
      idle(slice);
    });
  }

  return {
    normalize, tokenize, parseQuery, parseSize, parseSizeValue, parseDateRange,
    run, highlight, highlightIndices, warm, SORTS, SIZE_PRESETS, SYNTAX_HELP, OPERATORS,
    createLatestRunner,
    virtualWindow, canonicalEntry, mergeEntries, applyIndexEvent,
    serializeIndex, deserializeIndex, entryIdFor, pathKey,
    normalizeScanPath, sanitizeScanSettings, addScanPaths, removeScanPath,
    pathUnderAny, pruneToScanPaths, resolveScanScope, countUnderPaths,
    makeBookmark, addBookmark, removeBookmark, addHistory, recordRun, recentPaths,
    _fields: fields, _matchParsed: matchParsed,
  };
});
