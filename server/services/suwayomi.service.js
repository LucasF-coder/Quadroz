function createSuwayomiService(deps = {}) {
  const {
    SUWAYOMI_API_BASE,
    SUWAYOMI_SEARCH_MAX_SOURCES,
    SUWAYOMI_SEARCH_CONCURRENCY,
    fetchJson,
    suwayomiSourcesCache,
    buildSuwayomiUrl,
    shouldIncludeSuwayomiSourceByLanguage,
    normalizeSuwayomiSource,
    runTasksWithConcurrency,
    formatSuwayomiManga,
    formatSuwayomiChapter,
    cacheSuwayomiChapterRef,
    readCachedSuwayomiChapterRef,
    db
  } = deps;

  async function fetchSuwayomiJson(pathName, query = null, options = {}) {
    const url = buildSuwayomiUrl(pathName, query);
    const cacheTtl = Math.max(1000, Number(options.ttlMs) || 90_000);
    const skipCache = options.skipCache === true;
    const cacheKey = skipCache ? '' : `suwayomi:${url}`;

    return fetchJson(url, {
      cacheKey,
      ttlMs: cacheTtl,
      timeoutMs: Math.max(2000, Number(options.timeoutMs) || 20_000),
      headers: {
        Accept: 'application/json'
      }
    });
  }

  async function fetchSuwayomiSources(language = 'all') {
    const normalizedLanguage = String(language || 'all').trim().toLowerCase() || 'all';
    const allSources = await suwayomiSourcesCache.wrap(
      'all',
      async () => {
        const payload = await fetchSuwayomiJson('/source/list', null, {
          ttlMs: 5 * 60 * 1000,
          timeoutMs: 8000
        });
        return Array.isArray(payload) ? payload : [];
      },
      5 * 60 * 1000
    );

    const mapped = allSources
      .map(normalizeSuwayomiSource)
      .filter((item) => item.id);
    const filtered = mapped.filter((item) => shouldIncludeSuwayomiSourceByLanguage(item.lang, normalizedLanguage));

    return {
      total: filtered.length,
      sources: filtered
    };
  }

  async function searchSuwayomiCatalog(query, options = {}) {
    const searchTerm = String(query || '').trim();
    const requestedSourceId = String(options.sourceId || '').trim();
    const requestedLanguage = String(options.lang || 'pt').trim().toLowerCase() || 'pt';

    // Permitir busca vazia se tivermos uma fonte ou filtros avançados (Suwayomi popular/latest de fallback)
    if (!searchTerm && !requestedSourceId) {
      return {
        query: '',
        page: 1,
        total: 0,
        results: [],
        errors: []
      };
    }

    const page = Math.max(1, Number(options.page) || 1);
    const sourcePayload = await fetchSuwayomiSources('all');
    const sourceMap = new Map(sourcePayload.sources.map((source) => [source.id, source]));

    let selectedSources;
    if (requestedSourceId) {
      const source = sourceMap.get(requestedSourceId) || {
        id: requestedSourceId,
        name: `Fonte ${requestedSourceId}`,
        lang: '',
        supportsLatest: false
      };
      selectedSources = [source];
    } else {
      selectedSources = sourcePayload.sources
        .filter((source) => shouldIncludeSuwayomiSourceByLanguage(source.lang, requestedLanguage))
        .sort((a, b) => {
          const latestDiff = Number(b.supportsLatest) - Number(a.supportsLatest);
          if (latestDiff !== 0) return latestDiff;
          return String(a.name).localeCompare(String(b.name), 'pt-BR');
        })
        .slice(0, SUWAYOMI_SEARCH_MAX_SOURCES);
    }

    const results = [];
    const errors = [];

    await runTasksWithConcurrency(selectedSources, SUWAYOMI_SEARCH_CONCURRENCY, async (source) => {
      try {
        const payload = await fetchSuwayomiJson(`/source/${encodeURIComponent(source.id)}/search`, {
          searchTerm,
          page
        }, {
          ttlMs: 60_000,
          timeoutMs: 8_000
        });

        const mangas = Array.isArray(payload?.mangaList) ? payload.mangaList : [];
        mangas.forEach((rawManga) => {
          const formatted = formatSuwayomiManga(rawManga, source);
          if (!formatted.id || !formatted.source_id) return;
          results.push(formatted);
        });
      } catch (error) {
        errors.push({
          source_id: source.id,
          error: String(error?.message || error)
        });
      }
      return null;
    });

    return {
      query: searchTerm,
      page,
      total: results.length,
      results,
      errors
    };
  }

  async function fetchSuwayomiPopularBySource(sourceId, page = 1) {
    const normalizedSourceId = String(sourceId || '').trim();
    if (!normalizedSourceId) {
      return {
        source_id: '',
        page: 1,
        has_next: false,
        total: 0,
        results: []
      };
    }

    const sourcePayload = await fetchSuwayomiSources('all');
    const source = sourcePayload.sources.find((item) => item.id === normalizedSourceId) || {
      id: normalizedSourceId,
      name: `Fonte ${normalizedSourceId}`,
      lang: '',
      supportsLatest: false
    };

    const safePage = Math.max(1, Number(page) || 1);
    const payload = await fetchSuwayomiJson(`/source/${encodeURIComponent(normalizedSourceId)}/popular/${safePage}`, null, {
      ttlMs: 90_000,
      timeoutMs: 12_000
    });
    const mangaList = Array.isArray(payload?.mangaList) ? payload.mangaList : [];
    const results = mangaList
      .map((rawManga) => formatSuwayomiManga(rawManga, source))
      .filter((item) => item.id && item.source_id);

    return {
      source_id: normalizedSourceId,
      page: safePage,
      has_next: Boolean(payload?.hasNextPage),
      total: results.length,
      results
    };
  }

  async function fetchSuwayomiLatestBySource(sourceId, page = 1) {
    const normalizedSourceId = String(sourceId || '').trim();
    if (!normalizedSourceId) {
      return {
        source_id: '',
        page: 1,
        has_next: false,
        total: 0,
        results: []
      };
    }

    const sourcePayload = await fetchSuwayomiSources('all');
    const source = sourcePayload.sources.find((item) => item.id === normalizedSourceId) || {
      id: normalizedSourceId,
      name: `Fonte ${normalizedSourceId}`,
      lang: '',
      supportsLatest: false
    };

    const safePage = Math.max(1, Number(page) || 1);
    const payload = await fetchSuwayomiJson(`/source/${encodeURIComponent(normalizedSourceId)}/latest/${safePage}`, null, {
      ttlMs: 90_000,
      timeoutMs: 12_000
    });
    const mangaList = Array.isArray(payload?.mangaList) ? payload.mangaList : [];
    const results = mangaList
      .map((rawManga) => formatSuwayomiManga(rawManga, source))
      .filter((item) => item.id && item.source_id);

    return {
      source_id: normalizedSourceId,
      page: safePage,
      has_next: Boolean(payload?.hasNextPage),
      total: results.length,
      results
    };
  }

  async function fetchSuwayomiMangaChapters(mangaExternalId, order = 'desc', options = {}) {
    const mangaId = String(mangaExternalId || '').trim();
    const normalizedOrder = String(order || 'desc').trim().toLowerCase();
    if (!mangaId) {
      return {
        manga_id: '',
        total: 0,
        chapters: []
      };
    }

    const payload = await fetchSuwayomiJson(`/manga/${encodeURIComponent(mangaId)}/chapters`, null, {
      ttlMs: 5 * 60 * 1000,
      skipCache: options.skipCache
    });
    const chapters = (Array.isArray(payload) ? payload : [])
      .map(formatSuwayomiChapter)
      .filter((chapter) => chapter.chapter_id);

    const tx = db.transaction(() => {
      chapters.forEach((chapter) => {
        if (!Number.isInteger(chapter.chapter_index)) return;
        cacheSuwayomiChapterRef(mangaId, chapter.chapter_id, chapter.chapter_index, chapter.pages);
      });
    });
    tx();

    chapters.sort((a, b) => {
      const aNumber = Number(a.index);
      const bNumber = Number(b.index);
      const aSortable = Number.isFinite(aNumber) ? aNumber : 0;
      const bSortable = Number.isFinite(bNumber) ? bNumber : 0;
      return normalizedOrder === 'asc' ? aSortable - bSortable : bSortable - aSortable;
    });

    return {
      manga_id: mangaId,
      total: chapters.length,
      chapters
    };
  }

  async function resolveSuwayomiChapterRouteIndex(mangaExternalId, chapterRef, explicitRouteIndex = null, skipCache = false) {
    const mangaId = String(mangaExternalId || '').trim();
    const ref = String(chapterRef || '').trim();

    if (explicitRouteIndex !== null && explicitRouteIndex !== undefined && explicitRouteIndex !== '') {
      const routeIndexCandidate = Number(explicitRouteIndex);
      if (Number.isInteger(routeIndexCandidate) && routeIndexCandidate >= 0) {
        return routeIndexCandidate;
      }
    }

    if (!skipCache) {
      const cached = readCachedSuwayomiChapterRef(mangaId, ref);
      if (Number.isInteger(Number(cached?.chapter_route_index)) && Number(cached.chapter_route_index) >= 0) {
        return Number(cached.chapter_route_index);
      }
    }

    const chapterPayload = await fetchSuwayomiMangaChapters(mangaId, 'desc', { skipCache });
    const chapters = Array.isArray(chapterPayload?.chapters) ? chapterPayload.chapters : [];

    let chapter = chapters.find((item) => String(item.chapter_id || '').trim() === ref);

    if (!chapter) {
      const refNumeric = Number(ref);
      if (Number.isFinite(refNumeric)) {
        chapter = chapters.find((item) => Number(item.index) === refNumeric) || null;
      }
    }

    if (!chapter || !Number.isInteger(chapter.chapter_index) || chapter.chapter_index < 0) {
      throw new Error('Chapter not found');
    }

    cacheSuwayomiChapterRef(mangaId, ref, chapter.chapter_index, chapter.pages);
    return chapter.chapter_index;
  }

  async function fetchSuwayomiChapterPages(mangaExternalId, chapterRef, options = {}) {
    const mangaId = String(mangaExternalId || '').trim();
    const ref = String(chapterRef || '').trim();
    if (!mangaId || !ref) {
      throw new Error('Invalid chapter parameters.');
    }

    let routeIndex = await resolveSuwayomiChapterRouteIndex(mangaId, ref, options.routeIndex);
    let chapterDetails;
    let lastError;

    const tryFetch = async (idx) => {
      return fetchSuwayomiJson(`/manga/${encodeURIComponent(mangaId)}/chapter/${idx}`, null, {
        ttlMs: 0,
        skipCache: true,
        timeoutMs: 15_000
      });
    };

    try {
      chapterDetails = await tryFetch(routeIndex);
    } catch (err) {
      lastError = err;
      // Se falhar (404 ou 500), tentamos re-sincronizar os capítulos e buscar pelo ref ou número
      try {
        routeIndex = await resolveSuwayomiChapterRouteIndex(mangaId, ref, null, true);
        chapterDetails = await tryFetch(routeIndex);
      } catch (err2) {
        // Se ainda falhar, tentamos uma última vez buscando o capítulo pelo número (caso o ID tenha mudado)
        try {
          const list = await fetchSuwayomiMangaChapters(mangaId, 'desc', { skipCache: true });
          const found = list.chapters.find(c => String(c.chapter_id) === ref || String(c.id) === ref);
          if (found && Number.isInteger(found.chapter_index) && found.chapter_index !== routeIndex) {
            routeIndex = found.chapter_index;
            chapterDetails = await tryFetch(routeIndex);
          } else {
            throw err2;
          }
        } catch (err3) {
          throw new Error(`O Suwayomi retornou um erro ao carregar este capítulo (Fonte: ${mangaId}, Cap: ${ref}). Detalhes: ${err.message}`);
        }
      }
    }

    if (!chapterDetails) {
      throw new Error(`O Suwayomi retornou um erro ao carregar este capítulo (Fonte: ${mangaId}, Cap: ${ref}). Detalhes: ${lastError?.message || 'Erro desconhecido'}`);
    }

    let pageCount = Number(chapterDetails?.pageCount);
    if (!Number.isFinite(pageCount) || pageCount <= 0) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          const probe = await fetch(`${SUWAYOMI_API_BASE}/manga/${encodeURIComponent(mangaId)}/chapter/${routeIndex}/page/0`, {
            signal: controller.signal,
            headers: {
              'User-Agent': 'Quadroz/1.0',
              Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
            }
          });
          if (probe.ok) {
            const updatedDetails = await fetchSuwayomiJson(`/manga/${encodeURIComponent(mangaId)}/chapter/${routeIndex}`, null, {
              ttlMs: 60_000,
              timeoutMs: 12_000,
              skipCache: true
            });
            if (updatedDetails) {
              chapterDetails = updatedDetails;
              pageCount = Number(chapterDetails?.pageCount);
            }
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        // Ignorar erro do probe
      }
    }

    if (!Number.isFinite(pageCount) || pageCount <= 0) {
      throw new Error('Pages not available for this chapter');
    }

    const safePageCount = Math.max(1, Math.round(pageCount));
    const pages = Array.from({ length: safePageCount }, (_item, index) => ({
      index: index + 1,
      url: `${SUWAYOMI_API_BASE}/manga/${encodeURIComponent(mangaId)}/chapter/${routeIndex}/page/${index}`
    }));

    cacheSuwayomiChapterRef(mangaId, ref, routeIndex, safePageCount);
    const chapterDetailsId = String(chapterDetails?.id || '').trim();
    if (chapterDetailsId && chapterDetailsId !== ref) {
      cacheSuwayomiChapterRef(mangaId, chapterDetailsId, routeIndex, safePageCount);
    }

    return {
      manga_id: mangaId,
      chapter_ref: ref,
      chapter_index: chapterDetails?.chapterNumber ?? null,
      chapter_id: chapterDetailsId || ref,
      chapter_route_index: routeIndex,
      chapter_name: String(chapterDetails?.name || '').trim(),
      total_pages: pages.length,
      pages
    };
  }

  return {
    fetchSuwayomiJson,
    fetchSuwayomiSources,
    searchSuwayomiCatalog,
    fetchSuwayomiPopularBySource,
    fetchSuwayomiLatestBySource,
    fetchSuwayomiMangaChapters,
    fetchSuwayomiChapterPages
  };
}

module.exports = {
  createSuwayomiService
};
