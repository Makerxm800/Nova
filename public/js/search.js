/* =========================================================================
   NOVA SEARCH — search.js
   Plain instant search, in the spirit of Everything: every word you type
   must appear somewhere in the file's name or its folder path, matched
   case- and accent-insensitive. No operators, no fuzzy guessing, no
   interpretation — type, and the list narrows.

   Pure functions — no DOM, so it can be benchmarked.
   ========================================================================= */
(function () {
  'use strict';
  const NS = window.Nova;
  const U = NS.util;

  /* ---------------------------- normalisation ----------------------------- */
  // Fold accents character-by-character so highlight indices stay aligned.
  const foldCache = new Map();
  function foldChar(ch) {
    let f = foldCache.get(ch);
    if (f === undefined) {
      f = ch.normalize ? ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '')[0] || ch : ch;
      if (f === 'ø') f = 'o';
      if (f === 'æ') f = 'a';
      if (f === 'œ') f = 'o';
      if (f === 'ß') f = 's';
      if (f === 'ł') f = 'l';
      foldCache.set(ch, f);
    }
    return f;
  }

  function normalize(str) {
    const s = String(str ?? '');
    let out = '';
    for (let i = 0; i < s.length; i++) out += foldChar(s[i]);
    return out.toLowerCase();
  }

  /* ---------------------------- query tokens ------------------------------ */
  // Whitespace splits the words; double quotes group a phrase. That is the
  // whole query language — everything else the user types is searched as-is.
  function tokenize(query) {
    const out = [];
    const re = /"([^"]+)"|(\S+)/g;
    let m;
    while ((m = re.exec(String(query || '')))) {
      const raw = (m[1] !== undefined ? m[1] : m[2]).trim();
      if (raw) out.push(normalize(raw));
    }
    return out;
  }

  /* ---------------------------- fields ------------------------------------ */
  // Folded strings are cached per entry in a WeakMap, so re-rendering a
  // thousand rows never re-normalises anything.
  const folded = new WeakMap();
  function fields(entry) {
    let f = folded.get(entry);
    if (f) return f;
    const name = normalize(entry.name);
    const dir = normalize(entry.dir || '');
    f = { name, dir };
    folded.set(entry, f);
    return f;
  }

  /* ---------------------------- matching ---------------------------------- */
  /**
   * Every token must appear in the name or the folder path.
   * Returns the set of name indices to highlight, or null when a token misses.
   */
  function matchEntry(entry, tokens) {
    const F = fields(entry);
    const indices = [];
    for (const token of tokens) {
      let at = F.name.indexOf(token);
      if (at !== -1) {
        // Highlight every occurrence in the name — the row is what the eye reads.
        while (at !== -1) {
          for (let k = 0; k < token.length; k++) indices.push(at + k);
          at = F.name.indexOf(token, at + token.length);
        }
        continue;
      }
      if (F.dir.indexOf(token) === -1) return null;   // not in the name, not in the path
    }
    return indices;
  }

  /* ---------------------------- filters ----------------------------------- */
  const SIZE_PRESETS = {
    tiny: [{ op: '<', value: 100 * 1024 }],
    small: [{ op: '>=', value: 100 * 1024 }, { op: '<', value: 10 * 1048576 }],
    big: [{ op: '>=', value: 10 * 1048576 }, { op: '<', value: 500 * 1048576 }],
    huge: [{ op: '>=', value: 500 * 1048576 }],
  };

  function compare(op, a, b) {
    switch (op) {
      case '>': return a > b;
      case '<': return a < b;
      case '>=': return a >= b;
      case '<=': return a <= b;
      default: return a === b;
    }
  }

  /** Structured filters built by the UI — nothing here is typed by the user. */
  function passesFilters(entry, f, opts) {
    if (f) {
      for (const x of f.sizes || []) {
        if (!compare(x.op, entry.size || 0, x.value)) return false;
      }
      if (f.after && (entry.modified || 0) < f.after) return false;
      if (f.before && (entry.modified || 0) > f.before) return false;
      for (const flag of f.flags || []) {
        if (flag === 'starred' && !entry.starred) return false;
        if (flag === 'pinned' && !entry.pinned) return false;
        if (flag === 'thumb' && !entry.thumb) return false;
      }
      for (const dir of f.dirs || []) {
        const hay = normalize(entry.dir || entry.path || '');
        if (hay.indexOf(dir) === -1) return false;
      }
    }
    if (opts.showHidden === false && /(^|[\\/])\./.test(U.pathName(entry.name))) return false;
    return true;
  }

  /* ---------------------------- sorting ----------------------------------- */
  const SORTS = {
    name: (a, b) => normalize(a.name).localeCompare(normalize(b.name)),
    nameDesc: (a, b) => normalize(b.name).localeCompare(normalize(a.name)),
    date: (a, b) => (b.modified || 0) - (a.modified || 0),
    dateAsc: (a, b) => (a.modified || 0) - (b.modified || 0),
    size: (a, b) => (b.size || 0) - (a.size || 0),
    sizeAsc: (a, b) => (a.size || 0) - (b.size || 0),
    kind: (a, b) => a.kind.localeCompare(b.kind) || normalize(a.name).localeCompare(normalize(b.name)),
  };

  /* ---------------------------- engine ------------------------------------ */
  /**
   * Run a plain query over entries.
   * opts: { sort, showHidden, scopeKinds, kindsAny, filters }
   * filters: { sizes:[{op,value}], after, before, flags:[], dirs:[] }
   */
  function run(entries, query, opts = {}) {
    const t0 = performance.now();
    const tokens = tokenize(query);
    const f = opts.filters || null;
    const sort = opts.sort && SORTS[opts.sort] ? opts.sort : 'date';

    const facets = new Map();
    Object.keys(NS.kinds).forEach((k) => facets.set(k, 0));
    const matched = [];
    let scanned = 0;

    for (const entry of entries) {
      scanned++;
      if (opts.scopeKinds && !opts.scopeKinds.includes(entry.kind)) continue;
      if (!passesFilters(entry, f, opts)) continue;
      const indices = tokens.length ? matchEntry(entry, tokens) : [];
      if (indices === null) continue;
      matched.push({ entry, indices });
      facets.set(entry.kind, (facets.get(entry.kind) || 0) + 1);
    }

    // The format chip narrows the list, but the facet counts stay chip-blind
    // so the row keeps offering the other formats with honest numbers.
    const results = opts.kindsAny && opts.kindsAny.length
      ? matched.filter((h) => opts.kindsAny.includes(h.entry.kind))
      : matched;

    const cmp = SORTS[sort];
    results.sort((a, b) => cmp(a.entry, b.entry));

    const took = performance.now() - t0;
    const kindList = Array.from(facets.entries())
      .map(([kind, count]) => ({ kind, count, ...NS.kinds[kind] }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.count - a.count);

    return { results, took, scanned, facets: kindList, total: results.length, tokens };
  }

  /** Render a highlighted file name (HTML-safe). */
  function highlight(text, indices) {
    if (!text) return '';
    if (!indices || !indices.length) return U.esc(text);
    const set = new Set(indices);
    let out = '';
    let open = false;
    for (let i = 0; i < text.length; i++) {
      const on = set.has(i);
      if (on && !open) { out += '<mark>'; open = true; }
      if (!on && open) { out += '</mark>'; open = false; }
      out += U.esc(text[i]);
    }
    if (open) out += '</mark>';
    return out;
  }

  /* ------------------------- idle warm-up --------------------------------- */
  // The first query over a fresh index pays for every string fold in the
  // corpus (hundreds of ms on 50k entries). Doing that in idle slices after
  // indexing keeps the first keystroke instant instead.
  const warmState = new WeakSet();
  function warm(entries, opts = {}) {
    if (!Array.isArray(entries) || !entries.length) return Promise.resolve(0);
    if (warmState.has(entries) && !opts.force) return Promise.resolve(0);
    warmState.add(entries);
    const budget = opts.budget || 5;      // ms of work per idle slice
    let i = 0;
    const total = entries.length;
    return new Promise((resolve) => {
      const idle = window.requestIdleCallback || ((fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 24));
      const slice = (deadline) => {
        const size = Math.min(140, total - i);   // always yield between batches
        const end = i + size;
        while (i < end) fields(entries[i++]);
        if (deadline && typeof deadline.timeRemaining === 'function' && deadline.timeRemaining() < 1 && i < total) {
          return idle(slice);
        }
        if (i < total) return idle(slice);
        resolve(total);
      };
      idle(slice);
    });
  }

  NS.search = { normalize, run, highlight, warm, SORTS, tokenize, SIZE_PRESETS, _fields: fields };
})();
