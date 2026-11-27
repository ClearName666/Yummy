/**
 * WatchedMatcherService — High-Speed Background Anime Resolver with Typo Tolerance
 *
 * Capabilities:
 * 1. Parses arbitrary user input: comma-separated, newline-separated, semicolon/pipe/bulleted,
 *    inline numbered lists ("1. Наруто 2. Блич"), URLs, and personal list annotations ("(10/10)").
 * 2. Tolerates Russian & English/Romaji typos, missing/swapped letters, phonetic vowel/consonant
 *    confusions ("Тетрать смерти" -> "Тетрадь смерти", "Атака тетанов" -> "Атака титанов",
 *    "Вайлет Эвергарден" -> "Вайолет Эвергарден", "Клинок расекающий демонов"), and accidental
 *    EN->RU keyboard layout ("Fnfrf nbnfyjd" -> "Атака титанов").
 * 3. Uses a cached in-memory index of top popular anime + multi-probe Yummy search + Shikimori
 *    elastic search fallback, running asynchronously in the background without blocking the UI.
 * 4. Marks genuinely unknown/unmatched items as 'not_found' so users can review or fix them.
 */

const EN_TO_RU_MAP = {
  q: 'й', w: 'ц', e: 'у', r: 'к', t: 'е', y: 'н', u: 'г', i: 'ш', o: 'щ', p: 'з', '[': 'х', ']': 'ъ',
  a: 'ф', s: 'ы', d: 'в', f: 'а', g: 'п', h: 'р', j: 'о', k: 'л', l: 'д', ';': 'ж', "'": 'э',
  z: 'я', x: 'ч', c: 'с', v: 'м', b: 'и', n: 'т', m: 'ь', ',': 'б', '.': 'ю'
};

