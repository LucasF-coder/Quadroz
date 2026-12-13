require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { spawn } = require('child_process');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { sanitize } = require('./utils/security');
const {
  normalizeLanguageCode,
  parseBooleanLike,
  normalizeIpAddress,
  normalizeGenreToken
} = require('./utils/normalize');

const globalLimiter = rateLimit({
  windowMs: 60_000,
  max: 300,
  message: { error: 'Too many requests. Try again in 1 minute.' }
});

const { db, initDb } = require('./db');
const { signToken } = require('./auth');
const { requireAuth, attachOptionalUser, requireAdmin } = require('./middleware');
const { startDailySyncScheduler, runSync, getSyncStatus, stopSync } = require('./scheduler');
const { createApp } = require('./app');
const { createCacheService } = require('./services/cache.service');
const { createSuwayomiService } = require('./services/suwayomi.service');
const { createSecurityMiddleware } = require('./middlewares/security.middleware');
const { createMangaRepository } = require('./repositories/manga.repository');
const { createMangaService } = require('./services/manga.service');
const { registerAuthRoutes } = require('./routes/auth.routes');
const { registerMangaRoutes } = require('./routes/manga.routes');
const { registerProfileRoutes, buildAvatarUrl } = require('./routes/profile.routes');
const { health } = require('./controllers/health-controller');

const PORT = process.env.PORT || 3000;
const PROFILE_LANGUAGES = new Set(['pt-br', 'en', 'es']);
const REPORT_STATUSES = new Set(['open', 'in_review', 'resolved', 'dismissed']);
const FEEDBACK_STATUSES = new Set(['new', 'reviewing', 'resolved', 'archived']);
const SUWAYOMI_BASE = String(process.env.SUWAYOMI_BASE || 'http://127.0.0.1:4567').replace(/\/+$/, '');
const SUWAYOMI_API_BASE = `${SUWAYOMI_BASE}/api/v1`;
const SUWAYOMI_PT_LANGS = new Set(['pt', 'pt-br', 'pt_br']);
const SUPPORTED_DETAIL_LANGUAGES = new Set(['pt-br', 'en', 'es']);
const SUWAYOMI_SEARCH_MAX_SOURCES = Math.max(4, Number(process.env.SUWAYOMI_SEARCH_MAX_SOURCES) || 12);
const SUWAYOMI_SEARCH_CONCURRENCY = Math.max(2, Number(process.env.SUWAYOMI_SEARCH_CONCURRENCY) || 6);
const SUWAYOMI_DETAIL_SEARCH_DEFAULT_CANDIDATES = Math.max(2, Number(process.env.SUWAYOMI_DETAIL_SEARCH_DEFAULT_CANDIDATES) || 4);
const SUWAYOMI_DETAIL_SEARCH_EXPANDED_CANDIDATES = Math.max(
  SUWAYOMI_DETAIL_SEARCH_DEFAULT_CANDIDATES,
  Number(process.env.SUWAYOMI_DETAIL_SEARCH_EXPANDED_CANDIDATES) || 8
);
const SUWAYOMI_NSFW_SOURCE_KEYWORDS = [
  '3hentai', 'hentai', 'doujin', 'nsfw', 'adult', 'porn', 'r18', 'r-18',
  'luscious', 'ecchi', 'smut', 'erotic', 'yaoi', 'yuri'
];
const NSFW_MARKER_REGEX = /[♀♂◊]/;
const NSFW_EXTRA_GENRE_TOKENS = [
  'ahegao', 'areolae', 'big ass', 'big breasts', 'big penis', 'breast feeding',
  'cervix penetration', 'defloration', 'dilf', 'double vaginal', 'feminization',
  'ffm threesome', 'mmf threesome', 'gokkun', 'impregnation', 'nakadashi',
  'phone sex', 'prostitution', 'rimjob', 'schoolgirl uniform', 'sex toys',
  'shemale', 'dickgirl', 'squirting', 'x ray', 'tomgirl', 'armpit sex',
  'anal intercourse', 'mind break', 'mind control'
];
const ENABLE_MANGADEX_FALLBACK = String(process.env.ENABLE_MANGADEX_FALLBACK || '0').trim() === '1';
const CHAPTER_PAGES_CACHE_TTL_MS = Math.max(2 * 60 * 1000, Number(process.env.CHAPTER_PAGES_CACHE_TTL_MS) || 15 * 60 * 1000);
const MANGA_CHAPTERS_RESPONSE_CACHE_TTL_MS = Math.max(
  60 * 1000,
  Number(process.env.MANGA_CHAPTERS_RESPONSE_CACHE_TTL_MS) || 8 * 60 * 1000
);
const AUTH_ATTEMPT_WINDOW_MS = Math.max(60_000, Number(process.env.AUTH_ATTEMPT_WINDOW_MS) || 15 * 60 * 1000);
const AUTH_ATTEMPT_MAX_FAILURES = Math.max(3, Number(process.env.AUTH_ATTEMPT_MAX_FAILURES) || 6);
const AUTH_ATTEMPT_LOCK_MS = Math.max(60_000, Number(process.env.AUTH_ATTEMPT_LOCK_MS) || 20 * 60 * 1000);
const SOURCE_DOWN_BLOCK_HOURS = Math.max(1, Number(process.env.SOURCE_DOWN_BLOCK_HOURS) || 6);
const SOURCE_HEALTH_REFRESH_TTL_MS = Math.max(60_000, Number(process.env.SOURCE_HEALTH_REFRESH_TTL_MS) || 5 * 60 * 1000);
const SOURCE_HEALTH_DOWN_LIST_LIMIT = Math.max(5, Number(process.env.SOURCE_HEALTH_DOWN_LIST_LIMIT) || 80);
const SOURCE_CHAPTER_PROBE_MAX_MANGAS = Math.max(
  1,
  Math.min(20, Number(process.env.SOURCE_CHAPTER_PROBE_MAX_MANGAS) || 8)
);
const {
  externalJsonCache,
  chapterPagesCache,
  suwayomiSourcesCache,
  mangaChaptersResponseCache
} = createCacheService({
  chapterPagesTtlMs: CHAPTER_PAGES_CACHE_TTL_MS,
  mangaChaptersResponseTtlMs: MANGA_CHAPTERS_RESPONSE_CACHE_TTL_MS
});

function invalidateMangaChaptersCache(mangaId = null) {
  if (mangaId) {
    // Invalida apenas entradas específicas se possível (o cache usa chaves complexas manga:ID:...)
    // Por simplicidade e segurança, limpamos tudo ou filtramos as chaves.
    mangaChaptersResponseCache.clear();
  } else {
    mangaChaptersResponseCache.clear();
  }
}

let sourceHealthLastRefreshAt = 0;
const {
  enforceIpBan,
  getAuthAttemptState,
  registerAuthFailure,
  clearAuthFailures,
  pruneAuthAttempts
} = createSecurityMiddleware({
  db,
  getRequestIp: (req) => getRequestIp(req),
  authAttemptWindowMs: AUTH_ATTEMPT_WINDOW_MS,
  authAttemptMaxFailures: AUTH_ATTEMPT_MAX_FAILURES,
  authAttemptLockMs: AUTH_ATTEMPT_LOCK_MS
});
const mangaRepository = createMangaRepository(db);
const {
  fetchSuwayomiJson,
  fetchSuwayomiSources,
  searchSuwayomiCatalog,
  fetchSuwayomiPopularBySource,
  fetchSuwayomiLatestBySource,
  fetchSuwayomiMangaChapters,
  fetchSuwayomiChapterPages
} = createSuwayomiService({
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
});
const {
  upsertSuwayomiManga,
  serializeMangaRow,
  dedupeMangaItems,
  buildRecommendedMangas
} = createMangaService({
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
  });

function purgeMangadexData() {
  db.prepare("DELETE FROM enabled_sources WHERE source_id = 'mangadex' OR provider = 'mangadex'").run();
  db.prepare("DELETE FROM manga_origins WHERE source_url LIKE '%mangadex.org%'").run();
  db.prepare("DELETE FROM manga_source_cache WHERE provider = 'mangadex'").run();
  db.prepare("DELETE FROM manga_chapters_cache WHERE source_key LIKE 'md:%'").run();
  db.prepare("DELETE FROM source_health WHERE source_url LIKE '%mangadex.org%'").run();
}

initDb();
purgeMangadexData();

const { app, staticRoot: STATIC_ROOT } = createApp({
  globalLimiter,
  enforceIpBan,
  onAuthorizedRequestSeen: async (req) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return;
    try {
      const user = require('./auth').verifyToken(token);
      if (user?.userId) {
        db.prepare('UPDATE users SET last_seen_at = datetime("now") WHERE id = ?').run(user.userId);
      }
    } catch {}
  },
  registerRoutes: (application, routeDeps) => {
    registerAuthRoutes(application, routeDeps);
    registerMangaRoutes(application, routeDeps);
    registerProfileRoutes(application, routeDeps);
  },
  routeDeps: {
    db,
    buildAvatarUrl,
    bcrypt,
    signToken,
    Readable,
    requireAuth,
    attachOptionalUser,
    getGenreFilterValue,
    getUserPreferredLanguage,
    getUserNsfwProtection,
    refreshSuwayomiSourceHealthSnapshot,
    buildSavedCatalogWhereParts,
    buildExcludedBannedMangasClause,
    getNsfwBlockedGenres,
    appendCategoryFilter,
    appendStatusFilter,
    appendLanguageFilter,
    scoreSearchCandidate,
    searchSuwayomiLiveAndImport,
    dedupeMangaItems,
    serializeMangaRow,
    buildRecommendedMangas,
    isMangaBanned,
    parseCategoriesString,
    isNsfwCategoryName,
    normalizeDetailLanguage,
    SUPPORTED_DETAIL_LANGUAGES,
    normalizeProfileLanguage,
    normalizeTesteSourceLanguage,
    normalizeMangaTitleKey,
    mapProfileLanguageToTesteLanguage,
    SUWAYOMI_BASE,
    fetchSuwayomiJson,
    fetchSuwayomiSources,
    mangaChaptersResponseCache,
    extractAlternativeTitlesFromDescription,
    buildSearchTermsWithAliases,
    getMangaAliases,
    saveMangaAliases,
    fetchTesteSourcesMap,
    getBlockedSourceUrlSet,
    SUWAYOMI_DETAIL_SEARCH_EXPANDED_CANDIDATES,
    SUWAYOMI_DETAIL_SEARCH_DEFAULT_CANDIDATES,
    readCachedMangaSourceEntries,
    getMangaOrigins,
    scoreSource,
    fetchTesteJson,
    markSourceAsDown,
    normalizeSourceUrl,
    markSourceAsUp,
    hasNsfwKeyword,
    readCachedMangaChapters,
    upsertMangaChaptersCache,
    cacheSuwayomiChapterRef,
    normalizeChapterNumber,
    upsertMangaSourceCacheEntry,
    upsertMangaOrigin,
    MANGA_CHAPTERS_RESPONSE_CACHE_TTL_MS,
    decodeSuwayomiChapterId,
    chapterPagesCache,
    CHAPTER_PAGES_CACHE_TTL_MS,
    normalizeSuwayomiImageUrl,
    normalizeExternalImageUrl,
    isLocalOrPrivateHost,
    fetchJson,
    buildImageProxyUrl,
    signImageProxyPath,
    verifyImageProxySignature,
    normalizeSourceMetadata,
    addMangaToLibrary,
    saveReadingHistory,
    normalizeLanguageCode,
    serializeChapterCommentRow,
    normalizeCommentBody,
    normalizeReportReason,
    normalizeLongText,
    isUserAdmin,
    normalizeReportTargetType,
    normalizeFeedbackCategory,
    normalizeLanguageForTranslation,
    getRequestIp,
    PROFILE_LANGUAGES,
    normalizeIpAddress,
    ensureUserPreference,
    serializeUserRow,
    getAuthAttemptKey,
    getAuthAttemptState,
    registerAuthFailure,
    clearAuthFailures,
    touchUserLastIp,
    getUserById
  }
});

async function fetchJson(url, options = {}) {
  const cacheKey = String(options.cacheKey || '').trim();
  const ttlMs = Math.max(1000, Number(options.ttlMs) || 120000);

  const runFetch = async () => {
    const timeoutMs = Math.max(2000, Number(options.timeoutMs) || 15000);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Quadroz/1.0',
          ...(options.headers && typeof options.headers === 'object' ? options.headers : {})
        }
      });

      if (!response.ok) {
        throw new Error(`Falha ao buscar recurso externo (${response.status}).`);
      }

      return response.json();
    } finally {
      clearTimeout(timeout);
    }
  };

  if (!cacheKey) {
    return runFetch();
  }

  return externalJsonCache.wrap(cacheKey, runFetch, ttlMs);
}

function normalizeProfileLanguage(value, fallback = 'pt-br') {
  const normalized = normalizeLanguageCode(value, '');
  if (normalized === 'es' || normalized === 'es-la' || normalized === 'es-419') return 'es';
  if (normalized === 'en') return 'en';
  if (normalized === 'pt' || normalized === 'pt-br') return 'pt-br';
  return fallback;
}

function normalizeDetailLanguage(value, fallback = 'pt-br') {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'preferred') return 'preferred';
  if (raw === 'all') return 'all';
  const normalized = normalizeProfileLanguage(raw, '');
  if (SUPPORTED_DETAIL_LANGUAGES.has(normalized)) {
    return normalized;
  }
  return fallback;
}

function getRequestIp(req) {
  const xForwardedFor = req.headers['x-forwarded-for'];
  if (Array.isArray(xForwardedFor) && xForwardedFor.length > 0) {
    return normalizeIpAddress(xForwardedFor[0]);
  }
  if (typeof xForwardedFor === 'string' && xForwardedFor.trim()) {
    return normalizeIpAddress(xForwardedFor);
  }

  const xRealIp = req.headers['x-real-ip'];
  if (typeof xRealIp === 'string' && xRealIp.trim()) {
    return normalizeIpAddress(xRealIp);
  }

  return normalizeIpAddress(req.ip || req.socket?.remoteAddress || '');
}

function getAuthAttemptKey(ip, email = '') {
  const normalizedIp = normalizeIpAddress(ip) || 'unknown-ip';
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return `ip:${normalizedIp}`;
  return `ip:${normalizedIp}|email:${normalizedEmail}`;
}

function touchUserLastIp(userId, ip) {
  const normalized = normalizeIpAddress(ip);
  if (!Number.isInteger(Number(userId)) || !normalized) return;
  db.prepare('UPDATE users SET last_ip = ? WHERE id = ?').run(normalized, userId);
}

