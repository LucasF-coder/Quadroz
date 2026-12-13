const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const rateLimit = require('express-rate-limit');
const sharp = require('sharp');

function registerMangaRoutes(app, deps = {}) {
  const {
    db,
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
    buildAvatarUrl
  } = deps;

  const mangaCoverCache = new Map();
  const gapDiscoveryCooldown = new Map();
  const GAP_DISCOVERY_COOLDOWN_MS = 30 * 60_000;

  const catalogLimiter = rateLimit({
    windowMs: 60_000,
    max: 45,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitas requisições ao catálogo. Aguarde 1 minuto.' }
  });

  const chaptersListLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitas requisições de capítulos. Aguarde 1 minuto.' }
  });

  const chapterPagesLimiter = rateLimit({
    windowMs: 60_000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitas requisições de páginas. Aguarde 1 minuto.' }
  });

  const imageProxyLimiter = rateLimit({
    windowMs: 60_000,
    max: 140,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Limite de carregamento de imagens atingido. Aguarde alguns segundos.' }
  });

  const detectChapterNumberGaps = (chapters = []) => {
    const intNums = Array.from(
      new Set(
        (Array.isArray(chapters) ? chapters : [])
          .map((ch) => Math.floor(Number(ch?.chapterNumber)))
          .filter((n) => Number.isInteger(n) && n >= 1)
      )
    ).sort((a, b) => a - b);
    if (intNums.length < 2) return [];
    const gaps = [];
    for (let i = 1; i < intNums.length; i += 1) {
      const prev = intNums[i - 1];
      const curr = intNums[i];
      if (curr - prev > 1 && curr - prev <= 50) {
        for (let missing = prev + 1; missing < curr; missing += 1) {
          gaps.push(missing);
          if (gaps.length >= 25) return gaps;
        }
      }
    }
    return gaps;
  };
  const normalizeCoverTitle = (value) => (
    typeof normalizeMangaTitleKey === 'function'
      ? normalizeMangaTitleKey(value)
      : String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  );
  const getSuwayomiThumbnailId = (value) => {
    try {
      const coverUrl = new URL(String(value || ''));
      const configuredBase = new URL(SUWAYOMI_BASE);
      if (coverUrl.origin !== configuredBase.origin) return '';
      return /^\/api\/v1\/manga\/(\d+)\/thumbnail\/?$/i.exec(coverUrl.pathname)?.[1] || '';
    } catch {
      return '';
    }
  };
  const buildMangaCoverTarget = (value) => {
    const coverUrl = String(value || '').trim();
    if (!coverUrl) return '';
    const proxied = buildImageProxyUrl(coverUrl) || coverUrl;
    if (proxied.startsWith('/api/suwayomi-image?') || proxied.startsWith('/api/image-proxy?')) {
      let out = proxied;
      if (!out.includes('w=')) out += '&w=420';
      if (!out.includes('fallback=')) out += '&fallback=cover';
      return out;
    }
    return proxied;
  };
  const findCurrentMangaCover = async (manga) => {
    const aliases = typeof getMangaAliases === 'function'
      ? getMangaAliases(manga.id, 40).map((item) => item.alias)
      : [];
    const wantedTitles = new Set([
      manga.title,
      ...aliases
    ].map(normalizeCoverTitle).filter(Boolean));
    const currentCoverId = getSuwayomiThumbnailId(manga.cover_url);
    let shouldClearOldCover = false;

    if (currentCoverId) {
      try {
        const currentManga = await fetchSuwayomiJson(`/manga/${encodeURIComponent(currentCoverId)}`, null, {
          ttlMs: 30_000,
          timeoutMs: 5000
        });
        if (wantedTitles.has(normalizeCoverTitle(currentManga?.title))) {
          return String(manga.cover_url);
        }
        shouldClearOldCover = true;
      } catch (error) {
        shouldClearOldCover = /\(404\)/.test(String(error?.message || ''));
        if (!shouldClearOldCover && manga.cover_url) {
          return String(manga.cover_url);
        }
      }
    } else if (manga.cover_url) {
      return String(manga.cover_url);
    }

    const origins = db.prepare(`
      SELECT source_name, REPLACE(source_url, 'suwayomi://source/', '') AS source_id, external_id
      FROM manga_origins
      WHERE manga_id = ? AND source_url LIKE 'suwayomi://source/%'
      ORDER BY imported_at DESC
      LIMIT 20
    `).all(manga.id);

    // Fast path: check known Suwayomi external_ids directly before running slow catalog searches.
    const checkedExternalIds = new Set(currentCoverId ? [String(currentCoverId)] : []);
    for (const origin of origins) {
      const extId = String(origin?.external_id || '').trim();
      if (!/^\d+$/.test(extId) || checkedExternalIds.has(extId)) continue;
      checkedExternalIds.add(extId);
      try {
        const originManga = await fetchSuwayomiJson(`/manga/${encodeURIComponent(extId)}`, null, {
          ttlMs: 60_000,
          timeoutMs: 4000
        });
        if (originManga && originManga.id) {
          const recoveredCoverUrl = `${SUWAYOMI_BASE.replace(/\/+$/, '')}/api/v1/manga/${extId}/thumbnail`;
          db.prepare('UPDATE mangas SET cover_url = ? WHERE id = ?').run(recoveredCoverUrl, manga.id);
          return recoveredCoverUrl;
        }
      } catch {
        // Try next origin.
      }
    }

    let sources = [];
    try {
      const sourcePayload = await fetchSuwayomiSources('all');
      sources = Array.isArray(sourcePayload?.sources) ? sourcePayload.sources : [];
    } catch (error) {
      console.warn(`[manga-cover] Could not list Suwayomi sources for manga ${manga.id}: ${error.message}`);
    }

    const sourceById = new Map(sources.map((source) => [String(source.id), source]));
    const normalizeSourceName = (value) => String(value || '').toLocaleLowerCase('pt-BR').replace(/[^a-z0-9]+/g, '');
    const candidateSources = [];
    const seenSourceIds = new Set();
    origins.forEach((origin) => {
      const sourceId = String(origin.source_id || '').trim();
      const source = sourceById.get(sourceId)
        || sources.find((item) => normalizeSourceName(item.name) === normalizeSourceName(origin.source_name));
      if (!source || seenSourceIds.has(String(source.id))) return;
      seenSourceIds.add(String(source.id));
      candidateSources.push(source);
    });

    const searchTerms = [manga.title, ...aliases]
      .map((term) => String(term || '').trim())
      .filter(Boolean)
      .slice(0, 4);
    const sourcesToSearch = candidateSources.slice(0, 3);

    for (const source of sourcesToSearch) {
      for (const term of searchTerms) {
        try {
          const search = await fetchTesteJson('/search', {
            q: term,
            page: 1,
            lang: 'all',
            source_id: source.id
          }, { ttlMs: 60_000 });
          const match = (Array.isArray(search?.results) ? search.results : []).find((item) => (
            wantedTitles.has(normalizeCoverTitle(item?.title))
            && getSuwayomiThumbnailId(item?.cover)
          ));
          if (!match) continue;

          const correctCoverUrl = String(match.cover);
          db.prepare('UPDATE mangas SET cover_url = ? WHERE id = ?').run(correctCoverUrl, manga.id);
          if (match.source_id && match.source_name) {
            upsertMangaOrigin(
              manga.id,
              match.source_name,
              `suwayomi://source/${match.source_id}`,
              match.id
            );
          }
          return correctCoverUrl;
        } catch (error) {
          console.warn(`[manga-cover] Search failed for manga ${manga.id} in source ${source.id}: ${error.message}`);
        }
      }
    }

    for (const term of searchTerms.slice(0, 2)) {
      try {
        const search = await fetchTesteJson('/search', {
          q: term,
          page: 1,
          lang: 'all'
        }, { ttlMs: 60_000 });
        const match = (Array.isArray(search?.results) ? search.results : []).find((item) => (
          wantedTitles.has(normalizeCoverTitle(item?.title))
          && getSuwayomiThumbnailId(item?.cover)
        ));
        if (!match) continue;

        const correctCoverUrl = String(match.cover);
        db.prepare('UPDATE mangas SET cover_url = ? WHERE id = ?').run(correctCoverUrl, manga.id);
        if (match.source_id && match.source_name) {
          upsertMangaOrigin(
            manga.id,
            match.source_name,
            `suwayomi://source/${match.source_id}`,
            match.id
          );
        }
        return correctCoverUrl;
      } catch (error) {
        console.warn(`[manga-cover] Catalog search failed for manga ${manga.id}: ${error.message}`);
      }
    }

    if (shouldClearOldCover) {
      db.prepare('UPDATE mangas SET cover_url = NULL WHERE id = ? AND cover_url = ?')
        .run(manga.id, manga.cover_url);
    }

    return '';
  };

  const buildSearchTermsSafe = (title, aliases = []) => {
    if (typeof buildSearchTermsWithAliases === 'function') {
      return buildSearchTermsWithAliases(title, aliases);
    }
    const seen = new Set();
    const fallback = [];
    const add = (value) => {
      const term = String(value || '').replace(/\s+/g, ' ').trim();
      const key = term.toLocaleLowerCase('pt-BR');
      if (!term || seen.has(key)) return;
      seen.add(key);
      fallback.push(term);
    };
    add(title);
    (Array.isArray(aliases) ? aliases : []).forEach(add);
    return fallback;
  };

  const normalizeMangaSourceOverrideId = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const swMatch = /^sw:([^:]+):.+$/i.exec(raw);
    if (swMatch) return String(swMatch[1] || '').trim();
    return raw;
  };

  const getRemovedMangaSources = (mangaId) => {
    const rows = db
      .prepare(`
        SELECT source_id
        FROM manga_source_overrides
        WHERE manga_id = ? AND is_removed = 1
      `)
      .all(mangaId);
    return new Set(
      rows
        .map((row) => normalizeMangaSourceOverrideId(row?.source_id))
        .filter(Boolean)
    );
  };

  const readFreshCachedMangaChapters = (sourceKey, externalId) => {
    if (!sourceKey || !externalId) return null;
    try {
        const row = db.prepare(`
          SELECT chapters_json
          FROM manga_chapters_cache
          WHERE source_key = ?
            AND external_id = ?
            AND updated_at >= datetime('now', '-15 minutes')
          LIMIT 1
        `).get(sourceKey, externalId);
        if (!row?.chapters_json) return null;
        const chapters = JSON.parse(row.chapters_json);
        return Array.isArray(chapters) ? chapters : null;
    } catch {
        return null;
    }
  };

  const toSafeFileToken = (value, fallback = 'item') => {
    const normalized = String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return normalized || fallback;
  };

  const DOWNLOAD_STORAGE_ROOT = path.join(__dirname, '..', '..', 'storage', 'downloads');
  const DOWNLOAD_DEFAULT_IMAGE_FORMAT = String(process.env.MANGA_DOWNLOAD_FORMAT || 'webp').trim().toLowerCase();
  const DOWNLOAD_USE_AVIF = DOWNLOAD_DEFAULT_IMAGE_FORMAT === 'avif';
  const DOWNLOAD_USE_WEBP = DOWNLOAD_DEFAULT_IMAGE_FORMAT === 'webp' || (!DOWNLOAD_USE_AVIF && DOWNLOAD_DEFAULT_IMAGE_FORMAT !== 'original');
  const DOWNLOAD_WEBP_QUALITY = Math.max(35, Math.min(95, Number(process.env.MANGA_DOWNLOAD_WEBP_QUALITY) || 68));
  const DOWNLOAD_AVIF_QUALITY = Math.max(30, Math.min(90, Number(process.env.MANGA_DOWNLOAD_AVIF_QUALITY) || 52));
  const DOWNLOAD_MAX_WIDTH = Math.max(600, Math.min(3200, Number(process.env.MANGA_DOWNLOAD_MAX_WIDTH) || 1280));
  const WEBP_MAX_DIMENSION = 16383;

  const PROXY_WEBP_ENABLED = String(process.env.IMAGE_PROXY_WEBP ?? '1').trim() !== '0';
  const PROXY_WEBP_QUALITY = Math.max(45, Math.min(92, Number(process.env.IMAGE_PROXY_WEBP_QUALITY) || 76));
  const PROXY_WEBP_MIN_BYTES = Math.max(16_384, Number(process.env.IMAGE_PROXY_WEBP_MIN_BYTES) || 65_536);
  const PROXY_IMAGE_MAX_WIDTH = Math.max(800, Math.min(3200, Number(process.env.IMAGE_PROXY_MAX_WIDTH) || 1600));
  const PROXY_IMAGE_CACHE_MAX_BYTES = Math.max(8 * 1024 * 1024, Number(process.env.IMAGE_PROXY_CACHE_MAX_BYTES) || (48 * 1024 * 1024));
  const PROXY_IMAGE_CACHE_TTL_MS = Math.max(30_000, Number(process.env.IMAGE_PROXY_CACHE_TTL_MS) || (10 * 60 * 1000));
  const CHAPTER_PAGE_BATCH_SIZE = 40;
  const LOCAL_SOURCE_ID_PREFIX = 'local:';

  const proxyImageCache = new Map();
  const proxyImageInFlight = new Map();
  let proxyImageCacheBytes = 0;

  const getProxyCachedImage = (key) => {
    const entry = proxyImageCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      proxyImageCache.delete(key);
      proxyImageCacheBytes = Math.max(0, proxyImageCacheBytes - entry.size);
      return null;
    }
    proxyImageCache.delete(key);
    proxyImageCache.set(key, entry);
    return entry;
  };

  const setProxyCachedImage = (key, value) => {
    const size = Buffer.isBuffer(value?.buffer) ? value.buffer.length : 0;
    if (size === 0 || size > Math.floor(PROXY_IMAGE_CACHE_MAX_BYTES / 4)) return;
    const existing = proxyImageCache.get(key);
    if (existing) {
      proxyImageCacheBytes = Math.max(0, proxyImageCacheBytes - existing.size);
      proxyImageCache.delete(key);
    }
    while (proxyImageCacheBytes + size > PROXY_IMAGE_CACHE_MAX_BYTES && proxyImageCache.size > 0) {
      const oldestKey = proxyImageCache.keys().next().value;
      const oldest = proxyImageCache.get(oldestKey);
      proxyImageCache.delete(oldestKey);
      if (oldest) proxyImageCacheBytes = Math.max(0, proxyImageCacheBytes - oldest.size);
    }
    proxyImageCache.set(key, {
      ...value,
      size,
      expiresAt: Date.now() + PROXY_IMAGE_CACHE_TTL_MS
    });
    proxyImageCacheBytes += size;
  };

  const mangaDownloadJobs = new Map();

  const serializeDownloadJob = (job) => {
    if (!job) return null;
    const savedBytes = Math.max(0, (Number(job.originalBytes) || 0) - (Number(job.storedBytes) || 0));
    const savedPercent = job.originalBytes > 0
      ? Number(((savedBytes / job.originalBytes) * 100).toFixed(1))
      : 0;
    return {
      mangaId: job.mangaId,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt || null,
      totalChapters: job.totalChapters,
      processedChapters: job.processedChapters,
      chaptersDownloaded: job.chaptersDownloaded,
      pagesDownloaded: job.pagesDownloaded,
      duplicateChaptersSkipped: job.duplicateChaptersSkipped,
      duplicatePagesSkipped: job.duplicatePagesSkipped,
      webpPages: job.webpPages,
      webpFallbackPages: job.webpFallbackPages,
      webpFallbackReason: job.webpFallbackReason || '',
      originalBytes: job.originalBytes,
      storedBytes: job.storedBytes,
      savedBytes,
      savedPercent,
      format: job.format || DOWNLOAD_DEFAULT_IMAGE_FORMAT,
      currentChapter: job.currentChapter || '',
      failedChaptersCount: Array.isArray(job.failedChapters) ? job.failedChapters.length : 0,
      failedChapters: Array.isArray(job.failedChapters) ? job.failedChapters.slice(0, 15) : [],
      error: job.error || ''
    };
  };

  const resolveImageExtension = (contentType = '') => {
    const normalized = String(contentType || '').toLowerCase();
    if (normalized.includes('image/avif')) return 'avif';
    if (normalized.includes('image/webp')) return 'webp';
    if (normalized.includes('image/jpeg') || normalized.includes('image/jpg')) return 'jpg';
    if (normalized.includes('image/png')) return 'png';
    if (normalized.includes('image/gif')) return 'gif';
    return 'img';
  };

  const contentTypeByExtension = {
    webp: 'image/webp',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    avif: 'image/avif'
  };

  const compressImageBuffer = async (buffer, extension, options = {}) => {
    const targetFormat = String(options.format || 'webp').toLowerCase();
    const maxWidth = Number(options.maxWidth) || 0;
    const quality = Number(options.quality) || DOWNLOAD_WEBP_QUALITY;
    const effort = Number.isInteger(options.effort) ? options.effort : 5;
    const keepIfLarger = options.keepIfLarger !== false;

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return {
        buffer,
        extension,
        contentType: contentTypeByExtension[extension] || 'application/octet-stream',
        compressed: false,
        reason: 'Empty buffer.'
      };
    }

    if (extension === 'gif') {
      return {
        buffer,
        extension,
        contentType: 'image/gif',
        compressed: false,
        reason: 'Animated GIF pages are kept unchanged.'
      };
    }

    if (targetFormat === 'original') {
      return {
        buffer,
        extension,
        contentType: contentTypeByExtension[extension] || 'application/octet-stream',
        compressed: false,
        reason: ''
      };
    }

    try {
      const pipeline = sharp(buffer, { failOn: 'none', limitInputPixels: false });
      const meta = await pipeline.metadata();
      const origWidth = Number(meta?.width) || 0;
      const origHeight = Number(meta?.height) || 0;

      // Avoid exceeding WebP max dimension limit on ultra-tall webtoon strips
      if (targetFormat === 'webp' && origHeight > WEBP_MAX_DIMENSION) {
        const resized = sharp(buffer, { failOn: 'none', limitInputPixels: false })
          .resize({
            width: maxWidth > 0 && origWidth > maxWidth ? maxWidth : undefined,
            height: WEBP_MAX_DIMENSION,
            fit: 'inside',
            withoutEnlargement: true
          })
          .webp({ quality, effort, smartSubsample: true });
        const outBuf = await resized.toBuffer();
        if (!keepIfLarger || outBuf.length < buffer.length) {
          return {
            buffer: outBuf,
            extension: 'webp',
            contentType: 'image/webp',
            compressed: true,
            reason: ''
          };
        }
        return {
          buffer,
          extension,
          contentType: contentTypeByExtension[extension] || 'application/octet-stream',
          compressed: false,
          reason: 'Original files were kept when WebP would be larger.'
        };
      }

      let transformer = sharp(buffer, { failOn: 'none', limitInputPixels: false });
      if (maxWidth > 0 && origWidth > maxWidth) {
        transformer = transformer.resize({
          width: maxWidth,
          withoutEnlargement: true
        });
      }

      let outBuf;
      let outExt = targetFormat;
      if (targetFormat === 'avif') {
        outBuf = await transformer.avif({ quality: options.avifQuality || DOWNLOAD_AVIF_QUALITY, effort: Math.min(effort, 4) }).toBuffer();
        outExt = 'avif';
      } else {
        outBuf = await transformer.webp({ quality, effort, smartSubsample: true }).toBuffer();
        outExt = 'webp';
      }

      if (!keepIfLarger || outBuf.length < buffer.length) {
        return {
          buffer: outBuf,
          extension: outExt,
          contentType: contentTypeByExtension[outExt] || 'image/webp',
          compressed: true,
          reason: ''
        };
      }

      return {
        buffer,
        extension,
        contentType: contentTypeByExtension[extension] || 'application/octet-stream',
        compressed: false,
        reason: 'Original files were kept when compressed output would be larger.'
      };
    } catch (error) {
      return {
        buffer,
        extension,
        contentType: contentTypeByExtension[extension] || 'application/octet-stream',
        compressed: false,
        reason: error?.message || 'Image could not be compressed.'
      };
    }
  };

  const safeJsonParse = (rawValue, fallbackValue) => {
    try {
      return JSON.parse(String(rawValue || ''));
    } catch {
      return fallbackValue;
    }
  };

  const getDownloadedStorageFormat = (mangaId) => {
    const rows = db
      .prepare('SELECT page_files_json FROM downloaded_chapters WHERE manga_id = ?')
      .all(mangaId);
    let hasWebp = false;
    let hasAvif = false;
    let hasOriginal = false;
    rows.forEach((row) => {
      const files = safeJsonParse(row.page_files_json, []);
      (Array.isArray(files) ? files : []).forEach((fileName) => {
        const ext = path.extname(String(fileName || '')).toLowerCase();
        if (ext === '.webp') {
          hasWebp = true;
        } else if (ext === '.avif') {
          hasAvif = true;
        } else {
          hasOriginal = true;
        }
      });
    });
    const formats = [hasAvif && 'avif', hasWebp && 'webp', hasOriginal && 'original'].filter(Boolean);
    if (formats.length > 1) return 'mixed';
    return formats[0] || 'original';
  };

  const ensureDownloadStorageRoot = async () => {
    await fs.promises.mkdir(DOWNLOAD_STORAGE_ROOT, { recursive: true });
  };

  const resolveDownloadedStorageKey = (mangaId) => `manga-${Number(mangaId)}`;

  const resolveDownloadedMangaAbsoluteDir = (storageKey) => {
    const key = String(storageKey || '').trim();
    if (!key) return '';
    return path.resolve(DOWNLOAD_STORAGE_ROOT, key);
  };

  const isPathInsideBase = (baseDir, targetPath) => {
    const resolvedBase = path.resolve(String(baseDir || ''));
    const resolvedTarget = path.resolve(String(targetPath || ''));
    return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}${path.sep}`);
  };

  const buildLocalSourceId = (mangaId) => `${LOCAL_SOURCE_ID_PREFIX}${Number(mangaId)}`;

  const parseLocalChapterNumberFromId = (chapterId) => {
    const match = /^local:(\d+):([0-9]+(?:\.[0-9]+)?)$/i.exec(String(chapterId || '').trim());
    if (!match) return null;
    const mangaId = Number(match[1]);
    const chapterNumber = Number(match[2]);
    if (!Number.isInteger(mangaId) || mangaId < 1 || !Number.isFinite(chapterNumber) || chapterNumber <= 0) {
      return null;
    }
    return {
      mangaId,
      chapterNumber
    };
  };

  const getDownloadedChapterRowById = (chapterId) => db
    .prepare(`
      SELECT dc.*, dm.storage_key, dm.file_format
      FROM downloaded_chapters dc
      JOIN downloaded_mangas dm ON dm.manga_id = dc.manga_id
      WHERE dc.chapter_id = ?
      LIMIT 1
    `)
    .get(chapterId);

  const getDownloadedChapterRowByAlias = (chapterId) => db
    .prepare(`
      SELECT dc.*, dm.storage_key, dm.file_format
      FROM downloaded_chapter_aliases dca
      JOIN downloaded_chapters dc
        ON dc.manga_id = dca.manga_id
       AND dc.chapter_id = dca.chapter_id
      JOIN downloaded_mangas dm ON dm.manga_id = dc.manga_id
      WHERE dca.alias_chapter_id = ?
      LIMIT 1
    `)
    .get(chapterId);

  const getDownloadedChapterRowByNumber = (mangaId, chapterNumber) => db
    .prepare(`
      SELECT dc.*, dm.storage_key, dm.file_format
      FROM downloaded_chapters dc
      JOIN downloaded_mangas dm ON dm.manga_id = dc.manga_id
      WHERE dc.manga_id = ?
        AND ABS(dc.chapter_number - ?) < 0.000001
      ORDER BY dc.updated_at DESC, dc.id DESC
      LIMIT 1
    `)
    .get(mangaId, chapterNumber);

  const resolveDownloadedChapterRow = (chapterId) => {
    const rawChapterId = String(chapterId || '').trim();
    if (!rawChapterId) return null;

    const direct = getDownloadedChapterRowById(rawChapterId);
    if (direct) return direct;

    const alias = getDownloadedChapterRowByAlias(rawChapterId);
    if (alias) return alias;

    const localId = parseLocalChapterNumberFromId(rawChapterId);
    if (localId) {
      return getDownloadedChapterRowByNumber(localId.mangaId, localId.chapterNumber);
    }

    return null;
  };

  const resolveDownloadedChapterFiles = (row) => {
    if (!row) return [];
    const parsed = safeJsonParse(row.page_files_json, []);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((name) => String(name || '').trim())
      .filter(Boolean);
  };

  const resolveDownloadedPagePath = (mangaDir, chapterDir, fileName) => {
    const name = String(fileName || '').trim();
    const isSharedPage = /^sha256-[a-f0-9]{64}\.[a-z0-9]+$/i.test(name);
    const baseDir = isSharedPage ? path.resolve(mangaDir, '_pages') : chapterDir;
    if (!isPathInsideBase(mangaDir, baseDir)) return '';
    const filePath = path.resolve(baseDir, name);
    return isPathInsideBase(baseDir, filePath) ? filePath : '';
  };

  const buildLocalPageUrl = (mangaId, chapterId, pageIndex) => (
    `/api/local-page?mangaId=${encodeURIComponent(String(mangaId))}&chapterId=${encodeURIComponent(String(chapterId))}&page=${encodeURIComponent(String(pageIndex))}`
  );

  const resolveLocalChapterPayload = async (chapterId, options = {}) => {
    const row = resolveDownloadedChapterRow(chapterId);
    if (!row) return null;

    const pageFiles = resolveDownloadedChapterFiles(row);
    if (pageFiles.length === 0) return null;

    const mangaDir = resolveDownloadedMangaAbsoluteDir(row.storage_key);
    if (!mangaDir || !isPathInsideBase(DOWNLOAD_STORAGE_ROOT, mangaDir)) return null;
    const chapterDir = path.resolve(mangaDir, String(row.relative_dir || ''));
    if (!isPathInsideBase(mangaDir, chapterDir)) return null;

    const existingFiles = [];
    for (let index = 0; index < pageFiles.length; index += 1) {
      const fileName = pageFiles[index];
      const absolutePath = resolveDownloadedPagePath(mangaDir, chapterDir, fileName);
      if (!absolutePath) continue;
      if (fs.existsSync(absolutePath)) {
        existingFiles.push(fileName);
      }
    }

    if (existingFiles.length === 0) return null;

    const requestedOffset = Math.max(0, Number(options.offset) || 0);
    const requestedLimit = Number(options.limit);
    const hasLimitParam = Number.isFinite(requestedLimit) && requestedLimit > 0;
    const minimalPayload = options.minimalPayload === true;
    const totalPages = existingFiles.length;
    const safeOffset = Math.max(0, Math.min(totalPages - 1, requestedOffset));
    const limit = hasLimitParam
      ? Math.max(1, Math.min(120, Math.round(requestedLimit)))
      : CHAPTER_PAGE_BATCH_SIZE;
    const offset = hasLimitParam ? safeOffset : 0;
    const end = Math.min(totalPages, offset + limit);
    const selectedFiles = existingFiles.slice(offset, end);

    const pages = selectedFiles.map((_, index) => {
      const pageIndex = offset + index + 1;
      const mapped = {
        index: pageIndex,
        url: buildLocalPageUrl(row.manga_id, row.chapter_id, pageIndex)
      };
      if (!minimalPayload) {
        mapped.fileName = `page-${pageIndex}`;
      }
      return mapped;
    });

    return {
      chapterId: String(chapterId || row.chapter_id || '').trim(),
      totalPages,
      offset,
      limit: end - offset,
      hasMore: end < totalPages,
      pages,
      source: 'local-cache',
      localCache: true
    };
  };

  const syncUserChapterNotifications = (userId) => {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 1) return 0;

    const libraryRows = db
      .prepare(`
        SELECT
          le.manga_id,
          COALESCE(le.tracked_total_chapters, 0) AS tracked_total_chapters,
          m.title,
          m.total_chapters,
          'library' AS origin_table
        FROM library_entries le
        JOIN mangas m ON m.id = le.manga_id
        WHERE le.user_id = ?
          AND m.total_chapters > COALESCE(le.tracked_total_chapters, 0)
          AND m.total_chapters > 0
      `)
      .all(normalizedUserId);

    const favoriteRows = db
      .prepare(`
        SELECT
          f.manga_id,
          COALESCE(f.tracked_total_chapters, 0) AS tracked_total_chapters,
          m.title,
          m.total_chapters,
          'favorites' AS origin_table
        FROM favorites f
        JOIN mangas m ON m.id = f.manga_id
        WHERE f.user_id = ?
          AND m.total_chapters > COALESCE(f.tracked_total_chapters, 0)
          AND m.total_chapters > 0
      `)
      .all(normalizedUserId);

    const rows = libraryRows.concat(favoriteRows);
    if (rows.length === 0) return 0;

    const tx = db.transaction((items) => {
      let insertedCount = 0;
      const insertNotification = db.prepare(`
        INSERT INTO user_notifications (
          user_id,
          manga_id,
          type,
          title,
          body,
          chapter_count,
          payload_json,
          created_at
        )
        VALUES (?, ?, 'new_chapter', ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(user_id, type, manga_id, chapter_count) DO NOTHING
      `);
      const updateLibraryTracked = db.prepare(`
        UPDATE library_entries
        SET tracked_total_chapters = ?
        WHERE user_id = ? AND manga_id = ?
      `);
      const updateFavoriteTracked = db.prepare(`
        UPDATE favorites
        SET tracked_total_chapters = ?
        WHERE user_id = ? AND manga_id = ?
      `);

      items.forEach((row) => {
        const previousCount = Math.max(0, Number(row?.tracked_total_chapters) || 0);
        const totalCount = Math.max(0, Number(row?.total_chapters) || 0);
        if (totalCount <= previousCount) return;
        const addedCount = totalCount - previousCount;
        const mangaTitle = String(row?.title || 'Manga').trim() || 'Manga';
        const chapterWord = addedCount === 1 ? 'capítulo novo' : 'capítulos novos';
        const title = 'Novo capítulo disponível';
        const body = `${mangaTitle} recebeu ${addedCount} ${chapterWord} (total ${totalCount}).`;
        const payload = JSON.stringify({
          mangaId: Number(row?.manga_id) || 0,
          mangaTitle,
          previousChapterCount: previousCount,
          totalChapterCount: totalCount,
          addedChapterCount: addedCount,
          source: row.origin_table
        });

        const insertResult = insertNotification.run(
          normalizedUserId,
          row.manga_id,
          title,
          body,
          totalCount,
          payload
        );
        if (insertResult?.changes > 0) insertedCount += 1;
        if (row.origin_table === 'favorites') {
          updateFavoriteTracked.run(totalCount, normalizedUserId, row.manga_id);
        } else {
          updateLibraryTracked.run(totalCount, normalizedUserId, row.manga_id);
        }
      });

      return insertedCount;
    });

    return tx(rows);
  };

  const fetchSuwayomiChapterPagesPayload = async (chapterId) => {
    const suwayomiRef = decodeSuwayomiChapterId(chapterId);
    if (!suwayomiRef) return null;
    const payload = await chapterPagesCache.wrap(
      `swpages:${suwayomiRef.mangaExternalId}:${suwayomiRef.chapterRef}:-`,
      () => fetchTesteJson(
        `/manga/${suwayomiRef.mangaExternalId}/chapter/${suwayomiRef.chapterRef}`,
        {
          routeIndex: null
        },
        {
          ttlMs: CHAPTER_PAGES_CACHE_TTL_MS
        }
      ),
      CHAPTER_PAGES_CACHE_TTL_MS
    );
    const pages = Array.isArray(payload?.pages) ? payload.pages : [];
    if (pages.length === 0) return null;
    return {
      chapterId,
      pages
    };
  };

  const fetchChapterPagesWithAlternatives = async (chapterIds = []) => {
    const seen = new Set();
    for (const rawId of chapterIds) {
      const chapterId = String(rawId || '').trim();
      if (!chapterId || seen.has(chapterId)) continue;
      seen.add(chapterId);
      try {
        const payload = await fetchSuwayomiChapterPagesPayload(chapterId);
        if (payload && Array.isArray(payload.pages) && payload.pages.length > 0) {
          return payload;
        }
      } catch {
        // Try next alternative chapter.
      }
    }
    return null;
  };

  const getMangaKnownLanguages = (mangaId) => {
    const langs = new Set();
    try {
      db.prepare('SELECT language FROM manga_languages WHERE manga_id = ?')
        .all(mangaId)
        .forEach((row) => {
          const lang = normalizeTesteSourceLanguage(row?.language || '');
          if (lang && lang !== 'unknown' && SUPPORTED_DETAIL_LANGUAGES.has(lang)) langs.add(lang);
        });
    } catch {}
    try {
      db.prepare('SELECT DISTINCT source_lang FROM manga_source_cache WHERE manga_id = ? AND source_lang != \'\'')
        .all(mangaId)
        .forEach((row) => {
          const lang = normalizeTesteSourceLanguage(row?.source_lang || '');
          if (lang && lang !== 'unknown' && SUPPORTED_DETAIL_LANGUAGES.has(lang)) langs.add(lang);
        });
    } catch {}
    try {
      db.prepare('SELECT DISTINCT source_language FROM downloaded_chapters WHERE manga_id = ? AND source_language != \'\'')
        .all(mangaId)
        .forEach((row) => {
          const lang = normalizeTesteSourceLanguage(row?.source_language || '');
          if (lang && lang !== 'unknown' && SUPPORTED_DETAIL_LANGUAGES.has(lang)) langs.add(lang);
        });
    } catch {}
    return Array.from(langs).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  };

  const getCachedAlternativeChapterIds = (mangaId, chapterNumber, excludeChapterId = '', preferredLanguage = '') => {
    const idNum = Number(mangaId);
    const chapNum = Number(chapterNumber);
    if (!Number.isInteger(idNum) || idNum < 1 || !Number.isFinite(chapNum) || chapNum <= 0) return [];
    const normalizedPrefLang = normalizeTesteSourceLanguage(preferredLanguage || '');
    const results = [];
    const seen = new Set(excludeChapterId ? [String(excludeChapterId).trim()] : []);

    try {
      const sourceEntries = db.prepare(`
        SELECT source_key, external_id, source_lang
        FROM manga_source_cache
        WHERE manga_id = ? AND provider = 'suwayomi'
        ORDER BY chapter_count DESC
        LIMIT 20
      `).all(idNum);

      // Sort preferred language sources first
      sourceEntries.sort((a, b) => {
        const aMatch = normalizedPrefLang && normalizeTesteSourceLanguage(a?.source_lang || '') === normalizedPrefLang ? 1 : 0;
        const bMatch = normalizedPrefLang && normalizeTesteSourceLanguage(b?.source_lang || '') === normalizedPrefLang ? 1 : 0;
        return bMatch - aMatch;
      });

      const cacheStmt = db.prepare(`
        SELECT chapters_json
        FROM manga_chapters_cache
        WHERE source_key = ? AND external_id = ?
        LIMIT 1
      `);

      for (const entry of sourceEntries) {
        const row = cacheStmt.get(entry.source_key, entry.external_id);
        if (!row?.chapters_json) continue;
        const chapters = safeJsonParse(row.chapters_json, []);
        if (!Array.isArray(chapters)) continue;
        const match = chapters.find((ch) => Math.abs(Number(ch?.chapterNumber) - chapNum) < 0.000001);
        const matchId = String(match?.id || '').trim();
        if (matchId && !seen.has(matchId)) {
          seen.add(matchId);
          results.push(matchId);
        }
      }
    } catch {
      // Ignore cache lookup errors.
    }
    return results;
  };

  const buildDownloadedMangaChaptersPayload = (mangaId, manga, mode, targetSourceLang, options = {}) => {
    const downloaded = db
      .prepare(`
        SELECT manga_id, storage_key, chapters_count, pages_count, downloaded_at, status
        FROM downloaded_mangas
        WHERE manga_id = ?
          AND status = 'ready'
        LIMIT 1
      `)
      .get(mangaId);
    if (!downloaded) return null;

    const chapterRows = db
      .prepare(`
        SELECT
          chapter_id,
          chapter_number,
          chapter_label,
          source_name,
          source_language,
          pages_count
        FROM downloaded_chapters
        WHERE manga_id = ?
        ORDER BY chapter_number ASC, id ASC
      `)
      .all(mangaId);
    if (!Array.isArray(chapterRows) || chapterRows.length === 0) return null;

    const aliasRows = db
      .prepare(`
        SELECT chapter_id, alias_chapter_id
        FROM downloaded_chapter_aliases
        WHERE manga_id = ?
      `)
      .all(mangaId);
    const aliasesByChapter = new Map();
    aliasRows.forEach((row) => {
      const chapterId = String(row?.chapter_id || '').trim();
      const aliasId = String(row?.alias_chapter_id || '').trim();
      if (!chapterId || !aliasId) return;
      const bucket = aliasesByChapter.get(chapterId) || [];
      if (!bucket.includes(aliasId)) bucket.push(aliasId);
      aliasesByChapter.set(chapterId, bucket);
    });

    const localSourceId = buildLocalSourceId(mangaId);
    const normalizedTargetLang = normalizeTesteSourceLanguage(targetSourceLang || mode || '');
    const allChapters = chapterRows.map((row) => {
      const chapterNumber = Number(row?.chapter_number);
      const safeNumber = Number(row?.chapter_number).toFixed(2).replace(/\.00$/, '');
      const chapterId = String(row?.chapter_id || '').trim() || `local:${mangaId}:${safeNumber}`;
      const sourceLanguage = normalizeTesteSourceLanguage(row?.source_language || '');
      const chapterLabel = String(row?.chapter_label || '').trim() || String(safeNumber);
      return {
        id: chapterId,
        number: chapterLabel,
        chapterNumber,
        pages: Math.max(1, Number(row?.pages_count) || 1),
        language: sourceLanguage || normalizedTargetLang || 'pt-br',
        sourceId: localSourceId,
        sourceName: 'Servidor Local',
        alternativeIds: aliasesByChapter.get(chapterId) || []
      };
    });

    // Respect explicit language selection: if user requested a specific language not present in local cache,
    // allow the caller to fall through to online sources (unless explicitly requesting local source).
    const forceLocal = Boolean(options.forceLocal);
    const matchingChapters = (!forceLocal && mode !== 'all' && normalizedTargetLang)
      ? allChapters.filter((ch) => normalizeTesteSourceLanguage(ch.language) === normalizedTargetLang)
      : allChapters;

    if (matchingChapters.length === 0) {
      return null;
    }

    const chapters = matchingChapters;
    const knownLanguages = getMangaKnownLanguages(mangaId);
    const availableLanguages = Array.from(
      new Set([
        ...knownLanguages,
        ...allChapters
          .map((chapter) => normalizeTesteSourceLanguage(chapter?.language || ''))
          .filter((lang) => lang && SUPPORTED_DETAIL_LANGUAGES.has(lang))
      ])
    ).sort((a, b) => a.localeCompare(b, 'pt-BR'));

    const sourceLanguage = normalizeTesteSourceLanguage(
      chapters.find((chapter) => String(chapter.language || '').trim())?.language
      || normalizedTargetLang
      || mode
      || 'pt-br'
    );
    const totalChapters = chapters.length;
    const sources = [
      {
        id: localSourceId,
        name: 'Servidor Local',
        url: 'local://download-cache',
        language: sourceLanguage,
        chaptersInLanguage: totalChapters,
        totalChapters,
        discovered: true,
        localCache: true
      }
    ];

    return {
      mangaId,
      mangaTitle: String(manga?.title || '').trim() || `Manga ${mangaId}`,
      source: 'Servidor Local',
      selectedSourceId: localSourceId,
      selectedSourceName: 'Servidor Local',
      selectedSourceLanguage: sourceLanguage || mode || 'pt-br',
      sources,
      chapters,
      availableLanguages,
      searchInfo: {
        checkedCandidates: 1,
        searchedAlternatives: false,
        fallbackToAllLanguages: false,
        noSourcesForLanguage: false,
        mergedSources: 1,
        fallbackProvider: 'local-cache',
        localCache: {
          storageKey: downloaded.storage_key,
          chapters: Math.max(totalChapters, Number(downloaded.chapters_count) || 0),
          pages: Math.max(0, Number(downloaded.pages_count) || 0),
          downloadedAt: downloaded.downloaded_at
        }
      }
    };
  };

  const buildLocalSourceMetadata = (mangaId, chaptersCount, pagesCount, downloadedAt) => ({
    id: buildLocalSourceId(mangaId),
    name: 'Servidor Local',
    url: 'local://download-cache',
    localCache: true,
    chaptersCount,
    pagesCount,
    downloadedAt
  });

app.get('/api/mangas', catalogLimiter, attachOptionalUser, async (req, res) => {
  const search = String(req.query.search || '').trim();
  const hasSearch = search.length >= 2;
  const genre = getGenreFilterValue(req.query);
  const status = String(req.query.status || '').trim();
  const requestedLanguage = String(req.query.language || '').trim();
  const limit = Math.max(1, Math.min(60, Number(req.query.limit) || 24));
  const offset = Math.max(0, Number(req.query.offset ?? req.query.cursor) || 0);
  const userId = req.user?.userId || -1;
  const canUseSourceFilter = Boolean(req.user?.userId && isUserAdmin(req.user.userId));
  const preferredLanguage = req.user?.userId ? getUserPreferredLanguage(req.user.userId) : 'pt-br';
  const userNsfwProtection = req.user?.userId ? getUserNsfwProtection(req.user.userId) : 1;
  // Se o cliente não pediu um idioma específico, usar o idioma preferido do usuário
  // Se o cliente pediu 'all', não filtrar por idioma (comportamento explícito "mostrar tudo")
  // Se o cliente pediu 'preferred', usar o preferido
  const language = requestedLanguage === 'preferred'
    ? preferredLanguage
    : (requestedLanguage || preferredLanguage); // <- FIX: fallback para preferido quando vazio
  await refreshSuwayomiSourceHealthSnapshot();

  const userSelectParams = [userId, userId, userId];
  const filterParams = [];
  const whereParts = ['1=1', ...buildSavedCatalogWhereParts('m'), buildExcludedBannedMangasClause('m')];

  // Filtro NSFW por genero (3 niveis)
  if (userNsfwProtection < 3) {
    const blocked = getNsfwBlockedGenres(userNsfwProtection);
    if (blocked.length > 0) {
      const blockedCategoryIds = db.prepare(`
        SELECT id FROM categories
        WHERE (${blocked.map(() => "(' ' || lower(name) || ' ') LIKE ?").join(' OR ')})
      `).all(...blocked.map((token) => `% ${token} %`)).map((row) => row.id);

      if (blockedCategoryIds.length > 0) {
        const placeholders = blockedCategoryIds.map(() => '?').join(', ');
        whereParts.push(`NOT EXISTS (
          SELECT 1 FROM manga_categories mc_nsfw
          WHERE mc_nsfw.manga_id = m.id
          AND mc_nsfw.category_id IN (${placeholders})
        )`);
        filterParams.push(...blockedCategoryIds);
      }
    }
  }

appendCategoryFilter(whereParts, filterParams, genre, 'm');
  appendStatusFilter(whereParts, filterParams, status, 'm');
  appendLanguageFilter(whereParts, filterParams, language, 'm');

  const includeGenres = String(req.query.includeGenres || '').split(',').filter(Boolean);
  const excludeGenres = String(req.query.excludeGenres || '').split(',').filter(Boolean);
  const filterSources = canUseSourceFilter
    ? String(req.query.sources || '').split(',').filter(Boolean)
    : [];
  const strictInclude = String(req.query.strictInclude) === '1';

  const hasAdvancedFilters = includeGenres.length > 0 || excludeGenres.length > 0 || filterSources.length > 0;
  const isFiltering = hasSearch || !!genre || !!status || hasAdvancedFilters;

  if (includeGenres.length > 0) {
    if (strictInclude) {
      includeGenres.forEach(g => {
        whereParts.push(`EXISTS (SELECT 1 FROM manga_categories mc_inc JOIN categories c_inc ON c_inc.id = mc_inc.category_id WHERE mc_inc.manga_id = m.id AND c_inc.name = ? COLLATE NOCASE)`);
        filterParams.push(g);
      });
    } else {
      const placeholders = includeGenres.map(() => '?').join(',');
      whereParts.push(`EXISTS (SELECT 1 FROM manga_categories mc_inc JOIN categories c_inc ON c_inc.id = mc_inc.category_id WHERE mc_inc.manga_id = m.id AND c_inc.name COLLATE NOCASE IN (${placeholders}))`);
      filterParams.push(...includeGenres);
    }
  }

  if (excludeGenres.length > 0) {
    const placeholders = excludeGenres.map(() => '?').join(',');
    whereParts.push(`NOT EXISTS (SELECT 1 FROM manga_categories mc_exc JOIN categories c_exc ON c_exc.id = mc_exc.category_id WHERE mc_exc.manga_id = m.id AND c_exc.name COLLATE NOCASE IN (${placeholders}))`);
    filterParams.push(...excludeGenres);
  }

  if (filterSources.length > 0) {
    const placeholders = filterSources.map(() => '?').join(',');
    whereParts.push(`EXISTS (SELECT 1 FROM manga_origins mo_src WHERE mo_src.manga_id = m.id AND (mo_src.source_url LIKE 'suwayomi://source/%' AND REPLACE(mo_src.source_url, 'suwayomi://source/', '') IN (${placeholders})))`);
    filterParams.push(...filterSources);
  }

  // Filtro NSFW: usar coluna direta
  if (userNsfwProtection < 3) {
    whereParts.push(`(m.is_nsfw = 0 OR m.is_nsfw IS NULL)`);
  }

  const countRow = db
    .prepare(`
      SELECT COUNT(*) AS total_count FROM (
        SELECT 1
        FROM mangas m
        WHERE ${whereParts.join(' AND ')}
        GROUP BY m.normalized_title
      )
    `)
    .get(...filterParams);

  const runCatalogQuery = () => db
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
        (
          SELECT GROUP_CONCAT(DISTINCT ma.alias)
          FROM manga_aliases ma
          WHERE ma.manga_id = m.id
        ) AS search_aliases,
        EXISTS(SELECT 1 FROM favorites f WHERE f.user_id = ? AND f.manga_id = m.id) AS is_favorited,
        EXISTS(SELECT 1 FROM library_entries le WHERE le.user_id = ? AND le.manga_id = m.id) AS in_library,
        (SELECT GROUP_CONCAT(DISTINCT language) FROM manga_languages ml WHERE ml.manga_id = m.id) AS languages,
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
      WHERE ${whereParts.join(' AND ')}
      GROUP BY m.normalized_title
      ORDER BY COALESCE(m.last_synced_at, m.created_at) DESC, m.title ASC
      LIMIT ? OFFSET ?
    `)
    .all(
      ...userSelectParams,
      ...filterParams,
      hasSearch ? Math.max(500, Math.min(12000, limit * 250)) : limit,
      hasSearch ? 0 : offset
    );

  const rankSearchRows = (inputRows) => inputRows
    .map((row) => ({
      row,
      score: scoreSearchCandidate(search, row, language || preferredLanguage)
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => {
      const scoreDiff = b.score - a.score;
      if (scoreDiff !== 0) return scoreDiff;
      const favoritesDiff = (Number(b.row?.favorite_count) || 0) - (Number(a.row?.favorite_count) || 0);
      if (favoritesDiff !== 0) return favoritesDiff;
      return String(a.row?.title || '').localeCompare(String(b.row?.title || ''), 'pt-BR');
    });

  let rows = runCatalogQuery();
  let rankedRows = rows;
  if (hasSearch) {
    let scoredEntries = rankSearchRows(rows);
    const hasExactOrStrongMatch = scoredEntries.some((entry) => entry.score >= 220);
    if (
      offset === 0
      && search.length >= 2
      && (scoredEntries.length < 4 || !hasExactOrStrongMatch)
      && typeof searchSuwayomiLiveAndImport === 'function'
    ) {
      try {
        const importedIds = await searchSuwayomiLiveAndImport(search, language || preferredLanguage);
        if (Array.isArray(importedIds) && importedIds.length > 0) {
          rows = runCatalogQuery();
          scoredEntries = rankSearchRows(rows);
        }
      } catch {
        // Fallback silencioso para os resultados locais
      }
    }
    rankedRows = scoredEntries.map((entry) => entry.row);
  }

  const serialized = rankedRows.map(serializeMangaRow);
  
  // Deduping should only happen here if we are searching (where we got a large batch)
  // For normal discovery, the SQL GROUP BY already handled it.
  const deduped = hasSearch ? dedupeMangaItems(serialized) : serialized;
  
  const totalCount = hasSearch
    ? deduped.length
    : Math.max(0, Number(countRow?.total_count) || 0);
  
  const slicedRows = hasSearch
    ? deduped.slice(offset, offset + limit)
    : deduped;

  const hasMore = hasSearch
    ? offset + slicedRows.length < totalCount
    : offset + rows.length < totalCount;
  
  const nextOffset = hasMore
    ? offset + (hasSearch ? slicedRows.length : rows.length)
    : null;

  return res.json({
    mangas: slicedRows,
    pagination: {
      limit,
      offset,
      hasMore,
      nextOffset
    }
  });
});

