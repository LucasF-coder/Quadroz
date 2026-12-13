function createMangaService(deps = {}) {
  const {
    mangaRepository,
    parseCategoriesString,
    buildImageProxyUrl,
    normalizeMangaTitleKey,
    normalizeGenreToken,
    areEquivalentByGenreAndDescription,
    normalizeExternalImageUrl,
    normalizeStatusLabel,
    normalizeTesteSourceLanguage,
    isNsfwCategoryName,
    extractAlternativeTitlesFromRawPayload,
    saveMangaAliases,
    getUserNsfwProtection,
    buildSavedCatalogWhereParts,
    buildChapterReadySourceExistsClause,
    buildExcludedBannedMangasClause,
    getNsfwBlockedGenres,
    appendLanguageFilter
  } = deps;
  const MATCH_THRESHOLD = Math.max(40, Math.min(95, Number(process.env.MANGA_MATCH_THRESHOLD) || 70));
  const CRIMINAL_GENRE_TOKENS = [
    'pedophilia', 'pedo', 'bestiality', 'bestialismo', 'zoophilia', 'zoofilia',
    'rape', 'estupro', 'necrophilia', 'necrofilia'
  ];
  const NSFW_GENRE_TOKENS = new Set([
    'hentai', 'smut', 'ecchi', 'erotic', 'porn', '18', 'yaoi', 'yuri', 'doujin',
    'nsfw', 'uncensored', 'ahegao', 'bukkake', 'gokkun', 'nakadashi', 'deepthroat',
    'paizuri', 'futanari', 'futa', 'shemale', 'dickgirl', 'threesome', 'mind break',
    'sale male', 'sale female', 'male sale', 'female sale',
    'mind control', 'defloration', 'impregnation', 'netorare', 'ntr', 'rimjob',
    'sexual violence', 'anal intercourse', 'double penetration', 'double vaginal',
    'breast feeding', 'lactation', 'incest', 'rape', 'sex toys',
    'loli', 'lolicon', 'shota', 'shotacon'
  ]);

  function normalizeGenreForStorage(value) {
    if (typeof normalizeGenreToken === 'function') {
      return normalizeGenreToken(value);
    }
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function matchesNsfwToken(normalizedGenre, token) {
    const normalized = String(normalizedGenre || '').trim();
    const target = String(token || '').trim();
    if (!normalized || !target) return false;
    if (normalized === target) return true;
    if (target.includes(' ')) return normalized.includes(target);
    return ` ${normalized} `.includes(` ${target} `);
  }

  function buildUniqueMangaTitle(baseTitle, externalId) {
    const fallback = `Manga ${externalId || Date.now()}`;
    const normalized = String(baseTitle || '').trim();
    const safeBase = normalized || fallback;
    let candidate = safeBase.slice(0, 200);
    let suffix = 2;

    while (mangaRepository.findMangaByExactTitle(candidate)) {
      const nextSuffix = ` (${suffix})`;
      const maxBaseLength = Math.max(1, 200 - nextSuffix.length);
      candidate = `${safeBase.slice(0, maxBaseLength)}${nextSuffix}`;
      suffix += 1;
    }

    return candidate;
  }

  function serializeMangaRow(row) {
    const genres = parseCategoriesString(row.genres ?? row.categories);
    const categories = parseCategoriesString(row.user_categories);
    const aliases = parseCategoriesString(row.search_aliases);

    const availableLanguages = String(row.languages || '')
      .split(',')
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l && l !== 'unknown');

    return {
      id: row.id,
      title: row.title,
      description: row.description,
      author: row.author,
      coverUrl: buildImageProxyUrl(row.cover_url) || row.cover_url,
      totalChapters: row.total_chapters,
      favoriteCount: row.favorite_count || 0,
      isFavorited: Boolean(row.is_favorited),
      inLibrary: Boolean(row.in_library),
      publicationStatus: row.publication_status || 'unknown',
      sourceLang: row.source_lang || '',
      availableLanguages: availableLanguages.length > 0 ? availableLanguages : (row.source_lang ? [row.source_lang] : []),
      chaptersConsistent: row.chapters_consistent === 1,
      genres,
      categories,
      aliases,
      isNsfw: row.is_nsfw === 1
    };
  }

  function dedupeMangaItems(list) {
    const output = [];
    const seenTitles = new Set();

    for (const item of Array.isArray(list) ? list : []) {
      const titleKey = normalizeMangaTitleKey(item?.title);
      if (titleKey && seenTitles.has(titleKey)) {
        // Already have the same title, eliminate repetition.
        // eslint-disable-next-line no-continue
        continue;
      }

      const repeatedByContent = output.some((existing) => areEquivalentByGenreAndDescription(existing, item));
      if (repeatedByContent) {
        // Same manga with alternative title, avoid duplicate in list.
        // eslint-disable-next-line no-continue
        continue;
      }

      if (titleKey) seenTitles.add(titleKey);
      output.push(item);
    }

    return output;
  }

  function normalizeForScore(value) {
    return normalizeMangaTitleKey(String(value || '').trim());
  }

  function levenshtein(a, b) {
    const source = String(a || '');
    const target = String(b || '');
    const m = source.length;
    const n = target.length;
    if (m === 0) return n;
    if (n === 0) return m;

    const prev = Array.from({ length: n + 1 }, (_v, index) => index);
    const curr = new Array(n + 1).fill(0);

    for (let i = 1; i <= m; i += 1) {
      curr[0] = i;
      for (let j = 1; j <= n; j += 1) {
        const cost = source[i - 1] === target[j - 1] ? 0 : 1;
        curr[j] = Math.min(
          prev[j] + 1,
          curr[j - 1] + 1,
          prev[j - 1] + cost
        );
      }
      for (let j = 0; j <= n; j += 1) {
        prev[j] = curr[j];
      }
    }

    return prev[n];
  }

  function titleSimilarity(a, b) {
    const left = normalizeForScore(a);
    const right = normalizeForScore(b);
    if (!left || !right) return 0;
    if (left === right) return 1;
    const distance = levenshtein(left, right);
    return Math.max(0, 1 - (distance / Math.max(left.length, right.length)));
  }

  function normalizeAuthor(author) {
    const normalized = normalizeForScore(author)
      .replace(/\b(autor|author|desconhecido|unknown|artista|arte|artist|art)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const parts = normalized.split(' ').filter(Boolean);
    return Array.from(new Set(parts)).join(' ');
  }

  function extractIncomingGenres(rawManga) {
    const rawGenres = [
      ...(Array.isArray(rawManga?.genre) ? rawManga.genre : []),
      ...(Array.isArray(rawManga?.genres) ? rawManga.genres : []),
      ...(Array.isArray(rawManga?.tags) ? rawManga.tags : [])
    ];

    const unique = [];
    const seen = new Set();
    rawGenres.forEach((entry) => {
      const normalized = normalizeGenreForStorage(entry);
      if (!normalized || seen.has(normalized)) return;
      seen.add(normalized);
      unique.push(normalized.slice(0, 60));
    });
    return unique;
  }

  function hasNsfwSymbolGenre(rawManga) {
    const rawGenres = [
      ...(Array.isArray(rawManga?.genre) ? rawManga.genre : []),
      ...(Array.isArray(rawManga?.genres) ? rawManga.genres : []),
      ...(Array.isArray(rawManga?.tags) ? rawManga.tags : [])
    ];
    return rawGenres.some((entry) => /[♀♂◊]/.test(String(entry || '')));
  }

  function hasCriminalGenre(genres = []) {
    return genres.some((genre) => {
      const normalized = normalizeForScore(genre);
      return CRIMINAL_GENRE_TOKENS.some((token) => normalized.includes(token));
    });
  }

  function hasNsfwGenre(genres = []) {
    return genres.some((genre) => {
      const normalized = normalizeGenreForStorage(genre);
      for (const token of NSFW_GENRE_TOKENS) {
        if (matchesNsfwToken(normalized, token)) return true;
      }
      return false;
    });
  }

  function scoreMangaSimilarity(incoming, existing) {
    let score = 0;

    const titleScore = titleSimilarity(incoming.normalizedTitle, existing.normalizedTitle);
    score += titleScore * 35;

    const inAuthor = normalizeAuthor(incoming.author);
    const exAuthor = normalizeAuthor(existing.author);
    const bothUnknown = !inAuthor && !exAuthor;
    if (bothUnknown) {
      score += 0;
    } else if (!inAuthor || !exAuthor) {
      score += 6;
    } else if (inAuthor === exAuthor) {
      score += 30;
    } else if (titleSimilarity(inAuthor, exAuthor) >= 0.85) {
      score += 22;
    } else {
      score -= 20;
    }

    const inGenres = new Set((incoming.genres || []).map((genre) => normalizeForScore(genre)).filter(Boolean));
    const exGenres = new Set((existing.genres || []).map((genre) => normalizeForScore(genre)).filter(Boolean));
    if (inGenres.size > 0 && exGenres.size > 0) {
      const intersection = Array.from(inGenres).filter((genre) => exGenres.has(genre)).length;
      const union = new Set([...inGenres, ...exGenres]).size;
      const jaccard = union > 0 ? intersection / union : 0;
      score += jaccard * 25;

      const inIsNsfw = Array.from(inGenres).some((genre) => Array.from(NSFW_GENRE_TOKENS).some((token) => matchesNsfwToken(genre, token)));
      const exIsNsfw = Array.from(exGenres).some((genre) => Array.from(NSFW_GENRE_TOKENS).some((token) => matchesNsfwToken(genre, token)));
      if (inIsNsfw !== exIsNsfw) {
        score -= 35;
      }
    }

    const incomingChapters = Math.max(0, Number(incoming.totalChapters) || 0);
    const existingChapters = Math.max(0, Number(existing.totalChapters) || 0);
    if (incomingChapters > 0 && existingChapters > 0) {
      const diff = Math.abs(incomingChapters - existingChapters);
      if (diff === 0) score += 20;
      else if (diff <= 2) score += 18;
      else if (diff <= 5) score += 14;
      else if (diff <= 10) score += 10;
      else if (diff <= 20) score += 6;
      else {
        const ratio = Math.min(incomingChapters, existingChapters) / Math.max(incomingChapters, existingChapters);
        score += Math.round(ratio * 4);
        if (ratio < 0.25) score -= 10;
      }
    }

    const inLang = normalizeForScore(incoming.lang);
    const exLang = normalizeForScore(existing.lang);
    if (inLang && exLang) {
      if (inLang === exLang) {
        score += 10;
      } else if (new Set(['pt br', 'pt', 'en', 'es']).has(inLang) && new Set(['pt br', 'pt', 'en', 'es']).has(exLang)) {
        score += 6;
      }
    }

    if (titleScore < 0.45 && (!inAuthor || !exAuthor || inAuthor !== exAuthor)) {
      score -= 20;
    }

    return Math.max(0, Math.min(100, Math.round(score)));
  }

  function findBestMatchCandidate(incoming) {
    const candidates = mangaRepository.listMangaMatchCandidates(incoming.normalizedTitle, incoming.title, 30);
    if (!Array.isArray(candidates) || candidates.length === 0) return null;

    let best = null;
    candidates.forEach((candidate) => {
      const score = scoreMangaSimilarity(incoming, {
        normalizedTitle: candidate.normalized_title || candidate.title || '',
        author: candidate.author || '',
        genres: parseCategoriesString(candidate.genres),
        totalChapters: candidate.total_chapters || 0,
        lang: candidate.source_lang || ''
      });
      if (!best || score > best.score) {
        best = { mangaId: Number(candidate.id), score };
      }
    });

    if (!best || !Number.isInteger(best.mangaId) || best.mangaId < 1) return null;
    if (best.score < MATCH_THRESHOLD) return null;
    return best;
  }

  function upsertSuwayomiManga(rawManga, sourceLang = '') {
    const externalId = String(rawManga?.id || '').trim();
    const sourceId = String(rawManga?.source_id || '').trim();
    if (!externalId || !sourceId) return null;

    const sourceUrl = `suwayomi://source/${sourceId}`;
    const sourceName = String(rawManga?.source_name || `Suwayomi ${sourceId}`).trim();
    const normalizedTitle = normalizeMangaTitleKey(rawManga?.title);
    const title = String(rawManga?.title || '').trim();
    const genres = extractIncomingGenres(rawManga);
    if (genres.length === 0) {
      if (sourceId === '1639829368022947378') {
        genres.push('hq');
      } else {
        return null;
      }
    }
    if (hasCriminalGenre(genres)) return null;

    // Check for chapters
    const chapters = rawManga?.chapters || [];
    if (chapters.length === 0) return null;

    const description = String(rawManga?.description || '').trim() || 'No description available.';
    const author = String(rawManga?.author || '').trim() || 'Unknown author';
    const coverUrl = normalizeExternalImageUrl(rawManga?.cover || '');
    const publicationStatus = normalizeStatusLabel(rawManga?.status);
    const normalizedSourceLang = normalizeTesteSourceLanguage(sourceLang || rawManga?.lang || '');

    const existingOrigin = mangaRepository.findOriginMangaBySourceAndExternalId(sourceUrl, externalId);

    let mangaId = Number(existingOrigin?.manga_id || 0);
    if (!Number.isInteger(mangaId) || mangaId < 1) {
      const best = findBestMatchCandidate({
        title,
        normalizedTitle,
        author,
        genres,
        totalChapters: Number(rawManga?.totalChapters || rawManga?.chapterCount || rawManga?.chapters || 0),
        lang: normalizedSourceLang
      });
      if (best) {
        mangaId = best.mangaId;
      }
    }

    let effectiveTitle = title;
    if (!Number.isInteger(mangaId) || mangaId < 1) {
      const uniqueTitle = buildUniqueMangaTitle(title, externalId);
      effectiveTitle = uniqueTitle;
      const insert = mangaRepository.insertManga({
        title: uniqueTitle,
        normalizedTitle: normalizedTitle || normalizeMangaTitleKey(uniqueTitle),
        description,
        author,
        coverUrl: coverUrl || null,
        publicationStatus,
        sourceLang: normalizedSourceLang || null
      });
      mangaId = Number(insert.lastInsertRowid);
    } else {
      const existing = mangaRepository.findMangaTitleById(mangaId);
      if (existing && existing.title !== title) {
        const collision = mangaRepository.findMangaByExactTitle(title);
        if (collision && collision.id !== mangaId) {
          effectiveTitle = existing.title;
        }
      }
    }

    if (!Number.isInteger(mangaId) || mangaId < 1) return null;

    const genreHasNsfw =
      hasNsfwSymbolGenre(rawManga)
      || hasNsfwGenre(genres)
      || genres.some((genre) => isNsfwCategoryName(genre));

    mangaRepository.updateMangaFromSuwayomi({
      mangaId,
      title: effectiveTitle,
      normalizedTitle,
      description,
      author,
      coverUrl,
      publicationStatus,
      sourceLang: normalizedSourceLang,
      isNsfw: genreHasNsfw ? 1 : 0
    });
    mangaRepository.replaceMangaCategories(mangaId, genres);

    if (normalizedSourceLang) {
      mangaRepository.insertMangaLanguageIfMissing(mangaId, normalizedSourceLang);
    }

    mangaRepository.upsertMangaOrigin(mangaId, sourceName, sourceUrl, externalId);
    const runtimeAliases = extractAlternativeTitlesFromRawPayload(rawManga, 24);
    if (runtimeAliases.length > 0) {
      saveMangaAliases(mangaId, runtimeAliases, 'suwayomi-runtime');
    }
    return mangaId;
  }

  const GENERIC_RECOMMEND_GENRES = new Set([
    'manga', 'manhwa', 'manhua', 'web comic', 'webtoon', 'long strip', 'full color', 'adaptation', 'japanese', 'japones', 'korean', 'chinese'
  ]);

  function buildUserTasteProfile(userId, genreStats) {
    const signals = typeof mangaRepository.getUserTasteSignals === 'function'
      ? mangaRepository.getUserTasteSignals(userId)
      : [];

    const interactedIds = new Set();
    const genreWeights = new Map();
    const authorWeights = new Map();
    const statusWeights = new Map();
    const seedMangas = [];

    const nowMs = Date.now();
    const totalDocs = Math.max(1, Number(genreStats?.totalMangas) || 1);
    const docFreq = genreStats?.genreDocFreq || new Map();

    const getIdf = (genre) => {
      const df = Number(docFreq.get(genre)) || 1;
      const base = Math.log((totalDocs + 1) / (df + 1)) + 1.0;
      return GENERIC_RECOMMEND_GENRES.has(genre) ? base * 0.25 : base;
    };

    for (const row of signals) {
      const mangaId = Number(row.manga_id);
      if (!Number.isInteger(mangaId) || mangaId < 1) continue;
      interactedIds.add(mangaId);

      // Peso comportamental combinado: favoritos > biblioteca > profundidade de leitura > comentários/bookmarks
      let weight = 0;
      if (row.is_favorited) weight += 5.0;
      if (row.in_library) weight += 3.0;
      if (row.max_chapter_read !== null && row.max_chapter_read !== undefined) {
        const chNum = Math.max(1, Number(row.max_chapter_read) || 1);
        weight += 1.4 + Math.min(3.2, Math.log2(1 + chNum) * 0.65);
      }
      if (Number(row.comments_count) > 0) weight += Math.min(2.0, Number(row.comments_count) * 1.0);
      if (Number(row.bookmarks_count) > 0) weight += Math.min(1.5, Number(row.bookmarks_count) * 0.75);
      if (weight <= 0) weight = 1.0;

      // Decaimento temporal: o que o usuário leu recentemente pesa mais
      if (row.last_read_at) {
        const readMs = Date.parse(String(row.last_read_at).replace(' ', 'T') + 'Z');
        if (Number.isFinite(readMs)) {
          const daysAgo = Math.max(0, (nowMs - readMs) / (1000 * 60 * 60 * 24));
          if (daysAgo <= 7) weight *= 1.35;
          else if (daysAgo <= 30) weight *= 1.15;
          else if (daysAgo > 120) weight *= 0.85;
        }
      }

      const genres = parseCategoriesString(row.genres).map((g) => g.toLowerCase());
      for (const g of genres) {
        genreWeights.set(g, (genreWeights.get(g) || 0) + (weight * getIdf(g)));
      }

      const normAuthor = normalizeAuthor(row.author);
      if (normAuthor && normAuthor.length >= 3) {
        authorWeights.set(normAuthor, (authorWeights.get(normAuthor) || 0) + weight);
      }

      const pubStatus = normalizeStatusLabel(row.publication_status);
      if (pubStatus && pubStatus !== 'unknown') {
        statusWeights.set(pubStatus, (statusWeights.get(pubStatus) || 0) + weight);
      }

      seedMangas.push({
        id: mangaId,
        title: String(row.title || '').trim(),
        weight,
        genres: new Set(genres.filter((g) => !GENERIC_RECOMMEND_GENRES.has(g)))
      });
    }

    // Normaliza vetores para [0, 1]
    const normalizeMap = (map) => {
      let maxVal = 0;
      for (const v of map.values()) if (v > maxVal) maxVal = v;
      if (maxVal <= 0) return map;
      for (const [k, v] of map.entries()) map.set(k, v / maxVal);
      return map;
    };

    normalizeMap(genreWeights);
    normalizeMap(authorWeights);
    normalizeMap(statusWeights);
    seedMangas.sort((a, b) => b.weight - a.weight);

    const topGenres = Array.from(genreWeights.entries())
      .filter(([g]) => !GENERIC_RECOMMEND_GENRES.has(g))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([g]) => g);

    return {
      hasSignals: signals.length > 0 && genreWeights.size > 0,
      signalCount: signals.length,
      interactedIds,
      genreWeights,
      authorWeights,
      statusWeights,
      seedMangas: seedMangas.slice(0, 10),
      topGenres,
      getIdf
    };
  }

  function formatGenreLabel(genre) {
    return String(genre || '')
      .split(' ')
      .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : ''))
      .join(' ');
  }

  function buildRecommendedMangas(userId, limit = 16, random = false, offset = 0, language = '') {
    const targetLimit = Math.max(1, Math.min(40, Number(limit) || 16));
    const targetUserId = Number(userId);
    const validUserId = Number.isInteger(targetUserId) && targetUserId > 0 ? targetUserId : null;
    const nsfwLevel = validUserId ? getUserNsfwProtection(validUserId) : 1;

    const baseWhereParts = buildSavedCatalogWhereParts('m').concat([
      buildChapterReadySourceExistsClause('m'),
      buildExcludedBannedMangasClause('m')
    ]);
    const baseWhereParams = [];

    if (typeof appendLanguageFilter === 'function' && language && language !== 'all') {
      appendLanguageFilter(baseWhereParts, baseWhereParams, language, 'm');
    }

    // Filtro NSFW 3 niveis
    if (nsfwLevel < 3) {
      baseWhereParts.push('(m.is_nsfw = 0 OR m.is_nsfw IS NULL)');
      const blocked = getNsfwBlockedGenres(nsfwLevel);
      if (blocked.length > 0) {
        baseWhereParts.push(`NOT EXISTS (SELECT 1 FROM manga_categories mc_nsfw JOIN categories c_nsfw ON c_nsfw.id = mc_nsfw.category_id WHERE mc_nsfw.manga_id = m.id AND (${blocked.map(() => "(' ' || lower(c_nsfw.name) || ' ') LIKE ?").join(' OR ')}))`);
        baseWhereParams.push(...blocked.map((token) => `% ${token} %`));
      }
    }

    const genreStats = typeof mangaRepository.getCatalogGenreStats === 'function'
      ? mangaRepository.getCatalogGenreStats()
      : { totalMangas: 1, genreDocFreq: new Map() };
    const taste = validUserId ? buildUserTasteProfile(validUserId, genreStats) : { hasSignals: false, interactedIds: new Set(), topGenres: [] };

    // Busca pool amplo de candidatos para o motor de recomendação pontuar e diversificar
    const candidatePoolLimit = Math.max(200, Math.min(450, (offset + targetLimit) * 6));
    const rows = mangaRepository.listRecommendedMangaRows({
      userId: validUserId || -1,
      whereClause: baseWhereParts.join(' AND '),
      whereParams: baseWhereParams,
      random: !taste.hasSignals && random,
      targetLimit,
      candidatePoolLimit,
      offset: 0
    });

    const serialized = dedupeMangaItems(rows.map((row) => serializeMangaRow(row)));
    if (!taste.hasSignals) {
      // Cold-start: mistura popularidade com diversidade
      const pool = serialized.map((item) => ({
        ...item,
        recommendationReason: item.favoriteCount > 0 ? 'Popular no catálogo' : 'Descoberta para você',
        matchScore: null
      }));
      if (random) {
        for (let i = pool.length - 1; i > 0; i -= 1) {
          const j = Math.floor(Math.random() * (i + 1));
          [pool[i], pool[j]] = [pool[j], pool[i]];
        }
      }
      return {
        mangas: pool.slice(offset, offset + targetLimit),
        mode: 'discovery',
        profileSummary: null
      };
    }

    // Exclui mangás já lidos/favoritados (se houver candidatos suficientes)
    const unseen = serialized.filter((item) => !taste.interactedIds.has(Number(item.id)));
    const candidates = unseen.length >= targetLimit ? unseen : serialized;

    const scored = candidates.map((item) => {
      const itemGenres = (item.genres || []).map((g) => g.toLowerCase());
      const nonGenericGenres = itemGenres.filter((g) => !GENERIC_RECOMMEND_GENRES.has(g));

      // 1. Similaridade ponderada de gêneros (TF-IDF + normalização pelo tamanho da lista)
      let genreSum = 0;
      const matchedGenres = [];
      for (const g of itemGenres) {
        const aff = taste.genreWeights.get(g) || 0;
        if (aff > 0) {
          genreSum += aff * taste.getIdf(g);
          if (!GENERIC_RECOMMEND_GENRES.has(g)) {
            matchedGenres.push({ genre: g, score: aff });
          }
        }
      }
      const normFactor = Math.sqrt(Math.max(1, nonGenericGenres.length || itemGenres.length));
      const genreScore = Math.min(68, (genreSum / normFactor) * 28);

      // 2. Afinidade por autor
      const normAuthor = normalizeAuthor(item.author);
      const authorAff = normAuthor ? (taste.authorWeights.get(normAuthor) || 0) : 0;
      const authorScore = authorAff * 24;

      // 3. Afinidade por status + popularidade
      const statusAff = taste.statusWeights.get(normalizeStatusLabel(item.publicationStatus)) || 0;
      const statusScore = statusAff * 5;
      const popScore = Math.min(10, Math.log2(1 + (Number(item.favoriteCount) || 0)) * 2.5);

      const rawScore = genreScore + authorScore + statusScore + popScore;
      const matchPercent = Math.max(45, Math.min(99, Math.round(40 + rawScore * 0.62)));

      // Gera explicação humana ("Por que recomendamos")
      matchedGenres.sort((a, b) => b.score - a.score);
      let bestSeed = null;
      let bestSeedOverlap = 0;
      for (const seed of taste.seedMangas) {
        let overlap = 0;
        for (const g of nonGenericGenres) {
          if (seed.genres.has(g)) overlap += 1;
        }
        if (overlap > bestSeedOverlap) {
          bestSeedOverlap = overlap;
          bestSeed = seed;
        }
      }

      let recommendationReason = 'Descoberta para você';
      if (authorAff >= 0.4 && item.author) {
        recommendationReason = `Mesmo autor: ${item.author}`;
      } else if (bestSeed && bestSeedOverlap >= 2) {
        const topTwo = matchedGenres.slice(0, 2).map((x) => formatGenreLabel(x.genre)).join(' & ');
        recommendationReason = `Baseado em ${bestSeed.title.slice(0, 28)}${topTwo ? ` • ${topTwo}` : ''}`;
      } else if (matchedGenres.length > 0) {
        const topTwo = matchedGenres.slice(0, 2).map((x) => formatGenreLabel(x.genre)).join(' & ');
        recommendationReason = `Seu perfil: ${topTwo}`;
      }

      // Jitter controlado quando random=1 para variar recomendações mantendo alta afinidade
      const jitter = random ? (0.86 + Math.random() * 0.28) : 1.0;

      return {
        item: {
          ...item,
          recommendationReason,
          matchScore: rawScore >= 12 ? matchPercent : null
        },
        rankScore: rawScore * jitter,
        rawScore
      };
    });

    scored.sort((a, b) => b.rankScore - a.rankScore);

    // 80% recomendações personalizadas de alta afinidade + 20% exploração (serendipidade)
    const personalizedTarget = Math.max(1, Math.round(targetLimit * 0.8));
    const explorationTarget = targetLimit - personalizedTarget;

    const topPersonalized = scored.slice(offset, offset + personalizedTarget).map((s) => s.item);
    const chosenIds = new Set(topPersonalized.map((m) => m.id));

    const explorationPool = scored
      .slice(Math.min(scored.length, personalizedTarget + 10))
      .filter((s) => !chosenIds.has(s.item.id))
      .map((s) => ({
        ...s.item,
        recommendationReason: 'Descoberta fora do habitual'
      }));

    for (let i = explorationPool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [explorationPool[i], explorationPool[j]] = [explorationPool[j], explorationPool[i]];
    }

    const combined = [...topPersonalized, ...explorationPool.slice(0, explorationTarget)];

    return {
      mangas: combined.slice(0, targetLimit),
      mode: 'ai_personalized',
      profileSummary: {
        signalsUsed: taste.signalCount,
        topGenres: taste.topGenres.map(formatGenreLabel)
      }
    };
  }

  return {
    upsertSuwayomiManga,
    serializeMangaRow,
    dedupeMangaItems,
    buildRecommendedMangas
  };
}

module.exports = {
  createMangaService
};