function parseCategoriesString(value) {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeStatusLabel(value) {
  if (!value) return 'unknown';
  const normalized = String(value).trim().toLowerCase();
  const map = {
    ongoing: 'ongoing',
    completed: 'completed',
    hiatus: 'hiatus',
    cancelled: 'cancelled',
    canceled: 'cancelled'
  };
  return map[normalized] || 'unknown';
}

function normalizeMangaTitleKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeGenreList(values) {
  if (!Array.isArray(values)) return [];
  return Array.from(
    new Set(
      values
        .map((item) => normalizeGenreToken(item))
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

function hasTitleInDescription(mangaA, mangaB) {
  const titleA = normalizeMangaTitleKey(mangaA?.title);
  const titleB = normalizeMangaTitleKey(mangaB?.title);
  const descriptionA = normalizeMangaTitleKey(mangaA?.description);
  const descriptionB = normalizeMangaTitleKey(mangaB?.description);

  if (titleA && descriptionB.includes(titleA)) return true;
  if (titleB && descriptionA.includes(titleB)) return true;
  return false;
}

function areEquivalentByGenreAndDescription(mangaA, mangaB) {
  const genresA = normalizeGenreList(mangaA?.genres || []);
  const genresB = normalizeGenreList(mangaB?.genres || []);
  if (genresA.length === 0 || genresB.length === 0) return false;
  if (genresA.length !== genresB.length) return false;
  if (!genresA.every((genre, index) => genre === genresB[index])) return false;
  return hasTitleInDescription(mangaA, mangaB);
}

function mapProfileLanguageToTesteLanguage(language, fallback = 'pt') {
  const normalized = normalizeProfileLanguage(language, 'pt-br');
  if (normalized === 'es') return 'es';
  if (normalized === 'en') return 'en';
  if (normalized === 'pt-br') return 'pt';
  return fallback;
}

function normalizeTesteSourceLanguage(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'portuguese' || raw === 'portugues' || raw === 'pt-br' || raw === 'pt') return 'pt-br';
  if (raw === 'english' || raw === 'ingles' || raw === 'en' || raw === 'en-us' || raw === 'en-gb') return 'en';
  if (raw === 'spanish' || raw === 'espanol' || raw === 'es' || raw === 'es-la' || raw === 'es-419' || raw === 'es-es') return 'es';
  if (raw === 'japanese' || raw === 'japones' || raw === 'ja' || raw === 'jp') return 'ja';
  
  const normalized = normalizeLanguageCode(raw, raw);
  if (normalized === 'pt' || normalized === 'pt-br') return 'pt-br';
  if (normalized === 'es' || normalized === 'es-la' || normalized === 'es-419') return 'es';
  if (normalized === 'en') return 'en';
  return normalized || '';
}

function buildSuwayomiUrl(pathName, query = null) {
  const safePath = String(pathName || '').startsWith('/') ? String(pathName || '') : `/${String(pathName || '')}`;
  const url = new URL(`${SUWAYOMI_API_BASE}${safePath}`);
  if (query && typeof query === 'object') {
    for (const [key, rawValue] of Object.entries(query)) {
      if (rawValue === undefined || rawValue === null || rawValue === '') continue;
      url.searchParams.set(key, String(rawValue));
    }
  }
  return url.toString();
}


function shouldIncludeSuwayomiSourceByLanguage(sourceLang, requestedLanguage) {
  const normalizedRequested = String(requestedLanguage || 'pt').trim().toLowerCase();
  if (normalizedRequested === 'all') return true;

  const normalizedSource = String(sourceLang || '').trim().toLowerCase();
  if (normalizedRequested === 'pt' || normalizedRequested === 'pt-br' || normalizedRequested === 'pt_br') {
    return SUWAYOMI_PT_LANGS.has(normalizedSource);
  }

  return normalizedSource === normalizedRequested;
}

function normalizeSuwayomiSource(rawSource) {
  const sourceId = String(rawSource?.id || '').trim();
  const sourceLang = normalizeTesteSourceLanguage(rawSource?.lang || '');
  const iconPath = String(rawSource?.iconUrl || '').trim();
  return {
    id: sourceId,
    name: String(rawSource?.name || `Fonte ${sourceId || 'Suwayomi'}`).trim(),
    lang: sourceLang,
    icon: iconPath ? `${SUWAYOMI_BASE}${iconPath}` : '',
    supportsLatest: parseBooleanLike(rawSource?.supportsLatest, false),
    isNsfw: parseBooleanLike(rawSource?.isNsfw, false)
  };
}

function normalizeSourceUrl(value) {
  return String(value || '').trim().slice(0, 400);
}

function extractSuwayomiSourceIdFromUrl(sourceUrl) {
  const match = /^suwayomi:\/\/source\/(.+)$/i.exec(String(sourceUrl || '').trim());
  return match ? String(match[1] || '').trim() : '';
}

function normalizeSqlAlias(value) {
  const alias = String(value || 'm').trim();
  if (/^[a-z_][a-z0-9_]*$/i.test(alias)) return alias;
  return 'm';
}

function buildHealthySourceExistsClause(alias = 'm') {
  const safeAlias = normalizeSqlAlias(alias);
  const safeDownHours = Math.max(1, Math.floor(SOURCE_DOWN_BLOCK_HOURS));
  return `EXISTS (
    SELECT 1
    FROM manga_origins mo
    LEFT JOIN source_health sh
      ON sh.source_url = mo.source_url
      AND sh.status = 'down'
      AND sh.last_checked_at >= datetime('now', '-${safeDownHours} hours')
    WHERE mo.manga_id = ${safeAlias}.id
      AND TRIM(mo.source_url) <> ''
      AND TRIM(mo.external_id) <> ''
      AND sh.source_url IS NULL
  )`;
}

function buildDiscoverCatalogWhereParts(alias = 'm') {
  const safeAlias = normalizeSqlAlias(alias);
  return [
    `${safeAlias}.cover_url IS NOT NULL AND TRIM(${safeAlias}.cover_url) <> ''`,
    `(EXISTS (SELECT 1 FROM manga_categories mg2 WHERE mg2.manga_id = ${safeAlias}.id) OR EXISTS (SELECT 1 FROM manga_origins mo2 WHERE mo2.manga_id = ${safeAlias}.id AND mo2.source_url = 'suwayomi://source/1639829368022947378'))`,
    buildChapterReadySourceExistsClause(safeAlias)
  ];
}

function buildSavedCatalogWhereParts(alias = 'm') {
  const safeAlias = normalizeSqlAlias(alias);
  return buildDiscoverCatalogWhereParts(safeAlias).concat([
    `${safeAlias}.total_chapters > 0`
  ]);
}

// Cache de mangás banidos (refresh a cada 5 minutos)
let bannedMangasCache = { ids: new Set(), updatedAt: 0 };

function invalidateBannedMangasCache() {
  bannedMangasCache.updatedAt = 0;
}

function getBannedMangaIds() {
  const now = Date.now();
  if (now - bannedMangasCache.updatedAt > 5 * 60 * 1000) {
    const rows = db.prepare('SELECT manga_id FROM banned_mangas').all();
    bannedMangasCache = { ids: new Set(rows.map(r => r.manga_id)), updatedAt: now };
  }
  return bannedMangasCache.ids;
}

function isMangaBanned(mangaId) {
  return getBannedMangaIds().has(Number(mangaId));
}

function buildExcludedBannedMangasClause(alias = 'm') {
  const bannedIds = Array.from(getBannedMangaIds());
  const safeAlias = normalizeSqlAlias(alias);
  if (bannedIds.length === 0) return '1=1';
  
  // Usamos uma subquery para garantir consistência total com o banco de dados
  return `${safeAlias}.id NOT IN (SELECT manga_id FROM banned_mangas)`;
}

function buildChapterReadySourceExistsClause(alias = 'm') {
  const safeAlias = normalizeSqlAlias(alias);

  // Só recomenda mangás que tenham capítulos disponíveis (total_chapters > 0) e cache local pronto OU fonte habilitada ativa
  return `(
    COALESCE(${safeAlias}.total_chapters, 0) > 0
    AND (
      EXISTS (
        SELECT 1 FROM downloaded_mangas dm
        WHERE dm.manga_id = ${safeAlias}.id AND dm.status = 'ready' AND dm.chapters_count > 0
      )
      OR EXISTS (
        SELECT 1 FROM manga_source_cache sc
        JOIN enabled_sources es ON es.source_id = sc.source_id AND es.is_active = 1
        LEFT JOIN source_health sh ON sh.source_url = sc.source_url
        WHERE sc.manga_id = ${safeAlias}.id
          AND sc.chapter_count > 0
          AND COALESCE(sh.status, 'unknown') <> 'down'
      )
      OR EXISTS (
        SELECT 1 FROM manga_origins mo
        JOIN enabled_sources es
          ON es.source_id = REPLACE(mo.source_url, 'suwayomi://source/', '')
         AND es.is_active = 1
        LEFT JOIN source_health sh ON sh.source_url = mo.source_url
        WHERE mo.manga_id = ${safeAlias}.id
          AND mo.source_url LIKE 'suwayomi://source/%'
          AND COALESCE(sh.status, 'unknown') <> 'down'
      )
    )
  )`;
}

function notifyAdminsSourceDown(sourceUrl, sourceName, errorMessage = '') {
  try {
    const sourceId = extractSuwayomiSourceIdFromUrl(sourceUrl);
    if (!sourceId) return;

    const enabledSource = db.prepare(`
      SELECT source_id, source_name, is_active
      FROM enabled_sources
      WHERE source_id = ? AND is_active = 1
    `).get(sourceId);
    if (!enabledSource) return;

    const displayName = String(sourceName || enabledSource.source_name || `Fonte ${sourceId}`).trim();
    const admins = db.prepare('SELECT id FROM users WHERE is_admin = 1 OR is_owner = 1').all();
    if (admins.length === 0) return;

    const title = `Fonte caída: ${displayName}`;
    const safeError = String(errorMessage || 'Fonte indisponível ou removida do Suwayomi.').trim().slice(0, 220);
    const body = `A fonte "${displayName}" (ID ${sourceId}) está fora do ar (${safeError}). Acesse Admin → Fontes para verificar ou remover.`;
    const now = new Date().toISOString();

    const checkExistingStmt = db.prepare(`
      SELECT id FROM user_notifications
      WHERE user_id = ? AND type = 'source_down' AND title = ? AND read_at IS NULL
      LIMIT 1
    `);
    const insertStmt = db.prepare(`
      INSERT INTO user_notifications (user_id, manga_id, type, title, body, chapter_count, created_at)
      VALUES (?, NULL, 'source_down', ?, ?, 0, ?)
    `);

    for (const admin of admins) {
      const existing = checkExistingStmt.get(admin.id, title);
      if (!existing) {
        insertStmt.run(admin.id, title, body, now);
      }
    }
  } catch (err) {
    console.warn('[source-health] Falha ao notificar admins sobre fonte caída:', err.message);
  }
}

function upsertSourceHealthStatus(sourceUrl, status, sourceName = '', errorMessage = '') {
  const normalizedUrl = normalizeSourceUrl(sourceUrl);
  if (!normalizedUrl) return;

  const normalizedStatus = status === 'up' || status === 'down' ? status : 'unknown';
  const safeName = String(sourceName || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const safeError = String(errorMessage || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const initialFailureCount = normalizedStatus === 'down' ? 1 : 0;

  const previous = db.prepare('SELECT status, failure_count, source_name FROM source_health WHERE source_url = ?').get(normalizedUrl);

  db.prepare(`
    INSERT INTO source_health (
      source_url,
      source_name,
      status,
      failure_count,
      last_error,
      last_checked_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(source_url) DO UPDATE SET
      source_name = CASE
        WHEN excluded.source_name <> '' THEN excluded.source_name
        ELSE source_health.source_name
      END,
      status = excluded.status,
      failure_count = CASE
        WHEN excluded.status = 'down' THEN source_health.failure_count + 1
        ELSE 0
      END,
      last_error = CASE
        WHEN excluded.status = 'down' THEN excluded.last_error
        ELSE ''
      END,
      last_checked_at = excluded.last_checked_at,
      updated_at = excluded.updated_at
  `).run(
    normalizedUrl,
    safeName,
    normalizedStatus,
    initialFailureCount,
    normalizedStatus === 'down' ? safeError : ''
  );

  // Notifica admins quando uma fonte ativa cai (na transição para down ou se já está caída sem alerta não lido)
  if (normalizedStatus === 'down') {
    const wasAlreadyDown = previous?.status === 'down';
    const nextFailureCount = wasAlreadyDown ? (Number(previous?.failure_count) || 0) + 1 : 1;
    if (!wasAlreadyDown || nextFailureCount === 3 || nextFailureCount % 20 === 0) {
      notifyAdminsSourceDown(normalizedUrl, safeName || previous?.source_name || '', safeError);
    }
  }
}

function markSourceAsUp(sourceUrl, sourceName = '') {
  upsertSourceHealthStatus(sourceUrl, 'up', sourceName, '');
}

function markSourceAsDown(sourceUrl, sourceName = '', errorMessage = '') {
  upsertSourceHealthStatus(sourceUrl, 'down', sourceName, errorMessage || 'Source unavailable.');
}

function getBlockedSourceUrlSet(maxAgeHours = SOURCE_DOWN_BLOCK_HOURS) {
  const safeHours = Math.max(1, Math.floor(Number(maxAgeHours) || SOURCE_DOWN_BLOCK_HOURS));
  const rows = db.prepare(`
    SELECT source_url
    FROM source_health
    WHERE status = 'down'
      AND last_checked_at >= datetime('now', '-${safeHours} hours')
  `).all();

  return new Set(
    rows
      .map((row) => normalizeSourceUrl(row?.source_url))
      .filter(Boolean)
  );
}

function getSourceHealthSummary(limit = SOURCE_HEALTH_DOWN_LIST_LIMIT) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || SOURCE_HEALTH_DOWN_LIST_LIMIT));
  const safeHours = Math.max(1, Math.floor(SOURCE_DOWN_BLOCK_HOURS));

  const totals = db.prepare(`
    SELECT
      COUNT(*) AS checked_count,
      SUM(CASE WHEN status = 'up' THEN 1 ELSE 0 END) AS up_count,
      SUM(CASE WHEN status = 'down' THEN 1 ELSE 0 END) AS down_count,
      SUM(CASE
        WHEN status = 'down' AND last_checked_at >= datetime('now', '-${safeHours} hours')
          THEN 1
        ELSE 0
      END) AS blocked_count
    FROM source_health
  `).get();

  const downRows = db.prepare(`
    SELECT
      source_url,
      source_name,
      failure_count,
      last_error,
      last_checked_at,
      updated_at
    FROM source_health
    WHERE status = 'down'
    ORDER BY last_checked_at DESC
    LIMIT ?
  `).all(safeLimit);

  return {
    checkedCount: Math.max(0, Number(totals?.checked_count) || 0),
    upCount: Math.max(0, Number(totals?.up_count) || 0),
    downCount: Math.max(0, Number(totals?.down_count) || 0),
    blockedCount: Math.max(0, Number(totals?.blocked_count) || 0),
    downSources: downRows.map((row) => ({
      sourceUrl: normalizeSourceUrl(row?.source_url),
      sourceName: String(row?.source_name || '').trim(),
      failureCount: Math.max(0, Number(row?.failure_count) || 0),
      lastError: String(row?.last_error || '').trim(),
      lastCheckedAt: row?.last_checked_at || null,
      updatedAt: row?.updated_at || null
    }))
  };
}

async function refreshSuwayomiSourceHealthSnapshot(options = {}) {
  const force = options.force === true;
  const now = Date.now();
  if (!force && now - sourceHealthLastRefreshAt < SOURCE_HEALTH_REFRESH_TTL_MS) {
    return;
  }

  let sourceMap;
  try {
    sourceMap = await fetchTesteSourcesMap('all');
  } catch {
    return;
  }

  const suwayomiSources = db.prepare(`
    SELECT
      source_url,
      MAX(CASE WHEN TRIM(source_name) <> '' THEN source_name ELSE '' END) AS source_name
    FROM manga_origins
    WHERE source_url LIKE 'suwayomi://source/%'
    GROUP BY source_url
  `).all();

  suwayomiSources.forEach((row) => {
    const sourceUrl = normalizeSourceUrl(row?.source_url);
    const sourceId = extractSuwayomiSourceIdFromUrl(sourceUrl);
    if (!sourceUrl || !sourceId) return;

    const sourceInfo = sourceMap.get(sourceId);
    const fallbackName = String(row?.source_name || `Fonte ${sourceId}`).trim() || `Fonte ${sourceId}`;
    if (sourceInfo) {
      markSourceAsUp(sourceUrl, sourceInfo.name || fallbackName);
    } else {
      markSourceAsDown(sourceUrl, fallbackName, 'Source not found in Suwayomi.');
    }
  });

  sourceHealthLastRefreshAt = now;
}

function runTasksWithConcurrency(items, concurrency, worker) {
  const safeConcurrency = Math.max(1, Math.min(items.length || 1, Number(concurrency) || 1));
  const output = new Array(items.length);
  let cursor = 0;

  const launch = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      // eslint-disable-next-line no-await-in-loop
      output[index] = await worker(items[index], index);
    }
  };

  return Promise.all(Array.from({ length: safeConcurrency }, () => launch())).then(() => output);
}

function normalizeSuwayomiCoverUrl(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  const direct = normalizeExternalImageUrl(raw);
  if (direct) return direct;
  const normalizedPath = raw.startsWith('/') ? raw : `/${raw}`;
  return normalizeExternalImageUrl(`${SUWAYOMI_BASE}${normalizedPath}`);
}

function normalizeSuwayomiGenres(rawValue) {
  if (Array.isArray(rawValue)) return rawValue.map((item) => String(item || '').trim()).filter(Boolean);
  const raw = String(rawValue || '').trim();
  if (!raw) return [];
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

function formatSuwayomiManga(rawManga, sourceMeta = null) {
  const sourceId = String(rawManga?.sourceId || rawManga?.source_id || sourceMeta?.id || '').trim();
  const genres = normalizeSuwayomiGenres(rawManga?.genre);
  const isNsfw = genres.some((genre) => isNsfwCategoryName(genre));
  return {
    id: String(rawManga?.id || '').trim(),
    title: String(rawManga?.title || '').trim(),
    description: String(rawManga?.description || '').trim(),
    cover: normalizeSuwayomiCoverUrl(rawManga?.thumbnailUrl || rawManga?.cover),
    status: rawManga?.status || 'unknown',
    author: String(rawManga?.author || '').trim(),
    genre: genres,
    source_id: sourceId,
    source_name: sourceMeta?.name || '',
    lang: sourceMeta?.lang || normalizeTesteSourceLanguage(rawManga?.lang || ''),
    url: String(rawManga?.url || '').trim(),
    in_library: Boolean(rawManga?.inLibrary || rawManga?.in_library),
    nsfw: isNsfw
  };
}

function formatSuwayomiChapter(rawChapter) {
  const chapterId = String(rawChapter?.id || '').trim();
  const chapterRouteIndex = Number(rawChapter?.index);
  const chapterNumber = Number(rawChapter?.chapterNumber);
  const pageCount = Number(rawChapter?.pageCount);
  const uploadDate = Number(rawChapter?.uploadDate);

  return {
    id: chapterId,
    chapter_id: chapterId,
    chapter_index: Number.isFinite(chapterRouteIndex) ? Math.round(chapterRouteIndex) : null,
    index: Number.isFinite(chapterNumber) ? chapterNumber : null,
    name: String(rawChapter?.name || '').trim(),
    date_upload: Number.isFinite(uploadDate) ? uploadDate : 0,
    scanlator: String(rawChapter?.scanlator || '').trim(),
    read: Boolean(rawChapter?.read),
    pages: Number.isFinite(pageCount) && pageCount > 0 ? Math.round(pageCount) : 0
  };
}

function cacheSuwayomiChapterRef(mangaExternalId, chapterRef, chapterRouteIndex, pageCount = 0) {
  const mangaId = String(mangaExternalId || '').trim();
  const ref = String(chapterRef || '').trim();
  const routeIndex = Number(chapterRouteIndex);
  const pages = Number(pageCount);
  if (!mangaId || !ref || !Number.isInteger(routeIndex) || routeIndex < 0) return;

  db.prepare(`
    INSERT INTO suwayomi_chapter_refs (
      manga_external_id,
      chapter_ref,
      chapter_route_index,
      page_count,
      updated_at
    )
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(manga_external_id, chapter_ref) DO UPDATE SET
      chapter_route_index = excluded.chapter_route_index,
      page_count = CASE
        WHEN excluded.page_count > 0 THEN excluded.page_count
        ELSE suwayomi_chapter_refs.page_count
      END,
      updated_at = excluded.updated_at
  `).run(mangaId, ref, routeIndex, Number.isFinite(pages) && pages > 0 ? Math.round(pages) : 0);
}

function readCachedSuwayomiChapterRef(mangaExternalId, chapterRef) {
  const mangaId = String(mangaExternalId || '').trim();
  const ref = String(chapterRef || '').trim();
  if (!mangaId || !ref) return null;

  return db.prepare(`
    SELECT chapter_route_index, page_count
    FROM suwayomi_chapter_refs
    WHERE manga_external_id = ? AND chapter_ref = ?
    LIMIT 1
  `).get(mangaId, ref);
}

async function fetchTesteJson(pathName, query = null, options = {}) {
  const safePath = String(pathName || '').startsWith('/') ? String(pathName || '') : `/${String(pathName || '')}`;

  if (safePath === '/sources') {
    return fetchSuwayomiSources(query?.lang || 'all');
  }

  if (safePath === '/search') {
    return searchSuwayomiCatalog(query?.q || '', {
      sourceId: query?.source_id,
      page: query?.page,
      lang: query?.lang || 'all'
    });
  }

  if (safePath === '/popular') {
    return fetchSuwayomiPopularBySource(query?.source_id, query?.page);
  }

  if (safePath === '/latest') {
    return fetchSuwayomiLatestBySource(query?.source_id, query?.page);
  }

  const chaptersMatch = /^\/manga\/([^/]+)\/chapters$/i.exec(safePath);
  if (chaptersMatch) {
    return fetchSuwayomiMangaChapters(decodeURIComponent(chaptersMatch[1]), query?.order || 'desc');
  }

  const chapterPagesMatch = /^\/manga\/([^/]+)\/chapter\/([^/]+)$/i.exec(safePath);
  if (chapterPagesMatch) {
    return fetchSuwayomiChapterPages(
      decodeURIComponent(chapterPagesMatch[1]),
      decodeURIComponent(chapterPagesMatch[2]),
      {
        routeIndex: query?.routeIndex ?? query?.chapter_route_index ?? options.routeIndex
      }
    );
  }

  throw new Error(`Endpoint Suwayomi não suportado: ${safePath}`);
}

function getMangaOrigins(mangaId) {
  return db
    .prepare(`
      SELECT source_name, source_url, external_id
      FROM manga_origins
      WHERE manga_id = ?
      ORDER BY CASE WHEN source_url LIKE '%mangadex.org%' THEN 0 ELSE 1 END, imported_at DESC
    `)
    .all(mangaId);
}

function findMangaByNormalizedTitle(normalizedTitle) {
  return mangaRepository.findMangaByNormalizedTitle(normalizedTitle);
}

function fetchSerializedMangasByIds(mangaIds, userId) {
  const uniqueIds = Array.from(new Set(mangaIds.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0)));
  if (uniqueIds.length === 0) return [];

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(`
      SELECT
        m.id,
        m.title,
        m.description,
        m.author,
        m.cover_url,
        m.total_chapters,
        m.publication_status,
        m.source_lang,
        m.chapters_consistent,
        COALESCE(fc.favorite_count, 0) AS favorite_count,
        EXISTS(SELECT 1 FROM favorites f WHERE f.user_id = ? AND f.manga_id = m.id) AS is_favorited,
        EXISTS(SELECT 1 FROM library_entries le WHERE le.user_id = ? AND le.manga_id = m.id) AS in_library,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        (
          SELECT GROUP_CONCAT(DISTINCT uc.name)
          FROM user_manga_categories umc
          JOIN user_categories uc ON uc.id = umc.category_id
          WHERE umc.manga_id = m.id AND umc.user_id = ?
        ) AS user_categories
      FROM mangas m
      LEFT JOIN (
        SELECT manga_id, COUNT(*) AS favorite_count
        FROM favorites
        GROUP BY manga_id
      ) fc ON fc.manga_id = m.id
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      WHERE m.id IN (${placeholders})
      GROUP BY m.id
    `)
    .all(userId, userId, userId, ...uniqueIds);

  const byId = new Map(rows.map((row) => [Number(row.id), serializeMangaRow(row)]));
  return uniqueIds.map((id) => byId.get(id)).filter(Boolean);
}

function buildUserGenreAffinity(userId) {
  const targetUserId = Number(userId);
  if (!Number.isInteger(targetUserId) || targetUserId < 1) return new Map();

  const rows = db.prepare(`
    SELECT
      c.name AS genre_name,
      SUM(src.weight) AS affinity
    FROM (
      SELECT f.manga_id, 5 AS weight
      FROM favorites f
      WHERE f.user_id = ?
      UNION ALL
      SELECT le.manga_id, 3 AS weight
      FROM library_entries le
      WHERE le.user_id = ?
      UNION ALL
      SELECT DISTINCT rh.manga_id, 2 AS weight
      FROM reading_history rh
      WHERE rh.user_id = ?
      UNION ALL
      SELECT DISTINCT umc.manga_id, 2 AS weight
      FROM user_manga_categories umc
      WHERE umc.user_id = ?
    ) src
    JOIN manga_categories mc ON mc.manga_id = src.manga_id
    JOIN categories c ON c.id = mc.category_id
    GROUP BY c.name
  `).all(targetUserId, targetUserId, targetUserId, targetUserId);

  const affinity = new Map();
  rows.forEach((row) => {
    const key = normalizeGenreToken(row?.genre_name || '');
    const score = Math.max(0, Number(row?.affinity) || 0);
    if (!key || score <= 0) return;
    affinity.set(key, score);
  });
  return affinity;
}

function weightedRandomPick(items, limit) {
  const source = Array.isArray(items) ? items.slice() : [];
  const targetLimit = Math.max(1, Number(limit) || 1);
  const picked = [];

  while (source.length > 0 && picked.length < targetLimit) {
    const totalWeight = source.reduce((acc, item) => acc + Math.max(0.01, Number(item?.weight) || 0.01), 0);
    let cursor = Math.random() * totalWeight;
    let selectedIndex = 0;

    for (let index = 0; index < source.length; index += 1) {
      cursor -= Math.max(0.01, Number(source[index]?.weight) || 0.01);
      if (cursor <= 0) {
        selectedIndex = index;
        break;
      }
    }

    const [selected] = source.splice(selectedIndex, 1);
    if (selected) {
      picked.push(selected);
    }
  }

  return picked;
}

function normalizeChapterNumber(value, fallback) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return fallback;
}

function resolveExistingUserId(userId) {
  const targetUserId = Number(userId);
  if (!Number.isInteger(targetUserId) || targetUserId < 1) return null;
  const exists = db.prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1').get(targetUserId);
  return exists ? targetUserId : null;
}

function ensureUserPreference(userId) {
  const targetUserId = resolveExistingUserId(userId);
  if (!targetUserId) return false;
  db.prepare(`
    INSERT INTO user_preferences (user_id, preferred_language, nsfw_protection, updated_at)
    VALUES (?, 'pt-br', 1, datetime('now'))
    ON CONFLICT(user_id) DO NOTHING
  `).run(targetUserId);
  return true;
}

function getUserPreferredLanguage(userId) {
  const targetUserId = resolveExistingUserId(userId);
  if (!targetUserId) return 'pt-br';
  ensureUserPreference(targetUserId);
  const row = db.prepare('SELECT preferred_language FROM user_preferences WHERE user_id = ?').get(targetUserId);
  return normalizeProfileLanguage(row?.preferred_language, 'pt-br');
}

// Niveis de protecao NSFW: 1=Seguro, 2=Moderado, 3=Livre
const NSFW_LEVEL_NAMES = { 1: 'Seguro', 2: 'Moderado', 3: 'Livre' };

// Categorias bloqueadas por nivel
const NSFW_BLOCKED_BY_LEVEL = {
  // Nivel 1 (Seguro): bloqueia TUDO
  1: [
    'Hentai', 'Ecchi', 'Echi', 'Doujin', 'Doujinshi', 'Adult', '18+', '+18', 'Uncensored', 'Mature',
    'Smut', 'Erotic', 'Lewd', 'Porn', 'Pornographic', 'Sex', 'Sexual', 'Sexo Explicito',
    'Anal', 'Anal Sex', 'Analingus', 'Blowjob', 'Blowjobs', 'Cum', 'Cumshot', 'Cumshots',
    'Creampie', 'Deepthroat', 'Double Penetration', 'Fisting', 'Gangbang', 'Group Sex',
    'Masturbation', 'Oral Sex', 'Vaginal', 'Penis', 'Pussy', 'Cock', 'Bukkake',
    'Footjob', 'Paizuri', 'Tentacles', 'Lactation',
    'Bdsm', 'Bondage', 'Domination', 'Submission', 'Futanari', 'Futa',
    'Milf', 'Gyaru', 'Monster Girl', 'Monster Girls',
    'Transformation', 'Hypnosis', 'Mind Control', 'Hypno',
    'Pregnant', 'Pregnancy', 'Exhibitionism', 'Voyeurism',
    'Slut', 'Whore', 'Netorare', 'NTR', 'Cuckold', 'Harem',
    'Ugly Bastard', 'Adults Only', 'Suggestive',
    'Incest', 'Rape', 'Sexual Violence', 'Bestiality', 'Necrophilia', 'Gore',
    'Loli', 'Lolicon', 'Shota', 'Shotacon', 'Toddler', 'Preteen', 'Preteen Girls', 'Grooming',
    'Yaoi', 'Yuri', 'BL', 'GL', 'Girls Love', 'Boys Love',
    'Trap', 'Femboy', 'Crossdressing',
    'Small Tits', 'Big Tits', 'Boobs', 'Tits', 'Amateur', 'Straight Sex', 'Hot',
    'Ahegao', 'Areolae', 'Big Ass', 'Big Breasts', 'Big Penis', 'Breast Feeding',
    'Cervix Penetration', 'Defloration', 'Dilf', 'Double Vaginal', 'Feminization',
    'FFM Threesome', 'MMF Threesome', 'Gokkun', 'Impregnation', 'Nakadashi',
    'Phone Sex', 'Prostitution', 'Rimjob', 'Schoolgirl Uniform', 'Sex Toys',
    'Shemale', 'Dickgirl', 'Squirting', 'X Ray', 'Tomgirl', 'Armpit Sex',
    'Anal Intercourse', 'Mind Break', 'Mind Control',
    'Fan Service', 'Nudity', 'Full Nudity', 'Partial Nudity', 'Pantsu', 'Underwear',
    'Sale Female', 'Sale Male', 'Female Sale', 'Male Sale', 'Sole Female', 'Sole Male',
    'Swimsuit', 'Bath', 'Hot Spring', 'Onsen'
  ],
  // Nivel 2 (Moderado): bloqueia porno hardcore, permite ecchi/sugestivo
  2: [
    'Hentai', 'Ecchi', 'Echi', 'Doujin', 'Adult', '18+', '+18', 'Uncensored',
    'Smut', 'Porn', 'Pornographic', 'Sex', 'Sexual', 'Sexo Explicito',
    'Anal', 'Anal Sex', 'Analingus', 'Blowjob', 'Blowjobs', 'Cum', 'Cumshot', 'Cumshots',
    'Creampie', 'Deepthroat', 'Double Penetration', 'Fisting', 'Gangbang', 'Group Sex',
    'Masturbation', 'Oral Sex', 'Vaginal', 'Penis', 'Pussy', 'Cock', 'Bukkake',
    'Footjob', 'Paizuri', 'Tentacles', 'Lactation',
    'Bdsm', 'Bondage', 'Domination', 'Submission', 'Futanari', 'Futa',
    'Netorare', 'NTR', 'Cuckold',
    'Incest', 'Rape', 'Sexual Violence', 'Bestiality', 'Necrophilia',
    'Loli', 'Lolicon', 'Shota', 'Shotacon', 'Toddler', 'Preteen', 'Preteen Girls', 'Grooming',
    'Slut', 'Whore', 'Ugly Bastard', 'Adults Only',
    'Ahegao', 'Areolae', 'Big Ass', 'Big Breasts', 'Big Penis', 'Breast Feeding',
    'Cervix Penetration', 'Defloration', 'Dilf', 'Double Vaginal', 'Feminization',
    'FFM Threesome', 'MMF Threesome', 'Gokkun', 'Impregnation', 'Nakadashi',
    'Phone Sex', 'Prostitution', 'Rimjob', 'Schoolgirl Uniform', 'Sex Toys',
    'Shemale', 'Dickgirl', 'Squirting', 'X Ray', 'Tomgirl', 'Armpit Sex',
    'Anal Intercourse', 'Mind Break', 'Mind Control',
    'Small Tits', 'Big Tits', 'Boobs', 'Tits', 'Amateur', 'Straight Sex',
    'Sale Female', 'Sale Male', 'Female Sale', 'Male Sale', 'Sole Female', 'Sole Male',
    'Full Nudity'
  ],
  // Nivel 3 (Livre): bloqueia nada (ou conteudo ilegal extremo)
  3: [
    'Loli', 'Lolicon', 'Shota', 'Shotacon', 'Toddler', 'Preteen', 'Preteen Girls', 'Grooming',
    'Bestiality', 'Necrophilia'
  ]
};