app.get('/api/mangas/suggestions', attachOptionalUser, async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) {
    return res.json({ suggestions: [] });
  }

  await refreshSuwayomiSourceHealthSnapshot();

  const whereParts = [...buildSavedCatalogWhereParts('m'), buildExcludedBannedMangasClause('m')];
  const rows = db
    .prepare(`
      SELECT
        m.id,
        m.title,
        m.author,
        m.description,
        COALESCE(fc.favorite_count, 0) AS favorite_count,
        (
          SELECT GROUP_CONCAT(DISTINCT ma.alias)
          FROM manga_aliases ma
          WHERE ma.manga_id = m.id
        ) AS search_aliases
      FROM mangas m
      LEFT JOIN (
        SELECT manga_id, COUNT(*) AS favorite_count
        FROM favorites
        GROUP BY manga_id
      ) fc ON fc.manga_id = m.id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY COALESCE(fc.favorite_count, 0) DESC, m.title ASC
      LIMIT 2400
    `)
    .all();

  const ranked = rows
    .map((row) => ({
      row,
      score: scoreSearchCandidate(query, row)
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => {
      const scoreDiff = b.score - a.score;
      if (scoreDiff !== 0) return scoreDiff;
      const favoritesDiff = (Number(b.row?.favorite_count) || 0) - (Number(a.row?.favorite_count) || 0);
      if (favoritesDiff !== 0) return favoritesDiff;
      return String(a.row?.title || '').localeCompare(String(b.row?.title || ''), 'pt-BR');
    });

  const seen = new Set();
  const suggestions = [];
  ranked.forEach(({ row }) => {
    const title = String(row?.title || '').trim();
    if (!title || seen.has(title.toLowerCase())) return;
    seen.add(title.toLowerCase());
    suggestions.push(title);
  });

  return res.json({ suggestions: suggestions.slice(0, 20) });
});