function convertEnLayoutToRu(str) {
  const s = String(str || '');
  if (!/[a-zA-Z]/.test(s) || /[а-яА-ЯёЁ]/.test(s)) return '';
  let out = '';
  for (const ch of s) {
    const lower = ch.toLowerCase();
    if (EN_TO_RU_MAP[lower]) {
      const mapped = EN_TO_RU_MAP[lower];
      out += ch === lower ? mapped : mapped.toUpperCase();
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Clean a single raw item from list numbering, ratings, and status annotations
 */
function cleanSingleRawEntry(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';

  // Extract slug from YummyAnime or Shikimori URLs if user pasted links
  const yummyUrlMatch = s.match(/yummyani\.[a-z]+\/catalog\/item\/([a-z0-9_-]+)/i);
  if (yummyUrlMatch) {
    return yummyUrlMatch[1].replace(/[-_]+/g, ' ').trim();
  }
  const shikiUrlMatch = s.match(/shikimori\.[a-z]+\/animes\/[a-z]?\d+-([a-z0-9_-]+)/i);
  if (shikiUrlMatch) {
    return shikiUrlMatch[1].replace(/[-_]+/g, ' ').trim();
  }

  // Strip markdown checkboxes & leading bullets/numbers: "1.", "02)", "#3 -", "- [x]", "•"
  s = s
    .replace(/^\s*(?:\[[xX✓vV\s]\]\s*)?(?:[#№]?\s*\d{1,4}\s*[.):\-–—]+\s*|[-*•·▪►✓✔+]+\s*)/u, '')
    .trim();

  // Strip trailing ratings & status notes: "(10/10)", "- 9.5/10", "[просмотрено]", "— просмотрено"
  s = s
    .replace(/\s*(?:[-–—:]\s*)?(?:\(\s*\d+(?:[.,]\d+)?\s*(?:\/\s*10|из\s*10|★|\*)\s*\)|\b\d+(?:[.,]\d+)?\s*\/\s*10\b)/giu, '')
    .replace(/\s*(?:[-–—]\s*)?(?:\(|\[)?\s*(?:просмотрено|просмотрен|посмотрел[аи]?|watched|completed|done|✓|✔)\s*(?:\)|\])?\s*$/giu, '')
    .replace(/^["«„']+|["»“']+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return s;
}

/**
 * Splits arbitrary text (newlines, commas, semicolons, pipes, tabs, inline numbered lists)
 * into clean deduplicated anime query strings.
 */
function parseArbitraryAnimeInput(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];

  // Pre-split inline numbered sequences like "1. Наруто 2. Блич 3) Ван Пис"
  const preSplit = rawText.replace(/\s+(?=(?:[#№]?\d{1,3}[.)]\s+[А-ЯЁA-Z]))/gu, '\n');

  // Split by newlines, semicolons, pipes, tabs, bullets, and commas (outside «...» quotes)
  const chunks = [];
  let buf = '';
  let quoteDepth = 0;

  for (let i = 0; i < preSplit.length; i++) {
    const ch = preSplit[i];
    if (ch === '«' || ch === '"') quoteDepth = quoteDepth ? 0 : 1;
    else if (ch === '»') quoteDepth = 0;

    const isHardSep = ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || ch === '\t' || ch === '•';
    const isCommaSep = ch === ',' && quoteDepth === 0;

    if (isHardSep || isCommaSep) {
      if (buf.trim()) chunks.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) chunks.push(buf);

  const seen = new Set();
  const result = [];
  for (const rawChunk of chunks) {
    const cleaned = cleanSingleRawEntry(rawChunk);
    if (!cleaned || cleaned.length < 2) continue;
    // Ignore pure punctuation/whitespace
    if (!/[\p{L}\p{N}]/u.test(cleaned)) continue;
    const key = normalizeBasic(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

function normalizeBasic(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collapseDoubleLetters(str) {
  return str.replace(/(.)\1+/gu, '$1');
}

/**
 * Russian + Latin phonetic skeleton so common vowel/consonant confusions match cleanly:
 * e.g. "Тетрать смерти" == "Тетрадь смерти", "Атака тетанов" == "Атака титанов"
 */
function toPhoneticSkeleton(str) {
  const norm = normalizeBasic(str)
    .replace(/[ьъ]/g, '')
    .replace(/й/g, 'и')
    .replace(/[оэ]/g, 'а')
    .replace(/[еыя]/g, 'и')
    .replace(/ю/g, 'у')
    .replace(/д/g, 'т')
    .replace(/б/g, 'п')
    .replace(/з/g, 'с')
    .replace(/г/g, 'к')
    .replace(/в/g, 'ф')
    .replace(/ж/g, 'ш')
    .replace(/щ/g, 'ш');
  return collapseDoubleLetters(norm).replace(/\s+/g, '');
}

/**
 * Optimal String Alignment (Damerau-Levenshtein) similarity in [0..1]
 */
function damerauSimilarity(a, b) {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (!la || !lb) return 0;
  if (Math.abs(la - lb) > Math.max(la, lb) * 0.65) return 0;

  const dp = Array.from({ length: la + 1 }, () => new Uint16Array(lb + 1));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  const maxLen = Math.max(la, lb);
  return Math.max(0, 1 - dp[la][lb] / maxLen);
}

/**
 * Sorensen-Dice trigram/bigram similarity in [0..1]
 */
function ngramDice(a, b) {
  const s1 = ` ${a} `;
  const s2 = ` ${b} `;
  if (s1 === s2) return 1;
  if (s1.length < 3 || s2.length < 3) return damerauSimilarity(a, b);

  const n = s1.length >= 5 && s2.length >= 5 ? 3 : 2;
  const map = new Map();
  let count1 = 0;
  for (let i = 0; i <= s1.length - n; i++) {
    const gram = s1.slice(i, i + n);
    map.set(gram, (map.get(gram) || 0) + 1);
    count1++;
  }
  let intersection = 0;
  let count2 = 0;
  for (let i = 0; i <= s2.length - n; i++) {
    const gram = s2.slice(i, i + n);
    const c = map.get(gram) || 0;
    if (c > 0) {
      intersection++;
      map.set(gram, c - 1);
    }
    count2++;
  }
  return (2 * intersection) / (count1 + count2);
}

function extractNumbers(normStr) {
  return normStr.match(/\d+/g) || [];
}

function scorePair(queryNorm, candNorm) {
  if (!queryNorm || !candNorm) return 0;
  if (queryNorm === candNorm) return 1.0;

  const qNoSpace = collapseDoubleLetters(queryNorm.replace(/\s+/g, ''));
  const cNoSpace = collapseDoubleLetters(candNorm.replace(/\s+/g, ''));
  if (qNoSpace === cNoSpace && qNoSpace.length >= 3) return 0.98;

  const qSkel = toPhoneticSkeleton(queryNorm);
  const cSkel = toPhoneticSkeleton(candNorm);
  if (qSkel && qSkel === cSkel && qSkel.length >= 4) return 0.95;

  const dlRaw = damerauSimilarity(qNoSpace, cNoSpace);
  const dlSkel = qSkel && cSkel ? damerauSimilarity(qSkel, cSkel) : 0;
  const dice = ngramDice(queryNorm, candNorm);

  // Word-level fuzzy coverage (handles word reordering or partial subtitle omission)
  const qWords = queryNorm.split(' ').filter((w) => w.length >= 2);
  const cWords = candNorm.split(' ').filter((w) => w.length >= 2);
  let wordScore = 0;
  if (qWords.length > 0 && cWords.length > 0) {
    let sumBest = 0;
    for (const qw of qWords) {
      let bestW = 0;
      const qwSkel = toPhoneticSkeleton(qw);
      for (const cw of cWords) {
        const sim = Math.max(
          damerauSimilarity(collapseDoubleLetters(qw), collapseDoubleLetters(cw)),
          qwSkel.length >= 3 ? damerauSimilarity(qwSkel, toPhoneticSkeleton(cw)) * 0.97 : 0
        );
        if (sim > bestW) bestW = sim;
      }
      sumBest += bestW;
    }
    const recall = sumBest / qWords.length;
    const lenPenalty = cWords.length > qWords.length + 2
      ? Math.max(0.78, 1 - (cWords.length - qWords.length) * 0.045)
      : 1;
    wordScore = recall * lenPenalty;
  }

  let combined = Math.max(
    dlRaw * 0.62 + dice * 0.38,
    dlSkel * 0.65 + dice * 0.35,
    wordScore * 0.88 + dice * 0.12
  );

  // Season / sequel number alignment
  const qNums = extractNumbers(queryNorm);
  const cNums = extractNumbers(candNorm);
  if (qNums.length > 0) {
    const allPresent = qNums.every((n) => cNums.includes(n));
    combined += allPresent ? 0.04 : -0.10;
  } else if (cNums.length > 0) {
    // Prefer original Season 1 over Season 2/3 when user didn't write a number
    combined -= 0.045;
  }

  return Math.max(0, Math.min(1, combined));
}

function scoreCandidateAnime(queryVariants, anime) {
  if (!anime || !anime.title) return 0;
  const titles = [anime.title];
  if (Array.isArray(anime.other_titles)) {
    for (const t of anime.other_titles) {
      if (t && typeof t === 'string') titles.push(t);
    }
  }
  if (anime.anime_url) {
    titles.push(String(anime.anime_url).replace(/[-_]+/g, ' '));
  }

  let best = 0;
  for (const qv of queryVariants) {
    for (const title of titles) {
      const s = scorePair(qv, normalizeBasic(title));
      if (s > best) best = s;
      if (best >= 0.99) break;
    }
    if (best >= 0.99) break;
  }

  // Slight tie-breaker preference for TV series / Movies over specials/recaps when scores are nearly tied
  const shortType = String(anime.type?.shortname || anime.type?.alias || '').toLowerCase();
  if (best > 0.6 && /спешл|special|ova|ona/i.test(shortType) && !queryVariants.some((q) => /ova|спешл|ова/i.test(q))) {
    best -= 0.015;
  }

  return Math.max(0, Math.min(1, best));
}

function getPosterUrl(anime) {
  if (!anime) return '';
  if (typeof anime.poster === 'string') return anime.poster;
  return (
    anime.poster?.card ||
    anime.poster?.big ||
    anime.poster?.huge ||
    anime.poster?.medium ||
    anime.poster?.fullsize ||
    ''
  );
}

class WatchedMatcherService {
  constructor({ apiService, sessionStore, onStatus }) {
    this.apiService = apiService;
    this.sessionStore = sessionStore;
    this.onStatus = onStatus;
    this.popularIndex = null;
    this.popularIndexPromise = null;
    this.isProcessing = false;
    this.stats = {
      running: false,
      processed: 0,
      total: 0,
      matchedCount: 0,
      notFoundCount: 0,
      currentQuery: ''
    };
  }

  _emit(forceState = false) {
    if (typeof this.onStatus === 'function') {
      this.onStatus({
        ...this.stats,
        ...(forceState ? { sessionState: this.sessionStore.getState() } : {})
      });
    }
  }

  getStatus() {
    return { ...this.stats };
  }

  async _ensurePopularIndex() {
    if (this.popularIndex) return this.popularIndex;
    if (this.popularIndexPromise) return this.popularIndexPromise;

    this.popularIndexPromise = (async () => {
      const map = new Map();
      try {
        const pages = await Promise.allSettled([
          this.apiService.queryCatalog({ sort: 'top', limit: 100, offset: 0 }),
          this.apiService.queryCatalog({ sort: 'top', limit: 100, offset: 100 }),
          this.apiService.queryCatalog({ sort: 'views', limit: 100, offset: 0 })
        ]);
        for (const p of pages) {
          if (p.status === 'fulfilled' && Array.isArray(p.value)) {
            for (const a of p.value) {
              if (a && a.anime_id) map.set(Number(a.anime_id), a);
            }
          }
        }
      } catch (_) {}
      this.popularIndex = Array.from(map.values());
      return this.popularIndex;
    })();

    return this.popularIndexPromise;
  }

  async _queryShikimoriFallback(query) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const res = await fetch(
        `https://shikimori.one/api/animes?search=${encodeURIComponent(query)}&limit=5`,
        {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'YummyOLED-Desktop/1.1'
          },
          signal: controller.signal
        }
      );
      clearTimeout(timer);
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (_) {
      return [];
    }
  }

  /**
   * Resolves a single user query (potentially containing typos) into the best YummyAnime match.
   */
  async resolveSingleTitle(rawQuery) {
    const cleaned = cleanSingleRawEntry(rawQuery) || String(rawQuery || '').trim();
    const normPrimary = normalizeBasic(cleaned);
    if (!normPrimary || normPrimary.length < 2) {
      return { matched: false, score: 0, bestCandidate: null };
    }

    const withoutParens = normalizeBasic(cleaned.replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
    const ruLayoutFixed = normalizeBasic(convertEnLayoutToRu(cleaned));

    const queryVariants = Array.from(
      new Set([normPrimary, withoutParens, ruLayoutFixed].filter((x) => x && x.length >= 2))
    );

    const candidateMap = new Map();
    const addCandidates = (list) => {
      if (!Array.isArray(list)) return;
      for (const a of list) {
        if (a && a.anime_id && !candidateMap.has(Number(a.anime_id))) {
          candidateMap.set(Number(a.anime_id), a);
        }
      }
    };

    const getBestSoFar = () => {
      let bestAnime = null;
      let bestScore = 0;
      for (const cand of candidateMap.values()) {
        const s = scoreCandidateAnime(queryVariants, cand);
        if (s > bestScore) {
          bestScore = s;
          bestAnime = cand;
        }
      }
      return { bestAnime, bestScore };
    };

    // Stage 1: Instant in-memory scan over cached Top Popular Anime (catches heavy typos in <1ms!)
    const popList = await this._ensurePopularIndex();
    addCandidates(popList);

    // Stage 2: Direct API search on primary & keyboard-layout-fixed query
    const primarySearches = [cleaned];
    if (ruLayoutFixed && ruLayoutFixed !== normPrimary) {
      primarySearches.push(ruLayoutFixed);
    }
    if (withoutParens && withoutParens !== normPrimary && withoutParens.length >= 3) {
      primarySearches.push(withoutParens);
    }

    for (const sq of primarySearches.slice(0, 2)) {
      try {
        const res = await this.apiService.searchQuick(sq, 16, 0);
        addCandidates(res);
      } catch (_) {}
      const cur = getBestSoFar();
      if (cur.bestScore >= 0.90) {
        return { matched: true, score: cur.bestScore, bestCandidate: cur.bestAnime };
      }
    }

    // Stage 3: Token & prefix-stem probes (when one of the words has a typo, e.g. "Тетрать смерти" or "Нарута")
    let current = getBestSoFar();
    if (current.bestScore < 0.84) {
      const words = (ruLayoutFixed && !/[а-яё]/i.test(normPrimary) ? ruLayoutFixed : normPrimary)
        .split(' ')
        .filter((w) => w.length >= 3);

      const probes = new Set();
      // Individual words sorted by length descending (distinctive words first, e.g. "Эвергарден", "смерти")
      const sortedWords = [...words].sort((a, b) => b.length - a.length);
      for (const w of sortedWords.slice(0, 3)) {
        probes.add(w);
        if (w.length >= 5) {
          probes.add(w.slice(0, 4));
        } else if (w.length === 4) {
          probes.add(w.slice(0, 3));
        }
      }

      for (const probe of Array.from(probes).slice(0, 4)) {
        try {
          const res = await this.apiService.searchQuick(probe, 18, 0);
          addCandidates(res);
        } catch (_) {}
        current = getBestSoFar();
        if (current.bestScore >= 0.88) break;
      }
    }

    // Stage 4: Shikimori elastic search fallback for tricky Romaji/English/synonyms
    current = getBestSoFar();
    if (current.bestScore < 0.72) {
      const shikiItems = await this._queryShikimoriFallback(cleaned);
      for (const sh of shikiItems.slice(0, 2)) {
        const shTitles = [sh.russian, sh.name].filter(Boolean);
        const shMatchScore = Math.max(
          ...shTitles.flatMap((t) => queryVariants.map((qv) => scorePair(qv, normalizeBasic(t)))),
          0
        );
        if (shMatchScore >= 0.64 && sh.russian) {
          try {
            const yummyByRu = await this.apiService.searchQuick(sh.russian, 10, 0);
            addCandidates(yummyByRu);
            // Also include Shikimori's Russian title as an extra query variant since Shikimori validated the synonym
            queryVariants.push(normalizeBasic(sh.russian));
          } catch (_) {}
        }
      }
      current = getBestSoFar();
    }

    const ACCEPTED_THRESHOLD = 0.65;
    return {
      matched: Boolean(current.bestAnime && current.bestScore >= ACCEPTED_THRESHOLD),
      score: current.bestScore,
      bestCandidate: current.bestAnime
    };
  }

  /**
   * Parses arbitrary user text, enqueues items, and launches non-blocking background matching.
   */
  enqueueBulkText(rawText) {
    const parsedQueries = parseArbitraryAnimeInput(rawText);
    if (!parsedQueries.length) {
      return {
        enqueuedCount: 0,
        alreadyWatchedCount: 0,
        parsedCount: 0,
        sessionState: this.sessionStore.getState()
      };
    }

    const state = this.sessionStore.getState();
    const existingWatchedNorm = new Set(
      (state.watchedAnime || []).flatMap((w) => [
        normalizeBasic(w.title),
        w.matchedQuery ? normalizeBasic(w.matchedQuery) : ''
      ]).filter(Boolean)
    );

    const toQueue = [];
    let alreadyWatchedCount = 0;
    for (const q of parsedQueries) {
      if (existingWatchedNorm.has(normalizeBasic(q))) {
        alreadyWatchedCount++;
      } else {
        toQueue.push(q);
      }
    }

    const addedItems = this.sessionStore.addUnresolvedItems(toQueue);
    if (addedItems.length > 0) {
      this._kickBackgroundWorker();
    }

    return {
      enqueuedCount: addedItems.length,
      alreadyWatchedCount,
      parsedCount: parsedQueries.length,
      sessionState: this.sessionStore.getState()
    };
  }

  retryUnresolvedItem(id, updatedQuery) {
    const state = this.sessionStore.getState();
    const target = (state.unresolvedWatched || []).find((u) => u.id === id);
    if (!target) return state;

    this.sessionStore.updateUnresolvedItem(
      id,
      {
        rawQuery: updatedQuery ? String(updatedQuery).trim() : target.rawQuery,
        status: 'pending',
        reason: 'Повторный поиск в фоне...'
      },
      true
    );
    this._kickBackgroundWorker();
    return this.sessionStore.getState();
  }

  resumePendingOnStartup() {
    const pending = (this.sessionStore.getState().unresolvedWatched || []).filter(
      (u) => u.status === 'pending' || u.status === 'searching'
    );
    if (pending.length > 0) {
      for (const p of pending) {
        p.status = 'pending';
      }
      this._kickBackgroundWorker();
    }
  }

  _kickBackgroundWorker() {
    if (this.isProcessing) {
      // Recount total dynamically so progress reflects newly appended items
      const pendingCount = (this.sessionStore.getState().unresolvedWatched || []).filter(
        (u) => u.status === 'pending' || u.status === 'searching'
      ).length;
      this.stats.total = this.stats.processed + pendingCount;
      this._emit(false);
      return;
    }

    this.isProcessing = true;
    const initialPending = (this.sessionStore.getState().unresolvedWatched || []).filter(
      (u) => u.status === 'pending'
    ).length;

    this.stats = {
      running: true,
      processed: 0,
      total: initialPending,
      matchedCount: 0,
      notFoundCount: 0,
      currentQuery: ''
    };
    this._emit(true);

    setImmediate(() => {
      this._runLoop().catch((err) => {
        console.error('[WatchedMatcher] Loop error:', err.message);
        this.isProcessing = false;
        this.stats.running = false;
        this._emit(true);
      });
    });
  }

  async _runLoop() {
    const CONCURRENCY = 2;

    const processNext = async () => {
      while (true) {
        const list = this.sessionStore.getState().unresolvedWatched || [];
        const nextItem = list.find((u) => u.status === 'pending');
        if (!nextItem) break;

        nextItem.status = 'searching';
        this.stats.currentQuery = nextItem.rawQuery;
        this._emit(false);

        try {
          const result = await this.resolveSingleTitle(nextItem.rawQuery);
          if (result.matched && result.bestCandidate) {
            const a = result.bestCandidate;
            const avgRating = Number(a.rating?.average || a.rating || 0);
            const wasTypoCorrected =
              normalizeBasic(a.title) !== normalizeBasic(nextItem.rawQuery);

            this.sessionStore.removeUnresolvedItem(nextItem.id, false);
            this.sessionStore.upsertWatchedAnime(
              {
                animeId: a.anime_id,
                animeUrl: a.anime_url || '',
                title: a.title,
                matchedQuery: wasTypoCorrected ? nextItem.rawQuery : '',
                confidence: Number(result.score.toFixed(2)),
                poster: getPosterUrl(a),
                year: a.year || null,
                type: a.type?.shortname || a.type?.name || '',
                rating: avgRating > 0 ? avgRating.toFixed(1) : null,
                totalEpisodes: a.episodes?.count || a.episodes?.aired || 0,
                source: 'import'
              },
              false
            );
            this.stats.matchedCount++;
          } else {
            let bestGuess = null;
            if (result.bestCandidate && result.score >= 0.43) {
              const g = result.bestCandidate;
              const gr = Number(g.rating?.average || g.rating || 0);
              bestGuess = {
                animeId: g.anime_id,
                animeUrl: g.anime_url || '',
                title: g.title,
                poster: getPosterUrl(g),
                year: g.year || null,
                type: g.type?.shortname || g.type?.name || '',
                rating: gr > 0 ? gr.toFixed(1) : null,
                totalEpisodes: g.episodes?.count || g.episodes?.aired || 0
              };
            }
            this.sessionStore.updateUnresolvedItem(
              nextItem.id,
              {
                status: 'not_found',
                reason: 'Не удалось однозначно найти в каталоге — проверьте название',
                bestGuess
              },
              false
            );
            this.stats.notFoundCount++;
          }
        } catch (err) {
          this.sessionStore.updateUnresolvedItem(
            nextItem.id,
            {
              status: 'not_found',
              reason: `Ошибка сети при поиске: ${err.message}`
            },
            false
          );
          this.stats.notFoundCount++;
        }

        this.stats.processed++;
        const remaining = (this.sessionStore.getState().unresolvedWatched || []).filter(
          (u) => u.status === 'pending' || u.status === 'searching'
        ).length;
        this.stats.total = this.stats.processed + remaining;
        this._emit(true);
      }
    };

    await Promise.all(Array.from({ length: CONCURRENCY }, () => processNext()));

    this.sessionStore.saveNow();
    this.isProcessing = false;
    this.stats.running = false;
    this.stats.currentQuery = '';
    this._emit(true);
  }
}

module.exports = {
  WatchedMatcherService,
  parseArbitraryAnimeInput,
  scoreCandidateAnime,
  normalizeBasic,
  toPhoneticSkeleton
};