const NSFW_BLOCKED_BY_LEVEL_NORMALIZED = Object.fromEntries(
  Object.entries(NSFW_BLOCKED_BY_LEVEL).map(([level, tokens]) => [
    level,
    Array.from(
      new Set((Array.isArray(tokens) ? tokens : []).map((token) => normalizeGenreToken(token)).filter(Boolean))
    )
  ])
);
const NSFW_EXTRA_GENRE_TOKENS_NORMALIZED = Array.from(
  new Set(NSFW_EXTRA_GENRE_TOKENS.map((token) => normalizeGenreToken(token)).filter(Boolean))
);

function matchesNsfwToken(normalizedValue, token) {
  const value = String(normalizedValue || '').trim();
  const target = String(token || '').trim();
  if (!value || !target) return false;
  if (value === target) return true;
  if (target.includes(' ')) return value.includes(target);
  return ` ${value} `.includes(` ${target} `);
}

function getNsfwBlockedGenres(level) {
  const safeLevel = Number(level) || 1;
  return NSFW_BLOCKED_BY_LEVEL_NORMALIZED[safeLevel] || NSFW_BLOCKED_BY_LEVEL_NORMALIZED[1];
}

function normalizeGenreWithSymbolHints(value) {
  const raw = String(value || '');
  if (!raw) return '';
  return normalizeGenreToken(
    raw
      .replace(/[♀♂◊]/g, ' ')
  );
}

function isNsfwCategoryName(name, level = 1) {
  if (!name) return false;
  const raw = String(name || '').trim();
  if (!raw) return false;
  const safeLevel = Math.max(1, Math.min(3, Number(level) || 1));
  if (safeLevel < 3 && NSFW_MARKER_REGEX.test(raw)) return true;

  const normalizedBase = normalizeGenreToken(raw);
  const normalizedHinted = normalizeGenreWithSymbolHints(raw);
  const normalizedVariants = Array.from(new Set([normalizedBase, normalizedHinted].filter(Boolean)));
  if (normalizedVariants.length === 0) return false;

  const blocked = getNsfwBlockedGenres(safeLevel);
  if (blocked.some((nsfw) => normalizedVariants.some((variant) => matchesNsfwToken(variant, nsfw)))) return true;

  if (safeLevel >= 3) return false;
  return NSFW_EXTRA_GENRE_TOKENS_NORMALIZED.some(
    (token) => normalizedVariants.some((variant) => matchesNsfwToken(variant, token))
  );
}

function getUserNsfwProtection(userId) {
  const targetUserId = resolveExistingUserId(userId);
  if (!targetUserId) return 1;
  ensureUserPreference(targetUserId);
  const row = db.prepare('SELECT nsfw_protection FROM user_preferences WHERE user_id = ?').get(targetUserId);
  const val = Number(row?.nsfw_protection) || 1;
  return Math.max(1, Math.min(3, val));
}

function setUserNsfwProtection(userId, value) {
  const targetUserId = resolveExistingUserId(userId);
  if (!targetUserId) return;
  ensureUserPreference(targetUserId);
  const level = Math.max(1, Math.min(3, Number(value) || 1));
  db.prepare(`
    UPDATE user_preferences SET nsfw_protection = ?, updated_at = datetime('now') WHERE user_id = ?
  `).run(level, targetUserId);
}

function buildNsfwGenreFilter(userId) {
  const level = getUserNsfwProtection(userId);
  const nsfwFlagClause = level < 3 ? 'AND (m.is_nsfw = 0 OR m.is_nsfw IS NULL)' : '';
  const blocked = getNsfwBlockedGenres(level);
  
  if (blocked.length === 0) return { clause: `1=1 ${nsfwFlagClause}`, params: [] };

  const likeClauses = blocked.map(() => "(' ' || lower(c.name) || ' ') NOT LIKE ?");
  const params = blocked.map((token) => `% ${token} %`);
  
  // Note: Since this is used in JOIN, we need to ensure the manga-level NSFW flag is checked if we have a way to associate it.
  // Actually, a safer way here is to check manga status.
  return { 
    clause: `(${likeClauses.join(' AND ')}) ${nsfwFlagClause}`, 
    params 
  };
}

// Mantida para backward compat (sync ainda usa pra marcar is_nsfw)
const NSFW_CATEGORIES = NSFW_BLOCKED_BY_LEVEL[1];

function buildLanguagePreference(primary) {
  const normalizedPrimary = normalizeProfileLanguage(primary, 'pt-br');
  let candidates;
  if (normalizedPrimary === 'en') {
    candidates = ['en', 'es', 'pt-br', 'pt'];
  } else if (normalizedPrimary === 'es') {
    candidates = ['es', 'en', 'pt-br', 'pt'];
  } else {
    candidates = ['pt-br', 'pt', 'en', 'es'];
  }
  const unique = [];
  for (const lang of candidates) {
    if (!lang) continue;
    if (!unique.includes(lang)) unique.push(lang);
  }
  return unique;
}

function buildLanguagePriority(languages) {
  const map = new Map();
  languages.forEach((lang, index) => map.set(lang, index));
  return (lang) => {
    if (map.has(lang)) return map.get(lang);
    return 999;
  };
}

function appendCategoryFilter(whereParts, params, category, alias = 'm') {
  const value = String(category || '').trim();
  if (!value) return;

  if (/^\d+$/.test(value)) {
    whereParts.push(`EXISTS (SELECT 1 FROM manga_categories mc2 WHERE mc2.manga_id = ${alias}.id AND mc2.category_id = ?)`);
    params.push(Number(value));
    return;
  }

  whereParts.push(`EXISTS (
    SELECT 1
    FROM manga_categories mc2
    JOIN categories c2 ON c2.id = mc2.category_id
    WHERE mc2.manga_id = ${alias}.id AND c2.name = ?
  )`);
  params.push(value);
}

function getGenreFilterValue(query) {
  return String(query.genre || query.category || '').trim();
}

function appendStatusFilter(whereParts, params, status, alias = 'm') {
  const normalized = String(status || '').trim().toLowerCase();
  if (!normalized) return;

  if (normalized === 'completed') {
    whereParts.push(`${alias}.publication_status = 'completed'`);
    return;
  }

  if (normalized === 'ongoing') {
    whereParts.push(`${alias}.publication_status IN ('ongoing', 'hiatus')`);
    return;
  }

  whereParts.push(`${alias}.publication_status = ?`);
  params.push(normalized);
}

function appendLanguageFilter(whereParts, params, language, alias = 'm') {
  const normalized = normalizeLanguageCode(language, '');
  if (!normalized || normalized === 'all') return;

  const target = normalizeProfileLanguage(normalized, '');
  if (!target) return;

  // Mapa de idiomas com variantes: idioma canônico → lista de valores aceitos no banco
  const LANGUAGE_VARIANTS = {
    'pt-br': ['pt-br', 'pt'],
    'en': ['en', 'en-us', 'en-gb'],
    'es': ['es', 'es-419', 'es-la', 'es-es'],
    'zh': ['zh', 'zh-hans', 'zh-hant', 'zh-cn', 'zh-tw']
  };

  const variants = LANGUAGE_VARIANTS[target];
  if (variants) {
    const placeholders = variants.map(() => '?').join(', ');
    whereParts.push(`(
      EXISTS (
        SELECT 1 FROM manga_languages ml
        WHERE ml.manga_id = ${alias}.id AND ml.language IN (${placeholders})
      )
      OR ${alias}.source_lang IN (${placeholders})
      OR EXISTS (
        SELECT 1 FROM manga_source_cache sc_lang
        WHERE sc_lang.manga_id = ${alias}.id
          AND sc_lang.source_lang IN (${placeholders})
          AND sc_lang.chapter_count > 0
      )
    )`);
    // Cada bloco IN precisa da lista completa de variantes
    params.push(...variants, ...variants, ...variants);
    return;
  }

  // Fallback para idiomas sem variantes mapeadas: busca exata
  whereParts.push(`(
    EXISTS (
      SELECT 1
      FROM manga_languages ml
      WHERE ml.manga_id = ${alias}.id AND ml.language = ?
    )
    OR ${alias}.source_lang = ?
    OR EXISTS (
      SELECT 1
      FROM manga_source_cache sc_lang
      WHERE sc_lang.manga_id = ${alias}.id AND sc_lang.source_lang = ? AND sc_lang.chapter_count > 0
    )
  )`);
  params.push(target, target, target);
}

function normalizeExternalImageUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  if (raw.startsWith('//')) {
    return `https:${raw}`;
  }

  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

const IMAGE_PROXY_SIGN_TTL_SECONDS = Math.max(300, Number(process.env.IMAGE_PROXY_SIGN_TTL_SECONDS) || 1500);
const IMAGE_PROXY_SIGN_KEY = crypto
  .createHash('sha256')
  .update(`quadroz-img-sig:v1:${process.env.IMAGE_SIGN_SECRET || process.env.JWT_SECRET || ''}`)
  .digest();

function signImageProxyPath(endpoint, normalizedUrl, ttlSeconds = IMAGE_PROXY_SIGN_TTL_SECONDS) {
  const safeEndpoint = String(endpoint || '').trim();
  const safeUrl = String(normalizedUrl || '').trim();
  if (!safeEndpoint || !safeUrl) return '';
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSeconds) || IMAGE_PROXY_SIGN_TTL_SECONDS);
  const sig = crypto
    .createHmac('sha256', IMAGE_PROXY_SIGN_KEY)
    .update(`${safeEndpoint}|${safeUrl}|${exp}`)
    .digest('hex')
    .slice(0, 32);
  return `${safeEndpoint}?url=${encodeURIComponent(safeUrl)}&exp=${exp}&sig=${sig}`;
}

