const { createTtlCache } = require('./cache');

function createCacheService(options = {}) {
  const chapterPagesTtlMs = Math.max(2 * 60 * 1000, Number(options.chapterPagesTtlMs) || 15 * 60 * 1000);
  const mangaChaptersResponseTtlMs = Math.max(60 * 1000, Number(options.mangaChaptersResponseTtlMs) || 8 * 60 * 1000);

  const externalJsonCache = createTtlCache({
    ttlMs: 2 * 60 * 1000,
    maxEntries: 700
  });

  const chapterPagesCache = createTtlCache({
    ttlMs: chapterPagesTtlMs,
    maxEntries: 1500
  });

  const suwayomiSourcesCache = createTtlCache({
    ttlMs: 5 * 60 * 1000,
    maxEntries: 20
  });

  const mangaChaptersResponseCache = createTtlCache({
    ttlMs: mangaChaptersResponseTtlMs,
    maxEntries: 900
  });

  return {
    externalJsonCache,
    chapterPagesCache,
    suwayomiSourcesCache,
    mangaChaptersResponseCache
  };
}

module.exports = {
  createCacheService
};