app.get('/api/mangas/recommended', attachOptionalUser, async (req, res) => {
  const limit = Math.max(1, Math.min(40, Number(req.query.limit) || 16));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const random = req.query.random === '1';
  const forceRefreshSources = String(req.query.refreshSources || '').trim() === '1';
  await refreshSuwayomiSourceHealthSnapshot({ force: forceRefreshSources });

  const userId = req.user?.userId || -1;
  const preferredLanguage = userId > 0 ? getUserPreferredLanguage(userId) : 'pt-br';
  const language = req.query.language === 'all' ? 'all' : preferredLanguage;

  const result = buildRecommendedMangas(userId > 0 ? userId : null, limit, random, offset, language);
  const mangas = Array.isArray(result) ? result : (result?.mangas || []);
  const mode = Array.isArray(result)
    ? (random ? 'random' : (userId > 0 ? 'latest_personalized' : 'latest'))
    : (result?.mode || 'discovery');
  const profileSummary = Array.isArray(result) ? null : (result?.profileSummary || null);

  return res.json({
    mangas,
    generatedAt: new Date().toISOString(),
    mode,
    profileSummary
  });
});

app.get('/api/mangas/:id/cover', attachOptionalUser, async (req, res) => {
  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId) || mangaId < 1) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }
  if (isMangaBanned(mangaId)) {
    return res.status(404).end();
  }

  const now = Date.now();
  const cached = mangaCoverCache.get(mangaId);
  if (cached && cached.expiresAt > now) {
    if (!cached.coverUrl) {
      res.setHeader('Cache-Control', 'public, max-age=120');
      return res.redirect(302, '/placeholder-cover.svg');
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.redirect(302, buildMangaCoverTarget(cached.coverUrl));
  }
  mangaCoverCache.delete(mangaId);

  const manga = db.prepare('SELECT id, title, cover_url FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    res.setHeader('Cache-Control', 'public, max-age=120');
    return res.redirect(302, '/placeholder-cover.svg');
  }

  // Fast path: if cover_url is already stored in DB, redirect immediately without blocking on a Suwayomi metadata check.
  if (manga.cover_url && String(manga.cover_url).trim()) {
    const coverUrl = String(manga.cover_url).trim();
    mangaCoverCache.set(mangaId, {
      coverUrl,
      expiresAt: now + 30 * 60_000
    });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.redirect(302, buildMangaCoverTarget(coverUrl));
  }

  try {
    const coverUrl = await findCurrentMangaCover(manga);
    mangaCoverCache.set(mangaId, {
      coverUrl,
      expiresAt: now + (coverUrl ? 30 * 60_000 : 2 * 60_000)
    });
    if (!coverUrl) {
      res.setHeader('Cache-Control', 'public, max-age=120');
      return res.redirect(302, '/placeholder-cover.svg');
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.redirect(302, buildMangaCoverTarget(coverUrl));
  } catch (error) {
    console.error(`[manga-cover] Failed to resolve cover for manga ${mangaId}: ${error.message}`);
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.redirect(302, '/placeholder-cover.svg');
  }
});

app.get('/api/mangas/:id', attachOptionalUser, (req, res) => {
  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  // Verificar se está banido
  if (isMangaBanned(mangaId)) {
    return res.status(404).json({ error: 'Manga not found.' });
  }

  const userId = req.user?.userId || -1;
  const row = db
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
        m.is_nsfw,
        COALESCE(fc.favorite_count, 0) AS favorite_count,
        EXISTS(SELECT 1 FROM favorites f WHERE f.user_id = ? AND f.manga_id = m.id) AS is_favorited,
        EXISTS(SELECT 1 FROM library_entries le WHERE le.user_id = ? AND le.manga_id = m.id) AS in_library,
        (SELECT GROUP_CONCAT(DISTINCT language) FROM manga_languages ml WHERE ml.manga_id = m.id) AS languages,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        (
          SELECT GROUP_CONCAT(DISTINCT uc.name)
          FROM user_manga_categories umc
          JOIN user_categories uc ON uc.id = umc.category_id
          WHERE umc.manga_id = m.id AND umc.user_id = ?
        ) AS user_categories,
        le.current_chapter,
        le.last_page,
        le.source_id,
        le.source_name,
        le.source_language,
        le.updated_at,
        pb.chapter_id AS bookmark_chapter_id,
        pb.chapter_number AS bookmark_chapter_number,
        pb.page_index AS bookmark_page_index
      FROM mangas m
      LEFT JOIN (
        SELECT manga_id, COUNT(*) AS favorite_count
        FROM favorites
        GROUP BY manga_id
      ) fc ON fc.manga_id = m.id
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      LEFT JOIN library_entries le ON le.manga_id = m.id AND le.user_id = ?
      LEFT JOIN page_bookmarks pb ON pb.manga_id = m.id AND pb.user_id = ?
      WHERE m.id = ?
      GROUP BY m.id
    `)
    .get(userId, userId, userId, userId, userId, mangaId);

  if (!row) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const manga = {
    ...serializeMangaRow(row),
    progress: row.current_chapter
      ? {
          currentChapter: row.current_chapter,
          lastPage: row.last_page,
          sourceId: row.source_id || '',
          sourceName: row.source_name || '',
          sourceLanguage: row.source_language || row.source_lang || '',
          updatedAt: row.updated_at
        }
      : null,
    bookmark: row.bookmark_chapter_id
      ? {
          chapterId: row.bookmark_chapter_id,
          chapterNumber: row.bookmark_chapter_number,
          pageIndex: row.bookmark_page_index
        }
      : null
  };

  return res.json({ manga });
});

app.get('/api/mangas/:id/chapters', chaptersListLimiter, attachOptionalUser, async (req, res) => {
  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  const manga = db
    .prepare(`
      SELECT
        m.id, m.title, m.author, m.description, m.total_chapters,
        m.publication_status, m.chapters_consistent, m.cover_url, m.is_nsfw,
        GROUP_CONCAT(DISTINCT g.name) AS genres
      FROM mangas m
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      WHERE m.id = ?
      GROUP BY m.id
    `)
    .get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const mangaGenres = parseCategoriesString(manga.genres);
  const mangaIsNsfwDirect = manga.is_nsfw === 1 || mangaGenres.some(g => isNsfwCategoryName(g));

  const requestedMode = normalizeDetailLanguage(req.query.lang, 'preferred');
  const requestedSourceId = String(req.query.sourceId || '').trim();
  const allowExpandedSearch = String(req.query.checkSources || '').trim() === '1';
  const onlineOnly = String(req.query.onlineOnly || '').trim() === '1';
  const allowLanguageFallback = String(req.query.noFallback || '').trim() !== '1';
  const removedSourceIds = getRemovedMangaSources(mangaId);
  const preferredLanguage = req.user?.userId
    ? getUserPreferredLanguage(req.user.userId)
    : normalizeProfileLanguage(requestedMode, 'pt-br');
  const resolvedMode = requestedMode === 'preferred' ? preferredLanguage : requestedMode;
  const mode = resolvedMode === 'all'
    ? 'all'
    : (SUPPORTED_DETAIL_LANGUAGES.has(resolvedMode) ? resolvedMode : preferredLanguage);
  const targetSourceLang = mode === 'all'
    ? ''
    : normalizeTesteSourceLanguage(mapProfileLanguageToTesteLanguage(mode, 'pt'));
  const removedSourcesKey = Array.from(removedSourceIds).sort((a, b) => a.localeCompare(b, 'pt-BR')).join(',');

  const responseCacheKey = `manga:${mangaId}:chapters:${mode}:${requestedSourceId || '-'}:${preferredLanguage}:${allowExpandedSearch ? '1' : '0'}:${onlineOnly ? '1' : '0'}:${allowLanguageFallback ? '1' : '0'}:${removedSourcesKey || '-'}`;
  const cachedResponse = mangaChaptersResponseCache.get(responseCacheKey);
  if (cachedResponse) {
    return res.json(cachedResponse);
  }

  const localSourceId = buildLocalSourceId(mangaId);
  const isRequestingOnlineSource = onlineOnly || (
    requestedSourceId
    && requestedSourceId !== localSourceId
    && !requestedSourceId.startsWith('local:')
  );

  const localCachedPayload = isRequestingOnlineSource
    ? null
    : buildDownloadedMangaChaptersPayload(mangaId, manga, mode, targetSourceLang, {
        forceLocal: requestedSourceId === localSourceId
      });
  
  if (localCachedPayload) {
    mangaChaptersResponseCache.set(responseCacheKey, localCachedPayload, MANGA_CHAPTERS_RESPONSE_CACHE_TTL_MS);
    return res.json(localCachedPayload);
  }

  const downloadedMetadata = db
    .prepare('SELECT storage_key, chapters_count, pages_count, downloaded_at FROM downloaded_mangas WHERE manga_id = ? AND status = \'ready\'')
    .get(mangaId);

  const aliasesFromDescription = extractAlternativeTitlesFromDescription(manga.description || '', 18);
  const aliasesFromDb = getMangaAliases(mangaId, 36);
  const allAliases = Array.from(new Set([...aliasesFromDb, ...aliasesFromDescription]));
  if (aliasesFromDescription.length > 0) {
    saveMangaAliases(mangaId, aliasesFromDescription, 'description');
  }

  let sourceMap = new Map();
  try {
    sourceMap = await fetchTesteSourcesMap('all');
  } catch {
    sourceMap = new Map();
  }
  const blockedSourceUrls = getBlockedSourceUrlSet();

  const maxCandidatesToCheck = allowExpandedSearch
    ? SUWAYOMI_DETAIL_SEARCH_EXPANDED_CANDIDATES
    : SUWAYOMI_DETAIL_SEARCH_DEFAULT_CANDIDATES;

  const INFERRED_SOURCE_ID = '__inferred__';
  const extractSuwayomiExternalIdFromCoverUrl = (coverUrl) => {
    const decodeSafe = (value) => {
      try {
        return decodeURIComponent(String(value || ''));
      } catch {
        return String(value || '');
      }
    };

    const queue = [String(coverUrl || '').trim()].filter(Boolean);
    const seen = new Set();
    const patterns = [
      /\/api\/v1\/manga\/([^/?#]+)\/thumbnail/i,
      /\/manga\/([^/?#]+)\/thumbnail/i
    ];

    while (queue.length > 0) {
      const current = String(queue.shift() || '').trim();
      if (!current || seen.has(current)) continue;
      seen.add(current);

      const decoded = decodeSafe(current);
      if (decoded && decoded !== current && !seen.has(decoded)) {
        queue.push(decoded);
      }

      if (current.startsWith('/api/suwayomi-image?') || current.startsWith('/api/image-proxy?')) {
        try {
          const parsed = new URL(current, 'http://local');
          const nested = decodeSafe(parsed.searchParams.get('url') || '');
          if (nested && !seen.has(nested)) queue.push(nested);
        } catch {}
      }

      for (const pattern of patterns) {
        const match = pattern.exec(current);
        if (match?.[1]) return String(match[1]).trim();
      }
    }

    return '';
  };

  const candidates = [];
  const seenCandidateIds = new Set();
  const MIN_SOURCE_MATCH_SCORE = Math.max(40, Math.min(95, Number(process.env.SOURCE_MATCH_THRESHOLD) || 70));
  const addSuwayomiCandidate = (input, scoreBoost = 0, options = {}) => {
    const externalId = String(input?.externalId || '').trim();
    const sourceId = String(input?.sourceId || '').trim();
    if (!externalId || !sourceId) return;
    const isInferredSource = sourceId === INFERRED_SOURCE_ID;
    if (!isInferredSource && removedSourceIds.has(normalizeMangaSourceOverrideId(sourceId))) return;

    const candidateId = `sw:${sourceId}:${externalId}`;
    if (seenCandidateIds.has(candidateId)) return;

    const sourceUrl = `suwayomi://source/${sourceId}`;
    if (!isInferredSource && blockedSourceUrls.has(sourceUrl) && Number(scoreBoost) <= 0) return;

    const sourceInfo = sourceMap.get(sourceId);
    if (!isInferredSource && sourceMap.size > 0 && !sourceInfo) {
      const fallbackName = String(input?.sourceName || `Fonte ${sourceId}`).trim() || `Fonte ${sourceId}`;
      markSourceAsDown(sourceUrl, fallbackName, 'Source not found in Suwayomi.');
      blockedSourceUrls.add(sourceUrl);
      return;
    }

    const sourceName = String(
      input?.sourceName
      || sourceInfo?.name
      || (isInferredSource ? 'Suwayomi (inferred)' : `Fonte ${sourceId}`)
    ).trim();
    const sourceLang = normalizeTesteSourceLanguage(
      input?.sourceLang || sourceInfo?.lang || (options.ignoreLanguageFilter ? '' : targetSourceLang) || ''
    );
    if (!options.ignoreLanguageFilter && sourceLang && targetSourceLang && sourceLang !== targetSourceLang) return;

    const configuredSource = isInferredSource
      ? null
      : db.prepare(`
        SELECT is_nsfw
        FROM enabled_sources
        WHERE source_id = ? AND is_active = 1
      `).get(sourceId);
    const candidateIsNsfw = isInferredSource
      ? false
      : (configuredSource?.is_nsfw === 1 || hasNsfwKeyword(sourceName));
    const titleForScore = String(input?.candidateTitle || (scoreBoost > 0 ? manga.title : '')).trim();
    const candidateAuthor = String(input?.author || '').trim();
    const provider = isInferredSource ? 'suwayomi-inferred' : 'suwayomi';
    const baseScore = scoreSource(
      {
        title: manga.title,
        author: String(manga.author || '').trim(),
        aliases: allAliases,
        genres: mangaGenres,
        totalChapters: manga.total_chapters,
        sourceLang: targetSourceLang || '',
        coverUrl: manga.cover_url || ''
      },
      {
        title: titleForScore,
        author: candidateAuthor,
        aliases: [],
        genres: [],
        totalChapters: Math.max(0, Number(input?.chapterCount) || 0),
        sourceLang,
        sourceName,
        sourceId,
        provider,
        coverUrl: ''
      },
      { candidateIsNsfw }
    );
    const isRequestedCandidate = requestedSourceId && requestedSourceId === candidateId;
    const hasSeedBoost = Number(scoreBoost) > 0;
    if (baseScore < 0) return;
    if (!isRequestedCandidate && !hasSeedBoost && baseScore < MIN_SOURCE_MATCH_SCORE) return;
    const score = baseScore + scoreBoost;

    seenCandidateIds.add(candidateId);
    candidates.push({
      id: candidateId,
      provider,
      externalId,
      sourceId,
      sourceName,
      sourceLang,
      sourceUrl: isInferredSource ? '' : sourceUrl,
      score,
      cachedChapterCount: Math.max(0, Number(input?.chapterCount) || 0)
    });
  };

  const cachedEntries = readCachedMangaSourceEntries(mangaId, targetSourceLang, allowExpandedSearch ? 60 : 36);
  cachedEntries.forEach((entry) => {
    if (entry.provider !== 'suwayomi') return;
    addSuwayomiCandidate({
      externalId: entry.externalId,
      sourceId: entry.sourceId,
      sourceName: entry.sourceName,
      sourceLang: entry.sourceLang,
      chapterCount: entry.chapterCount
    }, 240);
  });

  const knownOrigins = getMangaOrigins(mangaId)
    .filter((origin) => String(origin?.source_url || '').startsWith('suwayomi://source/'));
  const knownOriginIds = new Set();

  for (const origin of knownOrigins) {
    const extId = String(origin.external_id || '').trim();
    const srcId = String(origin.source_url || '').replace('suwayomi://source/', '').trim();
    if (extId && srcId) knownOriginIds.add(`sw:${srcId}:${extId}`);
    addSuwayomiCandidate({
      externalId: extId,
      sourceId: srcId,
      sourceName: origin.source_name || '',
      sourceLang: '',
      candidateTitle: manga.title,
      chapterCount: 0
    }, 220);
  }

  const requestedSwSource = /^sw:([^:]+):(.+)$/i.exec(requestedSourceId);
  if (requestedSwSource) {
    addSuwayomiCandidate({
      sourceId: requestedSwSource[1],
      externalId: requestedSwSource[2],
      sourceName: sourceMap.get(requestedSwSource[1])?.name || `Fonte ${requestedSwSource[1]}`,
      sourceLang: sourceMap.get(requestedSwSource[1])?.lang || targetSourceLang
    }, 220);
  }

  if (candidates.length === 0 && removedSourceIds.size === 0) {
    const inferredExternalId = extractSuwayomiExternalIdFromCoverUrl(manga.cover_url);
    if (inferredExternalId) {
      addSuwayomiCandidate({
        sourceId: INFERRED_SOURCE_ID,
        externalId: inferredExternalId,
        sourceName: 'Suwayomi (inferred by cover)',
        sourceLang: targetSourceLang || '',
        candidateTitle: manga.title
      }, 150);
    }
  }

  if (candidates.length === 0 && allowLanguageFallback && targetSourceLang) {
    // Fast fallback: try known origins in other supported languages before running a slow global /search.
    for (const origin of knownOrigins) {
      const extId = String(origin.external_id || '').trim();
      const srcId = String(origin.source_url || '').replace('suwayomi://source/', '').trim();
      if (extId && srcId) knownOriginIds.add(`sw:${srcId}:${extId}`);
      addSuwayomiCandidate({
        externalId: extId,
        sourceId: srcId,
        sourceName: origin.source_name || '',
        sourceLang: '',
        candidateTitle: manga.title,
        chapterCount: 0
      }, 180, { ignoreLanguageFilter: true });
    }
  }

  const hasStaleSourceCache = false;
  const shouldSearchByTitle = candidates.length === 0 || allowExpandedSearch;
  if (shouldSearchByTitle) {
    const searchTerms = buildSearchTermsSafe(manga.title, allAliases).slice(0, allowExpandedSearch ? 3 : 1);
    if (searchTerms.length === 0) {
      searchTerms.push(String(manga.title || '').trim());
    }
    const searchResults = [];
    const seenSearchKey = new Set();
    const searchLangCandidates = [];
    if (targetSourceLang === 'en') {
      searchLangCandidates.push('en');
    } else if (targetSourceLang === 'es') {
      searchLangCandidates.push('es');
    } else {
      searchLangCandidates.push('pt');
    }
    if (allowExpandedSearch && !searchLangCandidates.includes('all')) {
      searchLangCandidates.push('all');
    }
    const maxSearchResults = allowExpandedSearch ? 24 : 12;

    try {
      const searchTasks = [];
      const knownSourceNames = new Set(
        knownOrigins
          .map((origin) => String(origin?.source_name || '').trim().toLocaleLowerCase('pt-BR'))
          .filter(Boolean)
      );
      if (knownSourceNames.size > 0) {
        const activeSourceIds = new Set(
          db.prepare('SELECT source_id FROM enabled_sources WHERE is_active = 1').all()
            .map((row) => String(row.source_id || '').trim())
            .filter(Boolean)
        );
        const matchingEnabledSources = Array.from(sourceMap.values()).filter((source) => (
          activeSourceIds.has(String(source?.id || '').trim())
          && knownSourceNames.has(String(source?.name || '').trim().toLocaleLowerCase('pt-BR'))
          && normalizeTesteSourceLanguage(source?.lang || '') === targetSourceLang
        ));
        for (const source of matchingEnabledSources) {
          for (const term of searchTerms) {
            searchTasks.push({ lang: targetSourceLang, term, source_id: source.id });
          }
        }
      }

      for (const lang of searchLangCandidates) {
        for (const term of searchTerms) {
          searchTasks.push({ lang, term });
        }
      }

      const payloads = await Promise.all(
        searchTasks.map(task =>
          fetchTesteJson('/search', {
            q: task.term,
            page: 1,
            lang: task.lang,
            source_id: task.source_id
          }, {
            ttlMs: 60_000,
            timeoutMs: 8_000
          }).catch(() => ({ results: [] }))
        )
      );

      for (const searchPayload of payloads) {
        const partial = Array.isArray(searchPayload?.results) ? searchPayload.results : [];
        for (const result of partial) {
          const key = `${result?.source_id || ''}:${result?.id || ''}`;
          if (!key || seenSearchKey.has(key)) continue;
          seenSearchKey.add(key);
          searchResults.push(result);
        }
        if (searchResults.length >= maxSearchResults) break;
      }
    } catch (error) {
      return res.status(502).json({ error: `Failed to search chapters in Suwayomi: ${error.message}` });
    }

    for (const item of searchResults) {
      addSuwayomiCandidate({
        externalId: String(item?.id || '').trim(),
        sourceId: String(item?.source_id || '').trim(),
        sourceName: item?.source_name || sourceMap.get(String(item?.source_id || '').trim())?.name || '',
        sourceLang: normalizeTesteSourceLanguage(item?.lang || item?.source_lang || targetSourceLang),
        candidateTitle: String(item?.title || '').trim()
      }, hasStaleSourceCache ? 280 : 0);
    }

    if (candidates.length === 0 && allowLanguageFallback && targetSourceLang) {
      // Automatically fall back to known cached/origin sources in other supported languages (e.g., pt-br -> en -> es)
      const fallbackCached = readCachedMangaSourceEntries(mangaId, '', 36);
      fallbackCached.forEach((entry) => {
        if (entry.provider !== 'suwayomi') return;
        addSuwayomiCandidate({
          externalId: entry.externalId,
          sourceId: entry.sourceId,
          sourceName: entry.sourceName,
          sourceLang: entry.sourceLang,
          chapterCount: entry.chapterCount
        }, 200, { ignoreLanguageFilter: true });
      });
      for (const origin of knownOrigins) {
        addSuwayomiCandidate({
          externalId: String(origin.external_id || '').trim(),
          sourceId: String(origin.source_url || '').replace('suwayomi://source/', '').trim(),
          sourceName: origin.source_name || '',
          sourceLang: '',
          chapterCount: 0
        }, 180, { ignoreLanguageFilter: true });
      }
    }

    if (candidates.length === 0) {
      const emptyPayload = {
        mangaId,
        mangaTitle: manga.title,
        source: '',
        selectedSourceId: '',
        selectedSourceName: '',
        selectedSourceLanguage: targetSourceLang || mode,
        sources: [],
        chapters: [],
        availableLanguages: getMangaKnownLanguages(mangaId),
        searchInfo: {
          checkedCandidates: 0,
          searchedAlternatives: allowExpandedSearch,
          fallbackToAllLanguages: false,
          noSourcesForLanguage: true
        }
      };
      mangaChaptersResponseCache.set(responseCacheKey, emptyPayload, 60_000);
      return res.json(emptyPayload);
    }
  }

  candidates.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (scoreDiff !== 0) return scoreDiff;
    const cachedDiff = b.cachedChapterCount - a.cachedChapterCount;
    if (cachedDiff !== 0) return cachedDiff;
    return a.id.localeCompare(b.id, 'pt-BR');
  });

  let selectedCandidates = candidates.slice(0, maxCandidatesToCheck);
  if (requestedSourceId && !selectedCandidates.find((item) => item.id === requestedSourceId)) {
    const requestedCandidate = candidates.find((item) => item.id === requestedSourceId);
    if (requestedCandidate) {
      selectedCandidates = [requestedCandidate]
        .concat(selectedCandidates.filter((item) => item.id !== requestedCandidate.id))
        .slice(0, maxCandidatesToCheck);
    }
  }

  const shouldMarkSourceAsDownFromError = (error) => {
    const message = String(error?.message || error || '').toLowerCase();
    if (!message) return false;
    return (
      message.includes('fetch failed')
      || message.includes('timeout')
      || message.includes('timed out')
      || message.includes('abort')
      || message.includes('econnrefused')
      || message.includes('enotfound')
      || message.includes('socket hang up')
      || message.includes('source not found in suwayomi')
    );
  };

  const suwayomiAttempts = await Promise.all(
    selectedCandidates.map(async (candidate) => {
      const sourceUrl = candidate?.sourceUrl
        ? normalizeSourceUrl(candidate.sourceUrl)
        : '';
      const sourceName = String(candidate?.sourceName || '').trim();
      if (removedSourceIds.has(normalizeMangaSourceOverrideId(candidate?.sourceId))) {
        return null;
      }

      // Verificar se fonte está habilitada antes de buscar (ou permitir origem conhecida online se nenhuma fonte habilitada existir)
      if (candidate?.provider === 'suwayomi') {
        const isEnabled = db.prepare('SELECT 1 FROM enabled_sources WHERE source_id = ? AND is_active = 1').get(candidate?.sourceId);
        const isKnownOnlineFallback = !isEnabled
          && knownOriginIds.has(candidate.id)
          && sourceMap.has(String(candidate?.sourceId || ''));
        if (!isEnabled && !isKnownOnlineFallback) {
          return null;
        }
      }

      // Tentar cache persistente (SQLite) primeiro
      const cachedChapters = readFreshCachedMangaChapters(candidate.id, candidate.externalId);
      if (Array.isArray(cachedChapters) && cachedChapters.length > 0) {
        return {
          candidate,
          chapters: cachedChapters
        };
      }

      try {
        const payload = await fetchTesteJson(`/manga/${candidate.externalId}/chapters`, {
          order: 'asc'
        }, {
          ttlMs: 90_000
        });
        if (sourceUrl) {
          markSourceAsUp(sourceUrl, sourceName);
        }
        const rawChapters = Array.isArray(payload?.chapters) ? payload.chapters : [];
        const seenChapterIds = new Set();
        const chapters = rawChapters
          .map((chapter, index) => {
            const chapterRef = String(chapter?.chapter_id || chapter?.id || '').trim();
            if (!chapterRef) return null;
            const chapterId = `sw:${candidate.externalId}:${chapterRef}`;
            if (seenChapterIds.has(chapterId)) return null;
            seenChapterIds.add(chapterId);

            const chapterNumberRaw = Number(chapter?.index);
            const chapterIndexFallback = Number(chapter?.chapter_index);
            const fallbackChapterNumber = normalizeChapterNumber(chapterIndexFallback, index + 1);
            const chapterNumber = normalizeChapterNumber(chapterNumberRaw, fallbackChapterNumber);
            const rawChapterLabel = String(chapter?.index ?? '').trim();
            const chapterLabel = normalizeChapterNumber(rawChapterLabel, 0) > 0
              ? rawChapterLabel
              : String(chapterNumber);
            const rawPages = Number(chapter?.pages);
            const pages = Number.isFinite(rawPages) && rawPages > 0 ? Math.round(rawPages) : 1;
            const chapterRouteIndexRaw = Number(chapter?.chapter_index);
            const chapterRouteIndex =
              Number.isFinite(chapterRouteIndexRaw) && chapterRouteIndexRaw >= 0
                ? Math.round(chapterRouteIndexRaw)
                : null;
            const uploadTimestamp = Number(chapter?.date_upload);
            const publishedAt = Number.isFinite(uploadTimestamp) && uploadTimestamp > 0
              ? new Date(uploadTimestamp).toISOString()
              : null;

            if (Number.isInteger(chapterRouteIndex) && chapterRouteIndex >= 0) {
              cacheSuwayomiChapterRef(candidate.externalId, chapterRef, chapterRouteIndex, pages);
            }

            return {
              id: chapterId,
              chapterRef,
              routeIndex: chapterRouteIndex,
              mangaExternalId: candidate.externalId,
              sourceId: candidate.id,
              sourceName: candidate.sourceName,
              sourceLanguage: candidate.sourceLang || targetSourceLang || 'pt-br',
              number: chapterLabel,
              chapterNumber,
              title: String(chapter?.name || '').trim(),
              pages,
              language: candidate.sourceLang || targetSourceLang || 'pt-br',
              publishedAt
            };
          })
          .filter(Boolean)
          .sort((a, b) => a.chapterNumber - b.chapterNumber);

        // Salvar no cache persistente se houver resultados
        if (chapters.length > 0) {
          upsertMangaChaptersCache(candidate.id, candidate.externalId, chapters);
        }

        return {
          candidate,
          chapters
        };
      } catch (error) {
        if (sourceUrl && shouldMarkSourceAsDownFromError(error)) {
          markSourceAsDown(sourceUrl, sourceName, error?.message || 'Failed to access source chapters.');
          blockedSourceUrls.add(sourceUrl);
        }
        return null;
      }
    })
  );

  const validAttempts = suwayomiAttempts.filter((item) => item && item.chapters.length > 0);

  if (validAttempts.length === 0) {
    if (!requestedSourceId && selectedCandidates.length > 0) {
      try {
        const hasAnyVerifiedChapters = db.prepare(
          'SELECT 1 FROM manga_source_cache WHERE manga_id = ? AND chapter_count > 0 LIMIT 1'
        ).get(mangaId);
        if (!hasAnyVerifiedChapters) {
          db.prepare('UPDATE mangas SET total_chapters = 0 WHERE id = ?').run(mangaId);
        }
      } catch {}
    }
    const emptyPayload = {
      mangaId,
      mangaTitle: manga.title,
      source: '',
      selectedSourceId: '',
      selectedSourceName: '',
      selectedSourceLanguage: targetSourceLang || mode,
      sources: [],
      chapters: [],
      availableLanguages: getMangaKnownLanguages(mangaId),
      searchInfo: {
        checkedCandidates: selectedCandidates.length,
        searchedAlternatives: allowExpandedSearch,
        fallbackToAllLanguages: false,
        noSourcesForLanguage: true
      }
    };
    mangaChaptersResponseCache.set(responseCacheKey, emptyPayload, 60_000);
    return res.json(emptyPayload);
  }

  const languagePool = validAttempts.filter((item) => {
    const sourceLang = normalizeTesteSourceLanguage(item?.candidate?.sourceLang || '');
    if (!targetSourceLang) return true;
    if (!sourceLang) return true;
    return sourceLang === targetSourceLang;
  });
  const fallbackToAllLanguages = Boolean(targetSourceLang && languagePool.length === 0);

  const pool = (languagePool.length > 0 ? languagePool : validAttempts).sort((a, b) => {
    const chapterDiff = b.chapters.length - a.chapters.length;
    if (chapterDiff !== 0) return chapterDiff;
    const scoreDiff = b.candidate.score - a.candidate.score;
    if (scoreDiff !== 0) return scoreDiff;
    return a.candidate.id.localeCompare(b.candidate.id, 'pt-BR');
  });

  let selectedAttempt = pool[0];
  if (requestedSourceId) {
    const requested = pool.find((item) => item.candidate.id === requestedSourceId);
    if (requested) {
      selectedAttempt = requested;
    }
  }

  const selectedSourceId = selectedAttempt.candidate.id;
  const selectedSourceLang = selectedAttempt.candidate.sourceLang || targetSourceLang || '';
  const mergePriorityPool = requestedSourceId
    ? [selectedAttempt].concat(pool.filter((item) => item !== selectedAttempt))
    : pool;

  const chapterBuckets = new Map();
  mergePriorityPool.forEach((attempt, attemptRank) => {
    (attempt.chapters || []).forEach((chapter, chapterIndex) => {
      const numericChapter = Number(chapter?.chapterNumber);
      if (!Number.isFinite(numericChapter) || numericChapter <= 0) return;
      const key = String(numericChapter);
      const bucket = chapterBuckets.get(key) || [];
      bucket.push({
        attemptRank,
        chapterIndex,
        sourceId: attempt?.candidate?.id || '',
        chapter
      });
      chapterBuckets.set(key, bucket);
    });
  });

  const mergedChapters = Array.from(chapterBuckets.entries())
    .map(([chapterNumberKey, entries]) => {
      const ordered = entries
        .slice()
        .sort((a, b) => {
          const rankDiff = a.attemptRank - b.attemptRank;
          if (rankDiff !== 0) return rankDiff;
          return a.chapterIndex - b.chapterIndex;
        });
      const primary = ordered[0];
      const chapterIdsSeen = new Set();
      const alternativeIds = [];
      ordered.forEach((entry, index) => {
        const chapterId = String(entry?.chapter?.id || '').trim();
        if (!chapterId || chapterIdsSeen.has(chapterId)) return;
        chapterIdsSeen.add(chapterId);
        if (index === 0) return;
        alternativeIds.push(chapterId);
      });

      return {
        ...primary.chapter,
        chapterNumber: Number(chapterNumberKey),
        sourceId: primary.sourceId,
        alternativeIds
      };
    })
    .sort((a, b) => Number(a.chapterNumber) - Number(b.chapterNumber));
  const effectiveChapters = mergedChapters.length > 0 ? mergedChapters : selectedAttempt.chapters;

  const bestTotal = validAttempts.reduce((maxValue, item) => Math.max(maxValue, item.chapters.length), 1);
  db.prepare(`
    UPDATE mangas
    SET total_chapters = ?, source_lang = ?, last_synced_at = datetime('now')
    WHERE id = ?
  `).run(bestTotal, selectedSourceLang || null, mangaId);

  if (selectedSourceLang) {
    db.prepare('INSERT OR IGNORE INTO manga_languages (manga_id, language) VALUES (?, ?)')
      .run(mangaId, selectedSourceLang);
  }

  validAttempts.forEach((attempt) => {
    if (attempt?.candidate?.provider !== 'suwayomi') return;
    const sourceName = attempt?.candidate?.sourceName || 'Fonte externa';
    const sourceUrl = `suwayomi://source/${attempt?.candidate?.sourceId}`;

    upsertMangaOrigin(
      mangaId,
      sourceName,
      sourceUrl,
      attempt?.candidate?.externalId
    );

    upsertMangaSourceCacheEntry(mangaId, {
      sourceKey: attempt?.candidate?.id,
      provider: 'suwayomi',
      sourceId: attempt?.candidate?.sourceId,
      sourceName,
      sourceUrl,
      externalId: attempt?.candidate?.externalId,
      sourceLang: attempt?.candidate?.sourceLang,
      chapterCount: attempt?.chapters?.length || 0
    });
  });

  const sources = pool
    .map((item) => ({
      id: item.candidate.id,
      name: String(item?.candidate?.sourceName || 'Fonte externa').trim() || 'Fonte externa',
      url: `suwayomi://source/${item?.candidate?.sourceId}`,
      language: normalizeTesteSourceLanguage(item?.candidate?.sourceLang || ''),
      chaptersInLanguage: item.chapters.length,
      totalChapters: item.chapters.length,
      discovered: true
    }))
    .sort((a, b) => {
      const chapterDiff = b.chaptersInLanguage - a.chaptersInLanguage;
      if (chapterDiff !== 0) return chapterDiff;
      return a.name.localeCompare(b.name, 'pt-BR');
    });

  if (downloadedMetadata) {
    sources.unshift(buildLocalSourceMetadata(
      mangaId,
      downloadedMetadata.chapters_count,
      downloadedMetadata.pages_count,
      downloadedMetadata.downloaded_at
    ));
  }

  const dbLanguages = db
    .prepare('SELECT language FROM manga_languages WHERE manga_id = ?')
    .all(mangaId)
    .map((row) => normalizeTesteSourceLanguage(row.language))
    .filter((lang) => lang && lang !== 'unknown' && SUPPORTED_DETAIL_LANGUAGES.has(lang));

  const currentLanguages = validAttempts
    .filter((item) => item.chapters.length > 0)
    .map((item) => normalizeTesteSourceLanguage(item?.candidate?.sourceLang || ''))
    .filter((lang) => lang && lang !== 'unknown' && SUPPORTED_DETAIL_LANGUAGES.has(lang));

  const availableLanguages = Array.from(new Set([...dbLanguages, ...currentLanguages]))
    .sort((a, b) => a.localeCompare(b, 'pt-BR'));

  const missingChapterGaps = detectChapterNumberGaps(effectiveChapters);
  const gapKey = `${mangaId}:${selectedSourceLang || targetSourceLang || mode}`;
  const lastGapCheck = gapDiscoveryCooldown.get(gapKey) || 0;
  const shouldDiscoverComplementarySources = !requestedSourceId
    && (missingChapterGaps.length > 0 || (validAttempts.length === 1 && effectiveChapters.length >= 3))
    && (Date.now() - lastGapCheck > GAP_DISCOVERY_COOLDOWN_MS);

  if (shouldDiscoverComplementarySources) {
    gapDiscoveryCooldown.set(gapKey, Date.now());
    const discoveryLang = selectedSourceLang || targetSourceLang || 'pt-br';
    const searchLang = discoveryLang === 'en' ? 'en' : (discoveryLang === 'es' ? 'es' : 'pt');
    const existingCandidateIdsSnapshot = new Set(seenCandidateIds);
    const mangaTitleSnapshot = String(manga.title || '').trim();
    const mangaAuthorSnapshot = String(manga.author || '').trim();
    const mangaTotalSnapshot = bestTotal;
    const mangaCoverSnapshot = String(manga.cover_url || '').trim();
    const removedSnapshot = new Set(removedSourceIds);

    setImmediate(async () => {
      try {
        const searchPayload = await fetchTesteJson('/search', {
          q: mangaTitleSnapshot,
          page: 1,
          lang: searchLang
        }, {
          ttlMs: 120_000,
          timeoutMs: 8_000
        }).catch(() => ({ results: [] }));

        const results = Array.isArray(searchPayload?.results) ? searchPayload.results : [];
        if (results.length === 0) return;

        const enabledSet = new Set(
          db.prepare('SELECT source_id FROM enabled_sources WHERE is_active = 1')
            .all()
            .map((r) => String(r.source_id || '').trim())
            .filter(Boolean)
        );
        const complementary = [];
        for (const item of results) {
          const extId = String(item?.id || '').trim();
          const srcId = String(item?.source_id || '').trim();
          if (!extId || !srcId) continue;
          const candId = `sw:${srcId}:${extId}`;
          if (existingCandidateIdsSnapshot.has(candId)) continue;
          if (!enabledSet.has(srcId)) continue;
          if (removedSnapshot.has(normalizeMangaSourceOverrideId(srcId))) continue;
          const srcLang = normalizeTesteSourceLanguage(item?.lang || item?.source_lang || discoveryLang);
          if (srcLang && discoveryLang && srcLang !== discoveryLang) continue;
          const srcName = String(item?.source_name || sourceMap.get(srcId)?.name || `Fonte ${srcId}`).trim();
          const score = scoreSource(
            {
              title: mangaTitleSnapshot,
              author: mangaAuthorSnapshot,
              aliases: allAliases,
              genres: mangaGenres,
              totalChapters: mangaTotalSnapshot,
              sourceLang: discoveryLang,
              coverUrl: mangaCoverSnapshot
            },
            {
              title: String(item?.title || '').trim(),
              author: '',
              aliases: [],
              genres: [],
              totalChapters: 0,
              sourceLang: srcLang,
              sourceName: srcName,
              sourceId: srcId,
              provider: 'suwayomi',
              coverUrl: ''
            },
            { candidateIsNsfw: hasNsfwKeyword(srcName) }
          );
          if (score < MIN_SOURCE_MATCH_SCORE) continue;
          existingCandidateIdsSnapshot.add(candId);
          complementary.push({ id: candId, externalId: extId, sourceId: srcId, sourceName: srcName, sourceLang: srcLang || discoveryLang, score });
        }

        complementary.sort((a, b) => b.score - a.score);
        let discoveredCount = 0;
        for (const comp of complementary.slice(0, 2)) {
          try {
            const payload = await fetchTesteJson(`/manga/${comp.externalId}/chapters`, { order: 'asc' }, {
              ttlMs: 90_000,
              timeoutMs: 8_000
            });
            const rawChapters = Array.isArray(payload?.chapters) ? payload.chapters : [];
            if (rawChapters.length === 0) continue;

            const normalizedChapters = rawChapters
              .map((chapter, index) => {
                const chapterRef = String(chapter?.chapter_id || chapter?.id || '').trim();
                if (!chapterRef) return null;
                const chapterNumber = normalizeChapterNumber(Number(chapter?.index), normalizeChapterNumber(Number(chapter?.chapter_index), index + 1));
                const rawLabel = String(chapter?.index ?? '').trim();
                const chapterLabel = normalizeChapterNumber(rawLabel, 0) > 0 ? rawLabel : String(chapterNumber);
                const rawPages = Number(chapter?.pages);
                return {
                  id: `sw:${comp.externalId}:${chapterRef}`,
                  chapterRef,
                  routeIndex: Number.isFinite(Number(chapter?.chapter_index)) ? Math.round(Number(chapter.chapter_index)) : null,
                  mangaExternalId: comp.externalId,
                  sourceId: comp.id,
                  sourceName: comp.sourceName,
                  sourceLanguage: comp.sourceLang,
                  number: chapterLabel,
                  chapterNumber,
                  title: String(chapter?.name || '').trim(),
                  pages: Number.isFinite(rawPages) && rawPages > 0 ? Math.round(rawPages) : 1,
                  language: comp.sourceLang,
                  publishedAt: Number(chapter?.date_upload) > 0 ? new Date(Number(chapter.date_upload)).toISOString() : null
                };
              })
              .filter(Boolean)
              .sort((a, b) => a.chapterNumber - b.chapterNumber);

            if (normalizedChapters.length === 0) continue;
            const srcUrl = `suwayomi://source/${comp.sourceId}`;
            upsertMangaOrigin(mangaId, comp.sourceName, srcUrl, comp.externalId);
            upsertMangaSourceCacheEntry(mangaId, {
              sourceKey: comp.id,
              provider: 'suwayomi',
              sourceId: comp.sourceId,
              sourceName: comp.sourceName,
              sourceUrl: srcUrl,
              externalId: comp.externalId,
              sourceLang: comp.sourceLang,
              chapterCount: normalizedChapters.length
            });
            upsertMangaChaptersCache(comp.id, comp.externalId, normalizedChapters);
            discoveredCount += 1;
          } catch {
            // Ignore background discovery failures.
          }
        }

        if (discoveredCount > 0) {
          mangaChaptersResponseCache.clear();
        }
      } catch {
        // Ignore background discovery errors.
      }
    });
  }

  const responsePayload = {
    mangaId,
    mangaTitle: manga.title,
    source: selectedAttempt.candidate.sourceName,
    selectedSourceId,
    selectedSourceName: selectedAttempt.candidate.sourceName,
    selectedSourceLanguage: selectedSourceLang || mode,
    sources,
    chapters: effectiveChapters,
    availableLanguages,
    searchInfo: {
      checkedCandidates: selectedCandidates.length,
      searchedAlternatives: allowExpandedSearch,
      fallbackToAllLanguages,
      noSourcesForLanguage: false,
      mergedSources: mergePriorityPool.length,
      missingChaptersCount: missingChapterGaps.length,
      backgroundGapDiscovery: shouldDiscoverComplementarySources,
      fallbackProvider: 'suwayomi'
    }
  };

  mangaChaptersResponseCache.set(responseCacheKey, responsePayload, MANGA_CHAPTERS_RESPONSE_CACHE_TTL_MS);
  return res.json(responsePayload);
});