function verifyImageProxySignature(endpoint, normalizedUrl, expRaw, sigRaw) {
  const safeEndpoint = String(endpoint || '').trim();
  const safeUrl = String(normalizedUrl || '').trim();
  const exp = Number(expRaw);
  const sig = String(sigRaw || '').trim();
  if (!safeEndpoint || !safeUrl || !Number.isFinite(exp) || !/^[a-f0-9]{32}$/i.test(sig)) {
    return false;
  }
  if (exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', IMAGE_PROXY_SIGN_KEY)
    .update(`${safeEndpoint}|${safeUrl}|${exp}`)
    .digest('hex')
    .slice(0, 32);
  try {
    return crypto.timingSafeEqual(Buffer.from(sig.toLowerCase(), 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

function buildImageProxyUrl(value) {
  const normalized = normalizeExternalImageUrl(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    const base = new URL(SUWAYOMI_BASE);
    const parsedPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const basePort = base.port || (base.protocol === 'https:' ? '443' : '80');
    const sameOrigin = parsed.protocol === base.protocol && parsed.hostname === base.hostname && parsedPort === basePort;
    const localhostPair =
      (base.hostname === 'localhost' || base.hostname === '127.0.0.1' || base.hostname === '::1')
      && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1')
      && parsed.protocol === base.protocol
      && parsedPort === basePort;
    if (sameOrigin || localhostPair) {
      return signImageProxyPath('/api/suwayomi-image', normalized);
    }
  } catch {
    return '';
  }
  return signImageProxyPath('/api/image-proxy', normalized);
}

function isLocalOrPrivateHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;

  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === '::1'
    || host === '0:0:0:0:0:0:0:1'
    || host === '::'
    || host === '0.0.0.0'
  ) {
    return true;
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (mapped.includes('.')) {
      return isLocalOrPrivateHost(mapped);
    }
    return true;
  }

  // IPv6 private/link-local/ULA ranges (fc00::/7, fe80::/10)
  if (host.includes(':')) {
    if (/^(fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) return true;
    return false;
  }

  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const parts = host.split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) return true;
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
  }

  return false;
}

function normalizeSuwayomiImageUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const configuredBase = new URL(SUWAYOMI_BASE);
    const host = String(parsed.hostname || '').toLowerCase();
    const port = String(parsed.port || (parsed.protocol === 'https:' ? '443' : '80'));
    const configuredPort = String(configuredBase.port || (configuredBase.protocol === 'https:' ? '443' : '80'));
    const sameOrigin = parsed.protocol === configuredBase.protocol && parsed.hostname === configuredBase.hostname && port === configuredPort;
    const isConfiguredLocalhost =
      (configuredBase.hostname === 'localhost' || configuredBase.hostname === '127.0.0.1' || configuredBase.hostname === '::1')
      && (host === 'localhost' || host === '127.0.0.1' || host === '::1')
      && port === configuredPort
      && parsed.protocol === configuredBase.protocol;

    if (!sameOrigin && !isConfiguredLocalhost) return '';
    const pathName = String(parsed.pathname || '');
    const isChapterPage = /\/api\/v1\/manga\/[^/]+\/chapter\/\d+\/page\/\d+$/i.test(pathName);
    const isThumbnail = /\/api\/v1\/manga\/[^/]+\/thumbnail$/i.test(pathName);
    const isSourceIcon = /\/api\/v1\/source\/[^/]+\/icon$/i.test(pathName);
    if (!isChapterPage && !isThumbnail && !isSourceIcon) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

async function fetchMangadexChapters(externalId, options = {}) {
  const preferredLanguages = Array.isArray(options.preferredLanguages) ? options.preferredLanguages : [];
  const languageModeInput = String(options.languageMode || 'preferred').trim().toLowerCase();
  const explicitLanguage = normalizeLanguageCode(languageModeInput, '');
  const languageMode = languageModeInput === 'all' ? 'all' : explicitLanguage || 'preferred';

  let offset = 0;
  const limit = 100;
  const maxChapters = 1200;
  const allRows = [];

  while (offset < maxChapters) {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    params.set('order[chapter]', 'asc');

    if (languageMode === 'preferred') {
      const fallbackLanguagePreference = preferredLanguages.length > 0 ? preferredLanguages : ['pt-br', 'pt', 'en', 'es'];
      fallbackLanguagePreference.forEach((lang, index) => {
        if (index === 0) {
          params.set('translatedLanguage[]', lang);
        } else {
          params.append('translatedLanguage[]', lang);
        }
      });
    } else if (languageMode === 'pt-br') {
      params.set('translatedLanguage[]', 'pt-br');
      params.append('translatedLanguage[]', 'pt');
    } else if (languageMode !== 'all') {
      params.set('translatedLanguage[]', languageMode);
    }

    params.set('includeExternalUrl', '0');

    const feedUrl = `https://api.mangadex.org/manga/${externalId}/feed?${params.toString()}`;
    const feed = await fetchJson(feedUrl, {
      cacheKey: `mangadex:feed:${feedUrl}`,
      ttlMs: 2 * 60 * 1000
    });
    const data = Array.isArray(feed?.data) ? feed.data : [];
    if (data.length === 0) break;

    allRows.push(...data);

    const total = Number(feed?.total || allRows.length);
    offset += Number(feed?.limit || limit);
    if (offset >= total) break;
  }

  const deduped = new Map();
  const availableLanguages = new Set();
  const langPriority = buildLanguagePriority(preferredLanguages.length > 0 ? preferredLanguages : ['pt-br', 'pt', 'en', 'es']);

  allRows.forEach((item, index) => {
    const attrs = item.attributes || {};
    const chapterRaw = String(attrs.chapter || '').trim();
    const language = normalizeTesteSourceLanguage(attrs.translatedLanguage || 'unknown') || 'unknown';
    if (SUPPORTED_DETAIL_LANGUAGES.has(language)) {
      availableLanguages.add(language);
    }

    const baseKey = chapterRaw || `item-${index}`;
    const key = languageMode === 'all' ? `${baseKey}::${language}` : baseKey;
    const candidate = {
      id: item.id,
      number: chapterRaw || String(index + 1),
      chapterNumber: normalizeChapterNumber(chapterRaw, index + 1),
      title: attrs.title || '',
      pages: attrs.pages || 0,
      language,
      publishedAt: attrs.publishAt || null
    };

    const current = deduped.get(key);
    if (!current) {
      deduped.set(key, candidate);
      return;
    }

    if (languageMode === 'preferred' && langPriority(candidate.language) < langPriority(current.language)) {
      deduped.set(key, candidate);
      return;
    }

    const currentPublishAt = current.publishedAt ? Date.parse(current.publishedAt) : 0;
    const candidatePublishAt = candidate.publishedAt ? Date.parse(candidate.publishedAt) : 0;
    if (candidatePublishAt > currentPublishAt) {
      deduped.set(key, candidate);
    }
  });

  const chapters = Array.from(deduped.values()).sort((a, b) => {
    if (a.chapterNumber !== b.chapterNumber) return a.chapterNumber - b.chapterNumber;
    const byNumber = String(a.number).localeCompare(String(b.number), 'pt-BR');
    if (byNumber !== 0) return byNumber;
    return String(a.language).localeCompare(String(b.language), 'pt-BR');
  });

  return {
    chapters,
    availableLanguages: Array.from(availableLanguages).sort((a, b) => a.localeCompare(b, 'pt-BR'))
  };
}

function addMangaToLibrary(userId, mangaId, sourceMeta = {}) {
  const normalizedMeta = normalizeSourceMetadata(sourceMeta);
  const mangaRow = db.prepare('SELECT total_chapters FROM mangas WHERE id = ?').get(mangaId);
  const baselineTotalChapters = Math.max(0, Number(mangaRow?.total_chapters) || 0);
  db.prepare(`
    INSERT OR IGNORE INTO library_entries (
      user_id,
      manga_id,
      status,
      current_chapter,
      last_page,
      tracked_total_chapters
    )
    VALUES (?, ?, 'reading', 1, 1, ?)
  `).run(userId, mangaId, baselineTotalChapters);

  db.prepare(`
    UPDATE library_entries
    SET
      tracked_total_chapters = CASE
        WHEN tracked_total_chapters <= 0 THEN ?
        ELSE tracked_total_chapters
      END,
      source_id = CASE WHEN ? <> '' THEN ? ELSE source_id END,
      source_name = CASE WHEN ? <> '' THEN ? ELSE source_name END,
      source_language = CASE WHEN ? <> '' THEN ? ELSE source_language END,
      updated_at = datetime('now')
    WHERE user_id = ? AND manga_id = ?
  `).run(
    baselineTotalChapters,
    normalizedMeta.sourceId,
    normalizedMeta.sourceId,
    normalizedMeta.sourceName,
    normalizedMeta.sourceName,
    normalizedMeta.sourceLanguage,
    normalizedMeta.sourceLanguage,
    userId,
    mangaId
  );
}

function normalizeLanguageForTranslation(value, fallback = 'pt') {
  const normalized = normalizeLanguageCode(value, '');
  if (!normalized) return fallback;
  const [base] = normalized.split('-');
  return base || fallback;
}

function normalizeCommentBody(value) {
  // Remove apenas caracteres de controle invisíveis (não printáveis), preserva Unicode completo
  const clean = String(value || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // controle invisíveis
    .replace(/\s+/g, ' ')                               // normaliza espaços/quebras
    .trim()
    .substring(0, 1000);                                // limite razoável de 1000 chars
  return sanitize(clean, false);
}

function serializeChapterCommentRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    mangaId: row.manga_id,
    chapterId: row.chapter_id,
    language: row.language,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function saveReadingHistory(userId, mangaId, chapterId, chapterNumber, pageIndex, sourceMeta = {}) {
  const normalizedMeta = normalizeSourceMetadata(sourceMeta);
  db.transaction(() => {
    db.prepare('DELETE FROM reading_history WHERE user_id = ? AND manga_id = ? AND chapter_id <> ?')
      .run(userId, mangaId, chapterId);

    db.prepare(`
      INSERT INTO reading_history (
        user_id,
        manga_id,
        chapter_id,
        chapter_number,
        page_index,
        source_id,
        source_name,
        source_language,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, manga_id, chapter_id) DO UPDATE SET
        chapter_number = excluded.chapter_number,
        page_index = excluded.page_index,
        source_id = CASE WHEN excluded.source_id <> '' THEN excluded.source_id ELSE reading_history.source_id END,
        source_name = CASE WHEN excluded.source_name <> '' THEN excluded.source_name ELSE reading_history.source_name END,
        source_language = CASE
          WHEN excluded.source_language <> '' THEN excluded.source_language
          ELSE reading_history.source_language
        END,
        updated_at = excluded.updated_at
    `).run(
      userId,
      mangaId,
      chapterId,
      chapterNumber,
      pageIndex,
      normalizedMeta.sourceId,
      normalizedMeta.sourceName,
      normalizedMeta.sourceLanguage
    );
  })();
}

function serializeUserRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    avatarUrl: buildAvatarUrl(row.avatar_file),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    isAdmin: (row.is_admin === 1 || row.is_owner === 1),
    isOwner: row.is_owner === 1
  };
}

function getUserById(userId) {
  return db
    .prepare('SELECT id, username, email, avatar_file, created_at, is_admin, is_owner FROM users WHERE id = ?')
    .get(userId);
}

function isUserAdmin(userId) {
  if (!userId) return false;
  const row = db.prepare('SELECT is_admin, is_owner FROM users WHERE id = ?').get(userId);
  return row?.is_admin === 1 || row?.is_owner === 1;
}

function isUserOwner(userId) {
  if (!userId) return false;
  const row = db.prepare('SELECT is_owner FROM users WHERE id = ?').get(userId);
  return row?.is_owner === 1;
}

function requireOwner(req, res, next) {
  if (!req.user?.userId) {
    return res.status(401).json({ error: 'Token ausente.' });
  }

  if (!isUserOwner(req.user.userId)) {
    return res.status(403).json({ error: 'Acesso restrito ao DONO.' });
  }

  return next();
}

function normalizeLongText(value, maxLength = 2400) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function normalizeUserIdList(value) {
  const items = Array.isArray(value)
    ? value
    : (value === undefined || value === null || value === '' ? [] : [value]);
  const unique = new Set();
  const ids = [];

  items.forEach((item) => {
    const id = Number(item);
    if (!Number.isInteger(id) || id < 1 || unique.has(id)) return;
    unique.add(id);
    ids.push(id);
  });

  return ids;
}

function normalizeReportReason(value) {
  const normalized = String(value || '').trim().toLowerCase();
  const map = {
    criminal: 'criminal_content',
    criminal_content: 'criminal_content',
    crime: 'criminal_content',
    missing: 'missing_chapters',
    missing_chapters: 'missing_chapters',
    'missing-chapters': 'missing_chapters',
    bad_quality: 'bad_quality',
    quality: 'bad_quality',
    low_quality: 'bad_quality',
    source_mismatch: 'source_mismatch',
    source: 'source_mismatch',
    source_incorrect: 'source_mismatch',
    wrong_source: 'source_mismatch',
    fonte_errada: 'source_mismatch',
    fonte_incorreta: 'source_mismatch',
    spam: 'spam',
    harassment: 'harassment',
    ofensa: 'harassment',
    abuse: 'harassment',
    spoiler: 'spoiler',
    bug: 'bug',
    broken: 'bug',
    other: 'other',
    outro: 'other'
  };
  return map[normalized] || '';
}

function normalizeReportTargetType(value) {
  const normalized = String(value || '').trim().toLowerCase();
  const map = {
    manga: 'manga',
    comment: 'comment',
    chapter: 'chapter',
    app: 'app'
  };
  return map[normalized] || '';
}

function normalizeFeedbackCategory(value) {
  const normalized = String(value || '').trim().toLowerCase();
  const map = {
    bug: 'bug',
    content: 'content',
    suggestion: 'suggestion',
    sugestao: 'suggestion',
    general: 'general',
    geral: 'general'
  };
  return map[normalized] || 'general';
}

function parseReportContext(rawContext) {
  const raw = String(rawContext || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function serializeReportRow(row) {
  const context = parseReportContext(row?.context);
  const sourceContext = context && context.source && typeof context.source === 'object'
    ? context.source
    : null;
  const reportSource = sourceContext
    ? {
        sourceId: String(sourceContext?.sourceId || '').trim(),
        sourceName: String(sourceContext?.sourceName || '').trim(),
        sourceLanguage: normalizeTesteSourceLanguage(sourceContext?.sourceLanguage || sourceContext?.sourceLang || ''),
        chapterId: String(sourceContext?.chapterId || '').trim()
      }
    : null;

  return {
    id: row.id,
    reporterUserId: row.reporter_user_id,
    reporterUsername: row.reporter_username,
    targetType: row.target_type,
    targetId: row.target_id,
    reason: row.reason,
    details: row.details,
    status: row.status,
    adminNotes: row.admin_notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedBy: row.resolved_by,
    resolvedByUsername: row.resolved_by_username || null,
    reportSource
  };
}

function serializeFeedbackRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    category: row.category,
    message: row.message,
    status: row.status,
    adminNotes: row.admin_notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewedBy: row.reviewed_by,
    reviewedByUsername: row.reviewed_by_username || null
  };
}

function getCatalogHealthStats() {
  const stats = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM mangas) AS total_mangas,
      (
        SELECT COUNT(*)
        FROM mangas
        WHERE cover_url IS NULL OR TRIM(cover_url) = ''
      ) AS missing_cover,
      (
        SELECT COUNT(*)
        FROM mangas
        WHERE description IS NULL
          OR TRIM(description) = ''
          OR description = 'No description available.'
      ) AS missing_description,
      (
        SELECT COUNT(*)
        FROM mangas m
        WHERE NOT EXISTS (
          SELECT 1
          FROM manga_categories mc
          WHERE mc.manga_id = m.id
        )
      ) AS missing_genres,
      (
        SELECT COUNT(*)
        FROM (
          SELECT normalized_title, COUNT(*) AS qty
          FROM mangas
          WHERE normalized_title IS NOT NULL AND TRIM(normalized_title) <> ''
          GROUP BY normalized_title
          HAVING COUNT(*) > 1
        ) dup
      ) AS duplicated_title_groups
  `).get();

  return {
    totalMangas: Math.max(0, Number(stats?.total_mangas) || 0),
    missingCover: Math.max(0, Number(stats?.missing_cover) || 0),
    missingDescription: Math.max(0, Number(stats?.missing_description) || 0),
    missingGenres: Math.max(0, Number(stats?.missing_genres) || 0),
    duplicatedTitleGroups: Math.max(0, Number(stats?.duplicated_title_groups) || 0)
  };
}

function scoreTitleSimilarity(targetTitle, candidateTitle) {
  const target = normalizeMangaTitleKey(targetTitle);
  const candidate = normalizeMangaTitleKey(candidateTitle);
  if (!target || !candidate) return 0;
  if (target === candidate) return 300;
  if (candidate.startsWith(target) || target.startsWith(candidate)) return 220;
  if (candidate.includes(target) || target.includes(candidate)) return 170;

  const targetWords = target.split(' ').filter(Boolean);
  const candidateWords = candidate.split(' ').filter(Boolean);
  if (targetWords.length === 0 || candidateWords.length === 0) return 0;

  const overlap = targetWords.filter((word) => candidateWords.includes(word)).length;
  if (overlap <= 0) return 0;
  return Math.round((overlap / Math.max(targetWords.length, candidateWords.length)) * 120);
}

function commonPrefixLength(valueA, valueB) {
  const a = String(valueA || '');
  const b = String(valueB || '');
  const max = Math.min(a.length, b.length);
  let size = 0;
  while (size < max && a[size] === b[size]) {
    size += 1;
  }
  return size;
}

function buildInitialism(value) {
  const words = normalizeMangaTitleKey(value).split(' ').filter(Boolean);
  if (words.length === 0) return '';
  return words.map((word) => word[0]).join('');
}

function scoreTokenSimilarity(queryWords, candidateWords) {
  const sourceWords = Array.isArray(queryWords) ? queryWords.filter(Boolean) : [];
  const targetWords = Array.isArray(candidateWords) ? candidateWords.filter(Boolean) : [];
  if (sourceWords.length === 0 || targetWords.length === 0) return 0;

  let total = 0;
  sourceWords.forEach((queryWord) => {
    let best = 0;
    targetWords.forEach((candidateWord) => {
      if (queryWord === candidateWord) {
        best = Math.max(best, 1);
        return;
      }
      if (queryWord.length >= 3 && candidateWord.startsWith(queryWord)) {
        best = Math.max(best, 0.88);
        return;
      }
      if (candidateWord.length >= 4 && queryWord.startsWith(candidateWord) && (candidateWord.length / queryWord.length) >= 0.6) {
        best = Math.max(best, 0.85);
        return;
      }
      const prefix = commonPrefixLength(queryWord, candidateWord);
      if (prefix >= 4 && (prefix / Math.max(queryWord.length, candidateWord.length)) >= 0.55) {
        best = Math.max(best, 0.62 + Math.min(0.18, (prefix - 3) * 0.06));
      }
    });
    total += best;
  });

  return Math.round((total / sourceWords.length) * 68);
}

function searchLevenshteinDistance(left, right) {
  const source = String(left || '');
  const target = String(right || '');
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

function searchTextSimilarity(left, right) {
  const source = normalizeMangaTitleKey(left);
  const target = normalizeMangaTitleKey(right);
  if (!source || !target) return 0;
  if (source === target) return 1;
  const distance = searchLevenshteinDistance(source, target);
  return Math.max(0, 1 - (distance / Math.max(source.length, target.length)));
}

function collectSearchAliasesFromRow(row, maxDescriptionItems = 10) {
  const aliases = parseCategoriesString(row?.search_aliases);
  const fromTitle = extractAlternativeTitlesFromTitle(row?.title || '', Math.max(4, Math.round(maxDescriptionItems / 2)));
  const fromDescription = extractAlternativeTitlesFromDescription(row?.description || '', maxDescriptionItems);
  const unique = [];
  const seen = new Set();

  [...aliases, ...fromTitle, ...fromDescription].forEach((value) => {
    const alias = String(value || '').replace(/\s+/g, ' ').trim();
    const normalized = normalizeMangaTitleKey(alias);
    if (!alias || alias.length < 2 || !normalized || seen.has(normalized)) return;
    seen.add(normalized);
    unique.push(alias);
  });

  return unique;
}

function containsSearchWordMatch(candidate, word) {
  const normalizedCandidate = String(candidate || '').trim();
  const normalizedWord = String(word || '').trim();
  if (!normalizedCandidate || !normalizedWord) return false;

  const wrapped = ` ${normalizedCandidate} `;
  if (wrapped.includes(` ${normalizedWord} `)) return true;

  return normalizedWord.length >= 4 && normalizedCandidate.includes(normalizedWord);
}

function countMatchedQueryWords(queryWords, candidates) {
  const sourceWords = Array.isArray(queryWords) ? queryWords.filter(Boolean) : [];
  const targetCandidates = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (sourceWords.length === 0 || targetCandidates.length === 0) return 0;

  let matched = 0;
  sourceWords.forEach((word) => {
    if (targetCandidates.some((candidate) => containsSearchWordMatch(candidate, word))) {
      matched += 1;
    }
  });
  return matched;
}

function scoreSearchCandidate(query, row, preferredLanguage = '') {
  const rawQuery = String(query || '').trim();
  const normalizedQuery = normalizeMangaTitleKey(rawQuery);
  if (!rawQuery || !normalizedQuery) return 0;
  const queryCompact = normalizedQuery.replace(/\s+/g, '');

  const title = String(row?.title || '').trim();
  const author = String(row?.author || '').trim();
  const normalizedTitle = normalizeMangaTitleKey(title);
  const normalizedAuthor = normalizeMangaTitleKey(author);

  const aliases = collectSearchAliasesFromRow(row, 12);
  const normalizedAliases = aliases
    .map((alias) => normalizeMangaTitleKey(alias))
    .filter(Boolean);

  const queryWords = normalizedQuery.split(' ').filter(Boolean);
  const titleWords = normalizedTitle.split(' ').filter(Boolean);

  const exactTitleMatch = normalizedTitle === normalizedQuery;
  const queryInsideTitle = normalizedTitle.includes(normalizedQuery)
    || (normalizedTitle.length >= 4 && normalizedQuery.includes(normalizedTitle));
  const exactAliasMatch = normalizedAliases.some((alias) => alias === normalizedQuery);
  const queryInsideAlias = normalizedAliases.some(
    (alias) => alias.includes(normalizedQuery) || (alias.length >= 4 && normalizedQuery.includes(alias))
  );

  const candidateTexts = [normalizedTitle, ...normalizedAliases].filter(Boolean);
  const matchedWordCount = countMatchedQueryWords(queryWords, candidateTexts);
  const requiredWordMatches = queryWords.length <= 1 ? 1 : Math.min(2, queryWords.length);
  const hasWordMatch = matchedWordCount >= requiredWordMatches;
  const includesQueryWord = queryWords.some(
    (word) => candidateTexts.some((candidate) => containsSearchWordMatch(candidate, word))
  );
  const allQueryWordsMatched = queryWords.length > 1
    && queryWords.every((word) => candidateTexts.some((candidate) => containsSearchWordMatch(candidate, word)));
  const includesQueryText = candidateTexts.some((candidate) => candidate.includes(normalizedQuery));
  const queryContainsCandidate = candidateTexts.some(
    (candidate) => candidate.length >= 4 && normalizedQuery.includes(candidate)
  );
  const bestExactSimilarity = candidateTexts.reduce(
    (best, candidate) => Math.max(best, searchTextSimilarity(normalizedQuery, candidate)),
    0
  );
  const similarityThreshold = normalizedQuery.length <= 4
    ? 0.9
    : normalizedQuery.length <= 7
      ? 0.82
      : 0.74;
  const hasSimilarityMatch = bestExactSimilarity >= similarityThreshold;

  let score = scoreTitleSimilarity(rawQuery, title);
  let bestTitleScore = score;

  if (normalizedTitle.startsWith(normalizedQuery)) {
    score += 80;
  } else if (normalizedTitle.includes(normalizedQuery)) {
    score += 45;
  }

  if (score > bestTitleScore) {
    bestTitleScore = score;
  }

  const authorMatch = normalizedAuthor.startsWith(normalizedQuery) || normalizedAuthor.includes(normalizedQuery);
  if (normalizedAuthor.startsWith(normalizedQuery)) {
    score = Math.max(score, 150);
  } else if (normalizedAuthor.includes(normalizedQuery)) {
    score = Math.max(score, 105);
  }

  let titleInitialismScore = 0;
  const titleInitialism = buildInitialism(title);
  if (queryCompact.length >= 2 && titleInitialism) {
    if (titleInitialism === queryCompact) {
      titleInitialismScore = 255;
      score = Math.max(score, titleInitialismScore);
    } else if (titleInitialism.startsWith(queryCompact)) {
      titleInitialismScore = 192;
      score = Math.max(score, titleInitialismScore);
    }
  }

  const authorInitialism = buildInitialism(author);
  if (queryCompact.length >= 2 && authorInitialism) {
    if (authorInitialism === queryCompact) {
      score = Math.max(score, 175);
    } else if (authorInitialism.startsWith(queryCompact)) {
      score = Math.max(score, 126);
    }
  }

  const tokenScore = scoreTokenSimilarity(queryWords, titleWords);
  let bestTokenScore = tokenScore;
  if (tokenScore > 0) {
    score += tokenScore;
  }

  let bestAliasScore = 0;
  let bestAliasTokenScore = 0;
  let bestAliasInitialismScore = 0;
  aliases.forEach((alias) => {
    const aliasScore = scoreTitleSimilarity(rawQuery, alias);
    if (aliasScore > bestAliasScore) {
      bestAliasScore = aliasScore;
    }
    const aliasWords = normalizeMangaTitleKey(alias).split(' ').filter(Boolean);
    const aliasTokenScore = scoreTokenSimilarity(queryWords, aliasWords);
    if (aliasTokenScore > bestAliasTokenScore) {
      bestAliasTokenScore = aliasTokenScore;
    }

    const aliasInitialism = buildInitialism(alias);
    if (queryCompact.length >= 2 && aliasInitialism) {
      if (aliasInitialism === queryCompact) {
        bestAliasInitialismScore = Math.max(bestAliasInitialismScore, 240);
      } else if (aliasInitialism.startsWith(queryCompact)) {
        bestAliasInitialismScore = Math.max(bestAliasInitialismScore, 175);
      }
    }
  });

  bestTitleScore = Math.max(bestTitleScore, bestAliasScore);
  bestTokenScore = Math.max(bestTokenScore, bestAliasTokenScore);

  const hasStrongSimilarity = bestTitleScore >= 160
    || bestTokenScore >= 52
    || titleInitialismScore >= 192
    || bestAliasInitialismScore >= 175
    || hasSimilarityMatch;
  const hasStrictTextMatch = exactTitleMatch
    || exactAliasMatch
    || queryInsideTitle
    || queryInsideAlias
    || includesQueryText
    || queryContainsCandidate
    || includesQueryWord
    || allQueryWordsMatched
    || hasWordMatch
    || hasStrongSimilarity
    || authorMatch;
  if (!hasStrictTextMatch) {
    return 0;
  }

  if (bestAliasScore > 0) {
    score = Math.max(score, bestAliasScore + 28);
  }
  if (bestAliasTokenScore > 0) {
    score = Math.max(score, bestAliasTokenScore + 24);
  }
  if (bestAliasInitialismScore > 0) {
    score = Math.max(score, bestAliasInitialismScore + 22);
  }
  if (hasSimilarityMatch) {
    score = Math.max(score, Math.round(150 + (bestExactSimilarity * 190)));
  }

  if (exactTitleMatch || exactAliasMatch) {
    score = Math.max(score, 340);
  } else if (queryInsideTitle || queryInsideAlias || includesQueryText || queryContainsCandidate) {
    score = Math.max(score, 220);
  } else if (allQueryWordsMatched) {
    score = Math.max(score, 190);
  } else if (hasWordMatch) {
    score = Math.max(score, 150);
  }

  // Boost de idioma aplicado SOMENTE após confirmar relevância textual
  if (preferredLanguage) {
    const mangaLangs = String(row?.languages || row?.source_lang || '').toLowerCase();
    const targetLang = String(preferredLanguage).toLowerCase();
    if (mangaLangs.includes(targetLang)) {
      score += 45;
    }
  }

  return Math.max(0, Math.round(score));
}

function normalizeLooseText(value) {
  return normalizeMangaTitleKey(value).replace(/\s+/g, ' ').trim();
}

function hasNsfwKeyword(value) {
  const normalized = normalizeLooseText(value);
  if (!normalized) return false;

  return SUWAYOMI_NSFW_SOURCE_KEYWORDS.some((keyword) => {
    const token = normalizeLooseText(keyword);
    if (!token) return false;
    if (normalized.includes(token)) return true;
    return normalized.split(' ').includes(token);
  });
}

function isAdultTitlePrefix(value) {
  const raw = String(value || '').trim();
  return /^\[aA]/.test(raw);
}

function scoreCandidateFit(mangaTitle, candidateTitle, candidateSourceName, candidateSourceLang, targetSourceLang, mangaGenres = []) {
  const titleScore = scoreTitleSimilarity(mangaTitle, candidateTitle);
  let score = titleScore;

  const normalizedTargetLang = normalizeTesteSourceLanguage(targetSourceLang || '');
  const normalizedCandidateLang = normalizeTesteSourceLanguage(candidateSourceLang || '');
  if (normalizedTargetLang && normalizedCandidateLang === normalizedTargetLang) {
    score += 80;
  } else if (normalizedCandidateLang) {
    score += 10;
  }

  const adultPrefix = isAdultTitlePrefix(mangaTitle);
  const titleHasNsfw = hasNsfwKeyword(mangaTitle);
  
  // Verificar se algum gênero é NSFW
  const genreHasNsfw = Array.isArray(mangaGenres) && mangaGenres.some(g => isNsfwCategoryName(g));
  
  // Penaliza apenas se título tem [A] E mangá NÃO é NSFW (nem por gênero, nem por keyword no título)
  if (adultPrefix && !titleHasNsfw && !genreHasNsfw) {
    score -= 500;
  }

  if (titleScore < 80) {
    score -= 30;
  }

  return score;
}

function buildTitleSearchCandidates(title) {
  const raw = String(title || '').trim();
  if (!raw) return [];

  const candidates = [];
  const pushCandidate = (value) => {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return;
    if (!candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  pushCandidate(raw);
  pushCandidate(raw.split('|')[0]);

  const withoutBrackets = raw
    .replace(/\[[^\]]*]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\{[^}]*}/g, ' ');
  pushCandidate(withoutBrackets);
  pushCandidate(withoutBrackets.split('|')[0]);

  const alpha = withoutBrackets.replace(/[^a-zA-Z0-9\s]/g, ' ');
  pushCandidate(alpha);

  const compactWords = alpha.split(/\s+/).filter((word) => word.length >= 2);
  if (compactWords.length > 0) {
    pushCandidate(compactWords.slice(0, 6).join(' '));
    pushCandidate(compactWords.slice(0, 4).join(' '));
  }

  return candidates;
}

function extractAlternativeTitlesFromTitle(title, maxItems = 10) {
  const raw = String(title || '').trim();
  if (!raw) return [];

  const aliases = [];
  const seen = new Set();
  const normalizedMainTitle = normalizeMangaTitleKey(raw);
  const addAlias = (value) => {
    const alias = String(value || '').replace(/\s+/g, ' ').trim();
    const normalized = normalizeMangaTitleKey(alias);
    if (!alias || alias.length < 2 || !normalized || seen.has(normalized)) return;
    if (normalized === normalizedMainTitle) return;
    if (/^https?:\/\//i.test(alias)) return;
    if (/^[0-9._-]+$/.test(alias)) return;
    seen.add(normalized);
    aliases.push(alias);
  };

  raw
    .split(/\s(?:\||\/|•|·|-)\s/)
    .map((token) => token.trim())
    .filter(Boolean)
    .forEach(addAlias);

  return aliases.slice(0, Math.max(1, Number(maxItems) || 10));
}

function extractAlternativeTitlesFromRawPayload(rawPayload, maxItems = 24) {
  const source = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const aliases = [];
  const seen = new Set();
  const mainTitle = String(source?.title || '').trim();
  const normalizedMainTitle = normalizeMangaTitleKey(mainTitle);

  const addAlias = (value) => {
    const alias = String(value || '').replace(/\s+/g, ' ').trim();
    const normalized = normalizeMangaTitleKey(alias);
    if (!alias || alias.length < 2 || !normalized || seen.has(normalized)) return;
    if (normalized === normalizedMainTitle) return;
    if (/^https?:\/\//i.test(alias)) return;
    if (/^[0-9._-]+$/.test(alias)) return;
    seen.add(normalized);
    aliases.push(alias);
  };

  const collectStrings = (value, depth = 0) => {
    if (depth > 4 || aliases.length >= maxItems) return;
    if (Array.isArray(value)) {
      value.forEach((item) => collectStrings(item, depth + 1));
      return;
    }
    if (value && typeof value === 'object') {
      Object.values(value).forEach((item) => collectStrings(item, depth + 1));
      return;
    }
    addAlias(value);
  };

  [
    source.altTitles,
    source.alternativeTitles,
    source.alternateTitles,
    source.otherTitles,
    source.synonyms,
    source.aliases,
    source.titles,
    source.titleVariants,
    source.meta
  ].forEach((value) => collectStrings(value, 0));

  extractAlternativeTitlesFromTitle(mainTitle, 12).forEach(addAlias);
  extractAlternativeTitlesFromDescription(source.description || '', 20).forEach(addAlias);

  return aliases.slice(0, Math.max(1, Number(maxItems) || 24));
}

function extractAlternativeTitlesFromDescription(description, maxItems = 20) {
  const raw = String(description || '').trim();
  if (!raw) return [];

  const aliases = [];
  const seen = new Set();
  const addAlias = (value) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    const normalized = normalizeMangaTitleKey(text);
    if (!text || text.length < 2 || !normalized || normalized.length < 2 || seen.has(normalized)) return;
    seen.add(normalized);
    aliases.push(text);
  };

  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const aliasHeaderPattern =
    /^(?:alternative\s*titles?|alternatives?|alt\.?\s*titles?|also\s*known\s*as|aka|sin[oô]nimos?|t[ií]tulos?\s*alternativos?|tamb[eé]m\s*conhecido\s*como)\s*[:\-]\s*(.+)$/i;

  lines.forEach((line) => {
    const headerMatch = aliasHeaderPattern.exec(line);
    if (!headerMatch) return;
    const payload = String(headerMatch[1] || '');
    payload
      .split(/[;,|/]/)
      .map((token) => token.trim())
      .filter(Boolean)
      .forEach(addAlias);
  });

  const inlinePattern = /\b(?:aka|also known as|tamb[eé]m conhecido como)\b\s*[:\-]?\s*([^.;\n]+)/ig;
  let match = inlinePattern.exec(raw);
  while (match) {
    String(match[1] || '')
      .split(/[;,|/]/)
      .map((token) => token.trim())
      .filter(Boolean)
      .forEach(addAlias);
    match = inlinePattern.exec(raw);
  }

  return aliases.slice(0, Math.max(1, Number(maxItems) || 20));
}

function saveMangaAliases(mangaId, aliases = [], source = 'runtime') {
  const targetMangaId = Number(mangaId);
  if (!Number.isInteger(targetMangaId) || targetMangaId < 1 || !Array.isArray(aliases) || aliases.length === 0) {
    return;
  }

  const normalizedSource = String(source || '').trim().slice(0, 80);
  const tx = mangaRepository.transaction((items) => {
    items.forEach((alias) => {
      const value = String(alias || '').replace(/\s+/g, ' ').trim();
      const normalizedAlias = normalizeMangaTitleKey(value);
      if (!value || value.length < 2 || !normalizedAlias) return;
      mangaRepository.upsertMangaAlias(targetMangaId, value.slice(0, 220), normalizedAlias, normalizedSource);
    });
  });
  tx(aliases);
}

function getMangaAliases(mangaId, limit = 24) {
  const targetMangaId = Number(mangaId);
  if (!Number.isInteger(targetMangaId) || targetMangaId < 1) return [];

  const safeLimit = Math.max(1, Math.min(80, Number(limit) || 24));
  const rows = mangaRepository.listMangaAliasesByMangaId(targetMangaId, safeLimit);

  return rows.map((row) => ({
    alias: String(row?.alias || '').trim(),
    normalizedAlias: String(row?.normalized_alias || '').trim()
  }));
}

function scoreSource(main, candidate, options = {}) {
  const normalize = (value) => normalizeMangaTitleKey(String(value || '').trim());
  const normalizeAuthor = (author) => normalize(author).replace(/\b(author|autor|unknown|desconhecido)\b/g, '').trim();
  const NSFW_GENRES = [
    'hentai', 'smut', 'ecchi', 'erotic', 'porn', 'adult', '18', 'yaoi', 'yuri', 'doujin',
    'nsfw', 'uncensored', 'ahegao', 'bukkake', 'gokkun', 'nakadashi', 'deepthroat',
    'paizuri', 'futanari', 'futa', 'shemale', 'dickgirl', 'threesome', 'mind break',
    'sale male', 'sale female', 'male sale', 'female sale',
    'mind control', 'defloration', 'impregnation', 'netorare', 'ntr', 'rimjob',
    'sexual violence', 'anal intercourse', 'double penetration', 'double vaginal',
    'breast feeding', 'lactation', 'incest', 'rape', 'sex toys'
  ];

  const levenshtein = (left, right) => {
    const a = String(left || '');
    const b = String(right || '');
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const prev = Array.from({ length: n + 1 }, (_v, index) => index);
    const curr = new Array(n + 1).fill(0);
    for (let i = 1; i <= m; i += 1) {
      curr[0] = i;
      for (let j = 1; j <= n; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
    }
    return prev[n];
  };

  const similarity = (left, right) => {
    const a = normalize(left);
    const b = normalize(right);
    if (!a || !b) return 0;
    if (a === b) return 1;
    const dist = levenshtein(a, b);
    return Math.max(0, 1 - (dist / Math.max(a.length, b.length)));
  };

  const supportedLangs = ['pt-br', 'en', 'es'];
  if (!supportedLangs.includes(candidate.sourceLang)) return -999;
  if (candidate.provider === 'suwayomi') {
    const isEnabled = db.prepare('SELECT 1 FROM enabled_sources WHERE source_id = ? AND is_active = 1').get(candidate.sourceId);
    if (!isEnabled) return -999;
  }

  const mainGenres = Array.isArray(main.genres) ? main.genres : [];
  const candidateGenres = Array.isArray(candidate.genres) ? candidate.genres : [];
  const mainHasNsfwGenre = mainGenres.some((genre) => isNsfwCategoryName(genre));
  const candidateHasNsfwGenre = candidateGenres.some((genre) => isNsfwCategoryName(genre))
    || candidateGenres.some((genre) => NSFW_GENRES.some((token) => matchesNsfwToken(normalizeGenreToken(genre), token)))
    || candidateGenres.some((genre) => NSFW_MARKER_REGEX.test(String(genre || '')))
    || Boolean(options?.candidateIsNsfw);
  if (!mainHasNsfwGenre && candidateHasNsfwGenre) return -999;
  if (isAdultTitlePrefix(main.title) && !mainHasNsfwGenre && !candidateHasNsfwGenre) return -999;

  let score = 0;
  const titleScore = similarity(main.title, candidate.title);
  score += titleScore * 35;

  const mainAliasKeys = new Set(
    (Array.isArray(main.aliases) ? main.aliases : [])
      .map((alias) => normalize(alias?.alias || alias))
      .filter(Boolean)
  );
  const candidateTitleKey = normalize(candidate.title);
  if (candidateTitleKey && mainAliasKeys.has(candidateTitleKey)) {
    score += 12;
  }

  const mainAuthor = normalizeAuthor(main.author);
  const candidateAuthor = normalizeAuthor(candidate.author);
  const bothUnknownAuthor = !mainAuthor && !candidateAuthor;
  if (bothUnknownAuthor) {
    score += 0;
  } else if (!mainAuthor || !candidateAuthor) {
    score += 6;
  } else if (mainAuthor === candidateAuthor) {
    score += 30;
  } else if (similarity(mainAuthor, candidateAuthor) >= 0.85) {
    score += 22;
  } else {
    score -= 20;
  }

  const normalizedMainGenres = new Set(mainGenres.map((genre) => normalizeGenreToken(genre)).filter(Boolean));
  const normalizedCandidateGenres = new Set(candidateGenres.map((genre) => normalizeGenreToken(genre)).filter(Boolean));
  if (normalizedMainGenres.size > 0 && normalizedCandidateGenres.size > 0) {
    const intersection = Array.from(normalizedMainGenres).filter((genre) => normalizedCandidateGenres.has(genre)).length;
    const union = new Set([...normalizedMainGenres, ...normalizedCandidateGenres]).size;
    const jaccard = union > 0 ? intersection / union : 0;
    score += jaccard * 25;
  }

  const mainChapters = Math.max(0, Number(main.totalChapters) || Number(main.total_chapters) || 0);
  const candidateChapters = Math.max(0, Number(candidate.totalChapters) || Number(candidate.chapterCount) || 0);
  if (mainChapters > 0 && candidateChapters > 0) {
    const diff = Math.abs(mainChapters - candidateChapters);
    if (diff === 0) score += 20;
    else if (diff <= 2) score += 18;
    else if (diff <= 5) score += 14;
    else if (diff <= 10) score += 10;
    else if (diff <= 20) score += 6;
    else {
      const ratio = Math.min(mainChapters, candidateChapters) / Math.max(mainChapters, candidateChapters);
      score += Math.round(ratio * 4);
      if (ratio < 0.25) score -= 10;
    }
  }

  if (normalize(candidate.sourceLang) && normalize(main.sourceLang)) {
    if (normalize(candidate.sourceLang) === normalize(main.sourceLang)) {
      score += 10;
    } else if (new Set(['pt br', 'pt', 'en', 'es']).has(normalize(candidate.sourceLang))
      && new Set(['pt br', 'pt', 'en', 'es']).has(normalize(main.sourceLang))) {
      score += 6;
    }
  }

  if (titleScore < 0.45 && (!mainAuthor || !candidateAuthor || mainAuthor !== candidateAuthor)) {
    score -= 20;
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

function buildSearchTermsWithAliases(title, aliases = []) {
  const terms = [];
  const seen = new Set();
  const addTerm = (value) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    const normalized = normalizeMangaTitleKey(text);
    if (!text || !normalized || seen.has(normalized)) return;
    seen.add(normalized);
    terms.push(text);
  };

  buildTitleSearchCandidates(title).forEach(addTerm);
  (Array.isArray(aliases) ? aliases : []).forEach((alias) => {
    buildTitleSearchCandidates(alias).forEach(addTerm);
  });

  return terms;
}

function normalizeSourceMetadata(meta = {}, fallbackLanguage = '') {
  const sourceId = String(meta?.sourceId || '').trim();
  const sourceName = String(meta?.sourceName || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const sourceLanguage = normalizeProfileLanguage(meta?.sourceLanguage || meta?.sourceLang, '') || normalizeTesteSourceLanguage(meta?.sourceLanguage || meta?.sourceLang || fallbackLanguage);
  return {
    sourceId: sourceId.slice(0, 220),
    sourceName,
    sourceLanguage: sourceLanguage || normalizeTesteSourceLanguage(fallbackLanguage || '')
  };
}

function upsertMangaSourceCacheEntry(mangaId, entry) {
  const targetMangaId = Number(mangaId);
  if (!Number.isInteger(targetMangaId) || targetMangaId < 1 || !entry || typeof entry !== 'object') return;

  const sourceKey = String(entry.sourceKey || '').trim();
  const externalId = String(entry.externalId || '').trim();
  const sourceId = String(entry.sourceId || '').trim();
  const provider = String(entry.provider || '').trim().toLowerCase() || 'suwayomi';
  if (!sourceKey || (!externalId && !sourceId)) return;

  const sourceName = String(entry.sourceName || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const sourceUrl = String(entry.sourceUrl || '').trim().slice(0, 400);
  const sourceLang = normalizeTesteSourceLanguage(entry.sourceLang || '');
  const chapterCount = Math.max(0, Number(entry.chapterCount) || 0);

  db.prepare(`
    INSERT INTO manga_source_cache (
      manga_id,
      source_key,
      provider,
      source_id,
      source_name,
      source_url,
      external_id,
      source_lang,
      chapter_count,
      last_checked_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(manga_id, source_key) DO UPDATE SET
      provider = excluded.provider,
      source_id = excluded.source_id,
      source_name = CASE WHEN excluded.source_name <> '' THEN excluded.source_name ELSE manga_source_cache.source_name END,
      source_url = CASE WHEN excluded.source_url <> '' THEN excluded.source_url ELSE manga_source_cache.source_url END,
      external_id = CASE WHEN excluded.external_id <> '' THEN excluded.external_id ELSE manga_source_cache.external_id END,
      source_lang = CASE WHEN excluded.source_lang <> '' THEN excluded.source_lang ELSE manga_source_cache.source_lang END,
      chapter_count = CASE
        WHEN excluded.chapter_count > manga_source_cache.chapter_count THEN excluded.chapter_count
        WHEN manga_source_cache.chapter_count = 0 THEN excluded.chapter_count
        ELSE manga_source_cache.chapter_count
      END,
      last_checked_at = excluded.last_checked_at
  `).run(
    targetMangaId,
    sourceKey,
    provider,
    sourceId,
    sourceName,
    sourceUrl,
    externalId,
    sourceLang,
    chapterCount
  );
}

function upsertMangaChaptersCache(sourceKey, externalId, chapters) {
  if (!sourceKey || !externalId || !Array.isArray(chapters)) return;
  try {
    const chaptersJson = JSON.stringify(chapters);
    db.prepare(`
      INSERT INTO manga_chapters_cache (source_key, external_id, chapters_json, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(source_key, external_id) DO UPDATE SET
        chapters_json = excluded.chapters_json,
        updated_at = excluded.updated_at
    `).run(sourceKey, externalId, chaptersJson);
  } catch (error) {
    // console.error('Erro ao salvar cache de capítulos:', error);
  }
}

function readCachedMangaChapters(sourceKey, externalId) {
  if (!sourceKey || !externalId) return null;
  try {
    const row = db.prepare(`
      SELECT chapters_json
      FROM manga_chapters_cache
      WHERE source_key = ? AND external_id = ?
      LIMIT 1
    `).get(sourceKey, externalId);

    if (row?.chapters_json) {
      return JSON.parse(row.chapters_json);
    }
  } catch {
    return null;
  }
  return null;
}

function readCachedMangaSourceEntries(mangaId, targetLanguage = '', maxItems = 40) {
  const targetMangaId = Number(mangaId);
  if (!Number.isInteger(targetMangaId) || targetMangaId < 1) return [];

  const safeLimit = Math.max(1, Math.min(120, Number(maxItems) || 40));
  const normalizedTargetLanguage = normalizeTesteSourceLanguage(targetLanguage || '');
  const rows = db.prepare(`
    SELECT
      source_key,
      provider,
      source_id,
      source_name,
      source_url,
      external_id,
      source_lang,
      chapter_count
    FROM manga_source_cache
    WHERE manga_id = ?
    ORDER BY chapter_count DESC, last_checked_at DESC
    LIMIT ${safeLimit}
  `).all(targetMangaId);

  return rows
    .map((row) => ({
      sourceKey: String(row?.source_key || '').trim(),
      provider: String(row?.provider || '').trim().toLowerCase() || 'suwayomi',
      sourceId: String(row?.source_id || '').trim(),
      sourceName: String(row?.source_name || '').trim(),
      sourceUrl: String(row?.source_url || '').trim(),
      externalId: String(row?.external_id || '').trim(),
      sourceLang: normalizeTesteSourceLanguage(row?.source_lang || ''),
      chapterCount: Math.max(0, Number(row?.chapter_count) || 0)
    }))
    .filter((item) => item.sourceKey && item.externalId)
    .filter((item) => {
      if (!normalizedTargetLanguage) return true;
      if (!item.sourceLang) return true;
      return item.sourceLang === normalizedTargetLanguage;
    });
}

async function fetchTesteSourcesMap(language = 'all') {
  const normalizedLanguage = String(language || 'all').trim().toLowerCase() || 'all';
  const payload = await fetchTesteJson('/sources', { lang: normalizedLanguage }, { ttlMs: 5 * 60 * 1000, timeoutMs: 6000 });
  const list = Array.isArray(payload?.sources) ? payload.sources : [];
  const map = new Map();
  list.forEach((source) => {
    const sourceId = String(source?.id || '').trim();
    if (!sourceId) return;
    map.set(sourceId, {
      id: sourceId,
      name: String(source?.name || 'Fonte Suwayomi').trim(),
      lang: normalizeTesteSourceLanguage(source?.lang || ''),
      supportsLatest: parseBooleanLike(source?.supportsLatest, false),
      isNsfw: parseBooleanLike(source?.isNsfw, false)
    });
  });

  if (normalizedLanguage === 'all' && map.size > 0) {
    const normalizeSourceName = (value) => {
      const key = String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
      return key === 'mangalivreto' || key === 'mangalivre' ? 'toonlivre' : key;
    };
    const currentSourcesByNameAndLanguage = new Map();
    map.forEach((source) => {
      const key = `${normalizeSourceName(source.name)}:${source.lang}`;
      const matches = currentSourcesByNameAndLanguage.get(key) || [];
      matches.push(source);
      currentSourcesByNameAndLanguage.set(key, matches);
    });
    const enabledSources = db.prepare(`
      SELECT source_id, source_name, lang, is_nsfw
      FROM enabled_sources
      WHERE is_active = 1
    `).all();
    const disableSource = db.prepare('UPDATE enabled_sources SET is_active = 0 WHERE source_id = ?');
    const updateSource = db.prepare(`
      UPDATE enabled_sources
      SET source_id = ?, source_name = ?, lang = ?, is_nsfw = ?
      WHERE source_id = ?
    `);
    const mergeSource = db.prepare(`
      UPDATE enabled_sources
      SET is_active = 1
      WHERE source_id = ?
    `);
    const reconcileEnabledSources = db.transaction(() => {
      enabledSources.forEach((enabledSource) => {
        if (map.has(String(enabledSource.source_id))) return;
        const key = `${normalizeSourceName(enabledSource.source_name)}:${normalizeTesteSourceLanguage(enabledSource.lang)}`;
        const matches = currentSourcesByNameAndLanguage.get(key) || [];
        if (matches.length !== 1) return;

        const replacement = matches[0];
        const replacementId = String(replacement.id);
        const replacementRow = db.prepare('SELECT source_id FROM enabled_sources WHERE source_id = ?').get(replacementId);
        const isNsfw = enabledSource.is_nsfw === 1 ? 1 : 0;
        if (replacementRow) {
          mergeSource.run(replacementId);
          disableSource.run(enabledSource.source_id);
        } else {
          updateSource.run(replacementId, replacement.name, replacement.lang, isNsfw, enabledSource.source_id);
        }
      });
    });
    reconcileEnabledSources();
  }

  return map;
}

async function ingestSearchResultsFromTeste(searchTerm, preferredLanguage) {
  const query = String(searchTerm || '').trim();
  if (!query) return [];

  let payload;
  try {
    payload = await fetchTesteJson('/search', {
      q: query,
      page: 1,
      lang: 'all'
    }, {
      ttlMs: 60_000
    });
  } catch {
    return [];
  }

  const results = Array.isArray(payload?.results) ? payload.results : [];
  if (results.length === 0) return [];

  const preferredTesteLang = mapProfileLanguageToTesteLanguage(preferredLanguage, 'pt');
  const dedupe = new Set();
  const scored = results
    .map((item) => {
      const sourceLang = normalizeTesteSourceLanguage(item?.lang || item?.source_lang || preferredTesteLang);
      const title = String(item?.title || '').trim();
      const titleKey = normalizeMangaTitleKey(title);
      const langScore =
        sourceLang && sourceLang === normalizeTesteSourceLanguage(preferredTesteLang)
          ? 50
          : sourceLang
            ? 12
            : 0;
      return {
        raw: item,
        sourceLang,
        titleKey,
        score: scoreTitleSimilarity(query, title) + langScore
      };
    })
    .filter((item) => item.titleKey)
    .sort((a, b) => b.score - a.score);

  const importedIds = [];
  for (const item of scored) {
    if (dedupe.has(item.titleKey)) continue;
    dedupe.add(item.titleKey);
    const mangaId = upsertSuwayomiManga(item.raw, item.sourceLang);
    if (Number.isInteger(mangaId)) {
      importedIds.push(mangaId);
    }
    if (importedIds.length >= 180) break;
  }

  return importedIds;
}

const liveSearchImportCache = new Map();
const LIVE_SEARCH_IMPORT_TTL_MS = 10 * 60 * 1000;

async function searchSuwayomiLiveAndImport(searchTerm, preferredLanguage = 'pt-br') {
  const query = String(searchTerm || '').trim();
  const normalizedQuery = normalizeMangaTitleKey(query);
  if (!query || normalizedQuery.length < 2) return [];

  const prefLang = normalizeProfileLanguage(preferredLanguage, 'pt-br');
  const cacheKey = `${normalizedQuery}|${prefLang}`;
  const lastRun = liveSearchImportCache.get(cacheKey);
  if (lastRun && Date.now() - lastRun < LIVE_SEARCH_IMPORT_TTL_MS) {
    return [];
  }
  liveSearchImportCache.set(cacheKey, Date.now());
  if (liveSearchImportCache.size > 300) {
    const oldestKey = liveSearchImportCache.keys().next().value;
    if (oldestKey) liveSearchImportCache.delete(oldestKey);
  }

  const enabledRows = db.prepare(`
    SELECT es.source_id, es.source_name, es.lang, COALESCE(sh.status, 'unknown') AS health
    FROM enabled_sources es
    LEFT JOIN source_health sh ON sh.source_url = 'suwayomi://source/' || es.source_id
    WHERE es.is_active = 1
      AND COALESCE(es.provider, 'suwayomi') <> 'mangadex'
      AND es.source_id <> 'mangadex'
      AND COALESCE(sh.status, 'unknown') <> 'down'
  `).all();

  if (enabledRows.length === 0) return [];

  // Prioriza fontes online no idioma preferido, depois multi-idioma/inglês, priorizando fontes confiáveis (MangaFire, MangaDex, MANGA Plus, Taiyō)
  const priorityScore = (row) => {
    let pts = 0;
    const lang = String(row.lang || '').toLowerCase();
    if (lang === prefLang) pts += 60;
    else if (lang === 'all') pts += 45;
    else if (lang === 'en') pts += 30;
    if (row.health === 'up') pts += 35;
    const name = String(row.source_name || '').toLowerCase();
    if (name.includes('mangafire')) pts += 25;
    else if (name.includes('mangadex')) pts += 22;
    else if (name.includes('manga plus')) pts += 18;
    else if (name.includes('taiy')) pts += 15;
    return pts;
  };

  const selectedSources = [...enabledRows]
    .sort((a, b) => priorityScore(b) - priorityScore(a))
    .slice(0, 6);

  const candidates = [];
  await Promise.all(
    selectedSources.map(async (src) => {
      try {
        const raw = await fetchSuwayomiJson(
          `/source/${encodeURIComponent(src.source_id)}/search`,
          { searchTerm: query, pageNum: 1 },
          { ttlMs: 60_000, timeoutMs: 5500 }
        );
        const list = Array.isArray(raw?.mangaList) ? raw.mangaList : [];
        for (const item of list.slice(0, 12)) {
          const title = String(item?.title || '').trim();
          const normTitle = normalizeMangaTitleKey(title);
          if (!title || !normTitle) continue;
          const sim = scoreTitleSimilarity(query, title);
          const directMatch = normTitle.includes(normalizedQuery) || (normTitle.length >= 4 && normalizedQuery.includes(normTitle));
          if (!directMatch && sim < 95) continue;
          candidates.push({
            item,
            source: src,
            normTitle,
            score: (directMatch ? 200 : 0) + sim + (String(src.lang).toLowerCase() === prefLang ? 40 : 0)
          });
        }
      } catch {
        // Fonte individual é best-effort
      }
    })
  );

  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.score - a.score);
  const picked = [];
  const seenKeys = new Set();
  for (const c of candidates) {
    const key = `${c.source.source_id}|${c.normTitle}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    picked.push(c);
    if (picked.length >= 8) break;
  }

  const importedIds = [];
  await Promise.all(
    picked.map(async ({ item, source }) => {
      const extId = String(item?.id || '').trim();
      if (!extId) return;
      let detail = item;
      try {
        const fetched = await fetchSuwayomiJson(
          `/manga/${encodeURIComponent(extId)}`,
          { onlineFetch: true },
          { ttlMs: 120_000, timeoutMs: 4500 }
        );
        if (fetched && fetched.title) detail = fetched;
      } catch {
        // Usa dados básicos se onlineFetch falhar
      }

      const formatted = formatSuwayomiManga(detail, {
        id: source.source_id,
        name: source.source_name,
        lang: source.lang
      });
      if (!Array.isArray(formatted.genre) || formatted.genre.length === 0) {
        formatted.genre = ['manga'];
      }
      formatted.chapters = [1];
      const effectiveLang = source.lang === 'all' ? prefLang : (source.lang || prefLang);
      const mangaId = upsertSuwayomiManga(formatted, effectiveLang);
      if (Number.isInteger(mangaId) && mangaId > 0) {
        importedIds.push(mangaId);
      }
    })
  );

  return importedIds;
}

async function ingestPopularFromTeste(preferredLanguage) {
  let sourceMap = new Map();
  try {
    sourceMap = await fetchTesteSourcesMap(mapProfileLanguageToTesteLanguage(preferredLanguage, 'pt'));
  } catch {
    return [];
  }
  const preferredTesteLang = mapProfileLanguageToTesteLanguage(preferredLanguage, 'pt');

  const orderedSources = Array.from(sourceMap.values()).sort((a, b) => {
    const aPreferred = a.lang === normalizeTesteSourceLanguage(preferredTesteLang) ? 1 : 0;
    const bPreferred = b.lang === normalizeTesteSourceLanguage(preferredTesteLang) ? 1 : 0;
    if (aPreferred !== bPreferred) return bPreferred - aPreferred;
    return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
  });

  const selectedSources = orderedSources.slice(0, 6);
  const importedIds = [];
  const seenTitles = new Set();

  await Promise.all(
    selectedSources.map(async (source) => {
      try {
        const payload = await fetchTesteJson('/popular', {
          source_id: source.id,
          page: 1
        }, {
          ttlMs: 90_000
        });
        const results = Array.isArray(payload?.results) ? payload.results : [];
        results.forEach((item) => {
          const titleKey = normalizeMangaTitleKey(item?.title);
          if (!titleKey || seenTitles.has(titleKey)) return;
          seenTitles.add(titleKey);
          const mangaId = upsertSuwayomiManga(item, source.lang);
          if (Number.isInteger(mangaId)) {
            importedIds.push(mangaId);
          }
        });
      } catch {
        // Fonte individual é best-effort.
      }
    })
  );

  return importedIds;
}

function decodeSuwayomiChapterId(chapterId) {
  const raw = String(chapterId || '').trim();
  const match = /^sw:([^:]+):(.+)$/i.exec(raw);
  if (!match) return null;
  return {
    mangaExternalId: match[1],
    chapterRef: match[2]
  };
}

async function searchMangadexByTitle(title, limit = 8, aliases = [], includeNsfw = false) {
  const searchTerms = buildSearchTermsWithAliases(title, aliases).slice(0, 4);
  if (searchTerms.length === 0) return [];

  const cappedLimit = Math.max(1, Math.min(16, Number(limit) || 8));
  const collected = new Map();

  for (const term of searchTerms) {
    const params = new URLSearchParams();
    params.set('title', term);
    params.set('limit', String(cappedLimit));
    params.set('order[relevance]', 'desc');
    params.set('hasAvailableChapters', 'true');
    params.set('includes[]', 'author');
    params.append('includes[]', 'cover_art');

    if (!includeNsfw) {
      params.set('contentRating[]', 'safe');
      params.append('contentRating[]', 'suggestive');
    }

    const searchUrl = `https://api.mangadex.org/manga?${params.toString()}`;
    let payload;
    try {
      // eslint-disable-next-line no-await-in-loop
      payload = await fetchJson(searchUrl, {
        cacheKey: `mangadex:search:${searchUrl}`,
        ttlMs: 5 * 60 * 1000
      });
    } catch {
      // Termo individual é best-effort.
      // eslint-disable-next-line no-continue
      continue;
    }

    const rows = Array.isArray(payload?.data) ? payload.data : [];
    rows.forEach((item) => {
      const externalId = String(item?.id || '').trim();
      if (!externalId) return;
      const attributes = item?.attributes || {};
      const titleCandidate = pickLocalizedTitle(attributes?.title);
      const altTitles = Array.isArray(attributes?.altTitles) ? attributes.altTitles : [];
      const altAliases = [];
      altTitles.forEach((entry) => {
        if (!entry || typeof entry !== 'object') return;
        Object.values(entry).forEach((value) => {
          const text = String(value || '').replace(/\s+/g, ' ').trim();
          if (text) altAliases.push(text);
        });
      });
      extractAlternativeTitlesFromDescription(pickLocalizedTitle(attributes?.description || {}), 10)
        .forEach((alias) => altAliases.push(alias));

      const score = Math.max(
        scoreTitleSimilarity(title, titleCandidate || title),
        ...altAliases.map((alias) => scoreTitleSimilarity(title, alias))
      );

      const existing = collected.get(externalId);
      if (!existing || score > existing.score) {
        collected.set(externalId, {
          externalId,
          sourceName: 'MangaDex',
          sourceUrl: 'https://mangadex.org',
          title: titleCandidate || term,
          aliases: altAliases,
          score
        });
      }
    });
  }

  return Array.from(collected.values())
    .sort((a, b) => {
      const diff = b.score - a.score;
      if (diff !== 0) return diff;
      return a.externalId.localeCompare(b.externalId, 'pt-BR');
    })
    .slice(0, cappedLimit);
}

async function loadMangadexFallbackChapters(manga, options = {}) {
  if (!manga?.id) return null;

  const languageMode = String(options.languageMode || 'preferred').trim().toLowerCase() || 'preferred';
  const targetSourceLang = normalizeTesteSourceLanguage(options.targetSourceLang || '');
  const searchAliases = Array.isArray(options.searchAliases) ? options.searchAliases : [];
  const preferredLanguages =
    targetSourceLang === 'en'
      ? ['en', 'es', 'pt-br', 'pt']
      : targetSourceLang === 'es'
        ? ['es', 'en', 'pt-br', 'pt']
        : ['pt-br', 'pt', 'en', 'es'];

  const knownOrigins = getMangaOrigins(manga.id)
    .filter((origin) => String(origin?.source_url || '').includes('mangadex.org'))
    .map((origin) => ({
      externalId: String(origin.external_id || '').trim(),
      sourceName: origin.source_name || 'MangaDex',
      sourceUrl: origin.source_url || 'https://mangadex.org',
      title: manga.title
    }))
    .filter((item) => item.externalId);

  const searchedOrigins = knownOrigins.length > 0 ? [] : await searchMangadexByTitle(manga.title, 10, searchAliases);
  const mergedCandidates = [...knownOrigins, ...searchedOrigins];
  if (mergedCandidates.length === 0) return null;

  const deduped = [];
  const seenIds = new Set();
  mergedCandidates.forEach((candidate) => {
    if (!candidate?.externalId || seenIds.has(candidate.externalId)) return;
    seenIds.add(candidate.externalId);
    const aliasesForScore = Array.isArray(candidate.aliases) ? candidate.aliases : [];
    const candidateScore = Math.max(
      scoreTitleSimilarity(manga.title, candidate.title || manga.title),
      ...aliasesForScore.map((alias) => scoreTitleSimilarity(manga.title, alias))
    );
    deduped.push({
      ...candidate,
      score: candidateScore
    });
  });

  deduped.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (scoreDiff !== 0) return scoreDiff;
    return a.externalId.localeCompare(b.externalId, 'pt-BR');
  });

  const languageModeForFetch = languageMode === 'all' ? 'all' : languageMode === 'preferred' ? 'preferred' : targetSourceLang || 'preferred';

  for (const candidate of deduped.slice(0, 8)) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const payload = await fetchMangadexChapters(candidate.externalId, {
        preferredLanguages,
        languageMode: languageModeForFetch
      });
      if (!Array.isArray(payload?.chapters) || payload.chapters.length === 0) {
        // eslint-disable-next-line no-continue
        continue;
      }

      return {
        candidate,
        chapters: payload.chapters,
        availableLanguages: Array.isArray(payload.availableLanguages) ? payload.availableLanguages : [],
        aliases: Array.isArray(candidate.aliases) ? candidate.aliases : []
      };
    } catch {
      // Candidato individual é best-effort.
    }
  }

  return null;
}