app.get('/api/admin/mangas/:id/sources', requireAuth, (req, res) => {
  if (!isUserAdmin(req.user?.userId)) {
    return res.status(403).json({ error: 'Access denied. Administrators only.' });
  }

  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }

  const manga = db.prepare('SELECT id, title FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const removedSources = getRemovedMangaSources(mangaId);
  const sourceRows = db
    .prepare(`
      SELECT
        source_id,
        source_name,
        source_lang,
        MAX(chapter_count) AS chapter_count,
        MAX(last_checked_at) AS last_checked_at
      FROM manga_source_cache
      WHERE manga_id = ?
        AND TRIM(source_id) <> ''
      GROUP BY source_id, source_name, source_lang
    `)
    .all(mangaId);
  const originRows = db
    .prepare(`
      SELECT
        REPLACE(source_url, 'suwayomi://source/', '') AS source_id,
        source_name,
        external_id
      FROM manga_origins
      WHERE manga_id = ?
        AND source_url LIKE 'suwayomi://source/%'
    `)
    .all(mangaId);

  const sourceMap = new Map();
  const upsertSource = (rawSource) => {
    const sourceId = normalizeMangaSourceOverrideId(rawSource?.source_id);
    if (!sourceId) return;

    const existing = sourceMap.get(sourceId) || {
      sourceId,
      sourceName: '',
      lang: '',
      chapterCount: 0,
      lastCheckedAt: '',
      externalIds: new Set()
    };

    const nextName = String(rawSource?.source_name || '').trim();
    const nextLang = normalizeTesteSourceLanguage(rawSource?.source_lang || rawSource?.lang || '');
    const nextChapterCount = Math.max(0, Number(rawSource?.chapter_count) || 0);
    const nextLastCheckedAt = String(rawSource?.last_checked_at || '').trim();
    const externalId = String(rawSource?.external_id || '').trim();

    if (nextName && (!existing.sourceName || nextName.length > existing.sourceName.length)) {
      existing.sourceName = nextName;
    }
    if (nextLang) {
      existing.lang = nextLang;
    }
    existing.chapterCount = Math.max(existing.chapterCount, nextChapterCount);
    if (nextLastCheckedAt && (!existing.lastCheckedAt || nextLastCheckedAt > existing.lastCheckedAt)) {
      existing.lastCheckedAt = nextLastCheckedAt;
    }
    if (externalId) {
      existing.externalIds.add(externalId);
    }

    sourceMap.set(sourceId, existing);
  };

  sourceRows.forEach(upsertSource);
  originRows.forEach(upsertSource);

  const sources = Array.from(sourceMap.values())
    .map((item) => ({
      sourceId: item.sourceId,
      sourceName: item.sourceName || `Fonte ${item.sourceId}`,
      lang: item.lang || 'unknown',
      chapterCount: item.chapterCount,
      lastCheckedAt: item.lastCheckedAt || null,
      isRemoved: removedSources.has(item.sourceId),
      externalIds: Array.from(item.externalIds.values())
    }))
    .sort((a, b) => {
      const removedDiff = Number(a.isRemoved) - Number(b.isRemoved);
      if (removedDiff !== 0) return removedDiff;
      const chapterDiff = b.chapterCount - a.chapterCount;
      if (chapterDiff !== 0) return chapterDiff;
      return a.sourceName.localeCompare(b.sourceName, 'pt-BR');
    });

  return res.json({
    mangaId,
    mangaTitle: manga.title,
    sources
  });
});

app.patch('/api/admin/mangas/:id/sources/:sourceId', requireAuth, (req, res) => {
  if (!isUserAdmin(req.user?.userId)) {
    return res.status(403).json({ error: 'Access denied. Administrators only.' });
  }

  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const sourceId = normalizeMangaSourceOverrideId(req.params.sourceId);
  if (!sourceId) {
    return res.status(400).json({ error: 'Invalid source ID.' });
  }

  const removed = req.body?.removed === true || req.body?.removed === 1 || req.body?.removed === '1';
  db.prepare(`
    INSERT INTO manga_source_overrides (manga_id, source_id, is_removed, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(manga_id, source_id) DO UPDATE SET
      is_removed = excluded.is_removed,
      updated_at = excluded.updated_at
  `).run(mangaId, sourceId, removed ? 1 : 0);

  // Refresh chapter payloads to apply source changes immediately.
  mangaChaptersResponseCache.clear();

  return res.json({
    mangaId,
    sourceId,
    isRemoved: removed
  });
});

  const computeDirectorySizeBytes = async (dirPath) => {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      let total = 0;
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          total += await computeDirectorySizeBytes(fullPath);
        } else if (entry.isFile()) {
          const stat = await fs.promises.stat(fullPath).catch(() => null);
          if (stat?.size) total += stat.size;
        }
      }
      return total;
    } catch {
      return 0;
    }
  };

app.get('/api/admin/mangas/:id/download', requireAuth, async (req, res) => {
  if (!isUserAdmin(req.user?.userId)) {
    return res.status(403).json({ error: 'Access denied. Administrators only.' });
  }

  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }

  const manga = db
    .prepare('SELECT id, title, publication_status, total_chapters FROM mangas WHERE id = ?')
    .get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const activeJob = serializeDownloadJob(mangaDownloadJobs.get(mangaId));

  const downloadRow = db
    .prepare(`
      SELECT
        manga_id,
        storage_key,
        file_format,
        status,
        chapters_count,
        pages_count,
        downloaded_at,
        updated_at,
        last_error
      FROM downloaded_mangas
      WHERE manga_id = ?
      LIMIT 1
    `)
    .get(mangaId);

  if (!downloadRow) {
    return res.json({
      mangaId,
      mangaTitle: manga.title,
      downloaded: false,
      activeJob
    });
  }

  const chapterStats = db
    .prepare(`
      SELECT COUNT(*) AS chapters_count, COALESCE(SUM(pages_count), 0) AS pages_count
      FROM downloaded_chapters
      WHERE manga_id = ?
    `)
    .get(mangaId);

  const mangaDir = resolveDownloadedMangaAbsoluteDir(downloadRow.storage_key);
  const bytesOnDisk = mangaDir && isPathInsideBase(DOWNLOAD_STORAGE_ROOT, mangaDir)
    ? await computeDirectorySizeBytes(mangaDir)
    : 0;

  return res.json({
    mangaId,
    mangaTitle: manga.title,
    downloaded: true,
    activeJob,
    download: {
      storageKey: downloadRow.storage_key,
      fileFormat: getDownloadedStorageFormat(mangaId),
      status: downloadRow.status,
      chaptersCount: Number(chapterStats?.chapters_count) || 0,
      pagesCount: Number(chapterStats?.pages_count) || 0,
      bytesOnDisk,
      downloadedAt: downloadRow.downloaded_at,
      updatedAt: downloadRow.updated_at,
      lastError: downloadRow.last_error || ''
    }
  });
});

app.delete('/api/admin/mangas/:id/download', requireAuth, async (req, res) => {
  if (!isUserAdmin(req.user?.userId)) {
    return res.status(403).json({ error: 'Access denied. Administrators only.' });
  }

  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const existingJob = mangaDownloadJobs.get(mangaId);
  if (existingJob && existingJob.status === 'running') {
    existingJob.cancelled = true;
    existingJob.status = 'cancelled';
    existingJob.finishedAt = new Date().toISOString();
  }
  mangaDownloadJobs.delete(mangaId);

  const downloadRow = db
    .prepare('SELECT storage_key FROM downloaded_mangas WHERE manga_id = ? LIMIT 1')
    .get(mangaId);

  db.transaction(() => {
    db.prepare('DELETE FROM downloaded_chapter_aliases WHERE manga_id = ?').run(mangaId);
    db.prepare('DELETE FROM downloaded_chapters WHERE manga_id = ?').run(mangaId);
    db.prepare('DELETE FROM downloaded_mangas WHERE manga_id = ?').run(mangaId);
  })();

  if (downloadRow?.storage_key) {
    const absoluteDir = resolveDownloadedMangaAbsoluteDir(downloadRow.storage_key);
    if (absoluteDir && isPathInsideBase(DOWNLOAD_STORAGE_ROOT, absoluteDir)) {
      await fs.promises.rm(absoluteDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  mangaChaptersResponseCache.clear();

  return res.json({
    mangaId,
    removed: true
  });
});

app.post('/api/admin/mangas/:id/download', requireAuth, async (req, res) => {
  if (!isUserAdmin(req.user?.userId)) {
    return res.status(403).json({ error: 'Access denied. Administrators only.' });
  }

  const mangaId = Number(req.params.id);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }

  const manga = db
    .prepare('SELECT id, title, publication_status FROM mangas WHERE id = ?')
    .get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const runningJob = mangaDownloadJobs.get(mangaId);
  if (runningJob && runningJob.status === 'running') {
    return res.status(202).json({
      mangaId,
      mangaTitle: manga.title,
      started: false,
      alreadyRunning: true,
      job: serializeDownloadJob(runningJob)
    });
  }

  const rawChapters = Array.isArray(req.body?.chapters) ? req.body.chapters : [];
  const maxChapters = Math.max(20, Number(process.env.ADMIN_MANGA_DOWNLOAD_MAX_CHAPTERS) || 1200);
  const parsedChapters = rawChapters
    .map((chapter, index) => {
      const chapterId = String(chapter?.id || '').trim();
      if (!chapterId || !decodeSuwayomiChapterId(chapterId)) return null;
      const chapterNumberRaw = Number(chapter?.chapterNumber);
      const chapterNumber = Number.isFinite(chapterNumberRaw) && chapterNumberRaw > 0
        ? chapterNumberRaw
        : (index + 1);
      const sourceLanguage = normalizeTesteSourceLanguage(chapter?.sourceLanguage || chapter?.language || '');
      const alternatives = Array.isArray(chapter?.alternativeIds)
        ? chapter.alternativeIds
          .map((item) => String(item || '').trim())
          .filter((item) => item && item !== chapterId && decodeSuwayomiChapterId(item))
        : [];
      return {
        chapterId,
        chapterNumber,
        chapterLabel: String(chapter?.number || '').trim(),
        sourceName: String(chapter?.sourceName || '').trim(),
        sourceLanguage,
        alternatives
      };
    })
    .filter(Boolean)
    .slice(0, maxChapters)
    .sort((a, b) => {
      const numDiff = a.chapterNumber - b.chapterNumber;
      if (numDiff !== 0) return numDiff;
      return a.chapterId.localeCompare(b.chapterId, 'pt-BR');
    });

  if (parsedChapters.length === 0) {
    return res.status(400).json({ error: 'No valid online chapters were provided for download.' });
  }

  const existingRows = db
    .prepare('SELECT chapter_id, chapter_number, source_language FROM downloaded_chapters WHERE manga_id = ?')
    .all(mangaId);
  const existingAliasRows = db
    .prepare('SELECT alias_chapter_id FROM downloaded_chapter_aliases WHERE manga_id = ?')
    .all(mangaId);

  const seenChapterIds = new Set([
    ...existingRows.map((r) => String(r.chapter_id || '').trim()),
    ...existingAliasRows.map((r) => String(r.alias_chapter_id || '').trim())
  ].filter(Boolean));
  const seenChapterNumberLangs = new Set(
    existingRows.map((r) => `${Number(r.chapter_number)}:${normalizeTesteSourceLanguage(r.source_language || '')}`)
  );

  let duplicateChaptersSkipped = 0;
  const chaptersToDownload = parsedChapters.filter((chapter) => {
    const chapterIds = [chapter.chapterId, ...chapter.alternatives];
    const numLangKey = `${Number(chapter.chapterNumber)}:${normalizeTesteSourceLanguage(chapter.sourceLanguage || '')}`;
    if (chapterIds.some((id) => seenChapterIds.has(id)) || seenChapterNumberLangs.has(numLangKey)) {
      duplicateChaptersSkipped += 1;
      chapterIds.forEach((id) => seenChapterIds.add(id));
      seenChapterNumberLangs.add(numLangKey);
      return false;
    }
    chapterIds.forEach((id) => seenChapterIds.add(id));
    seenChapterNumberLangs.add(numLangKey);
    return true;
  });

  if (chaptersToDownload.length === 0) {
    const stats = db
      .prepare('SELECT COUNT(*) AS chapters_count, COALESCE(SUM(pages_count), 0) AS pages_count FROM downloaded_chapters WHERE manga_id = ?')
      .get(mangaId);
    return res.json({
      mangaId,
      mangaTitle: manga.title,
      downloaded: true,
      message: 'All chapters are already downloaded.',
      localCache: {
        chaptersDownloaded: 0,
        totalChaptersStored: Number(stats?.chapters_count) || 0,
        pagesDownloaded: 0,
        totalPagesStored: Number(stats?.pages_count) || 0,
        newChapters: 0,
        duplicateChaptersSkipped,
        duplicatePagesSkipped: 0,
        bytesStored: 0,
        format: getDownloadedStorageFormat(mangaId)
      }
    });
  }

  const targetFormat = DOWNLOAD_USE_AVIF ? 'avif' : (DOWNLOAD_USE_WEBP ? 'webp' : 'original');
  const job = {
    mangaId,
    status: 'running',
    cancelled: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    totalChapters: chaptersToDownload.length,
    processedChapters: 0,
    chaptersDownloaded: 0,
    pagesDownloaded: 0,
    duplicateChaptersSkipped,
    duplicatePagesSkipped: 0,
    webpPages: 0,
    webpFallbackPages: 0,
    webpFallbackReason: '',
    originalBytes: 0,
    storedBytes: 0,
    format: targetFormat,
    currentChapter: '',
    failedChapters: [],
    error: ''
  };
  mangaDownloadJobs.set(mangaId, job);

  const fetchImageBufferWithRetry = async (sourceUrl, maxAttempts = 2) => {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 45_000);
      try {
        const response = await fetch(sourceUrl, {
          signal: controller.signal,
          headers: {
            'User-Agent': 'Quadroz/1.0',
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
          }
        });
        clearTimeout(timeout);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentType = String(response.headers.get('content-type') || '').trim();
        if (!contentType.startsWith('image/')) throw new Error('Not an image');
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length === 0) throw new Error('Empty body');
        return { buffer, contentType };
      } catch (err) {
        clearTimeout(timeout);
        lastError = err;
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
        }
      }
    }
    throw lastError || new Error('Failed to fetch image.');
  };

  const persistSingleChapter = (storageKey, chapter, pageFiles) => {
    db.transaction(() => {
      db.prepare(`
        INSERT OR IGNORE INTO downloaded_chapters (
          manga_id, chapter_id, chapter_number, chapter_label,
          source_name, source_language, pages_count,
          relative_dir, page_files_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(
        mangaId,
        chapter.chapterId,
        chapter.chapterNumber,
        chapter.chapterLabel,
        chapter.sourceName,
        chapter.sourceLanguage,
        pageFiles.length,
        chapter.relativeDir,
        JSON.stringify(pageFiles)
      );

      const insertAlias = db.prepare(`
        INSERT OR IGNORE INTO downloaded_chapter_aliases (
          manga_id, chapter_id, alias_chapter_id, created_at
        )
        VALUES (?, ?, ?, datetime('now'))
      `);
      (chapter.alternatives || []).forEach((altId) => {
        insertAlias.run(mangaId, chapter.chapterId, altId);
      });

      const totals = db
        .prepare('SELECT COUNT(*) AS chapters_count, COALESCE(SUM(pages_count), 0) AS pages_count FROM downloaded_chapters WHERE manga_id = ?')
        .get(mangaId);

      db.prepare(`
        INSERT INTO downloaded_mangas (
          manga_id, storage_key, file_format, status,
          chapters_count, pages_count, downloaded_at, updated_at, last_error
        )
        VALUES (?, ?, ?, 'ready', ?, ?, datetime('now'), datetime('now'), '')
        ON CONFLICT(manga_id) DO UPDATE SET
          file_format = excluded.file_format,
          status = 'ready',
          chapters_count = excluded.chapters_count,
          pages_count = excluded.pages_count,
          updated_at = datetime('now'),
          last_error = ''
      `).run(
        mangaId,
        storageKey,
        getDownloadedStorageFormat(mangaId),
        Number(totals?.chapters_count) || 0,
        Number(totals?.pages_count) || 0
      );
    })();
  };

  const runDownloadJob = async () => {
    try {
      await ensureDownloadStorageRoot();
      const storageKey = resolveDownloadedStorageKey(mangaId);
      const finalDir = resolveDownloadedMangaAbsoluteDir(storageKey);
      const sharedPagesDir = path.resolve(finalDir, '_pages');
      if (!isPathInsideBase(DOWNLOAD_STORAGE_ROOT, finalDir) || !isPathInsideBase(finalDir, sharedPagesDir)) {
        throw new Error('Invalid download storage directory.');
      }
      await fs.promises.mkdir(sharedPagesDir, { recursive: true });

      const PAGE_CONCURRENCY = 4;

      for (const chapter of chaptersToDownload) {
        if (job.cancelled) break;

        job.currentChapter = chapter.chapterLabel || String(chapter.chapterNumber);
        const chapterId = chapter.chapterId;
        const chapterNumberSafe = Number(chapter.chapterNumber).toFixed(2).replace(/\.00$/, '');
        const chapterFolderName = toSafeFileToken(`${chapterNumberSafe}-${chapterId}`, 'chapter');

        const dbAlts = getCachedAlternativeChapterIds(mangaId, chapter.chapterNumber, chapterId, chapter.sourceLanguage);
        const candidateChapterIds = Array.from(new Set([chapterId, ...chapter.alternatives, ...dbAlts].filter(Boolean)));

        let chapterSuccess = false;
        let lastChapterError = null;

        for (const candidateChapterId of candidateChapterIds) {
          if (job.cancelled) break;
          try {
            const payload = await fetchSuwayomiChapterPagesPayload(candidateChapterId);
            if (!payload || !Array.isArray(payload.pages) || payload.pages.length === 0) {
              throw new Error('No pages found.');
            }

            const pageFiles = new Array(payload.pages.length);
            const queue = payload.pages.map((page, i) => ({ page, i }));
            let chapOrigBytes = 0;
            let chapStoredBytes = 0;
            let chapDupPages = 0;
            let chapCompressedPages = 0;
            let chapFallbackPages = 0;
            let chapFallbackReason = '';

            const workers = Array.from({ length: PAGE_CONCURRENCY }, async () => {
              while (queue.length > 0 && !job.cancelled) {
                const item = queue.shift();
                if (!item) break;
                const { page, i } = item;
                const pageIndex = i + 1;
                const sourceUrl = normalizeSuwayomiImageUrl(page?.url || '');
                if (!sourceUrl) throw new Error(`Invalid image URL for page ${pageIndex}.`);

                const { buffer, contentType } = await fetchImageBufferWithRetry(sourceUrl, 2);
                chapOrigBytes += buffer.length;

                const extension = resolveImageExtension(contentType);
                const compressed = await compressImageBuffer(buffer, extension, {
                  format: targetFormat,
                  maxWidth: DOWNLOAD_MAX_WIDTH,
                  quality: DOWNLOAD_WEBP_QUALITY,
                  avifQuality: DOWNLOAD_AVIF_QUALITY,
                  effort: 6,
                  keepIfLarger: true
                });

                const outputBuffer = compressed.buffer;
                const outputExtension = compressed.extension;
                if (compressed.compressed || outputExtension === 'webp' || outputExtension === 'avif') {
                  chapCompressedPages += 1;
                } else {
                  chapFallbackPages += 1;
                  if (compressed.reason && !chapFallbackReason) {
                    chapFallbackReason = compressed.reason;
                  }
                }

                const contentHash = crypto.createHash('sha256').update(outputBuffer).digest('hex');
                const sharedFileName = `sha256-${contentHash}.${outputExtension}`;
                const sharedPath = path.resolve(sharedPagesDir, sharedFileName);
                if (!isPathInsideBase(sharedPagesDir, sharedPath)) {
                  throw new Error('Shared page file path is invalid.');
                }

                try {
                  await fs.promises.writeFile(sharedPath, outputBuffer, { flag: 'wx' });
                  chapStoredBytes += outputBuffer.length;
                } catch (writeErr) {
                  if (writeErr.code !== 'EEXIST') throw writeErr;
                  chapDupPages += 1;
                }

                pageFiles[i] = sharedFileName;
              }
            });

            await Promise.all(workers);
            if (job.cancelled) break;

            const actualFiles = pageFiles.filter(Boolean);
            if (actualFiles.length === 0) {
              throw new Error('No pages saved.');
            }

            const chapterToPersist = {
              ...chapter,
              chapterId: candidateChapterId,
              alternatives: Array.from(new Set(candidateChapterIds.filter((id) => id !== candidateChapterId))),
              relativeDir: chapterFolderName
            };

            persistSingleChapter(storageKey, chapterToPersist, actualFiles);

            job.chaptersDownloaded += 1;
            job.pagesDownloaded += actualFiles.length;
            job.originalBytes += chapOrigBytes;
            job.storedBytes += chapStoredBytes;
            job.duplicatePagesSkipped += chapDupPages;
            job.webpPages += chapCompressedPages;
            job.webpFallbackPages += chapFallbackPages;
            if (chapFallbackReason && !job.webpFallbackReason) {
              job.webpFallbackReason = chapFallbackReason;
            }
            chapterSuccess = true;
            break;
          } catch (err) {
            lastChapterError = err;
          }
        }

        if (!chapterSuccess && !job.cancelled) {
          job.failedChapters.push({
            chapterId,
            chapterNumber: chapter.chapterNumber,
            reason: lastChapterError?.message || 'Download failed across all sources.'
          });
        }
        job.processedChapters += 1;
      }

      if (!job.cancelled) {
        job.format = getDownloadedStorageFormat(mangaId);
        job.status = job.chaptersDownloaded > 0 ? 'completed' : 'failed';
        if (job.chaptersDownloaded === 0) {
          job.error = 'Failed to download any new chapters.';
        }
        job.finishedAt = new Date().toISOString();
        mangaChaptersResponseCache.clear();
      }
    } catch (error) {
      job.status = 'failed';
      job.error = error?.message || 'Unexpected download error.';
      job.finishedAt = new Date().toISOString();
    }
  };

  setImmediate(() => {
    runDownloadJob().catch((err) => {
      job.status = 'failed';
      job.error = err?.message || 'Unexpected download failure.';
      job.finishedAt = new Date().toISOString();
    });
  });

  return res.status(202).json({
    mangaId,
    mangaTitle: manga.title,
    started: true,
    job: serializeDownloadJob(job)
  });
});

app.get('/api/local-page', attachOptionalUser, async (req, res) => {
  const mangaId = Number(req.query.mangaId);
  const chapterId = String(req.query.chapterId || '').trim();
  const page = Number(req.query.page);
  if (!Number.isInteger(mangaId) || mangaId < 1) {
    return res.status(400).json({ error: 'Invalid mangaId.' });
  }
  if (!chapterId) {
    return res.status(400).json({ error: 'Invalid chapterId.' });
  }
  if (!Number.isInteger(page) || page < 1) {
    return res.status(400).json({ error: 'Invalid page index.' });
  }

  const chapterRow = resolveDownloadedChapterRow(chapterId);
  if (!chapterRow || Number(chapterRow.manga_id) !== mangaId) {
    return res.status(404).json({ error: 'Cached chapter not found.' });
  }

  const pageFiles = resolveDownloadedChapterFiles(chapterRow);
  const fileName = pageFiles[page - 1];
  if (!fileName) {
    return res.status(404).json({ error: 'Cached page not found.' });
  }

  const mangaDir = resolveDownloadedMangaAbsoluteDir(chapterRow.storage_key);
  if (!mangaDir || !isPathInsideBase(DOWNLOAD_STORAGE_ROOT, mangaDir)) {
    return res.status(404).json({ error: 'Cached page directory is unavailable.' });
  }
  const chapterDir = path.resolve(mangaDir, String(chapterRow.relative_dir || ''));
  if (!isPathInsideBase(mangaDir, chapterDir)) {
    return res.status(404).json({ error: 'Cached page directory is invalid.' });
  }
  const filePath = resolveDownloadedPagePath(mangaDir, chapterDir, fileName);
  if (!filePath) {
    return res.status(403).json({ error: 'Invalid cached page path.' });
  }
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Cached page file not found.' });
  }

  const isContentAddressed = /^sha256-[a-f0-9]{64}\.[a-z0-9]+$/i.test(fileName);
  const etag = isContentAddressed ? `"${fileName}"` : '';
  if (etag && req.headers['if-none-match'] === etag) {
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    return res.status(304).end();
  }

  const extension = path.extname(filePath).replace('.', '').toLowerCase();
  const contentType = contentTypeByExtension[extension] || 'application/octet-stream';
  res.setHeader('Content-Type', contentType);
  if (etag) res.setHeader('ETag', etag);
  res.setHeader(
    'Cache-Control',
    isContentAddressed
      ? 'public, max-age=604800, immutable'
      : 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800'
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(filePath);
});

const liveFailoverDiscoveryInFlight = new Map();
const liveFailoverDiscoveryCooldown = new Map();
const LIVE_FAILOVER_DISCOVERY_COOLDOWN_MS = 2 * 60_000;

const discoverLiveFallbackChapters = async ({
  mangaId,
  chapterNumber,
  preferredLang = '',
  excludeChapterIds = [],
  failedExternalIds = []
}) => {
  const idNum = Number(mangaId);
  const chapNum = Number(chapterNumber);
  if (!Number.isInteger(idNum) || idNum < 1 || !Number.isFinite(chapNum) || chapNum <= 0) {
    return [];
  }

  const manga = db.prepare('SELECT id, title, description, author, cover_url, source_lang, total_chapters FROM mangas WHERE id = ? LIMIT 1').get(idNum);
  if (!manga || !String(manga.title || '').trim()) {
    return [];
  }

  const targetLang = normalizeTesteSourceLanguage(preferredLang || manga.source_lang || 'pt-br') || 'pt-br';
  const discoveryKey = `${idNum}:${targetLang}`;

  const existingInFlight = liveFailoverDiscoveryInFlight.get(discoveryKey);
  if (existingInFlight) {
    await existingInFlight.catch(() => {});
    return getCachedAlternativeChapterIds(idNum, chapNum, '', targetLang)
      .filter((id) => !excludeChapterIds.includes(id));
  }

  const lastChecked = liveFailoverDiscoveryCooldown.get(discoveryKey) || 0;
  if (Date.now() - lastChecked < LIVE_FAILOVER_DISCOVERY_COOLDOWN_MS) {
    return getCachedAlternativeChapterIds(idNum, chapNum, '', targetLang)
      .filter((id) => !excludeChapterIds.includes(id));
  }

  const runDiscovery = (async () => {
    liveFailoverDiscoveryCooldown.set(discoveryKey, Date.now());
    const minMatchScore = Math.max(40, Math.min(95, Number(process.env.SOURCE_MATCH_THRESHOLD) || 70));
    const removedSourceIds = getRemovedMangaSources(idNum);
    const blockedSourceUrls = getBlockedSourceUrlSet();

    const knownSourceIds = new Set();
    try {
      db.prepare('SELECT source_id, external_id FROM manga_source_cache WHERE manga_id = ?').all(idNum).forEach((row) => {
        if (row?.source_id && failedExternalIds.includes(String(row.external_id || '').trim())) {
          knownSourceIds.add(String(row.source_id).trim());
        }
      });
      db.prepare("SELECT REPLACE(source_url, 'suwayomi://source/', '') AS source_id, external_id FROM manga_origins WHERE manga_id = ? AND source_url LIKE 'suwayomi://source/%'").all(idNum).forEach((row) => {
        if (row?.source_id && failedExternalIds.includes(String(row.external_id || '').trim())) {
          knownSourceIds.add(String(row.source_id).trim());
        }
      });
    } catch {}

    const healthMap = new Map();
    try {
      db.prepare('SELECT source_url, status, failure_count FROM source_health').all().forEach((row) => {
        healthMap.set(String(row.source_url || '').trim(), {
          status: String(row.status || 'unknown'),
          failureCount: Number(row.failure_count) || 0
        });
      });
    } catch {}

    const enabledSources = db.prepare('SELECT source_id, source_name, lang FROM enabled_sources WHERE is_active = 1').all()
      .map((row) => ({
        sourceId: String(row.source_id || '').trim(),
        sourceName: String(row.source_name || '').trim(),
        lang: normalizeTesteSourceLanguage(row.lang || '')
      }))
      .filter((src) => {
        if (!src.sourceId) return false;
        if (knownSourceIds.has(src.sourceId)) return false;
        if (removedSourceIds.has(normalizeMangaSourceOverrideId(src.sourceId))) return false;
        if (blockedSourceUrls.has(`suwayomi://source/${src.sourceId}`)) return false;
        if (targetLang && src.lang && src.lang !== targetLang) return false;
        return true;
      });

    if (enabledSources.length === 0) return;

    const preferredSourceBoost = (name) => {
      const lower = String(name || '').toLowerCase();
      if (lower.includes('taiy')) return 3;
      if (lower.includes('mangadex')) return 3;
      if (lower.includes('hq now')) return 2;
      if (lower.includes('manga plus')) return 2;
      return 0;
    };

    enabledSources.sort((a, b) => {
      const hA = healthMap.get(`suwayomi://source/${a.sourceId}`);
      const hB = healthMap.get(`suwayomi://source/${b.sourceId}`);
      const upDiff = Number((hB?.status === 'up')) - Number((hA?.status === 'up'));
      if (upDiff !== 0) return upDiff;
      const failDiff = (hA?.failureCount || 0) - (hB?.failureCount || 0);
      if (failDiff !== 0) return failDiff;
      const boostDiff = preferredSourceBoost(b.sourceName) - preferredSourceBoost(a.sourceName);
      if (boostDiff !== 0) return boostDiff;
      return a.sourceName.localeCompare(b.sourceName, 'pt-BR');
    });

    const allAliases = Array.from(new Set([
      ...(typeof getMangaAliases === 'function' ? getMangaAliases(idNum) : []),
      ...(typeof extractAlternativeTitlesFromDescription === 'function'
        ? extractAlternativeTitlesFromDescription(manga.description || '')
        : [])
    ].filter(Boolean)));

    const mangaGenres = db.prepare(`
      SELECT c.name FROM categories c
      INNER JOIN manga_categories mc ON mc.category_id = c.id
      WHERE mc.manga_id = ?
    `).all(idNum).map((r) => String(r.name || '').trim()).filter(Boolean);

    const matchedCandidates = [];
    const seenExtIds = new Set(failedExternalIds.map((x) => String(x || '').trim()));
    const searchTerm = String(manga.title || '').trim();
    const concurrency = 4;
    let cursor = 0;

    const normalizedMainTitle = normalizeMangaTitleKey(searchTerm);
    const normalizedAliasSet = new Set(
      allAliases.map((alias) => normalizeMangaTitleKey(String(alias?.alias || alias || ''))).filter(Boolean)
    );
    const computeTitleSimilarity = (a, b) => {
      if (!a || !b) return 0;
      if (a === b) return 1;
      const m = a.length;
      const n = b.length;
      const prev = Array.from({ length: n + 1 }, (_v, idx) => idx);
      const curr = new Array(n + 1).fill(0);
      for (let i = 1; i <= m; i += 1) {
        curr[0] = i;
        for (let j = 1; j <= n; j += 1) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1;
          curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        }
        for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
      }
      return Math.max(0, 1 - prev[n] / Math.max(m, n));
    };

    const runSearchWorker = async () => {
      while (cursor < enabledSources.length) {
        const idx = cursor;
        cursor += 1;
        const src = enabledSources[idx];
        try {
          const payload = await fetchSuwayomiJson(`/source/${encodeURIComponent(src.sourceId)}/search`, {
            searchTerm,
            pageNum: 1
          }, {
            ttlMs: 120_000,
            timeoutMs: 6_000
          });
          const list = Array.isArray(payload?.mangaList) ? payload.mangaList : [];
          for (const item of list.slice(0, 8)) {
            const extId = String(item?.id || '').trim();
            if (!extId || seenExtIds.has(extId)) continue;
            const candidateTitle = String(item?.title || '').trim();
            if (!candidateTitle) continue;
            const candKey = normalizeMangaTitleKey(candidateTitle);
            if (!candKey) continue;

            let bestSim = computeTitleSimilarity(normalizedMainTitle, candKey);
            if (normalizedAliasSet.has(candKey)) {
              bestSim = 1;
            } else if (bestSim < 0.88) {
              for (const aliasKey of normalizedAliasSet) {
                const sim = computeTitleSimilarity(aliasKey, candKey);
                if (sim > bestSim) bestSim = sim;
              }
            }
            if (bestSim < 0.88) continue;

            const baseScore = scoreSource(
              {
                title: searchTerm,
                author: String(manga.author || '').trim(),
                aliases: allAliases,
                genres: mangaGenres,
                totalChapters: Number(manga.total_chapters) || 0,
                sourceLang: targetLang,
                coverUrl: String(manga.cover_url || '').trim()
              },
              {
                title: candidateTitle,
                author: '',
                aliases: [],
                genres: [],
                totalChapters: 0,
                sourceLang: src.lang || targetLang,
                sourceName: src.sourceName,
                sourceId: src.sourceId,
                provider: 'suwayomi',
                coverUrl: ''
              },
              { candidateIsNsfw: hasNsfwKeyword(src.sourceName) }
            );
            if (baseScore < 0) continue;

            seenExtIds.add(extId);
            matchedCandidates.push({
              id: `sw:${src.sourceId}:${extId}`,
              externalId: extId,
              sourceId: src.sourceId,
              sourceName: src.sourceName,
              sourceLang: src.lang || targetLang,
              score: Math.round(bestSim * 100) + preferredSourceBoost(src.sourceName) * 5
            });
          }
        } catch {
          // Ignore individual source search errors during failover.
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, enabledSources.length) }, () => runSearchWorker()));
    if (matchedCandidates.length === 0) return;

    matchedCandidates.sort((a, b) => b.score - a.score);
    let persistedCount = 0;

    for (const comp of matchedCandidates.slice(0, 4)) {
      try {
        const payload = await fetchTesteJson(`/manga/${comp.externalId}/chapters`, { order: 'asc' }, {
          ttlMs: 90_000,
          timeoutMs: 8_000
        });
        const rawChapters = Array.isArray(payload?.chapters) ? payload.chapters : [];
        if (rawChapters.length === 0) continue;

        const normalizedChapters = rawChapters
          .map((chapter, index) => {
            const chapterRef = String(chapter?.chapter_id || chapter?.id || '').trim();
            if (!chapterRef) return null;
            const chapterNumberVal = normalizeChapterNumber(
              Number(chapter?.index),
              normalizeChapterNumber(Number(chapter?.chapter_index), index + 1)
            );
            const rawLabel = String(chapter?.index ?? '').trim();
            const chapterLabel = normalizeChapterNumber(rawLabel, 0) > 0 ? rawLabel : String(chapterNumberVal);
            const routeIndex = Number.isFinite(Number(chapter?.chapter_index)) ? Math.round(Number(chapter.chapter_index)) : null;
            const rawPages = Number(chapter?.pages);
            if (routeIndex !== null) {
              cacheSuwayomiChapterRef(comp.externalId, chapterRef, routeIndex, Number.isFinite(rawPages) ? rawPages : 0);
            }
            return {
              id: `sw:${comp.externalId}:${chapterRef}`,
              chapterRef,
              routeIndex,
              mangaExternalId: comp.externalId,
              sourceId: comp.id,
              sourceName: comp.sourceName,
              sourceLanguage: comp.sourceLang,
              number: chapterLabel,
              chapterNumber: chapterNumberVal,
              title: String(chapter?.name || '').trim(),
              pages: Number.isFinite(rawPages) && rawPages > 0 ? Math.round(rawPages) : 1,
              language: comp.sourceLang,
              publishedAt: Number(chapter?.date_upload) > 0 ? new Date(Number(chapter.date_upload)).toISOString() : null
            };
          })
          .filter(Boolean)
          .sort((a, b) => a.chapterNumber - b.chapterNumber);

        if (normalizedChapters.length === 0) continue;

        const srcUrl = `suwayomi://source/${comp.sourceId}`;
        upsertMangaOrigin(idNum, comp.sourceName, srcUrl, comp.externalId);
        upsertMangaSourceCacheEntry(idNum, {
          sourceKey: comp.id,
          provider: 'suwayomi',
          sourceId: comp.sourceId,
          sourceName: comp.sourceName,
          sourceUrl: srcUrl,
          externalId: comp.externalId,
          sourceLang: comp.sourceLang,
          chapterCount: normalizedChapters.length
        });
        upsertMangaChaptersCache(comp.id, comp.externalId, normalizedChapters);
        persistedCount += 1;

        const hasTargetChapter = normalizedChapters.some((ch) => Math.abs(Number(ch.chapterNumber) - chapNum) < 0.000001);
        if (hasTargetChapter) {
          break;
        }
      } catch {
        // Try next matched source.
      }
    }

    if (persistedCount > 0) {
      mangaChaptersResponseCache.clear();
    }
  })().finally(() => {
    liveFailoverDiscoveryInFlight.delete(discoveryKey);
  });

  liveFailoverDiscoveryInFlight.set(discoveryKey, runDiscovery);
  await runDiscovery.catch(() => {});

  return getCachedAlternativeChapterIds(idNum, chapNum, '', targetLang)
    .filter((id) => !excludeChapterIds.includes(id));
};