function pickLocalizedTitle(titleObj) {
  if (!titleObj || typeof titleObj !== 'object') return '';
  const direct = titleObj['pt-br'] || titleObj.pt || titleObj.es || titleObj.en;
  if (direct && String(direct).trim()) return String(direct).trim();
  const first = Object.values(titleObj).find((value) => String(value || '').trim());
  return first ? String(first).trim() : '';
}

function upsertMangaOrigin(mangaId, sourceName, sourceUrl, externalId) {
  if (!Number.isInteger(Number(mangaId)) || !externalId) return;
  mangaRepository.upsertMangaOrigin(mangaId, sourceName, sourceUrl, externalId);
}

app.get('/api/suwayomi-sources', requireAuth, requireOwner, async (req, res) => {
  try {
    const sourceMap = await fetchTesteSourcesMap('all');
    const sources = Array.from(sourceMap.values())
      .map(s => ({
        id: s.id,
        name: s.name,
        lang: s.lang,
        provider: 'suwayomi'
      }))
      .filter(s => {
        const lang = normalizeTesteSourceLanguage(s.lang);
        return ['pt-br', 'en', 'es'].includes(lang);
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

    return res.json({ sources });
  } catch (err) {
    return res.status(500).json({ error: 'Erro ao buscar fontes do Suwayomi: ' + err.message });
  }
});

async function isSourceEnabled(sourceIdOrName) {
  try {
    const row = db.prepare(`
      SELECT 1 FROM enabled_sources 
      WHERE (source_id = ? OR source_name = ?) 
      AND is_active = 1
    `).get(sourceIdOrName, sourceIdOrName);
    return !!row;
  } catch {
    return false;
  }
}

app.get('/api/admin/sources/:sourceId/remote-search', requireAuth, requireOwner, async (req, res) => {
  const sourceId = req.params.sourceId;
  const search = String(req.query.q || '').trim();
  const page = Math.max(1, Number(req.query.page) || 1);

  try {
    if (sourceId === 'mangadex') {
      return res.status(410).json({ error: 'MangaDex foi removido do sistema.' });
    }

    const SUWAYOMI_BASE = String(process.env.SUWAYOMI_BASE || 'http://127.0.0.1:4567').replace(/\/+$/, '');
    let url = `${SUWAYOMI_BASE}/api/v1/source/${encodeURIComponent(sourceId)}/popular/${page}`;
    
    if (search) {
      // O Suwayomi v1 usa 'searchTerm' e a página vai na query, não no path para busca
      url = `${SUWAYOMI_BASE}/api/v1/source/${encodeURIComponent(sourceId)}/search?searchTerm=${encodeURIComponent(search)}&page=${page}`;
    }

    try {
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      
      // Suwayomi v1 usa 'mangaList', Mihon usa 'mangas' ou 'results'
      const rawResults = payload.mangaList || payload.results || payload.mangas || payload.data || (Array.isArray(payload) ? payload : []);
      const results = Array.isArray(rawResults) ? rawResults : [];
      

      return res.json({
        mangas: results.map(item => {
          // Captura o ID/URL que identifica o mangá na fonte
          const mId = item.id || item.url || (item.url && typeof item.url === 'object' ? item.url.url : null);
          //thumbnailUrl do Suwayomi é um caminho local, usar proxy se necessário
          let coverUrl = item.thumbnailUrl || '';
          if (coverUrl.startsWith('/')) {
            // Converter URL local do Suwayomi para proxy assinado
            coverUrl = buildImageProxyUrl(`${SUWAYOMI_BASE}${coverUrl}`);
          }
          return {
            id: mId,
            title: item.title || 'Unknown title',
            coverUrl,
            author: item.author || '',
            genres: Array.isArray(item.genre) ? item.genre : [],
            sourceId: item.sourceId || sourceId,
            sourceName: item.sourceName || ''
          };
        }).filter(m => m.id && m.title)
      });
    } catch (err) {
      console.error(`[admin:remote-search] Erro ao buscar dados de ${sourceId}:`, err.message);
      return res.json({ mangas: [], error: err.message });
    }
  } catch (err) {
    console.error(`[admin:remote-search] Erro ao buscar dados de ${sourceId}:`, err);
    return res.status(500).json({ error: 'Erro ao buscar dados remotos da fonte: ' + err.message });
  }
});

function syncSpecificSource(sourceId) {
  if (String(sourceId || '').trim() === 'mangadex') return;
  const projectRoot = path.join(__dirname, '..');
  const scriptPath = path.join(projectRoot, 'scripts', 'sync-mihon-repos.js');
  
  
  const child = spawn(process.execPath, [scriptPath, '--source', sourceId], {
    cwd: projectRoot,
    env: {
      ...process.env,
      SYNC_CONTINUOUS: '0'
    },
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true
  });
  
  child.unref();
}

function readRawMangaChapterCount(rawManga) {
  if (!rawManga || typeof rawManga !== 'object') return 0;
  const directCount = Number(rawManga.chapterCount ?? rawManga.totalChapters);
  if (Number.isFinite(directCount) && directCount > 0) return Math.round(directCount);
  if (Array.isArray(rawManga.chapters) && rawManga.chapters.length > 0) {
    return rawManga.chapters.length;
  }
  return 0;
}

async function checkSourceHasAvailableChapters(sourceId) {
  const targetSourceId = String(sourceId || '').trim();
  if (!targetSourceId) {
    return {
      hasAvailableChapters: false,
      reason: 'invalid_source'
    };
  }

  let popularPayload;
  try {
    popularPayload = await fetchSuwayomiJson(
      `/source/${encodeURIComponent(targetSourceId)}/popular/1`,
      null,
      {
        ttlMs: 15_000,
        skipCache: true,
        timeoutMs: 12_000
      }
    );
  } catch (error) {
    return {
      hasAvailableChapters: false,
      reason: 'popular_unavailable',
      error: String(error?.message || error)
    };
  }

  const mangaList = Array.isArray(popularPayload?.mangaList) ? popularPayload.mangaList : [];
  if (mangaList.length === 0) {
    return {
      hasAvailableChapters: false,
      reason: 'empty_catalog'
    };
  }

  if (mangaList.some((item) => readRawMangaChapterCount(item) > 0)) {
    return {
      hasAvailableChapters: true,
      reason: 'chapter_count_metadata'
    };
  }

  const probeIds = mangaList
    .map((item) => String(item?.id || '').trim())
    .filter(Boolean)
    .slice(0, SOURCE_CHAPTER_PROBE_MAX_MANGAS);

  if (probeIds.length === 0) {
    return {
      hasAvailableChapters: false,
      reason: 'missing_manga_ids'
    };
  }

  let successfulProbes = 0;
  let lastProbeError = '';

  for (const mangaExternalId of probeIds) {
    try {
      const chaptersPayload = await fetchSuwayomiMangaChapters(mangaExternalId, 'desc', { skipCache: true });
      successfulProbes += 1;
      const chapters = Array.isArray(chaptersPayload?.chapters) ? chaptersPayload.chapters : [];
      if (chapters.length > 0) {
        return {
          hasAvailableChapters: true,
          reason: 'chapter_probe',
          checkedMangaId: mangaExternalId
        };
      }
    } catch (error) {
      lastProbeError = String(error?.message || error);
    }
  }

  if (successfulProbes === 0) {
    return {
      hasAvailableChapters: false,
      reason: 'chapter_probe_failed',
      error: lastProbeError
    };
  }

  return {
    hasAvailableChapters: false,
    reason: 'no_chapters'
  };
}

function removeSourceData(source) {
  if (!source) return;
  const { source_id: sourceId, provider } = source;

  if (provider === 'mangadex' || sourceId === 'mangadex' || sourceId === '1') return;
  const sourceUrl = `suwayomi://source/${sourceId}`;
  db.prepare('DELETE FROM manga_origins WHERE source_url = ? OR source_url LIKE ?').run(sourceUrl, `%/${sourceId}`);
  db.prepare('DELETE FROM manga_source_cache WHERE source_id = ?').run(sourceId);
  db.prepare('DELETE FROM manga_chapters_cache WHERE source_key LIKE ?').run(`sw:${sourceId}:%`);
  
  // Limpa referências de capítulos do Suwayomi que ficaram órfãs desta fonte
  db.prepare(`
    DELETE FROM suwayomi_chapter_refs 
    WHERE manga_external_id NOT IN (SELECT external_id FROM manga_origins)
  `).run();
}

function cleanupOrphanMangas() {
  // Preserva QUALQUER mangá que possua outra origem ativa, download local pronto,
  // ou vínculo de usuário (biblioteca, favoritos, histórico, favoritos de página, comentários, categorias ou banimento).
  // Assim, remover uma fonte ou apagar todas as fontes para readicionar depois NUNCA apaga dados de usuários:
  // o mangá fica oculto da busca pública até uma nova fonte ser adicionada e revincular automaticamente pelo título/aliases.
  const orphanMangas = db.prepare(`
    SELECT m.id FROM mangas m
    WHERE NOT EXISTS (SELECT 1 FROM manga_origins mo WHERE mo.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM downloaded_mangas dm WHERE dm.manga_id = m.id AND dm.status = 'ready' AND dm.chapters_count > 0)
      AND NOT EXISTS (SELECT 1 FROM library_entries le WHERE le.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM favorites f WHERE f.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM reading_history rh WHERE rh.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM page_bookmarks pb WHERE pb.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM chapter_comments cc WHERE cc.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM page_comments pc WHERE pc.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM user_manga_categories umc WHERE umc.manga_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM banned_mangas bm WHERE bm.manga_id = m.id)
  `).all();

  if (orphanMangas.length === 0) return;

  const tablesToClean = [
    'manga_categories',
    'manga_languages',
    'manga_aliases',
    'manga_source_cache',
    'manga_chapters_cache',
    'manga_origins'
  ];

  // Executa em lotes de 500 para nunca estourar o limite de parâmetros SQLite (999) ao remover muitas fontes
  const BATCH_SIZE = 500;
  const tx = db.transaction((ids) => {
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(',');
      for (const table of tablesToClean) {
        try {
          db.prepare(`DELETE FROM ${table} WHERE manga_id IN (${placeholders})`).run(...batch);
        } catch {
          // Silencioso se a tabela/coluna não existir
        }
      }
      db.prepare(`DELETE FROM mangas WHERE id IN (${placeholders})`).run(...batch);
    }
  });
  tx(orphanMangas.map((m) => m.id));
}
app.get('/api/admin/sources/remote', requireAuth, requireOwner, async (req, res) => {
  try {
    const d = await fetchSuwayomiSources('all');
    return res.json({ sources: d.sources || [] });
  } catch (error) {
    return res.status(502).json({ error: `Falha ao listar fontes remotas: ${error.message}` });
  }
});

app.get('/api/admin/extensions', requireAuth, requireOwner, async (req, res) => {
  try {
    const raw = await fetchSuwayomiJson('/extension/list', null, { ttlMs: 0, timeoutMs: 25000 });
    const list = (Array.isArray(raw) ? raw : []).map((ext) => ({
      pkgName: String(ext?.pkgName || '').trim(),
      name: String(ext?.name || '').trim(),
      lang: String(ext?.lang || '').trim().toLowerCase(),
      versionName: String(ext?.versionName || '').trim(),
      isNsfw: Boolean(ext?.isNsfw),
      installed: Boolean(ext?.installed),
      hasUpdate: Boolean(ext?.hasUpdate),
      obsolete: Boolean(ext?.obsolete),
      repo: String(ext?.repo || '').trim()
    })).filter((ext) => ext.pkgName && ext.name);

    list.sort((a, b) => {
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
      return a.name.localeCompare(b.name, 'pt-BR');
    });

    return res.json({ extensions: list });
  } catch (error) {
    return res.status(502).json({ error: `Falha ao listar extensões do Suwayomi/Mihon: ${error.message}` });
  }
});

app.post('/api/admin/extensions/:action', requireAuth, requireOwner, async (req, res) => {
  const action = String(req.params.action || '').trim().toLowerCase();
  if (!['install', 'update', 'uninstall'].includes(action)) {
    return res.status(400).json({ error: 'Ação inválida. Use install, update ou uninstall.' });
  }
  const pkgName = String(req.body?.pkgName || '').trim();
  if (!pkgName || !/^[a-zA-Z0-9._-]+$/.test(pkgName)) {
    return res.status(400).json({ error: 'pkgName inválido.' });
  }

  try {
    const targetUrl = buildSuwayomiUrl(`/extension/${action}/${encodeURIComponent(pkgName)}`);
    const resp = await fetch(targetUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(45000)
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      return res.status(502).json({ error: `Suwayomi retornou HTTP ${resp.status}: ${text.slice(0, 200)}` });
    }
    if (externalJsonCache && typeof externalJsonCache.clear === 'function') {
      externalJsonCache.clear();
    }
    return res.json({ success: true, action, pkgName });
  } catch (error) {
    return res.status(502).json({ error: `Falha ao executar ${action} na extensão: ${error.message}` });
  }
});

app.get('/api/sources/enabled', requireAuth, requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT
      es.source_id,
      es.source_name,
      es.lang,
      es.provider,
      (
        SELECT COUNT(*)
        FROM manga_origins mo
        WHERE mo.source_url = 'suwayomi://source/' || es.source_id
      ) AS manga_count
    FROM enabled_sources es
    WHERE es.is_active = 1
      AND coalesce(es.provider, 'suwayomi') <> 'mangadex'
      AND es.source_id <> 'mangadex'
    ORDER BY es.source_name ASC
  `).all();
  return res.json({ sources: rows });
});

app.get('/api/admin/sources', requireAuth, requireOwner, (req, res) => {
  const rows = db.prepare(`
    SELECT 
      es.*,
      COALESCE(sh.status, 'unknown') AS health_status,
      COALESCE(sh.failure_count, 0) AS failure_count,
      COALESCE(sh.last_error, '') AS last_error,
      sh.last_checked_at AS health_checked_at,
      (SELECT COUNT(*) FROM manga_origins mo 
       WHERE mo.source_url = 'suwayomi://source/' || es.source_id
      ) as manga_count
    FROM enabled_sources es
    LEFT JOIN source_health sh
      ON sh.source_url = 'suwayomi://source/' || es.source_id
    WHERE es.is_active = 1
      AND coalesce(es.provider, 'suwayomi') <> 'mangadex'
      AND es.source_id <> 'mangadex'
    ORDER BY
      CASE COALESCE(sh.status, 'unknown')
        WHEN 'down' THEN 0
        WHEN 'unknown' THEN 1
        ELSE 2
      END,
      es.source_name ASC
  `).all();
  return res.json({ sources: rows });
});

app.post('/api/admin/sources', requireAuth, requireOwner, async (req, res) => {
  const { sourceId, sourceName, lang, provider, isActive, isNsfw } = req.body;
  if (!sourceId || !sourceName || !lang) return res.status(400).json({ error: 'Dados incompletos.' });
  if (String(sourceId).trim() === 'mangadex' || String(provider || '').trim().toLowerCase() === 'mangadex') {
    return res.status(410).json({ error: 'MangaDex foi removido do sistema.' });
  }

  const normalizedProvider = String(provider || 'suwayomi').trim().toLowerCase() || 'suwayomi';
  if (isActive && normalizedProvider === 'suwayomi') {
    const availability = await checkSourceHasAvailableChapters(sourceId);
    if (!availability.hasAvailableChapters) {
      if (availability.reason === 'popular_unavailable' || availability.reason === 'chapter_probe_failed') {
        return res.status(502).json({
          error: `Não foi possível validar capítulos da fonte agora (${availability.error || 'serviço indisponível'}).`
        });
      }
      return res.status(422).json({ error: 'Fonte sem capítulos disponíveis. Não foi adicionada.' });
    }
  }

  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO enabled_sources (source_id, source_name, lang, provider, is_active, is_nsfw)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        source_name = excluded.source_name,
        lang = excluded.lang,
        is_active = excluded.is_active,
        is_nsfw = excluded.is_nsfw
    `).run(sourceId, sourceName, normalizeTesteSourceLanguage(lang), normalizedProvider, isActive ? 1 : 0, isNsfw ? 1 : 0);

    if (!isActive) {
      removeSourceData({ source_id: sourceId, provider: normalizedProvider });
      cleanupOrphanMangas();
    }
  });
  tx();

  // Aborta o processo de sincronização atual para que ele reinicie respeitando as mudanças
  stopSync();

  if (isActive) {
    syncSpecificSource(sourceId);
  }

  return res.json({ success: true });
});