app.get('/api/chapters/:chapterId/pages', requireAuth, chapterPagesLimiter, async (req, res) => {
  const chapterId = String(req.params.chapterId || '').trim();
  const requestedOffset = Math.max(0, Number(req.query.offset) || 0);
  const requestedLimit = Number(req.query.limit);
  const minimalPayload = String(req.query.minimal || '').trim() === '1';
  const mangaIdHint = Number(req.query.mangaId);
  const chapterNumberHint = Number(req.query.chapterNumber);
  const langHint = String(req.query.lang || '').trim();
  if (!chapterId) {
    return res.status(400).json({ error: 'Invalid chapterId.' });
  }

  // Build ordered failover list: primary -> explicit alternatives -> DB-cached alternatives for same manga/chapterNumber
  const explicitAlternatives = String(req.query.alternatives || '')
    .split(',')
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  const dbAlternatives = (Number.isInteger(mangaIdHint) && mangaIdHint > 0 && Number.isFinite(chapterNumberHint) && chapterNumberHint > 0)
    ? getCachedAlternativeChapterIds(mangaIdHint, chapterNumberHint, chapterId, langHint)
    : [];
  const candidateIds = Array.from(new Set([chapterId, ...explicitAlternatives, ...dbAlternatives].filter(Boolean)));

  const failedChapterIds = [];
  const hasLimitParam = Number.isFinite(requestedLimit) && requestedLimit > 0;
  const requestedRouteIndex = Number(req.query.routeIndex);
  const primaryRouteIndex = Number.isInteger(requestedRouteIndex) && requestedRouteIndex >= 0
    ? requestedRouteIndex
    : null;
  let lastError = null;

  const tryServeCandidate = async (candidateId) => {
    // 1. Check local cache first for each candidate
    const localPayload = await resolveLocalChapterPayload(candidateId, {
      offset: requestedOffset,
      limit: requestedLimit,
      minimalPayload
    });
    if (localPayload) {
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.json({
        ...localPayload,
        chapterId,
        resolvedChapterId: candidateId,
        usedFallback: candidateId !== chapterId,
        failedChapterIds
      });
      return true;
    }

    // 2. Try Suwayomi source
    const suwayomiRef = decodeSuwayomiChapterId(candidateId);
    if (!suwayomiRef) {
      failedChapterIds.push(candidateId);
      return false;
    }

    try {
      const routeIndex = candidateId === chapterId ? primaryRouteIndex : null;
      const payload = await chapterPagesCache.wrap(
        `swpages:${suwayomiRef.mangaExternalId}:${suwayomiRef.chapterRef}:${routeIndex ?? '-'}`,
        () => fetchTesteJson(
          `/manga/${suwayomiRef.mangaExternalId}/chapter/${suwayomiRef.chapterRef}`,
          {
            routeIndex
          },
          {
            ttlMs: CHAPTER_PAGES_CACHE_TTL_MS
          }
        ),
        CHAPTER_PAGES_CACHE_TTL_MS
      );
      const rawPages = Array.isArray(payload?.pages) ? payload.pages : [];
      const totalPages = rawPages.length;
      if (totalPages === 0) {
        failedChapterIds.push(candidateId);
        lastError = new Error('Chapter pages not available.');
        return false;
      }

      const safeOffset = Math.max(0, Math.min(totalPages - 1, requestedOffset));
      const limit = hasLimitParam
        ? Math.max(1, Math.min(120, Math.round(requestedLimit)))
        : CHAPTER_PAGE_BATCH_SIZE;
      const offset = hasLimitParam ? safeOffset : 0;
      const end = Math.min(totalPages, offset + limit);

      const pages = rawPages.slice(offset, end).map((page, index) => {
        const sourceUrl = normalizeSuwayomiImageUrl(page?.url || '');
        const mapped = {
          index: offset + index + 1,
          url: sourceUrl ? signImageProxyPath('/api/suwayomi-image', sourceUrl) : ''
        };
        if (!minimalPayload) {
          mapped.fileName = `page-${mapped.index}`;
        }
        return mapped;
      });

      res.setHeader('Cache-Control', 'private, max-age=120');
      res.json({
        chapterId,
        resolvedChapterId: candidateId,
        usedFallback: candidateId !== chapterId,
        failedChapterIds,
        totalPages,
        offset,
        limit: end - offset,
        hasMore: end < totalPages,
        pages
      });
      return true;
    } catch (error) {
      failedChapterIds.push(candidateId);
      lastError = error;
      return false;
    }
  };

  for (const candidateId of candidateIds) {
    if (await tryServeCandidate(candidateId)) {
      return;
    }
  }

  // 3. Live failover: if all known sources failed, search other active enabled sources for this manga & chapter
  let resolvedMangaId = Number.isInteger(mangaIdHint) && mangaIdHint > 0 ? mangaIdHint : null;
  const failedExternalIds = candidateIds
    .map((id) => decodeSuwayomiChapterId(id)?.mangaExternalId)
    .filter(Boolean);

  if (!resolvedMangaId && failedExternalIds.length > 0) {
    try {
      const row = db.prepare('SELECT manga_id FROM manga_source_cache WHERE external_id = ? LIMIT 1').get(failedExternalIds[0])
        || db.prepare('SELECT manga_id FROM manga_origins WHERE external_id = ? LIMIT 1').get(failedExternalIds[0]);
      if (row?.manga_id) resolvedMangaId = Number(row.manga_id);
    } catch {}
  }

  if (resolvedMangaId && Number.isFinite(chapterNumberHint) && chapterNumberHint > 0) {
    const discoveredCandidates = await discoverLiveFallbackChapters({
      mangaId: resolvedMangaId,
      chapterNumber: chapterNumberHint,
      preferredLang: langHint,
      excludeChapterIds: candidateIds,
      failedExternalIds
    });

    for (const fallbackId of discoveredCandidates) {
      if (await tryServeCandidate(fallbackId)) {
        return;
      }
    }
  }

  if (lastError) {
    const statusCode = String(lastError.message || '').toLowerCase().includes('not available') ? 404 : 502;
    return res.status(statusCode).json({
      error: `Failed to load pages: ${lastError.message}`,
      failedChapterIds
    });
  }

  return res.status(404).json({
    error: 'Chapter pages are not available in local cache or Suwayomi sources.',
    failedChapterIds
  });
});

  const assertSafeExternalUrl = async (rawUrl) => {
    const normalized = normalizeExternalImageUrl(rawUrl);
    if (!normalized) {
      const err = new Error('Invalid external image URL.');
      err.statusCode = 400;
      throw err;
    }
    const parsed = new URL(normalized);
    if (isLocalOrPrivateHost(parsed.hostname)) {
      const err = new Error('Host blocked for security.');
      err.statusCode = 403;
      throw err;
    }
    const records = await dns.promises.lookup(parsed.hostname, { all: true }).catch(() => []);
    if (!records.length || records.some((rec) => isLocalOrPrivateHost(rec.address))) {
      const err = new Error('Host blocked for security.');
      err.statusCode = 403;
      throw err;
    }
    return normalized;
  };

  const serveOptimizedProxyImage = async (req, res, { imageUrl, timeoutMs, defaultCacheControl, cdnCacheControl, defaultMaxWidth, enforceExternalHostCheck = false }) => {
    const acceptsWebp = PROXY_WEBP_ENABLED && /\bimage\/webp\b/i.test(String(req.headers.accept || ''));
    const requestedWidthRaw = Number(req.query.w);
    const requestedWidth = Number.isInteger(requestedWidthRaw) && requestedWidthRaw >= 120 && requestedWidthRaw <= 2400
      ? requestedWidthRaw
      : 0;
    const effectiveMaxWidth = requestedWidth || defaultMaxWidth || PROXY_IMAGE_MAX_WIDTH;
    const cacheKey = `${imageUrl}|webp:${acceptsWebp ? 1 : 0}|w:${effectiveMaxWidth}`;

    const cached = getProxyCachedImage(cacheKey);
    if (cached) {
      if (cached.etag && req.headers['if-none-match'] === cached.etag) {
        res.setHeader('ETag', cached.etag);
        res.setHeader('Cache-Control', cached.cacheControl || defaultCacheControl);
        return res.status(304).end();
      }
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Content-Length', String(cached.buffer.length));
      res.setHeader('Cache-Control', cached.cacheControl || defaultCacheControl);
      if (cdnCacheControl) res.setHeader('CDN-Cache-Control', cdnCacheControl);
      res.setHeader('Vary', 'Accept, Accept-Encoding');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Image-Optimized', cached.optimized ? 'webp' : 'cache');
      if (cached.etag) res.setHeader('ETag', cached.etag);
      return res.send(cached.buffer);
    }

    const fetchAndOptimize = async () => {
      const forwardedAccept = String(req.headers.accept || '').trim();
      const acceptedFormats = forwardedAccept.includes('image/')
        ? forwardedAccept
        : 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        let currentUrl = imageUrl;
        for (let hop = 0; hop <= 3; hop += 1) {
          if (enforceExternalHostCheck) {
            currentUrl = await assertSafeExternalUrl(currentUrl);
          }
          response = await fetch(currentUrl, {
            signal: controller.signal,
            redirect: enforceExternalHostCheck ? 'manual' : 'follow',
            headers: {
              'User-Agent': 'Quadroz/1.0',
              Accept: acceptedFormats
            }
          });
          if (enforceExternalHostCheck && response.status >= 300 && response.status < 400) {
            const loc = response.headers.get('location');
            if (!loc || hop === 3) {
              const err = new Error('Too many or invalid redirects.');
              err.statusCode = 502;
              throw err;
            }
            currentUrl = new URL(loc, currentUrl).toString();
            continue;
          }
          break;
        }
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok || !response.body) {
        const err = new Error(`Upstream HTTP ${response.status}`);
        err.statusCode = 502;
        throw err;
      }

      const contentType = String(response.headers.get('content-type') || '').trim();
      if (!contentType.startsWith('image/')) {
        const err = new Error('Returned resource is not a valid image.');
        err.statusCode = 415;
        throw err;
      }

      const upstreamCache = String(response.headers.get('cache-control') || '').trim();
      const cacheControl =
        upstreamCache && !/private|no-store|max-age=0/i.test(upstreamCache)
          ? upstreamCache
          : defaultCacheControl;

      const buffer = Buffer.from(await response.arrayBuffer());
      const extension = resolveImageExtension(contentType);
      const shouldOptimize = acceptsWebp
        && extension !== 'gif'
        && extension !== 'avif'
        && (
          requestedWidth > 0
          || (extension !== 'webp' && buffer.length >= PROXY_WEBP_MIN_BYTES)
          || (extension === 'webp' && buffer.length >= PROXY_WEBP_MIN_BYTES * 3)
        );

      let finalBuffer = buffer;
      let finalContentType = contentType;
      let optimized = false;

      if (shouldOptimize) {
        const compressed = await compressImageBuffer(buffer, extension, {
          format: 'webp',
          maxWidth: effectiveMaxWidth,
          quality: PROXY_WEBP_QUALITY,
          effort: 4,
          keepIfLarger: true
        });
        if (compressed.compressed && compressed.buffer.length < buffer.length) {
          finalBuffer = compressed.buffer;
          finalContentType = compressed.contentType;
          optimized = true;
        }
      }

      const etag = `"${crypto.createHash('sha1').update(finalBuffer).digest('hex')}"`;
      const entry = {
        buffer: finalBuffer,
        contentType: finalContentType,
        cacheControl,
        etag,
        optimized
      };
      setProxyCachedImage(cacheKey, entry);
      return entry;
    };

    let inFlight = proxyImageInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = fetchAndOptimize().finally(() => {
        proxyImageInFlight.delete(cacheKey);
      });
      proxyImageInFlight.set(cacheKey, inFlight);
    }

    const result = await inFlight;
    if (result.etag && req.headers['if-none-match'] === result.etag) {
      res.setHeader('ETag', result.etag);
      res.setHeader('Cache-Control', result.cacheControl || defaultCacheControl);
      return res.status(304).end();
    }

    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.buffer.length));
    res.setHeader('Cache-Control', result.cacheControl || defaultCacheControl);
    if (cdnCacheControl) res.setHeader('CDN-Cache-Control', cdnCacheControl);
    res.setHeader('Vary', 'Accept, Accept-Encoding');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Image-Optimized', result.optimized ? 'webp' : 'origin');
    if (result.etag) res.setHeader('ETag', result.etag);
    return res.send(result.buffer);
  };

app.get('/api/image-proxy', imageProxyLimiter, async (req, res) => {
  try {
    const imageUrl = normalizeExternalImageUrl(req.query.url);
    if (!imageUrl) {
      return res.status(400).json({ error: 'Invalid url parameter.' });
    }

    if (!verifyImageProxySignature('/api/image-proxy', imageUrl, req.query.exp, req.query.sig)) {
      return res.status(403).json({ error: 'Assinatura de imagem inválida ou expirada.' });
    }

    const parsed = new URL(imageUrl);
    if (isLocalOrPrivateHost(parsed.hostname)) {
      return res.status(403).json({ error: 'Host blocked for security.' });
    }

    return await serveOptimizedProxyImage(req, res, {
      imageUrl,
      timeoutMs: 15_000,
      defaultCacheControl: 'private, max-age=1800',
      cdnCacheControl: '',
      defaultMaxWidth: PROXY_IMAGE_MAX_WIDTH,
      enforceExternalHostCheck: true
    });
  } catch (error) {
    if (String(req.query.fallback || '').trim().toLowerCase() === 'cover') {
      res.setHeader('Cache-Control', 'public, max-age=120');
      return res.redirect(302, '/placeholder-cover.svg');
    }
    const status = Number(error?.statusCode) || 502;
    return res.status(status).json({ error: `Falha no proxy de imagem: ${error.message}` });
  }
});

app.get('/api/suwayomi-image', imageProxyLimiter, async (req, res) => {
  try {
    const imageUrl = normalizeSuwayomiImageUrl(req.query.url);
    if (!imageUrl) {
      return res.status(400).json({ error: 'Invalid Suwayomi image URL.' });
    }

    if (!verifyImageProxySignature('/api/suwayomi-image', imageUrl, req.query.exp, req.query.sig)) {
      return res.status(403).json({ error: 'Assinatura de imagem inválida ou expirada.' });
    }

    return await serveOptimizedProxyImage(req, res, {
      imageUrl,
      timeoutMs: 12_000,
      defaultCacheControl: 'private, max-age=1800',
      cdnCacheControl: '',
      defaultMaxWidth: PROXY_IMAGE_MAX_WIDTH
    });
  } catch (error) {
    if (String(req.query.fallback || '').trim().toLowerCase() === 'cover') {
      res.setHeader('Cache-Control', 'public, max-age=120');
      return res.redirect(302, '/placeholder-cover.svg');
    }
    const status = Number(error?.statusCode) || 502;
    return res.status(status).json({ error: `Falha no proxy de imagem Suwayomi: ${error.message}` });
  }
});

app.get('/api/bookmarks/:mangaId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  const bookmark = db
    .prepare(`
      SELECT manga_id, chapter_id, chapter_number, page_index, updated_at
      FROM page_bookmarks
      WHERE user_id = ? AND manga_id = ?
    `)
    .get(req.user.userId, mangaId);

  return res.json({
    bookmark: bookmark
      ? {
          mangaId: bookmark.manga_id,
          chapterId: bookmark.chapter_id,
          chapterNumber: bookmark.chapter_number,
          pageIndex: bookmark.page_index,
          updatedAt: bookmark.updated_at
        }
      : null
  });
});

app.put('/api/bookmarks/:mangaId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  const chapterId = String(req.body?.chapterId || '').trim();
  const pageIndex = Number(req.body?.pageIndex);

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  if (!chapterId) {
    return res.status(400).json({ error: 'chapterId is required.' });
  }

  if (!Number.isInteger(pageIndex) || pageIndex < 1) {
    return res.status(400).json({ error: 'pageIndex deve ser inteiro >= 1.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const chapterNumber = Number(req.body?.chapterNumber) || 0;

  db.prepare(`
    INSERT INTO page_bookmarks (user_id, manga_id, chapter_id, chapter_number, page_index, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, manga_id) DO UPDATE SET
      chapter_id = excluded.chapter_id,
      chapter_number = excluded.chapter_number,
      page_index = excluded.page_index,
      updated_at = excluded.updated_at
  `).run(req.user.userId, mangaId, chapterId, chapterNumber, pageIndex);

  return res.json({
    bookmark: {
      mangaId,
      chapterId,
      chapterNumber,
      pageIndex
    }
  });
});

app.delete('/api/bookmarks/:mangaId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  const result = db
    .prepare('DELETE FROM page_bookmarks WHERE user_id = ? AND manga_id = ?')
    .run(req.user.userId, mangaId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'No bookmarked page for this manga.' });
  }

  return res.json({ message: 'Marcador removido.' });
});

app.get('/api/history', requireAuth, (req, res) => {
  const nsfwLevel = getUserNsfwProtection(req.user.userId);
  const blockedNsfw = nsfwLevel < 3 ? getNsfwBlockedGenres(nsfwLevel) : [];
  const nsfwClause = blockedNsfw.length > 0
    ? `AND NOT EXISTS (SELECT 1 FROM manga_categories mc_nsfw JOIN categories c_nsfw ON c_nsfw.id = mc_nsfw.category_id WHERE mc_nsfw.manga_id = m.id AND (${blockedNsfw.map(() => "(' ' || lower(c_nsfw.name) || ' ') LIKE ?").join(' OR ')}))`
    : '';
  const nsfwParams = blockedNsfw.flatMap((token) => [`% ${token} %`]);

  const history = db
    .prepare(`
      WITH ranked_history AS (
        SELECT
          rh.id,
          rh.manga_id,
          rh.chapter_id,
          rh.chapter_number,
          rh.page_index,
          rh.source_id,
          rh.source_name,
          rh.source_language,
          rh.updated_at,
          m.title,
          m.cover_url,
          m.author,
          m.publication_status,
          m.source_lang,
          m.is_nsfw,
          ROW_NUMBER() OVER (
            PARTITION BY rh.user_id, rh.manga_id
            ORDER BY rh.updated_at DESC, rh.id DESC
          ) AS row_rank
        FROM reading_history rh
        JOIN mangas m ON m.id = rh.manga_id
        WHERE rh.user_id = ?
          AND NOT EXISTS (SELECT 1 FROM banned_mangas bm WHERE bm.manga_id = m.id)
          ${nsfwClause}
      )
      SELECT
        id,
        manga_id,
        chapter_id,
        chapter_number,
        page_index,
        source_id,
        source_name,
        source_language,
        updated_at,
        title,
        cover_url,
        author,
        publication_status,
        source_lang
      FROM ranked_history
      WHERE row_rank = 1
      ORDER BY updated_at DESC, id DESC
      LIMIT 250
    `)
    .all(req.user.userId, ...nsfwParams)
    .map((row) => ({
      id: row.id,
      mangaId: row.manga_id,
      chapterId: row.chapter_id,
      chapterNumber: row.chapter_number,
      pageIndex: row.page_index,
      updatedAt: row.updated_at,
      sourceId: row.source_id || '',
      sourceName: row.source_name || '',
      sourceLanguage: row.source_language || row.source_lang || '',
      title: row.title,
      author: row.author,
      publicationStatus: row.publication_status || 'unknown',
      sourceLang: row.source_language || row.source_lang || '',
      coverUrl: buildImageProxyUrl(row.cover_url) || row.cover_url
    }));

  return res.json({ history });
});

app.put('/api/history', requireAuth, (req, res) => {
  const mangaId = Number(req.body?.mangaId);
  const chapterId = String(req.body?.chapterId || '').trim();
  const chapterNumber = Number(req.body?.chapterNumber);
  const pageIndex = Number(req.body?.pageIndex);
  const sourceMeta = normalizeSourceMetadata({
    sourceId: req.body?.sourceId,
    sourceName: req.body?.sourceName,
    sourceLanguage: req.body?.sourceLanguage || req.body?.sourceLang
  });

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid mangaId.' });
  }

  if (!chapterId) {
    return res.status(400).json({ error: 'chapterId is required.' });
  }

  if (!Number.isFinite(chapterNumber) || chapterNumber < 0) {
    return res.status(400).json({ error: 'Invalid chapterNumber.' });
  }

  if (!Number.isInteger(pageIndex) || pageIndex < 1) {
    return res.status(400).json({ error: 'pageIndex deve ser inteiro >= 1.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  saveReadingHistory(req.user.userId, mangaId, chapterId, chapterNumber, pageIndex, sourceMeta);

  return res.json({
    history: {
      mangaId,
      chapterId,
      chapterNumber,
      pageIndex,
      sourceId: sourceMeta.sourceId,
      sourceName: sourceMeta.sourceName,
      sourceLanguage: sourceMeta.sourceLanguage
    }
  });
});

app.delete('/api/history/:historyId', requireAuth, (req, res) => {
  const historyId = Number(req.params.historyId);
  if (!Number.isInteger(historyId)) {
    return res.status(400).json({ error: 'Invalid history ID.' });
  }

  const result = db
    .prepare('DELETE FROM reading_history WHERE id = ? AND user_id = ?')
    .run(historyId, req.user.userId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'History item not found.' });
  }

  return res.json({ message: 'Item removed from history.' });
});

app.delete('/api/history', requireAuth, (req, res) => {
  db.prepare('DELETE FROM reading_history WHERE user_id = ?').run(req.user.userId);
  return res.json({ message: 'History cleared successfully.' });
});

app.get('/api/notifications', requireAuth, (req, res) => {
  const userId = Number(req.user?.userId);
  syncUserChapterNotifications(userId);

  const rows = db
    .prepare(`
      SELECT
        un.id,
        un.manga_id,
        un.type,
        un.title,
        un.body,
        un.chapter_count,
        un.payload_json,
        un.read_at,
        un.created_at,
        m.title AS manga_title,
        m.cover_url
      FROM user_notifications un
      LEFT JOIN mangas m ON m.id = un.manga_id
      WHERE un.user_id = ?
      ORDER BY un.created_at DESC, un.id DESC
      LIMIT 180
    `)
    .all(userId);

  const unreadCountRow = db
    .prepare(`
      SELECT COUNT(*) AS unread_count
      FROM user_notifications
      WHERE user_id = ?
        AND read_at IS NULL
    `)
    .get(userId);

  const notifications = rows.map((row) => ({
    id: row.id,
    mangaId: row.manga_id || null,
    mangaTitle: row.manga_title || '',
    coverUrl: buildImageProxyUrl(row.cover_url) || row.cover_url || '',
    type: row.type || 'generic',
    title: row.title || '',
    body: row.body || '',
    chapterCount: Math.max(0, Number(row.chapter_count) || 0),
    payload: safeJsonParse(row.payload_json, {}),
    readAt: row.read_at || null,
    createdAt: row.created_at
  }));

  return res.json({
    notifications,
    unreadCount: Math.max(0, Number(unreadCountRow?.unread_count) || 0),
    syncedAt: new Date().toISOString()
  });
});

app.post('/api/notifications/read-all', requireAuth, (req, res) => {
  const userId = Number(req.user?.userId);
  const result = db
    .prepare(`
      UPDATE user_notifications
      SET read_at = datetime('now')
      WHERE user_id = ?
        AND read_at IS NULL
    `)
    .run(userId);

  return res.json({
    updated: result?.changes || 0
  });
});

app.patch('/api/notifications/:notificationId/read', requireAuth, (req, res) => {
  const userId = Number(req.user?.userId);
  const notificationId = Number(req.params.notificationId);
  if (!Number.isInteger(notificationId) || notificationId < 1) {
    return res.status(400).json({ error: 'Invalid notification ID.' });
  }

  const result = db
    .prepare(`
      UPDATE user_notifications
      SET read_at = COALESCE(read_at, datetime('now'))
      WHERE id = ?
        AND user_id = ?
    `)
    .run(notificationId, userId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Notification not found.' });
  }

  return res.json({
    id: notificationId,
    read: true
  });
});

app.delete('/api/notifications/:notificationId', requireAuth, (req, res) => {
  const userId = Number(req.user?.userId);
  const notificationId = Number(req.params.notificationId);
  if (!Number.isInteger(notificationId) || notificationId < 1) {
    return res.status(400).json({ error: 'Invalid notification ID.' });
  }

  const result = db
    .prepare('DELETE FROM user_notifications WHERE id = ? AND user_id = ?')
    .run(notificationId, userId);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Notification not found.' });
  }

  return res.json({
    id: notificationId,
    deleted: true
  });
});

app.delete('/api/notifications', requireAuth, (req, res) => {
  const userId = Number(req.user?.userId);
  const result = db
    .prepare('DELETE FROM user_notifications WHERE user_id = ?')
    .run(userId);
  return res.json({
    deleted: result?.changes || 0
  });
});

app.get('/api/chapters/:chapterId/comments', requireAuth, (req, res) => {
  const chapterId = String(req.params.chapterId || '').trim();
  const language = String(req.query.language || '').trim().toLowerCase();

  if (!chapterId) {
    return res.status(400).json({ error: 'Invalid chapterId.' });
  }

  const whereParts = ['cc.chapter_id = ?'];
  const params = [chapterId];
  const normalizedLanguage = normalizeLanguageCode(language, '');
  if (normalizedLanguage && normalizedLanguage !== 'all') {
    whereParts.push('cc.language = ?');
    params.push(normalizedLanguage);
  }

  const comments = db
    .prepare(`
      SELECT
        cc.id,
        cc.user_id,
        cc.manga_id,
        cc.chapter_id,
        cc.language,
        cc.body,
        cc.parent_comment_id,
        cc.created_at,
        cc.updated_at,
        u.username,
        u.avatar_file,
        pu.username AS reply_to_username
      FROM chapter_comments cc
      JOIN users u ON u.id = cc.user_id
      LEFT JOIN chapter_comments pc ON pc.id = cc.parent_comment_id
      LEFT JOIN users pu ON pu.id = pc.user_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY cc.created_at DESC
      LIMIT 150
    `)
    .all(...params)
    .map((row) => ({
      ...serializeChapterCommentRow(row),
      avatarUrl: typeof buildAvatarUrl === 'function' ? buildAvatarUrl(row.avatar_file) : '',
      parentCommentId: row.parent_comment_id ? Number(row.parent_comment_id) : null,
      replyToUsername: row.reply_to_username || ''
    }));

  return res.json({ comments });
});

app.post('/api/chapters/:chapterId/comments', requireAuth, (req, res) => {
  const chapterId = String(req.params.chapterId || '').trim();
  const mangaId = Number(req.body?.mangaId);
  const body = normalizeCommentBody(req.body?.body);
  const defaultLanguage = getUserPreferredLanguage(req.user.userId);
  const language = normalizeLanguageCode(req.body?.language, defaultLanguage);
  const rawParentId = Number(req.body?.parentCommentId);
  const parentCommentId = Number.isInteger(rawParentId) && rawParentId > 0 ? rawParentId : null;

  if (!chapterId) {
    return res.status(400).json({ error: 'Invalid chapterId.' });
  }

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid mangaId.' });
  }

  if (!body) {
    return res.status(400).json({ error: 'Empty comment.' });
  }

  const manga = db.prepare('SELECT id, title FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  let parentComment = null;
  if (parentCommentId) {
    parentComment = db
      .prepare('SELECT id, user_id, manga_id, chapter_id FROM chapter_comments WHERE id = ?')
      .get(parentCommentId);
  }

  const result = db
    .prepare(`
      INSERT INTO chapter_comments (user_id, manga_id, chapter_id, language, body, parent_comment_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `)
    .run(req.user.userId, mangaId, chapterId, language, body, parentComment ? parentComment.id : null);

  const newCommentId = Number(result.lastInsertRowid);

  const inserted = db
    .prepare(`
      SELECT
        cc.id,
        cc.user_id,
        cc.manga_id,
        cc.chapter_id,
        cc.language,
        cc.body,
        cc.parent_comment_id,
        cc.created_at,
        cc.updated_at,
        u.username,
        u.avatar_file,
        pu.username AS reply_to_username
      FROM chapter_comments cc
      JOIN users u ON u.id = cc.user_id
      LEFT JOIN chapter_comments pc ON pc.id = cc.parent_comment_id
      LEFT JOIN users pu ON pu.id = pc.user_id
      WHERE cc.id = ?
    `)
    .get(newCommentId);

  // Notify original comment author if someone else replied to their comment
  if (parentComment && Number(parentComment.user_id) !== Number(req.user.userId)) {
    const replierName = String(inserted?.username || 'Alguém').trim();
    const mangaTitle = String(manga.title || 'Mangá').trim();
    const preview = body.slice(0, 140);
    const notifPayload = JSON.stringify({
      mangaId,
      mangaTitle,
      chapterId,
      commentId: newCommentId,
      parentCommentId: parentComment.id,
      replierUserId: req.user.userId,
      replierUsername: replierName
    });
    db.prepare(`
      INSERT INTO user_notifications (
        user_id, manga_id, type, title, body, chapter_count, payload_json, created_at
      )
      VALUES (?, ?, 'comment_reply', ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, type, manga_id, chapter_count) DO NOTHING
    `).run(
      parentComment.user_id,
      mangaId,
      `${replierName} respondeu seu comentário`,
      `${mangaTitle}: "${preview}"`,
      newCommentId,
      notifPayload
    );
  }

  return res.status(201).json({
    comment: {
      ...serializeChapterCommentRow(inserted),
      avatarUrl: typeof buildAvatarUrl === 'function' ? buildAvatarUrl(inserted?.avatar_file) : '',
      parentCommentId: inserted?.parent_comment_id ? Number(inserted.parent_comment_id) : null,
      replyToUsername: inserted?.reply_to_username || ''
    }
  });
});

// Compatibilidade legada (comentários por página redirecionados para capítulo).
app.get('/api/chapters/:chapterId/pages/:page/comments', requireAuth, (req, res) => {
  const chapterId = String(req.params.chapterId || '').trim();
  const language = String(req.query.language || '').trim().toLowerCase();

  if (!chapterId) {
    return res.status(400).json({ error: 'Invalid chapterId.' });
  }

  const whereParts = ['cc.chapter_id = ?'];
  const params = [chapterId];
  const normalizedLanguage = normalizeLanguageCode(language, '');
  if (normalizedLanguage && normalizedLanguage !== 'all') {
    whereParts.push('cc.language = ?');
    params.push(normalizedLanguage);
  }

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
        u.username
      FROM chapter_comments cc
      JOIN users u ON u.id = cc.user_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY cc.created_at DESC
      LIMIT 150
    `)
    .all(...params)
    .map(serializeChapterCommentRow);

  return res.json({ comments });
});

app.post('/api/chapters/:chapterId/pages/:page/comments', requireAuth, (req, res) => {
  const chapterId = String(req.params.chapterId || '').trim();
  const mangaId = Number(req.body?.mangaId);
  const body = normalizeCommentBody(req.body?.body);
  const defaultLanguage = getUserPreferredLanguage(req.user.userId);
  const language = normalizeLanguageCode(req.body?.language, defaultLanguage);

  if (!chapterId) {
    return res.status(400).json({ error: 'Invalid chapterId.' });
  }

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid mangaId.' });
  }

  if (!body) {
    return res.status(400).json({ error: 'Empty comment.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const result = db
    .prepare(`
      INSERT INTO chapter_comments (user_id, manga_id, chapter_id, language, body, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `)
    .run(req.user.userId, mangaId, chapterId, language, body);

  const inserted = db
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
        u.username
      FROM chapter_comments cc
      JOIN users u ON u.id = cc.user_id
      WHERE cc.id = ?
    `)
    .get(Number(result.lastInsertRowid));

  return res.status(201).json({
    comment: serializeChapterCommentRow(inserted)
  });
});

app.get('/api/comments/history', requireAuth, (req, res) => {
  const comments = db
    .prepare(`
      SELECT
        cc.id,
        cc.manga_id,
        cc.chapter_id,
        cc.language,
        cc.body,
        cc.created_at,
        cc.updated_at,
        m.title AS manga_title
      FROM chapter_comments cc
      JOIN mangas m ON m.id = cc.manga_id
      WHERE cc.user_id = ?
      ORDER BY cc.created_at DESC
      LIMIT 300
    `)
    .all(req.user.userId)
    .map((row) => ({
      id: row.id,
      mangaId: row.manga_id,
      mangaTitle: row.manga_title,
      chapterId: row.chapter_id,
      language: row.language,
      body: row.body,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));

  return res.json({ comments });
});

app.delete('/api/comments/:id', requireAuth, (req, res) => {
  const commentId = Number(req.params.id);
  if (!Number.isInteger(commentId)) {
    return res.status(400).json({ error: 'Invalid comment ID.' });
  }

  const comment = db
    .prepare('SELECT id, user_id FROM chapter_comments WHERE id = ?')
    .get(commentId);
  if (!comment) {
    return res.status(404).json({ error: 'Comment not found.' });
  }

  const canDelete = comment.user_id === req.user.userId || isUserAdmin(req.user.userId);
  if (!canDelete) {
    return res.status(403).json({ error: 'You cannot remove this comment.' });
  }

  db.prepare('DELETE FROM chapter_comments WHERE id = ?').run(commentId);
  return res.json({ message: 'Comment removed successfully.' });
});

app.post('/api/comments/:id/report', requireAuth, (req, res) => {
  const commentId = Number(req.params.id);
  const reason = normalizeReportReason(req.body?.reason);
  const details = normalizeLongText(req.body?.details, 2000);

  if (!Number.isInteger(commentId)) {
    return res.status(400).json({ error: 'Invalid comment ID.' });
  }

  if (!reason) {
    return res.status(400).json({ error: 'Invalid report reason.' });
  }

  const comment = db.prepare('SELECT id FROM chapter_comments WHERE id = ?').get(commentId);
  if (!comment) {
    return res.status(404).json({ error: 'Comment not found.' });
  }

  const result = db
    .prepare(`
      INSERT INTO content_reports (
        reporter_user_id,
        target_type,
        target_id,
        reason,
        details,
        status,
        admin_notes,
        created_at,
        updated_at
      )
      VALUES (?, 'comment', ?, ?, ?, 'open', '', datetime('now'), datetime('now'))
    `)
    .run(req.user.userId, String(commentId), reason, details);

  return res.status(201).json({
    report: {
      id: Number(result.lastInsertRowid),
      targetType: 'comment',
      targetId: String(commentId),
      reason
    }
  });
});

const normalizeMangaReportContext = (rawPayload, targetType, reason) => {
  if (targetType !== 'manga') return null;
  const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const sourcePayload = payload.source && typeof payload.source === 'object' ? payload.source : payload;

  const sourceId = String(
    sourcePayload?.sourceId
    || sourcePayload?.source_id
    || payload?.sourceId
    || payload?.source_id
    || ''
  ).trim().slice(0, 220);
  const sourceName = String(
    sourcePayload?.sourceName
    || sourcePayload?.source_name
    || payload?.sourceName
    || payload?.source_name
    || ''
  ).replace(/\s+/g, ' ').trim().slice(0, 180);
  const sourceLanguage = normalizeTesteSourceLanguage(
    sourcePayload?.sourceLanguage
    || sourcePayload?.source_language
    || sourcePayload?.sourceLang
    || payload?.sourceLanguage
    || payload?.source_language
    || payload?.sourceLang
    || ''
  );
  const chapterId = String(
    sourcePayload?.chapterId
    || sourcePayload?.chapter_id
    || payload?.chapterId
    || payload?.chapter_id
    || ''
  ).trim().slice(0, 220);

  if (!sourceId && !sourceName && !sourceLanguage && !chapterId) return null;

  return {
    source: {
      sourceId,
      sourceName,
      sourceLanguage,
      chapterId
    }
  };
};

app.post('/api/reports', requireAuth, (req, res) => {
  const targetType = normalizeReportTargetType(req.body?.targetType);
  const targetId = String(req.body?.targetId || '').trim();
  const reason = normalizeReportReason(req.body?.reason);
  const details = normalizeLongText(req.body?.details, 2000);
  const contextPayload = normalizeMangaReportContext(req.body, targetType, reason);
  const context = contextPayload ? JSON.stringify(contextPayload) : null;

  if (!targetType) {
    return res.status(400).json({ error: 'Invalid targetType.' });
  }

  if (!reason) {
    return res.status(400).json({ error: 'Invalid report reason.' });
  }

  if (targetType === 'manga') {
    const mangaId = Number(targetId);
    if (!Number.isInteger(mangaId) || !db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId)) {
      return res.status(404).json({ error: 'Manga/HQ not found for report.' });
    }
  }

  if (targetType === 'comment') {
    const commentId = Number(targetId);
    if (!Number.isInteger(commentId) || !db.prepare('SELECT id FROM chapter_comments WHERE id = ?').get(commentId)) {
      return res.status(404).json({ error: 'Comment not found for report.' });
    }
  }

  const result = db
    .prepare(`
      INSERT INTO content_reports (
        reporter_user_id,
        target_type,
        target_id,
        reason,
        details,
        context,
        status,
        admin_notes,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 'open', '', datetime('now'), datetime('now'))
    `)
    .run(req.user.userId, targetType, targetId || null, reason, details, context);

  return res.status(201).json({
    report: {
      id: Number(result.lastInsertRowid),
      targetType,
      targetId: targetId || null,
      reason
    }
  });
});

app.post('/api/feedback', requireAuth, (req, res) => {
  const category = normalizeFeedbackCategory(req.body?.category);
  const message = normalizeLongText(req.body?.message, 2400);

  if (!message) {
    return res.status(400).json({ error: 'Escreva uma mensagem de feedback.' });
  }

  const result = db
    .prepare(`
      INSERT INTO feedback_messages (
        user_id,
        category,
        message,
        status,
        admin_notes,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, 'new', '', datetime('now'), datetime('now'))
    `)
    .run(req.user.userId, category, message);

  return res.status(201).json({
    feedback: {
      id: Number(result.lastInsertRowid),
      category,
      message
    }
  });
});

app.get('/api/feedback/my', requireAuth, (req, res) => {
  const feedback = db
    .prepare(`
      SELECT
        id,
        user_id,
        category,
        message,
        status,
        admin_notes,
        created_at,
        updated_at
      FROM feedback_messages
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 200
    `)
    .all(req.user.userId)
    .map((row) => ({
      id: row.id,
      userId: row.user_id,
      category: row.category,
      message: row.message,
      status: row.status,
      adminNotes: row.admin_notes,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));

  return res.json({ feedback });
});

app.post('/api/comments/translate', requireAuth, async (req, res) => {
  const text = normalizeCommentBody(req.body?.text);
  // Determinar idioma alvo: explícito no body > idioma preferido do usuário > 'pt'
  const userPreferredLang = getUserPreferredLanguage(req.user.userId); // ex: 'pt-br', 'en', 'es'
  const userLangForTranslation = normalizeLanguageForTranslation(userPreferredLang, 'pt'); // ex: 'pt', 'en', 'es'
  const targetLanguage = normalizeLanguageForTranslation(req.body?.targetLanguage, userLangForTranslation);
  const sourceLanguage = normalizeLanguageForTranslation(req.body?.sourceLanguage, 'auto');

  if (!text) {
    return res.status(400).json({ error: 'Text is required.' });
  }

  if (!targetLanguage) {
    return res.status(400).json({ error: 'Invalid target language.' });
  }

  if (sourceLanguage !== 'auto' && sourceLanguage === targetLanguage) {
    return res.json({
      translatedText: text,
      sourceLanguage,
      targetLanguage,
      provider: 'identity'
    });
  }

  const translateWithMyMemory = async () => {
    const params = new URLSearchParams();
    params.set('q', text);
    params.set('langpair', `${sourceLanguage}|${targetLanguage}`);

    const response = await fetch(`https://api.mymemory.translated.net/get?${params.toString()}`, {
      headers: {
        'User-Agent': 'Quadroz/1.0'
      }
    });

    if (!response.ok) {
      throw new Error(`service unavailable (${response.status})`);
    }

    const payload = await response.json();
    // MyMemory retorna HTTP 200 para erros, verificar responseStatus
    const responseStatus = Number(payload?.responseStatus || 0);
    if (responseStatus && responseStatus !== 200) {
      throw new Error(`MyMemory error (status ${responseStatus})`);
    }

    const translatedText = String(payload?.responseData?.translatedText || '').trim();

    if (!translatedText) {
      throw new Error('resposta vazia do tradutor');
    }

    // Detectar mensagens de erro da MyMemory disfarçadas de tradução
    const MYMEMORY_ERROR_PATTERNS = [
      'QUERY LENGTH LIMIT',
      'INVALID LANGPAIR',
      'PLEASE SELECT TWO DISTINCT',
      'NO QUERY SPECIFIED',
      'MYMEMORY WARNING',
      'YOU USED ALL AVAILABLE'
    ];

    if (MYMEMORY_ERROR_PATTERNS.some((pattern) => translatedText.toUpperCase().includes(pattern))) {
      throw new Error(`MyMemory returned error: ${translatedText.slice(0, 100)}`);
    }

    return translatedText;
  };

  const translateWithGoogleFallback = async () => {
    const params = new URLSearchParams();
    params.set('client', 'gtx');
    params.set('sl', sourceLanguage || 'auto');
    params.set('tl', targetLanguage);
    params.set('dt', 't');
    params.set('q', text);

    const response = await fetch(`https://translate.googleapis.com/translate_a/single?${params.toString()}`, {
      headers: {
        'User-Agent': 'Quadroz/1.0'
      }
    });

    if (!response.ok) {
      throw new Error(`fallback indisponível (${response.status})`);
    }

    const payload = await response.json();
    const chunks = Array.isArray(payload?.[0]) ? payload[0] : [];
    const translatedText = chunks
      .map((entry) => (Array.isArray(entry) ? String(entry[0] || '').trim() : ''))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!translatedText) {
      throw new Error('fallback retornou vazio');
    }

    return translatedText;
  };

  const providers = [
    { name: 'mymemory', run: translateWithMyMemory },
    { name: 'google', run: translateWithGoogleFallback }
  ];

  let lastError = null;
  for (const provider of providers) {
    try {
      const translatedText = await provider.run();
      return res.json({
        translatedText,
        sourceLanguage,
        targetLanguage,
        provider: provider.name
      });
    } catch (error) {
      lastError = error;
    }
  }

  return res.status(502).json({ error: `Translation failed: ${lastError?.message || 'service unavailable'}` });
});

app.post('/api/mangas/:id/categories', requireAuth, (req, res) => {
  const mangaId = Number(req.params.id);
  const { categoryName, categoryId } = req.body || {};
  const sourceMeta = normalizeSourceMetadata({
    sourceId: req.body?.sourceId,
    sourceName: req.body?.sourceName,
    sourceLanguage: req.body?.sourceLanguage || req.body?.sourceLang
  });

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid manga ID.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  let category = null;

  if (categoryId) {
    category = db
      .prepare('SELECT id, name FROM user_categories WHERE id = ? AND user_id = ?')
      .get(Number(categoryId), req.user.userId);
  } else if (categoryName) {
    const normalizedName = String(categoryName).trim();
    if (!normalizedName) {
      return res.status(400).json({ error: 'Invalid category name.' });
    }
    db.prepare('INSERT OR IGNORE INTO user_categories (user_id, name) VALUES (?, ?)').run(req.user.userId, normalizedName);
    category = db
      .prepare('SELECT id, name FROM user_categories WHERE user_id = ? AND name = ?')
      .get(req.user.userId, normalizedName);
  }

  if (!category) {
    return res.status(400).json({ error: 'Informe categoryId ou categoryName.' });
  }

  db.prepare('INSERT OR IGNORE INTO user_manga_categories (user_id, manga_id, category_id) VALUES (?, ?, ?)')
    .run(req.user.userId, mangaId, category.id);

  addMangaToLibrary(req.user.userId, mangaId, sourceMeta);

  return res.status(201).json({
    message: 'Library category linked successfully and manga added to library.',
    category
  });
});

app.delete('/api/mangas/:id/categories/:categoryId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.id);
  const categoryId = Number(req.params.categoryId);

  if (!Number.isInteger(mangaId) || !Number.isInteger(categoryId)) {
    return res.status(400).json({ error: 'Invalid parameters.' });
  }

  const result = db
    .prepare('DELETE FROM user_manga_categories WHERE user_id = ? AND manga_id = ? AND category_id = ?')
    .run(req.user.userId, mangaId, categoryId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Category not linked to this manga.' });
  }

  return res.json({ message: 'Category removed from manga.' });
});

app.post('/api/library/:mangaId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  const sourceMeta = normalizeSourceMetadata({
    sourceId: req.body?.sourceId,
    sourceName: req.body?.sourceName,
    sourceLanguage: req.body?.sourceLanguage || req.body?.sourceLang
  });
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  const manga = db.prepare('SELECT id FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  addMangaToLibrary(req.user.userId, mangaId, sourceMeta);

  return res.status(201).json({ message: 'Manga added to library.' });
});