app.patch('/api/admin/sources/:sourceId', requireAuth, requireOwner, (req, res) => {
  const { sourceId } = req.params;
  const { isActive, isNsfw } = req.body;

  const source = db.prepare('SELECT 1 FROM enabled_sources WHERE source_id = ?').get(sourceId);
  if (!source) return res.status(404).json({ error: 'Fonte não encontrada.' });

  const updates = [];
  const params = [];

  if (isActive !== undefined) {
    updates.push('is_active = ?');
    params.push(isActive ? 1 : 0);
  }

  if (isNsfw !== undefined) {
    updates.push('is_nsfw = ?');
    params.push(isNsfw ? 1 : 0);
  }

  if (updates.length === 0) return res.status(400).json({ error: 'Nada para atualizar.' });

  params.push(sourceId);
  db.prepare(`UPDATE enabled_sources SET ${updates.join(', ')} WHERE source_id = ?`).run(...params);

  if (isActive === false) {
    const s = db.prepare('SELECT provider FROM enabled_sources WHERE source_id = ?').get(sourceId);
    removeSourceData({ source_id: sourceId, provider: s?.provider || 'suwayomi' });
    cleanupOrphanMangas();
  }

  return res.json({ success: true });
});

app.delete('/api/admin/sources/down/all', requireAuth, requireOwner, (req, res) => {
  const downSources = db.prepare(`
    SELECT es.*
    FROM enabled_sources es
    JOIN source_health sh
      ON sh.source_url = 'suwayomi://source/' || es.source_id
    WHERE sh.status = 'down'
      AND coalesce(es.provider, 'suwayomi') <> 'mangadex'
      AND es.source_id <> 'mangadex'
  `).all();

  if (downSources.length === 0) {
    return res.json({ success: true, removedCount: 0 });
  }

  const tx = db.transaction(() => {
    for (const source of downSources) {
      db.prepare('DELETE FROM enabled_sources WHERE source_id = ?').run(source.source_id);
      removeSourceData(source);
    }
    cleanupOrphanMangas();
  });
  tx();

  stopSync();

  return res.json({
    success: true,
    removedCount: downSources.length,
    removedNames: downSources.map((s) => s.source_name)
  });
});

app.delete('/api/admin/sources/:sourceId', requireAuth, requireOwner, (req, res) => {
  const sourceId = req.params.sourceId;
  const tx = db.transaction(() => {
    const source = db.prepare('SELECT * FROM enabled_sources WHERE source_id = ?').get(sourceId);
    if (!source) return;

    db.prepare('DELETE FROM enabled_sources WHERE source_id = ?').run(sourceId);
    removeSourceData(source);
    cleanupOrphanMangas();
  });
  tx();

  // Aborta o processo de sincronização atual para refletir a exclusão
  stopSync();

  return res.json({ success: true });
});

app.get('/api/admin/sources/:sourceId/mangas', requireAuth, requireOwner, (req, res) => {
  const sourceId = req.params.sourceId;
  const sourceUrl = `suwayomi://source/${sourceId}`;
  
  const rows = db.prepare(`
    SELECT m.id, m.title, m.cover_url
    FROM mangas m
    JOIN manga_origins mo ON mo.manga_id = m.id
    WHERE mo.source_url = ?
    ORDER BY m.id DESC
    LIMIT 100
  `).all(sourceUrl);

  const mangas = rows.map((row) => ({
    id: row.id,
    title: row.title,
    coverUrl: `/api/mangas/${row.id}/cover`
  }));

  return res.json({ mangas });
});

app.get('/api/genres', attachOptionalUser, (req, res) => {
  const userId = req.user?.userId;
  const nsfwFilter = userId ? buildNsfwGenreFilter(userId) : { clause: '1=1', params: [] };

  const genres = db
    .prepare(`
      SELECT c.id, c.name, COUNT(DISTINCT mc.manga_id) AS manga_count
      FROM categories c
      LEFT JOIN manga_categories mc ON mc.category_id = c.id
      LEFT JOIN mangas m ON m.id = mc.manga_id
      WHERE c.name NOT GLOB '[0-9]*' AND c.name NOT GLOB '[0-9][0-9][0-9][0-9]*'
        AND ${nsfwFilter.clause}
      GROUP BY c.id
      ORDER BY c.name
    `)
    .all(...nsfwFilter.params)
    .map((row) => ({
      id: row.id,
      name: row.name,
      mangaCount: row.manga_count || 0
    }));

  return res.json({ genres });
});

app.get('/api/categories', requireAuth, (req, res) => {
  const categories = db
    .prepare(`
      SELECT uc.id, uc.name, COUNT(umc.manga_id) AS manga_count
      FROM user_categories uc
      LEFT JOIN user_manga_categories umc ON umc.category_id = uc.id AND umc.user_id = uc.user_id
      WHERE uc.user_id = ?
      GROUP BY uc.id
      ORDER BY uc.name
    `)
    .all(req.user.userId)
    .map((row) => ({
      id: row.id,
      name: row.name,
      mangaCount: row.manga_count || 0
    }));

  return res.json({ categories });
});

app.post('/api/categories', requireAuth, (req, res) => {
  const { name } = req.body || {};
  const normalizedName = String(name || '').trim();

  if (!normalizedName) {
    return res.status(400).json({ error: 'Category name is required.' });
  }

  db.prepare('INSERT OR IGNORE INTO user_categories (user_id, name) VALUES (?, ?)').run(req.user.userId, normalizedName);
  const category = db
    .prepare('SELECT id, name FROM user_categories WHERE user_id = ? AND name = ?')
    .get(req.user.userId, normalizedName);
  return res.status(201).json({ category });
});

app.patch('/api/categories/:id', requireAuth, (req, res) => {
  const categoryId = Number(req.params.id);
  const name = String(req.body?.name || '').trim();

  if (!Number.isInteger(categoryId)) {
    return res.status(400).json({ error: 'Invalid category ID.' });
  }

  if (!name) {
    return res.status(400).json({ error: 'Category name is required.' });
  }

  const category = db
    .prepare('SELECT id FROM user_categories WHERE id = ? AND user_id = ?')
    .get(categoryId, req.user.userId);
  if (!category) {
    return res.status(404).json({ error: 'Category not found.' });
  }

  const existingByName = db
    .prepare('SELECT id FROM user_categories WHERE user_id = ? AND name = ? AND id <> ?')
    .get(req.user.userId, name, categoryId);
  if (existingByName) {
    return res.status(409).json({ error: 'A category with this name already exists.' });
  }

  db.prepare('UPDATE user_categories SET name = ? WHERE id = ? AND user_id = ?').run(name, categoryId, req.user.userId);
  const updated = db
    .prepare('SELECT id, name FROM user_categories WHERE id = ? AND user_id = ?')
    .get(categoryId, req.user.userId);
  return res.json({ category: updated });
});

app.delete('/api/categories/:id', requireAuth, (req, res) => {
  const categoryId = Number(req.params.id);
  if (!Number.isInteger(categoryId)) {
    return res.status(400).json({ error: 'Invalid category ID.' });
  }

  const exists = db
    .prepare('SELECT id FROM user_categories WHERE id = ? AND user_id = ?')
    .get(categoryId, req.user.userId);
  if (!exists) {
    return res.status(404).json({ error: 'Category not found.' });
  }

  db.prepare('DELETE FROM user_categories WHERE id = ? AND user_id = ?').run(categoryId, req.user.userId);
  return res.json({ message: 'Category removed successfully.' });
});

app.get('/api/settings', requireAuth, (req, res) => {
  const preferredLanguage = getUserPreferredLanguage(req.user.userId);

  const stats = db
    .prepare(`
      SELECT
        (SELECT COUNT(*) FROM library_entries WHERE user_id = ?) AS library_count,
        (SELECT COUNT(*) FROM favorites WHERE user_id = ?) AS favorite_count,
        (SELECT COALESCE(SUM(current_chapter), 0) FROM library_entries WHERE user_id = ?) AS chapters_read,
        (SELECT COALESCE(SUM(last_page), 0) FROM library_entries WHERE user_id = ?) AS pages_read,
        (SELECT COUNT(*) FROM library_entries le JOIN mangas m ON m.id = le.manga_id WHERE le.user_id = ? AND m.publication_status = 'completed') AS completed_in_library,
        (SELECT COUNT(*) FROM library_entries le JOIN mangas m ON m.id = le.manga_id WHERE le.user_id = ? AND m.publication_status IN ('ongoing', 'hiatus')) AS ongoing_in_library,
        (SELECT COUNT(*) FROM user_categories WHERE user_id = ?) AS categories_count
    `)
    .get(
      req.user.userId,
      req.user.userId,
      req.user.userId,
      req.user.userId,
      req.user.userId,
      req.user.userId,
      req.user.userId
    );

  return res.json({
    preferences: {
      preferredLanguage,
      nsfwProtection: getUserNsfwProtection(req.user.userId)
    },
    stats: {
      libraryCount: stats.library_count || 0,
      favoriteCount: stats.favorite_count || 0,
      chaptersRead: stats.chapters_read || 0,
      pagesRead: stats.pages_read || 0,
      completedInLibrary: stats.completed_in_library || 0,
      ongoingInLibrary: stats.ongoing_in_library || 0,
      categoriesCount: stats.categories_count || 0
    }
  });
});

app.patch('/api/settings/language', requireAuth, (req, res) => {
  const preferredLanguage = normalizeProfileLanguage(req.body?.preferredLanguage, '');

  if (!preferredLanguage || !PROFILE_LANGUAGES.has(preferredLanguage)) {
    return res.status(400).json({ error: 'Invalid language. Use pt-br, en or es.' });
  }

  ensureUserPreference(req.user.userId);
  db.prepare(`
    UPDATE user_preferences
    SET preferred_language = ?, updated_at = datetime('now')
    WHERE user_id = ?
  `).run(preferredLanguage, req.user.userId);

  return res.json({ preferredLanguage });
});

app.patch('/api/settings/nsfw', requireAuth, (req, res) => {
  const raw = Number(req.body?.nsfwProtection);
  const level = Number.isInteger(raw) ? Math.max(1, Math.min(3, raw)) : 1;
  setUserNsfwProtection(req.user.userId, level);
  return res.json({ nsfwProtection: level });
});
app.get('/api/admin/catalog/health', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const totalMangas = db.prepare('SELECT COUNT(*) as count FROM mangas').get().count;
    const missingCover = db.prepare('SELECT COUNT(*) as count FROM mangas WHERE cover_url IS NULL OR cover_url = \'\'').get().count;
    const missingDescription = db.prepare('SELECT COUNT(*) as count FROM mangas WHERE description IS NULL OR description = \'\'').get().count;
    const missingGenres = db.prepare('SELECT COUNT(*) as count FROM mangas m WHERE NOT EXISTS (SELECT 1 FROM manga_categories mc WHERE mc.manga_id = m.id)').get().count;
    const duplicatedTitleGroups = db.prepare(`
      SELECT COUNT(*) as count FROM (
        SELECT normalized_title FROM mangas
        GROUP BY normalized_title
        HAVING COUNT(*) > 1
      )
    `).get().count;

    return res.json({
      health: {
        totalMangas,
        missingCover,
        missingDescription,
        missingGenres,
        duplicatedTitleGroups
      }
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/catalog/duplicates', requireAuth, requireAdmin, (req, res) => {
  const groups = db.prepare(`
    SELECT normalized_title, COUNT(*) as count
    FROM mangas
    GROUP BY normalized_title
    HAVING COUNT(*) > 1
    ORDER BY count DESC
    LIMIT 100
  `).all();

  const detailedGroups = groups.map((g) => {
    const members = db.prepare(`
      SELECT id, title, author, cover_url, total_chapters, source_lang
      FROM mangas
      WHERE normalized_title = ?
      ORDER BY total_chapters DESC, id ASC
    `).all(g.normalized_title);

    return {
      normalizedTitle: g.normalized_title,
      count: g.count,
      members
    };
  });

  return res.json({ groups: detailedGroups });
});

app.patch('/api/admin/mangas/:id', requireAuth, requireAdmin, (req, res) => {
  const mangaId = Number(req.params.id);
  const { title } = req.body || {};

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid mangaId.' });
  }

  if (!title || typeof title !== 'string') {
    return res.status(400).json({ error: 'Título inválido.' });
  }

  const normalized = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  try {
    db.prepare('UPDATE mangas SET title = ?, normalized_title = ? WHERE id = ?')
      .run(title, normalized, mangaId);
    
    // Invalida cache de capítulos se existir (embora o título não mude os capítulos, a resposta serializada contém o título)
    if (typeof invalidateMangaChaptersCache === 'function') {
      invalidateMangaChaptersCache(mangaId);
    }

    return res.json({ success: true, title, normalizedTitle: normalized });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: 'Este título já está em uso por outro mangá.' });
    }
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/overview', requireAuth, requireAdmin, async (req, res) => {
  await refreshSuwayomiSourceHealthSnapshot();
  const discoverCatalogWhere = buildSavedCatalogWhereParts('m').join(' AND ');
  const savedCatalogWhere = buildSavedCatalogWhereParts('m')
    .concat([buildChapterReadySourceExistsClause('m')])
    .join(' AND ');
  const stats = db
    .prepare(`
      SELECT
        (SELECT COUNT(*) FROM users) AS users_count,
        (SELECT COUNT(*) FROM users WHERE is_admin = 1) AS admins_count,
        (SELECT COUNT(*) FROM mangas) AS raw_mangas_count,
        (SELECT COUNT(*) FROM mangas m WHERE ${discoverCatalogWhere}) AS mangas_count,
        (SELECT COUNT(*) FROM mangas WHERE total_chapters > 0) AS saved_mangas_count,
        (SELECT COUNT(*) FROM library_entries) AS library_entries_count,
        (SELECT COUNT(*) FROM chapter_comments) AS comments_count,
        (SELECT COUNT(*) FROM content_reports WHERE status IN ('open', 'in_review')) AS pending_reports_count,
        (SELECT COUNT(*) FROM feedback_messages WHERE status IN ('new', 'reviewing')) AS pending_feedback_count
    `)
    .get();
  const catalogHealth = getCatalogHealthStats();
  const sync = getSyncStatus();
  const sourceHealth = getSourceHealthSummary();

  return res.json({
    stats: {
      usersCount: stats.users_count || 0,
      adminsCount: stats.admins_count || 0,
      mangasCount: stats.mangas_count || 0,
      savedMangasCount: stats.saved_mangas_count || 0,
      rawMangasCount: stats.raw_mangas_count || 0,
      libraryEntriesCount: stats.library_entries_count || 0,
      commentsCount: stats.comments_count || 0,
      pendingReportsCount: stats.pending_reports_count || 0,
      pendingFeedbackCount: stats.pending_feedback_count || 0,
      missingCoverCount: catalogHealth.missingCover,
      missingDescriptionCount: catalogHealth.missingDescription,
      missingGenresCount: catalogHealth.missingGenres,
      duplicatedTitleGroups: catalogHealth.duplicatedTitleGroups
    },
    catalogHealth,
    sync,
    sourceHealth
  });
});

app.get('/api/admin/sync/status', requireAuth, requireAdmin, async (_req, res) => {
  await refreshSuwayomiSourceHealthSnapshot();
  const sync = getSyncStatus();
  const catalogHealth = getCatalogHealthStats();
  const sourceHealth = getSourceHealthSummary();
  return res.json({
    sync,
    catalogHealth,
    sourceHealth
  });
});

app.get('/api/admin/mangas/saved', requireAuth, requireAdmin, (req, res) => {
  const limit = Math.min(Number(req.query?.limit) || 100, 500);
  const offset = Number(req.query?.offset) || 0;
  const search = String(req.query?.search || '').trim();

  const whereParts = ['m.total_chapters > 0'];
  if (search) {
    whereParts.push(`m.title LIKE '%' || ? || '%'`);
  }

  const whereClause = `WHERE ${whereParts.join(' AND ')}`;

  const mangas = db
    .prepare(`
      SELECT m.id, m.title, m.total_chapters, m.last_synced_at
      FROM mangas m
      ${whereClause}
      ORDER BY COALESCE(m.last_synced_at, m.created_at) DESC
      LIMIT ? OFFSET ?
    `)
    .all(...(search ? [search, limit, offset] : [limit, offset]));

  const countResult = db
    .prepare(`SELECT COUNT(*) as count FROM mangas m ${whereClause}`)
    .get(...(search ? [search] : []));

  res.json({
    mangas: mangas.map(m => ({
      id: m.id,
      title: m.title,
      totalChapters: m.total_chapters,
      lastSyncedAt: m.last_synced_at
    })),
    total: countResult.count,
    limit,
    offset
  });
});

app.post('/api/admin/sync/run', requireAuth, requireAdmin, (req, res) => {
  const trigger = String(req.body?.trigger || 'admin').trim().slice(0, 40) || 'admin';
  const result = runSync(trigger);
  if (!result.started) {
    return res.status(409).json({
      error: 'Sync is already running.',
      sync: getSyncStatus()
    });
  }

  return res.status(202).json({
    message: 'Sync started.',
    sync: getSyncStatus()
  });
});

app.post('/api/admin/sync/stop', requireAuth, requireAdmin, (_req, res) => {
  const stopped = stopSync();
  if (!stopped) {
    return res.status(409).json({
      error: 'No sync process is currently running.',
      sync: getSyncStatus()
    });
  }

  return res.json({
    message: 'Sync stop signal sent.',
    sync: getSyncStatus()
  });
});

app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const users = db
    .prepare(`
      SELECT
        u.id,
        u.username,
        u.email,
        u.last_ip,
        u.is_admin,
        u.is_owner,
        u.created_at,
        u.last_seen_at,
        EXISTS(
          SELECT 1
          FROM banned_ips bi
          WHERE bi.ip = u.last_ip
        ) AS is_ip_banned,
        (
          SELECT COUNT(*)
          FROM chapter_comments cc
          WHERE cc.user_id = u.id
        ) AS comments_count,
        (
          SELECT COUNT(*)
          FROM content_reports cr
          WHERE cr.reporter_user_id = u.id
        ) AS reports_count
      FROM users u
      ORDER BY u.created_at DESC
      LIMIT 500
    `)
    .all()
    .map((row) => ({
      id: row.id,
      username: row.username,
      email: row.email,
      lastIp: normalizeIpAddress(row.last_ip),
      isAdmin: row.is_admin === 1 || row.is_owner === 1,
      isOwner: row.is_owner === 1,
      isIpBanned: row.is_ip_banned === 1,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      commentsCount: row.comments_count || 0,
      reportsCount: row.reports_count || 0
    }));

  return res.json({ users });
});

app.patch('/api/admin/users/:id/admin', requireAuth, requireAdmin, (req, res) => {
  const userId = Number(req.params.id);
  const isAdmin = Boolean(req.body?.isAdmin);
  const currentUserId = req.user.userId;

  // Apenas o DONO pode alterar status de admin
  if (!isUserOwner(currentUserId)) {
    return res.status(403).json({ error: 'Apenas o DONO pode alterar status de admin.' });
  }

  // Não pode remover o DONO do admin
  if (isUserOwner(userId) && !isAdmin) {
    return res.status(403).json({ error: 'The OWNER cannot be removed from admin.' });
  }

  if (!Number.isInteger(userId)) {
    return res.status(400).json({ error: 'Invalid user ID.' });
  }

  const user = db.prepare('SELECT id, username, email, created_at, is_admin, last_seen_at FROM users WHERE id = ?').get(userId);
  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(isAdmin ? 1 : 0, userId);
  const updated = getUserById(userId);
  return res.json({ user: serializeUserRow(updated) });
});