app.get('/api/library', requireAuth, (req, res) => {
  const search = String(req.query.search || '').trim();
  const genre = getGenreFilterValue(req.query);
  const status = String(req.query.status || '').trim();
  const language = String(req.query.language || '').trim();

  const whereParts = ['le.user_id = ?'];
  const params = [req.user.userId];

  if (search) {
    whereParts.push('m.title LIKE ?');
    params.push(`%${search}%`);
  }

  appendCategoryFilter(whereParts, params, genre, 'm');
  appendStatusFilter(whereParts, params, status, 'm');
  appendLanguageFilter(whereParts, params, language, 'm');

  // Excluir mangás banidos
  whereParts.push('NOT EXISTS (SELECT 1 FROM banned_mangas bm WHERE bm.manga_id = m.id)');

  // Filtro NSFW 3 niveis
  const nsfwLevel = getUserNsfwProtection(req.user.userId);
  if (nsfwLevel < 3) {
    const blocked = getNsfwBlockedGenres(nsfwLevel);
    if (blocked.length > 0) {
      whereParts.push(`NOT EXISTS (SELECT 1 FROM manga_categories mc_nsfw JOIN categories c_nsfw ON c_nsfw.id = mc_nsfw.category_id WHERE mc_nsfw.manga_id = m.id AND (${blocked.map(() => "(' ' || lower(c_nsfw.name) || ' ') LIKE ?").join(' OR ')}))`);
      params.push(...blocked.map((token) => `% ${token} %`));
    }
  }

  // Buscar apenas library entries (lendo)
  const libraryQuery = db
    .prepare(`
      SELECT
        le.id,
        le.status,
        le.current_chapter,
        le.last_page,
        le.source_id,
        le.source_name,
        le.source_language,
        le.updated_at,
        pb.chapter_id AS bookmark_chapter_id,
        pb.page_index AS bookmark_page_index,
        m.id AS manga_id,
        m.title,
        m.description,
        m.author,
        m.cover_url,
        m.total_chapters,
        m.publication_status,
        m.source_lang,
        m.chapters_consistent,
        COALESCE(fc.favorite_count, 0) AS favorite_count,
        COALESCE(fav.id, 0) > 0 AS is_favorited,
        0 AS favorited_at,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        (
          SELECT GROUP_CONCAT(DISTINCT uc.name)
          FROM user_manga_categories umc
          JOIN user_categories uc ON uc.id = umc.category_id
          WHERE umc.user_id = ? AND umc.manga_id = m.id
        ) AS user_categories
      FROM library_entries le
      JOIN mangas m ON m.id = le.manga_id
      LEFT JOIN (
        SELECT manga_id, COUNT(*) AS favorite_count
        FROM favorites
        GROUP BY manga_id
      ) fc ON fc.manga_id = m.id
      LEFT JOIN favorites fav ON fav.user_id = ? AND fav.manga_id = m.id
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      LEFT JOIN page_bookmarks pb ON pb.manga_id = m.id AND pb.user_id = ?
      WHERE ${whereParts.join(' AND ')}
      GROUP BY le.id
    `);

  const favParts = ['fav.user_id = ?'];
  const favParams = [req.user.userId];
  if (search) {
    favParts.push('m.title LIKE ?');
    favParams.push(`%${search}%`);
  }
  appendCategoryFilter(favParts, favParams, genre, 'm');
  appendStatusFilter(favParts, favParams, status, 'm');
  appendLanguageFilter(favParts, favParams, language, 'm');
  favParts.push('NOT EXISTS (SELECT 1 FROM banned_mangas bm WHERE bm.manga_id = m.id)');

  const favoritesQuery = db
    .prepare(`
      SELECT
        1 AS is_favorite_entry,
        0 AS id,
        '' AS status,
        0 AS current_chapter,
        0 AS last_page,
        '' AS source_id,
        '' AS source_name,
        '' AS source_language,
        fav.created_at AS updated_at,
        pb.chapter_id AS bookmark_chapter_id,
        pb.page_index AS bookmark_page_index,
        m.id AS manga_id,
        m.title,
        m.description,
        m.author,
        m.cover_url,
        m.total_chapters,
        m.publication_status,
        m.source_lang,
        m.chapters_consistent,
        COALESCE(fc.favorite_count, 0) AS favorite_count,
        1 AS is_favorited,
        fav.created_at AS favorited_at,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        (
          SELECT GROUP_CONCAT(DISTINCT uc.name)
          FROM user_manga_categories umc
          JOIN user_categories uc ON uc.id = umc.category_id
          WHERE umc.user_id = ? AND umc.manga_id = m.id
        ) AS user_categories
      FROM favorites fav
      JOIN mangas m ON m.id = fav.manga_id
      LEFT JOIN (
        SELECT manga_id, COUNT(*) AS favorite_count
        FROM favorites
        GROUP BY manga_id
      ) fc ON fc.manga_id = m.id
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      LEFT JOIN page_bookmarks pb ON pb.manga_id = m.id AND pb.user_id = ?
      WHERE ${favParts.join(' AND ')}
      GROUP BY fav.id
    `);

  const queryParams = [req.user.userId, req.user.userId, req.user.userId, ...params];
  const libraryRows = libraryQuery.all(...queryParams);

  const favParamsFull = [req.user.userId, req.user.userId, ...favParams];
  const favoritesRows = favoritesQuery.all(...favParamsFull);


  const mergedMap = new Map();

  libraryRows.forEach((row) => {
    mergedMap.set(row.manga_id, {
      id: row.id,
      mangaId: row.manga_id,
      title: row.title,
      description: row.description,
      author: row.author,
      coverUrl: buildImageProxyUrl(row.cover_url) || row.cover_url,
      totalChapters: row.total_chapters,
      publicationStatus: row.publication_status || 'unknown',
      sourceLang: row.source_language || row.source_lang || '',
      sourceId: row.source_id || '',
      sourceName: row.source_name || '',
      sourceLanguage: row.source_language || row.source_lang || '',
      chaptersConsistent: row.chapters_consistent === 1,
      favoriteCount: row.favorite_count || 0,
      isFavorited: Boolean(row.is_favorited),
      genres: parseCategoriesString(row.genres),
      categories: parseCategoriesString(row.user_categories),
      status: row.status,
      progress: {
        currentChapter: row.current_chapter,
        lastPage: row.last_page,
        sourceId: row.source_id || '',
        sourceName: row.source_name || '',
        sourceLanguage: row.source_language || row.source_lang || '',
        updatedAt: row.updated_at
      },
      bookmark: row.bookmark_chapter_id
        ? {
            chapterId: row.bookmark_chapter_id,
            pageIndex: row.bookmark_page_index
          }
        : null
      });
      });

      favoritesRows.forEach((row) => {
      if (mergedMap.has(row.manga_id)) {
      // Se já está no mapa, apenas garante que isFavorited seja true
      mergedMap.get(row.manga_id).isFavorited = true;
      } else {
      mergedMap.set(row.manga_id, {
      id: row.id,
      mangaId: row.manga_id,
      title: row.title,
      description: row.description,
      author: row.author,
      coverUrl: buildImageProxyUrl(row.cover_url) || row.cover_url,
      totalChapters: row.total_chapters,
      publicationStatus: row.publication_status || 'unknown',
      sourceLang: row.source_language || row.source_lang || '',
      sourceId: row.source_id || '',
      sourceName: row.source_name || '',
      sourceLanguage: row.source_language || row.source_lang || '',
      chaptersConsistent: row.chapters_consistent === 1,
      favoriteCount: row.favorite_count || 0,
      isFavorited: true,
      genres: parseCategoriesString(row.genres),
      categories: parseCategoriesString(row.user_categories),
      status: 'favorite',
      progress: {
        currentChapter: 1,
        lastPage: 1,
        sourceId: '',
        sourceName: '',
        sourceLanguage: '',
        updatedAt: row.updated_at
      },
      bookmark: row.bookmark_chapter_id
        ? {
            chapterId: row.bookmark_chapter_id,
            pageIndex: row.bookmark_page_index
          }
        : null
      });
      }
      });
  const library = Array.from(mergedMap.values());
  return res.json({ library });
});

app.delete('/api/library/:mangaId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  const result = db.prepare('DELETE FROM library_entries WHERE user_id = ? AND manga_id = ?').run(req.user.userId, mangaId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Manga is not in your library.' });
  }

  return res.json({ message: 'Manga removed from library.' });
});

app.patch('/api/library/:mangaId/progress', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  const currentChapter = Number(req.body?.currentChapter);
  const lastPage = Number(req.body?.lastPage);
  const sourceMeta = normalizeSourceMetadata({
    sourceId: req.body?.sourceId,
    sourceName: req.body?.sourceName,
    sourceLanguage: req.body?.sourceLanguage || req.body?.sourceLang
  });

  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  if (!Number.isInteger(currentChapter) || currentChapter < 1 || !Number.isInteger(lastPage) || lastPage < 1) {
    return res.status(400).json({ error: 'currentChapter e lastPage devem ser inteiros >= 1.' });
  }

  const entry = db
    .prepare('SELECT id FROM library_entries WHERE user_id = ? AND manga_id = ?')
    .get(req.user.userId, mangaId);

  if (!entry) {
    return res.status(404).json({ error: 'Manga is not in your library.' });
  }

  db.prepare(`
    UPDATE library_entries
    SET
      current_chapter = ?,
      last_page = ?,
      source_id = CASE WHEN ? <> '' THEN ? ELSE source_id END,
      source_name = CASE WHEN ? <> '' THEN ? ELSE source_name END,
      source_language = CASE WHEN ? <> '' THEN ? ELSE source_language END,
      updated_at = datetime('now')
    WHERE user_id = ? AND manga_id = ?
  `).run(
    currentChapter,
    lastPage,
    sourceMeta.sourceId,
    sourceMeta.sourceId,
    sourceMeta.sourceName,
    sourceMeta.sourceName,
    sourceMeta.sourceLanguage,
    sourceMeta.sourceLanguage,
    req.user.userId,
    mangaId
  );

  return res.json({ message: 'Progresso atualizado.' });
});

app.post('/api/favorites/:mangaId', requireAuth, (req, res) => {
  const mangaId = Number(req.params.mangaId);
  if (!Number.isInteger(mangaId)) {
    return res.status(400).json({ error: 'Invalid ID.' });
  }

  const manga = db.prepare('SELECT id, total_chapters FROM mangas WHERE id = ?').get(mangaId);
  if (!manga) {
    return res.status(404).json({ error: 'Manga/HQ not found.' });
  }

  const existing = db.prepare('SELECT id FROM favorites WHERE user_id = ? AND manga_id = ?').get(req.user.userId, mangaId);

  let isFavorited = false;

  if (existing) {
    db.prepare('DELETE FROM favorites WHERE user_id = ? AND manga_id = ?').run(req.user.userId, mangaId);
    isFavorited = false;
  } else {
    db.prepare('INSERT INTO favorites (user_id, manga_id, tracked_total_chapters) VALUES (?, ?, ?)').run(
      req.user.userId,
      mangaId,
      Math.max(0, Number(manga.total_chapters) || 0)
    );
    isFavorited = true;
  }

  const favoriteCount = db.prepare('SELECT COUNT(*) as count FROM favorites WHERE manga_id = ?').get(mangaId).count;
  return res.json({ isFavorited, favoriteCount });
});

app.get('/api/ranking', attachOptionalUser, (req, res) => {
  const resolvedUserId = Number(req.user?.userId);
  const userId = Number.isInteger(resolvedUserId) && resolvedUserId > 0 ? resolvedUserId : -1;
  const nsfwLevel = userId > 0 ? getUserNsfwProtection(userId) : 1;
  const genre = getGenreFilterValue(req.query);
  const status = String(req.query.status || '').trim();
  const language = String(req.query.language || '').trim();

  const whereParts = [
    '1=1',
    "m.cover_url IS NOT NULL AND TRIM(m.cover_url) <> ''",
    'EXISTS (SELECT 1 FROM manga_categories mg2 WHERE mg2.manga_id = m.id)'
  ];
  const params = [userId, userId];
  
  // Filtro NSFW 3 niveis
  if (nsfwLevel < 3) {
    const blocked = getNsfwBlockedGenres(nsfwLevel);
    if (blocked.length > 0) {
      whereParts.push(`NOT EXISTS (SELECT 1 FROM manga_categories mc_nsfw JOIN categories c_nsfw ON c_nsfw.id = mc_nsfw.category_id WHERE mc_nsfw.manga_id = m.id AND (${blocked.map(() => "(' ' || lower(c_nsfw.name) || ' ') LIKE ?").join(' OR ')}))`);
      params.push(...blocked.map((token) => `% ${token} %`));
    }
  }

  // Filtro NSFW: usar coluna direta
  if (nsfwLevel < 3) {
    whereParts.push(`(m.is_nsfw = 0 OR m.is_nsfw IS NULL)`);
  }

  appendCategoryFilter(whereParts, params, genre, 'm');
  appendStatusFilter(whereParts, params, status, 'm');
  appendLanguageFilter(whereParts, params, language, 'm');

  const ranking = db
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
        COUNT(DISTINCT f.user_id) AS favorite_count,
        EXISTS(SELECT 1 FROM favorites f2 WHERE f2.user_id = ? AND f2.manga_id = m.id) AS is_favorited,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        (
          SELECT GROUP_CONCAT(DISTINCT uc.name)
          FROM user_manga_categories umc
          JOIN user_categories uc ON uc.id = umc.category_id
          WHERE umc.user_id = ? AND umc.manga_id = m.id
        ) AS user_categories
      FROM mangas m
      LEFT JOIN favorites f ON f.manga_id = m.id
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      WHERE ${whereParts.join(' AND ')}
      GROUP BY m.id
      ORDER BY favorite_count DESC, m.title ASC
      LIMIT 50
    `)
    .all(...params)
    .map((row, index) => ({
      rank: index + 1,
      ...serializeMangaRow(row)
    }));

  return res.json({ ranking });
});

  // --- AUTOMATIC DOWNLOADED-MANGA AUTO-UPDATER ---
  const AUTO_UPDATE_SETTING_KEY = 'auto_download_updates_enabled';
  const AUTO_UPDATE_INTERVAL_HOURS = Math.max(1, Math.min(24, Number(process.env.AUTO_DOWNLOAD_UPDATE_HOURS) || 6));
  const autoUpdateState = {
    running: false,
    lastRunAt: null,
    lastFinishedAt: null,
    lastCheckedMangas: 0,
    lastNewChapters: 0,
    lastError: ''
  };

  const isAutoDownloadUpdateEnabled = () => {
    try {
      const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(AUTO_UPDATE_SETTING_KEY);
      if (!row) return true; // Enabled by default
      return String(row.value).trim() !== '0';
    } catch {
      return true;
    }
  };

  const setAutoDownloadUpdateEnabled = (enabled) => {
    db.prepare(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = datetime('now')
    `).run(AUTO_UPDATE_SETTING_KEY, enabled ? '1' : '0');
  };

  const runAutoUpdateDownloadedMangas = async (trigger = 'scheduled') => {
    if (autoUpdateState.running) {
      return { started: false, reason: 'already_running', state: autoUpdateState };
    }
    if (trigger === 'scheduled' && !isAutoDownloadUpdateEnabled()) {
      return { started: false, reason: 'disabled', state: autoUpdateState };
    }

    autoUpdateState.running = true;
    autoUpdateState.lastRunAt = new Date().toISOString();
    autoUpdateState.lastError = '';
    let checkedMangas = 0;
    let totalNewChapters = 0;

    try {
      const downloadedRows = db.prepare(`
        SELECT dm.manga_id, dm.storage_key, m.title, m.source_lang
        FROM downloaded_mangas dm
        JOIN mangas m ON m.id = dm.manga_id
        WHERE dm.status = 'ready'
        ORDER BY dm.updated_at ASC
        LIMIT 200
      `).all();

      const targetFormat = DOWNLOAD_USE_AVIF ? 'avif' : (DOWNLOAD_USE_WEBP ? 'webp' : 'original');

      for (const row of downloadedRows) {
        if (trigger === 'scheduled' && !isAutoDownloadUpdateEnabled()) break;
        const mangaId = Number(row.manga_id);
        if (!Number.isInteger(mangaId) || mangaId < 1) continue;
        if (mangaDownloadJobs.get(mangaId)?.status === 'running') continue;

        checkedMangas += 1;
        try {
          const langRow = db.prepare(`
            SELECT source_language FROM downloaded_chapters
            WHERE manga_id = ? AND source_language != ''
            LIMIT 1
          `).get(mangaId);
          const targetLang = normalizeTesteSourceLanguage(langRow?.source_language || row.source_lang || 'pt-br');

          const origins = db.prepare(`
            SELECT REPLACE(source_url, 'suwayomi://source/', '') AS source_id, source_name, external_id
            FROM manga_origins
            WHERE manga_id = ? AND source_url LIKE 'suwayomi://source/%'
            ORDER BY imported_at DESC
            LIMIT 6
          `).all(mangaId);

          if (origins.length === 0) continue;

          const existingChapters = db.prepare(`
            SELECT chapter_id, chapter_number, source_language
            FROM downloaded_chapters
            WHERE manga_id = ?
          `).all(mangaId);
          const existingAliases = db.prepare(`
            SELECT alias_chapter_id
            FROM downloaded_chapter_aliases
            WHERE manga_id = ?
          `).all(mangaId);

          const seenIds = new Set([
            ...existingChapters.map((c) => String(c.chapter_id || '').trim()),
            ...existingAliases.map((a) => String(a.alias_chapter_id || '').trim())
          ].filter(Boolean));
          const seenNums = new Set(existingChapters.map((c) => Number(c.chapter_number)));

          // Check primary online origin for newly released chapters
          let onlineChapters = [];
          let usedOrigin = null;
          for (const origin of origins) {
            const extId = String(origin.external_id || '').trim();
            if (!extId) continue;
            try {
              const payload = await fetchTesteJson(`/manga/${extId}/chapters`, { order: 'asc' }, {
                ttlMs: 60_000,
                timeoutMs: 10_000
              });
              const list = Array.isArray(payload?.chapters) ? payload.chapters : [];
              if (list.length > 0) {
                onlineChapters = list;
                usedOrigin = origin;
                break;
              }
            } catch {
              // Try next origin.
            }
          }

          if (!usedOrigin || onlineChapters.length === 0) continue;

          // Keep mangas.total_chapters fresh so favorite/library notifications fire!
          db.prepare(`
            UPDATE mangas
            SET total_chapters = MAX(COALESCE(total_chapters, 0), ?), last_synced_at = datetime('now')
            WHERE id = ?
          `).run(onlineChapters.length, mangaId);

          const newChapters = [];
          onlineChapters.forEach((ch, idx) => {
            const chRef = String(ch?.chapter_id || ch?.id || '').trim();
            if (!chRef) return;
            const chId = `sw:${usedOrigin.external_id}:${chRef}`;
            const chNum = normalizeChapterNumber(Number(ch?.index), normalizeChapterNumber(Number(ch?.chapter_index), idx + 1));
            if (seenIds.has(chId) || seenNums.has(chNum)) return;
            seenIds.add(chId);
            seenNums.add(chNum);
            newChapters.push({
              chapterId: chId,
              chapterNumber: chNum,
              chapterLabel: String(ch?.index ?? chNum).trim(),
              sourceName: usedOrigin.source_name || 'Auto-Update',
              sourceLanguage: targetLang
            });
          });

          if (newChapters.length === 0) continue;

          await ensureDownloadStorageRoot();
          const finalDir = resolveDownloadedMangaAbsoluteDir(row.storage_key);
          const sharedPagesDir = path.resolve(finalDir, '_pages');
          if (!isPathInsideBase(DOWNLOAD_STORAGE_ROOT, finalDir) || !isPathInsideBase(finalDir, sharedPagesDir)) continue;
          await fs.promises.mkdir(sharedPagesDir, { recursive: true });

          for (const ch of newChapters.slice(0, 30)) {
            if (trigger === 'scheduled' && !isAutoDownloadUpdateEnabled()) break;
            try {
              const pagesPayload = await fetchSuwayomiChapterPagesPayload(ch.chapterId);
              if (!pagesPayload || !Array.isArray(pagesPayload.pages) || pagesPayload.pages.length === 0) continue;
              const pageFiles = [];
              for (let i = 0; i < pagesPayload.pages.length; i += 1) {
                const srcUrl = normalizeSuwayomiImageUrl(pagesPayload.pages[i]?.url || '');
                if (!srcUrl) throw new Error('Invalid image URL');
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 30_000);
                let resp;
                try {
                  resp = await fetch(srcUrl, {
                    signal: controller.signal,
                    headers: { 'User-Agent': 'Quadroz/1.0', Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' }
                  });
                } finally {
                  clearTimeout(timeout);
                }
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const ct = String(resp.headers.get('content-type') || '').trim();
                if (!ct.startsWith('image/')) throw new Error('Not an image');
                const rawBuf = Buffer.from(await resp.arrayBuffer());
                if (rawBuf.length === 0) throw new Error('Empty body');

                const ext = resolveImageExtension(ct);
                const compressed = await compressImageBuffer(rawBuf, ext, {
                  format: targetFormat,
                  maxWidth: DOWNLOAD_MAX_WIDTH,
                  quality: DOWNLOAD_WEBP_QUALITY,
                  avifQuality: DOWNLOAD_AVIF_QUALITY,
                  effort: 6,
                  keepIfLarger: true
                });
                const hash = crypto.createHash('sha256').update(compressed.buffer).digest('hex');
                const sharedName = `sha256-${hash}.${compressed.extension}`;
                const sharedPath = path.resolve(sharedPagesDir, sharedName);
                try {
                  await fs.promises.writeFile(sharedPath, compressed.buffer, { flag: 'wx' });
                } catch (writeErr) {
                  if (writeErr.code !== 'EEXIST') throw writeErr;
                }
                pageFiles.push(sharedName);
              }

              if (pageFiles.length > 0) {
                const chNumSafe = Number(ch.chapterNumber).toFixed(2).replace(/\.00$/, '');
                const relDir = toSafeFileToken(`${chNumSafe}-${ch.chapterId}`, 'chapter');
                db.transaction(() => {
                  db.prepare(`
                    INSERT OR IGNORE INTO downloaded_chapters (
                      manga_id, chapter_id, chapter_number, chapter_label,
                      source_name, source_language, pages_count,
                      relative_dir, page_files_json, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
                  `).run(
                    mangaId, ch.chapterId, ch.chapterNumber, ch.chapterLabel,
                    ch.sourceName, ch.sourceLanguage, pageFiles.length,
                    relDir, JSON.stringify(pageFiles)
                  );
                  const totals = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(pages_count), 0) AS p FROM downloaded_chapters WHERE manga_id = ?').get(mangaId);
                  db.prepare(`
                    UPDATE downloaded_mangas
                    SET chapters_count = ?, pages_count = ?, file_format = ?, updated_at = datetime('now')
                    WHERE manga_id = ?
                  `).run(Number(totals?.c) || 0, Number(totals?.p) || 0, getDownloadedStorageFormat(mangaId), mangaId);
                })();
                totalNewChapters += 1;
              }
            } catch {
              // Skip failed chapter and continue with others.
            }
          }
        } catch {
          // Skip failed manga and continue with others.
        }
      }

      if (totalNewChapters > 0) {
        mangaChaptersResponseCache.clear();
      }
      autoUpdateState.lastCheckedMangas = checkedMangas;
      autoUpdateState.lastNewChapters = totalNewChapters;
      autoUpdateState.lastFinishedAt = new Date().toISOString();
    } catch (err) {
      autoUpdateState.lastError = String(err?.message || err);
      autoUpdateState.lastFinishedAt = new Date().toISOString();
    } finally {
      autoUpdateState.running = false;
    }

    return { started: true, checkedMangas, totalNewChapters, state: autoUpdateState };
  };

  // Schedule periodic auto-update for downloaded mangas (default every 6h)
  const autoUpdateIntervalMs = AUTO_UPDATE_INTERVAL_HOURS * 60 * 60 * 1000;
  setTimeout(() => {
    if (isAutoDownloadUpdateEnabled()) {
      runAutoUpdateDownloadedMangas('scheduled').catch(() => {});
    }
  }, 3 * 60_000).unref();
  setInterval(() => {
    if (isAutoDownloadUpdateEnabled()) {
      runAutoUpdateDownloadedMangas('scheduled').catch(() => {});
    }
  }, autoUpdateIntervalMs).unref();

  app.get('/api/admin/settings/auto-update', requireAuth, (req, res) => {
    if (!isUserAdmin(req.user?.userId)) {
      return res.status(403).json({ error: 'Access denied. Administrators only.' });
    }
    return res.json({
      enabled: isAutoDownloadUpdateEnabled(),
      intervalHours: AUTO_UPDATE_INTERVAL_HOURS,
      status: autoUpdateState
    });
  });

  app.patch('/api/admin/settings/auto-update', requireAuth, (req, res) => {
    if (!isUserAdmin(req.user?.userId)) {
      return res.status(403).json({ error: 'Access denied. Administrators only.' });
    }
    const enabled = req.body?.enabled === true || Number(req.body?.enabled) === 1;
    setAutoDownloadUpdateEnabled(enabled);
    return res.json({
      enabled: isAutoDownloadUpdateEnabled(),
      intervalHours: AUTO_UPDATE_INTERVAL_HOURS,
      status: autoUpdateState
    });
  });

  app.post('/api/admin/downloads/auto-update/run', requireAuth, (req, res) => {
    if (!isUserAdmin(req.user?.userId)) {
      return res.status(403).json({ error: 'Access denied. Administrators only.' });
    }
    if (autoUpdateState.running) {
      return res.status(202).json({ started: false, alreadyRunning: true, status: autoUpdateState });
    }
    setImmediate(() => {
      runAutoUpdateDownloadedMangas('manual').catch(() => {});
    });
    return res.status(202).json({ started: true, status: autoUpdateState });
  });

}

module.exports = {
  registerMangaRoutes
};