app.post('/api/admin/users/ban-ip', requireAuth, requireAdmin, (req, res) => {
  const userIds = normalizeUserIdList(req.body?.userIds ?? req.body?.userId);
  if (userIds.length === 0) {
    return res.status(400).json({ error: 'Select at least one user.' });
  }

  const placeholders = userIds.map(() => '?').join(', ');
  const users = db
    .prepare(`
      SELECT id, username, last_ip, is_admin, is_owner
      FROM users
      WHERE id IN (${placeholders})
    `)
    .all(...userIds);

  if (users.length === 0) {
    return res.status(404).json({ error: 'No user found for IP ban.' });
  }

  // Apenas DONO pode banir IPs de admins ou do DONO
  const hasTargetAdmin = users.some(u => u.is_admin === 1 || u.is_owner === 1);
  if (hasTargetAdmin && !isUserOwner(req.user.userId)) {
    return res.status(403).json({ error: 'Only the OWNER can ban IPs of admins or the OWNER themselves.' });
  }

  const requesterIp = normalizeIpAddress(getRequestIp(req));
  const usersWithoutIp = [];
  const uniqueIps = new Set();

  users.forEach((user) => {
    const normalizedIp = normalizeIpAddress(user.last_ip);
    if (!normalizedIp) {
      usersWithoutIp.push(user.id);
      return;
    }
    uniqueIps.add(normalizedIp);
  });

  const ipsToBan = Array.from(uniqueIps).filter((ip) => ip && ip !== requesterIp);

  if (ipsToBan.length === 0) {
    return res.status(400).json({ error: 'No valid IP found to ban.' });
  }

  const saveBan = db.prepare(`
    INSERT INTO banned_ips (ip, created_by, created_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(ip) DO UPDATE SET
      created_by = excluded.created_by,
      created_at = excluded.created_at
  `);

  const tx = db.transaction((ips) => {
    ips.forEach((ip) => saveBan.run(ip, req.user.userId));
  });
  tx(ipsToBan);

  const bannedIpSet = new Set(ipsToBan);
  const affectedUserIds = users
    .filter((user) => bannedIpSet.has(normalizeIpAddress(user.last_ip)))
    .map((user) => user.id);

  return res.json({
    message: 'Banimento por IP aplicado com sucesso.',
    bannedIps: ipsToBan,
    bannedIpsCount: ipsToBan.length,
    affectedUserIds,
    skippedUserIdsWithoutIp: usersWithoutIp,
    skippedRequesterIp: Boolean(requesterIp && uniqueIps.has(requesterIp))
  });
});

app.delete('/api/admin/users/ban-ip', requireAuth, requireAdmin, (req, res) => {
  const ip = normalizeIpAddress(req.body?.ip || '');
  if (!ip) {
    return res.status(400).json({ error: 'Invalid IP for unblocking.' });
  }

  const result = db.prepare('DELETE FROM banned_ips WHERE ip = ?').run(ip);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'IP not found in blocklist.' });
  }

  return res.json({
    message: 'IP desbloqueado com sucesso.',
    ip
  });
});

app.delete('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const requestedIds = normalizeUserIdList(req.body?.userIds ?? req.body?.userId);
  const currentUserId = req.user.userId;

  if (requestedIds.length === 0) {
    return res.status(400).json({ error: 'Select at least one user to delete.' });
  }

  // Apenas DONO pode excluir admins ou o DONO
  const hasTargetAdmin = db.prepare("SELECT COUNT(*) as cnt FROM users WHERE id IN (" + requestedIds.map(() => '?').join(',') + ") AND (is_admin = 1 OR is_owner = 1)").all(...requestedIds)[0]?.cnt > 0;
  if (hasTargetAdmin && !isUserOwner(currentUserId)) {
    return res.status(403).json({ error: 'Only the OWNER can delete admins or the OWNER themselves.' });
  }

  const userIds = requestedIds.filter((id) => id !== req.user.userId);
  if (userIds.length === 0) {
    return res.status(400).json({ error: 'Deleting your own account is not allowed on this endpoint.' });
  }

  const placeholders = userIds.map(() => '?').join(', ');
  const existingUsers = db
    .prepare(`
      SELECT id
      FROM users
      WHERE id IN (${placeholders})
    `)
    .all(...userIds)
    .map((row) => row.id);

  if (existingUsers.length === 0) {
    return res.status(404).json({ error: 'No user found for removal.' });
  }

  const removeUser = db.prepare('DELETE FROM users WHERE id = ?');
  const tx = db.transaction((ids) => {
    ids.forEach((id) => removeUser.run(id));
  });
  tx(existingUsers);

  return res.json({
    message: 'Contas removidas com sucesso.',
    deletedUserIds: existingUsers,
    deletedCount: existingUsers.length,
    skippedSelf: requestedIds.length !== userIds.length
  });
});

app.get('/api/admin/comments', requireAuth, requireAdmin, (req, res) => {
  const comments = db
    .prepare(`
      SELECT
        cc.id,
        cc.user_id,
        cc.manga_id,
        cc.chapter_id,
        cc.language,
        cc.body,
        cc.created_at,
        cc.updated_at,
        u.username,
        m.title AS manga_title
      FROM chapter_comments cc
      JOIN users u ON u.id = cc.user_id
      JOIN mangas m ON m.id = cc.manga_id
      ORDER BY cc.created_at DESC
      LIMIT 300
    `)
    .all()
    .map((row) => ({
      ...serializeChapterCommentRow(row),
      mangaTitle: row.manga_title
    }));

  return res.json({ comments });
});

app.delete('/api/admin/comments/:id', requireAuth, requireAdmin, (req, res) => {
  const commentId = Number(req.params.id);
  if (!Number.isInteger(commentId)) {
    return res.status(400).json({ error: 'Invalid comment ID.' });
  }

  const result = db.prepare('DELETE FROM chapter_comments WHERE id = ?').run(commentId);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Comment not found.' });
  }

  return res.json({ message: 'Comment removed successfully.' });
});

app.get('/api/admin/reports', requireAuth, requireAdmin, (req, res) => {
  const reports = db
    .prepare(`
      SELECT
        cr.id,
        cr.reporter_user_id,
        cr.target_type,
        cr.target_id,
        cr.reason,
        cr.details,
        cr.context,
        cr.status,
        cr.admin_notes,
        cr.created_at,
        cr.updated_at,
        cr.resolved_by,
        reporter.username AS reporter_username,
        resolver.username AS resolved_by_username
      FROM content_reports cr
      JOIN users reporter ON reporter.id = cr.reporter_user_id
      LEFT JOIN users resolver ON resolver.id = cr.resolved_by
      ORDER BY
        CASE cr.status WHEN 'open' THEN 0 WHEN 'in_review' THEN 1 ELSE 2 END,
        cr.created_at DESC
      LIMIT 500
    `)
    .all()
    .map(serializeReportRow);

  return res.json({ reports });
});

app.delete('/api/admin/reports/:id', requireAuth, requireAdmin, (req, res) => {
  const reportId = Number(req.params.id);
  if (!Number.isInteger(reportId)) {
    return res.status(400).json({ error: 'Invalid report ID.' });
  }
  const existing = db.prepare('SELECT id FROM content_reports WHERE id = ?').get(reportId);
  if (!existing) {
    return res.status(404).json({ error: 'Denúncia não encontrada.' });
  }
  db.prepare('DELETE FROM content_reports WHERE id = ?').run(reportId);
  return res.json({ message: 'Denúncia deletada.' });
});

app.patch('/api/admin/reports/:id', requireAuth, requireAdmin, (req, res) => {
  const reportId = Number(req.params.id);
  const action = String(req.body?.action || '').trim().toLowerCase();
  const requestedStatus = req.body?.status === undefined
    ? null
    : String(req.body.status).trim().toLowerCase();

  if (!Number.isInteger(reportId)) {
    return res.status(400).json({ error: 'Invalid report ID.' });
  }

  const existing = db.prepare('SELECT id, target_type, target_id FROM content_reports WHERE id = ?').get(reportId);
  if (!existing) {
    return res.status(404).json({ error: 'Denúncia não encontrada.' });
  }

  if (requestedStatus !== null) {
    if (!REPORT_STATUSES.has(requestedStatus)) {
      return res.status(400).json({ error: 'Invalid report status.' });
    }
    db.prepare(`
      UPDATE content_reports
      SET status = ?, updated_at = datetime('now'),
          resolved_by = CASE WHEN ? IN ('resolved', 'dismissed') THEN ? ELSE NULL END
      WHERE id = ?
    `).run(requestedStatus, requestedStatus, req.user.userId, reportId);
    return res.json({ message: 'Report status updated.', status: requestedStatus });
  }

  if (!['ban_manga', 'ban_user', 'delete_comment'].includes(action)) {
    return res.status(400).json({ error: 'Invalid report action or status.' });
  }

  if (action === 'ban_manga' && existing.target_type === 'manga') {
    const mangaId = Number(existing.target_id);
    if (Number.isInteger(mangaId)) {
      const alreadyBanned = db.prepare('SELECT id FROM banned_mangas WHERE manga_id = ?').get(mangaId);
      if (!alreadyBanned) {
        db.prepare(`
          INSERT INTO banned_mangas (manga_id, reason, banned_by, created_at)
          VALUES (?, ?, ?, datetime('now'))
        `).run(mangaId, `Banido via denúncia #${reportId}`, req.user.userId);
        invalidateBannedMangasCache();
      }
    }
  }

  if (action === 'ban_user' && existing.target_type === 'comment') {
    const comment = db.prepare('SELECT user_id FROM comments WHERE id = ?').get(existing.target_id);
    if (comment) {
      const userId = Number(comment.user_id);
      if (Number.isInteger(userId)) {
        const alreadyBanned = db.prepare('SELECT id FROM banned_users WHERE user_id = ?').get(userId);
        if (!alreadyBanned) {
          db.prepare(`
            INSERT INTO banned_users (user_id, reason, banned_by, created_at)
            VALUES (?, ?, ?, datetime('now'))
          `).run(userId, `Banido via denúncia #${reportId}`, req.user.userId);
        }
        db.prepare('DELETE FROM comments WHERE user_id = ?').run(userId);
      }
    }
  }

  if (action === 'delete_comment' && existing.target_type === 'comment') {
    db.prepare('DELETE FROM comments WHERE id = ?').run(existing.target_id);
  }

  return res.json({ message: 'Ação executada.' });
});

app.get('/api/admin/feedback', requireAuth, requireAdmin, (req, res) => {
  const feedback = db
    .prepare(`
      SELECT
        f.id,
        f.user_id,
        f.category,
        f.message,
        f.status,
        f.admin_notes,
        f.created_at,
        f.updated_at,
        f.reviewed_by,
        author.username AS username,
        reviewer.username AS reviewed_by_username
      FROM feedback_messages f
      JOIN users author ON author.id = f.user_id
      LEFT JOIN users reviewer ON reviewer.id = f.reviewed_by
      ORDER BY
        CASE f.status WHEN 'new' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END,
        f.created_at DESC
      LIMIT 500
    `)
    .all()
    .map(serializeFeedbackRow);

  return res.json({ feedback });
});

app.delete('/api/admin/feedback/:id', requireAuth, requireAdmin, (req, res) => {
  const feedbackId = Number(req.params.id);
  if (!Number.isInteger(feedbackId)) {
    return res.status(400).json({ error: 'ID de feedback inválido.' });
  }
  const existing = db.prepare('SELECT id FROM feedback_messages WHERE id = ?').get(feedbackId);
  if (!existing) {
    return res.status(404).json({ error: 'Feedback não encontrado.' });
  }
  db.prepare('DELETE FROM feedback_messages WHERE id = ?').run(feedbackId);
  return res.json({ message: 'Feedback deletado.' });
});

app.patch('/api/admin/feedback/:id', requireAuth, requireAdmin, (req, res) => {
  const feedbackId = Number(req.params.id);
  if (!Number.isInteger(feedbackId)) {
    return res.status(400).json({ error: 'Invalid feedback ID.' });
  }
  const existing = db.prepare('SELECT id, user_id, category, message FROM feedback_messages WHERE id = ?').get(feedbackId);
  if (!existing) {
    return res.status(404).json({ error: 'Feedback not found.' });
  }
  const allowedStatuses = new Set(['new', 'reviewing', 'resolved']);
  const nextStatus = allowedStatuses.has(String(req.body?.status || '').trim().toLowerCase())
    ? String(req.body.status).trim().toLowerCase()
    : 'resolved';
  const adminNotes = normalizeLongText(req.body?.adminNotes, 2000);

  db.prepare(`
    UPDATE feedback_messages
    SET status = ?, admin_notes = ?, reviewed_by = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(nextStatus, adminNotes, req.user.userId, feedbackId);

  // Notify the user about the admin response / update
  if (Number.isInteger(Number(existing.user_id)) && Number(existing.user_id) > 0) {
    const preview = adminNotes
      ? adminNotes.slice(0, 180)
      : `Seu feedback (${existing.category || 'geral'}) foi marcado como ${nextStatus}.`;
    const payload = JSON.stringify({
      feedbackId,
      category: existing.category || 'general',
      status: nextStatus,
      adminNotes
    });
    db.prepare(`
      INSERT INTO user_notifications (
        user_id, manga_id, type, title, body, chapter_count, payload_json, created_at
      )
      VALUES (?, NULL, 'feedback_reply', ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, type, manga_id, chapter_count) DO UPDATE SET
        body = excluded.body,
        payload_json = excluded.payload_json,
        read_at = NULL,
        created_at = datetime('now')
    `).run(
      existing.user_id,
      'Resposta ao seu feedback',
      preview,
      feedbackId,
      payload
    );
  }

  return res.json({ id: feedbackId, status: nextStatus, adminNotes });
});

app.get('/api/admin/downloads', requireAuth, requireAdmin, (_req, res) => {
  const downloads = db.prepare(`
    SELECT
      dm.manga_id AS mangaId,
      m.title AS title,
      dm.storage_key AS storageKey,
      dm.file_format AS fileFormat,
      dm.status AS status,
      dm.chapters_count AS chaptersCount,
      dm.pages_count AS pagesCount,
      dm.downloaded_at AS downloadedAt,
      dm.updated_at AS updatedAt
    FROM downloaded_mangas dm
    JOIN mangas m ON m.id = dm.manga_id
    ORDER BY dm.updated_at DESC
    LIMIT 300
  `).all();

  return res.json({ downloads });
});

app.post('/api/admin/cache/clear', requireAuth, requireAdmin, (_req, res) => {
  try { mangaChaptersResponseCache.clear(); } catch {}
  try { chapterPagesCache.clear(); } catch {}
  try { externalJsonCache.clear(); } catch {}
  return res.json({ cleared: true, message: 'Server memory caches cleared.' });
});

app.post('/api/admin/sources/health/reset', requireAuth, requireAdmin, (_req, res) => {
  const result = db.prepare(`
    UPDATE source_health
    SET status = 'unknown', failure_count = 0, last_error = '', updated_at = datetime('now')
    WHERE status = 'down'
  `).run();
  try { mangaChaptersResponseCache.clear(); } catch {}
  return res.json({ resetCount: Number(result?.changes) || 0 });
});

// Endpoints para banned-mangas
app.get('/api/admin/banned-mangas', requireAuth, requireAdmin, (_req, res) => {
  const bannedMangas = db.prepare(`
    SELECT 
      bm.id, 
      bm.manga_id as mangaId, 
      bm.reason, 
      bm.created_at as createdAt, 
      u.username as bannedByUsername,
      m.title as title
    FROM banned_mangas bm
    LEFT JOIN users u ON u.id = bm.banned_by
    LEFT JOIN mangas m ON m.id = bm.manga_id
    ORDER BY bm.created_at DESC
  `).all();
  res.json({ bannedMangas });
});

app.post('/api/admin/mangas/merge', requireAuth, requireAdmin, (req, res) => {
  const targetMangaId = Number(req.body.targetMangaId);
  const sourceMangaIds = Array.isArray(req.body.sourceMangaIds)
    ? req.body.sourceMangaIds.map(Number).filter((id) => Number.isInteger(id) && id > 0 && id !== targetMangaId)
    : [];

  if (!Number.isInteger(targetMangaId) || targetMangaId <= 0) {
    return res.status(400).json({ error: 'ID do mangá alvo inválido.' });
  }

  if (sourceMangaIds.length === 0) {
    return res.status(400).json({ error: 'Nenhum mangá de origem fornecido para unificação.' });
  }

  const targetManga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(targetMangaId);
  if (!targetManga) {
    return res.status(404).json({ error: 'Mangá alvo não encontrado.' });
  }

  db.transaction(() => {
    sourceMangaIds.forEach((sourceId) => {
      // Tabelas que aceitam simples UPDATE
      db.prepare('UPDATE manga_origins SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE manga_aliases SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE reading_history SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE page_comments SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE chapter_comments SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE user_notifications SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE manga_source_cache SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE manga_source_overrides SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE downloaded_chapters SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('UPDATE downloaded_chapter_aliases SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);

      // Tabelas com restrições de unicidade (UPDATE OR IGNORE + DELETE)
      db.prepare('UPDATE OR IGNORE library_entries SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('DELETE FROM library_entries WHERE manga_id = ?').run(sourceId);

      db.prepare('UPDATE OR IGNORE favorites SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('DELETE FROM favorites WHERE manga_id = ?').run(sourceId);

      db.prepare('UPDATE OR IGNORE manga_categories SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('DELETE FROM manga_categories WHERE manga_id = ?').run(sourceId);

      db.prepare('UPDATE OR IGNORE manga_languages SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('DELETE FROM manga_languages WHERE manga_id = ?').run(sourceId);

      db.prepare('UPDATE OR IGNORE page_bookmarks SET manga_id = ? WHERE manga_id = ?').run(targetMangaId, sourceId);
      db.prepare('DELETE FROM page_bookmarks WHERE manga_id = ?').run(sourceId);

      // Limpa dados de download do mangá de origem (os arquivos podem ficar órfãos mas o DB fica limpo)
      db.prepare('DELETE FROM downloaded_mangas WHERE manga_id = ?').run(sourceId);

      // Finalmente, deleta o mangá de origem
      db.prepare('DELETE FROM mangas WHERE id = ?').run(sourceId);
    });
  })();

  invalidateMangaChaptersCache(targetMangaId);

  res.json({ success: true, message: 'Registros unificados com sucesso.' });
});

app.post('/api/admin/banned-mangas', requireAuth, requireAdmin, (req, res) => {
  const mangaId = Number(req.body?.mangaId);
  const reason = String(req.body?.reason || 'admin ban').trim();

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid mangaId.' });
  }

  db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO banned_mangas (manga_id, reason, banned_by, created_at)
      VALUES (?, ?, ?, datetime('now'))
    `).run(mangaId, reason, req.user.userId);

    // Remove o mangá do catálogo imediatamente
    db.prepare('DELETE FROM mangas WHERE id = ?').run(mangaId);
  })();

  invalidateBannedMangasCache();
  res.json({ success: true });
});
app.delete('/api/admin/banned-mangas/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }
  db.prepare('DELETE FROM banned_mangas WHERE id = ?').run(id);
  invalidateBannedMangasCache();
  res.json({ success: true });
});

// Endpoints para banned-users
app.get('/api/admin/banned-users', requireAuth, requireAdmin, (_req, res) => {
  const users = db.prepare(`
    SELECT 
      bu.id, 
      bu.user_id as userId, 
      bu.reason, 
      bu.created_at as createdAt, 
      u.username, 
      u.email
    FROM banned_users bu
    LEFT JOIN users u ON u.id = bu.user_id
    ORDER BY bu.created_at DESC 
    LIMIT 200
  `).all();
  return res.json({ bannedUsers: users });
});

app.get('/api/admin/mangas', requireAuth, requireAdmin, (req, res) => {
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const search = String(req.query.search || '').trim();

  let where = '1=1';
  const params = [];
  if (search) {
    where += ' AND (m.title LIKE ? OR m.normalized_title LIKE ?)';
    const pattern = `%${search}%`;
    params.push(pattern, pattern);
  }

  const countRow = db.prepare(`SELECT COUNT(*) AS total FROM mangas m WHERE ${where}`).get(...params);
  const total = Number(countRow?.total || 0);

  const rows = db
    .prepare(`
      SELECT m.id, m.title, m.author, m.total_chapters, m.source_lang, m.created_at
      FROM mangas m
      WHERE ${where}
      ORDER BY m.id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return res.json({ mangas: rows, total, limit, offset });
});

app.post('/api/admin/banned-users', requireAuth, requireAdmin, (req, res) => {
  const { userId, reason } = req.body;
  if (!userId) {
    return res.status(400).json({ error: 'userId is required.' });
  }

  // Verificar se o alvo é Admin ou Dono
  const target = db.prepare('SELECT is_admin, is_owner FROM users WHERE id = ?').get(userId);
  if (target && (target.is_admin === 1 || target.is_owner === 1)) {
    if (!isUserOwner(req.user.userId)) {
      return res.status(403).json({ error: 'Apenas o DONO pode banir administradores ou o DONO.' });
    }
  }

  db.prepare(`
    INSERT OR IGNORE INTO banned_users (user_id, reason, banned_by, created_at)
    VALUES (?, ?, ?, datetime('now'))
  `).run(userId, reason || 'admin ban', req.user.userId);
  res.json({ success: true });
});

app.post('/api/admin/maintenance', requireAuth, requireAdmin, (req, res) => {
  const { action } = req.body;
  if (action === 'vacuum') {
    db.exec('VACUUM');
    return res.json({ success: true, message: 'Banco compactado.' });
  }
  if (action === 'cleanup-old-history') {
    const days = Math.max(30, Number(req.body.days) || 90);
    const deleted = db.prepare(`
      DELETE FROM reading_history WHERE updated_at < datetime('now', ? || ' days')
    `).run(`-${days}`).changes;
    return res.json({ success: true, deleted });
  }
  if (action === 'cleanup-orphans') {
    const count = db.prepare('SELECT COUNT(*) as c FROM mangas WHERE id NOT IN (SELECT DISTINCT manga_id FROM manga_origins)').get().c;
    if (count === 0) return res.json({ success: true, removed: 0, message: 'Nenhum mangá órfão.' });
    cleanupOrphanMangas();
    return res.json({ success: true, removed: count });
  }
  res.status(400).json({ error: 'Ação inválida.' });
});

app.delete('/api/admin/banned-users/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM banned_users WHERE id = ?').run(id);
  res.json({ success: true });
});

app.get('/api/health', health);

app.post('/api/admin/migrate-nsfw', requireAuth, requireAdmin, (_req, res) => {
  const allMangas = db.prepare(`
    SELECT m.id, m.genres, m.categories
    FROM mangas m
    WHERE m.is_nsfw = 0
  `).all();
  
  let updatedCount = 0;
  for (const manga of allMangas) {
    const genres = [
      ...(manga.genres || '').split(',').filter(Boolean),
      ...(manga.categories || '').split(',').filter(Boolean)
    ];
    if (genres.some(g => isNsfwCategoryName(g))) {
      db.prepare('UPDATE mangas SET is_nsfw = 1 WHERE id = ?').run(manga.id);
      updatedCount++;
    }
  }
  
  res.json({ success: true, updatedCount });
});

app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(STATIC_ROOT, 'index.html'));
});

const server = app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  // Sync desabilitado - rode manualmente pelo painel Admin
  // startDailySyncScheduler();
});

function gracefulShutdown(signal) {
  // eslint-disable-next-line no-console
  if (db) {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
  }
  server.close(() => {
    // eslint-disable-next-line no-console
    process.exit(0);
  });
  setTimeout(() => {
    // eslint-disable-next-line no-console
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

setInterval(() => pruneAuthAttempts(), AUTH_ATTEMPT_WINDOW_MS);
