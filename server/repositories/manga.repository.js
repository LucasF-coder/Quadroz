function createMangaRepository(db) {
  function normalizeCategoryName(value) {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function findOriginMangaBySourceAndExternalId(sourceUrl, externalId) {
    return db
      .prepare('SELECT manga_id FROM manga_origins WHERE source_url = ? AND external_id = ?')
      .get(sourceUrl, externalId);
  }

  function findMangaByNormalizedTitle(normalizedTitle) {
    if (!normalizedTitle) return null;
    return db
      .prepare('SELECT id FROM mangas WHERE normalized_title = ? ORDER BY id ASC LIMIT 1')
      .get(normalizedTitle);
  }

  function findMangaByExactTitle(title) {
    return db
      .prepare('SELECT id FROM mangas WHERE title = ?')
      .get(title);
  }

  function findMangaTitleById(id) {
    return db
      .prepare('SELECT title FROM mangas WHERE id = ?')
      .get(id);
  }

  function insertManga(payload) {
    return db.prepare(`
      INSERT INTO mangas (
        title,
        normalized_title,
        description,
        author,
        cover_url,
        publication_status,
        source_lang,
        total_chapters,
        chapters_consistent,
        last_synced_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, datetime('now'))
    `).run(
      payload.title,
      payload.normalizedTitle,
      payload.description,
      payload.author,
      payload.coverUrl,
      payload.publicationStatus,
      payload.sourceLang
    );
  }

  function updateMangaFromSuwayomi(payload) {
    return db.prepare(`
      UPDATE mangas
      SET
        title = COALESCE(NULLIF(?, ''), title),
        normalized_title = COALESCE(NULLIF(?, ''), normalized_title),
        description = COALESCE(NULLIF(?, ''), description),
        author = COALESCE(NULLIF(?, ''), author),
        cover_url = COALESCE(NULLIF(?, ''), cover_url),
        publication_status = COALESCE(NULLIF(?, ''), publication_status),
        source_lang = COALESCE(NULLIF(?, ''), source_lang),
        is_nsfw = CASE WHEN ? = 1 OR is_nsfw = 1 THEN 1 ELSE 0 END,
        last_synced_at = datetime('now')
      WHERE id = ?
    `).run(
      payload.title,
      payload.normalizedTitle,
      payload.description,
      payload.author,
      payload.coverUrl,
      payload.publicationStatus,
      payload.sourceLang,
      payload.isNsfw,
      payload.mangaId
    );
  }

  function insertMangaLanguageIfMissing(mangaId, language) {
    return db
      .prepare('INSERT OR IGNORE INTO manga_languages (manga_id, language) VALUES (?, ?)')
      .run(mangaId, language);
  }

  function upsertMangaOrigin(mangaId, sourceName, sourceUrl, externalId) {
    return db.prepare(`
      INSERT INTO manga_origins (manga_id, source_name, source_url, external_id, imported_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(source_url, external_id) DO UPDATE SET
        manga_id = excluded.manga_id,
        source_name = excluded.source_name,
        imported_at = excluded.imported_at
    `).run(mangaId, sourceName || 'Fonte externa', sourceUrl || '', String(externalId));
  }

  function upsertMangaAlias(mangaId, alias, normalizedAlias, source) {
    return db.prepare(`
      INSERT INTO manga_aliases (manga_id, alias, normalized_alias, source, created_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(manga_id, normalized_alias) DO UPDATE SET
        alias = excluded.alias,
        source = CASE
          WHEN excluded.source <> '' THEN excluded.source
          ELSE manga_aliases.source
        END
    `).run(mangaId, alias, normalizedAlias, source);
  }

  function transaction(work) {
    return db.transaction(work);
  }

  function listMangaAliasesByMangaId(mangaId, limit) {
    return db
      .prepare(`
        SELECT alias, normalized_alias
        FROM manga_aliases
        WHERE manga_id = ?
        ORDER BY created_at DESC
        LIMIT ${limit}
      `)
      .all(mangaId);
  }

  function listMangaMatchCandidates(normalizedTitle, title, limit = 24) {
    const normalized = String(normalizedTitle || '').trim();
    const rawTitle = String(title || '').trim();
    if (!normalized && !rawTitle) return [];

    const safeLimit = Math.max(1, Math.min(80, Number(limit) || 24));
    const normalizedParts = normalized.split(' ').filter(Boolean).slice(0, 4);
    const normalizedLike = normalizedParts.length > 0 ? `%${normalizedParts.join('%')}%` : '';
    const titleLike = rawTitle ? `%${rawTitle.slice(0, 80)}%` : '';

    return db.prepare(`
      SELECT
        m.id,
        m.title,
        m.normalized_title,
        m.description,
        m.author,
        m.total_chapters,
        m.source_lang,
        GROUP_CONCAT(DISTINCT c.name) AS genres
      FROM mangas m
      LEFT JOIN manga_categories mc ON mc.manga_id = m.id
      LEFT JOIN categories c ON c.id = mc.category_id
      WHERE (
        (? <> '' AND m.normalized_title = ?)
        OR (? <> '' AND m.title = ? COLLATE NOCASE)
        OR (? <> '' AND m.normalized_title LIKE ?)
        OR (? <> '' AND m.title LIKE ? COLLATE NOCASE)
      )
      GROUP BY m.id
      ORDER BY
        CASE
          WHEN m.normalized_title = ? THEN 0
          WHEN lower(m.title) = lower(?) THEN 1
          ELSE 2
        END,
        abs(length(coalesce(m.normalized_title, '')) - length(?)) ASC,
        COALESCE(m.last_synced_at, m.created_at) DESC,
        m.id ASC
      LIMIT ${safeLimit}
    `).all(
      normalized, normalized,
      rawTitle, rawTitle,
      normalizedLike, normalizedLike,
      titleLike, titleLike,
      normalized,
      rawTitle,
      normalized
    );
  }

  function replaceMangaCategories(mangaId, categoryNames = []) {
    const targetMangaId = Number(mangaId);
    if (!Number.isInteger(targetMangaId) || targetMangaId < 1) return;

    const normalizedNames = Array.from(
      new Set(
        (Array.isArray(categoryNames) ? categoryNames : [])
          .map((name) => normalizeCategoryName(name))
          .filter((name) => name && name.length <= 60)
      )
    );

    const insertCategory = db.prepare('INSERT OR IGNORE INTO categories (name) VALUES (?)');
    const findCategory = db.prepare('SELECT id FROM categories WHERE name = ? LIMIT 1');
    const linkCategory = db.prepare('INSERT OR IGNORE INTO manga_categories (manga_id, category_id) VALUES (?, ?)');
    const clearCategories = db.prepare('DELETE FROM manga_categories WHERE manga_id = ?');

    const tx = db.transaction((names) => {
      clearCategories.run(targetMangaId);
      names.forEach((name) => {
        insertCategory.run(name);
        const category = findCategory.get(name);
        if (category?.id) {
          linkCategory.run(targetMangaId, category.id);
        }
      });
    });

    tx(normalizedNames);
  }

  function listRecommendedMangaRows(options = {}) {
    const whereClause = String(options.whereClause || '1=1');
    const orderBy = options.random ? 'random()' : 'm.id DESC';
    const limit = Math.max(1, Math.min(500, Number(options.candidatePoolLimit || (options.random ? options.targetLimit : 100)) || 100));
    const offset = Math.max(0, Number(options.offset) || 0);

    return db.prepare(`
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
        (SELECT GROUP_CONCAT(DISTINCT language) FROM manga_languages ml WHERE ml.manga_id = m.id) AS languages,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        COALESCE(m.last_synced_at, m.created_at) AS synced_at
      FROM mangas m
      LEFT JOIN (
        SELECT manga_id, COUNT(*) AS favorite_count
        FROM favorites
        GROUP BY manga_id
      ) fc ON fc.manga_id = m.id
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      WHERE ${whereClause}
      GROUP BY m.id
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(
      options.userId || -1,
      options.userId || -1,
      ...(Array.isArray(options.whereParams) ? options.whereParams : []),
      limit,
      offset
    );
  }

  function getUserTasteSignals(userId) {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid < 1) return [];

    return db.prepare(`
      SELECT
        m.id AS manga_id,
        m.title,
        m.author,
        m.publication_status,
        GROUP_CONCAT(DISTINCT g.name) AS genres,
        EXISTS(SELECT 1 FROM favorites f WHERE f.user_id = ? AND f.manga_id = m.id) AS is_favorited,
        EXISTS(SELECT 1 FROM library_entries le WHERE le.user_id = ? AND le.manga_id = m.id) AS in_library,
        (SELECT MAX(COALESCE(rh.chapter_number, 1)) FROM reading_history rh WHERE rh.user_id = ? AND rh.manga_id = m.id) AS max_chapter_read,
        (SELECT MAX(rh.updated_at) FROM reading_history rh WHERE rh.user_id = ? AND rh.manga_id = m.id) AS last_read_at,
        (SELECT COUNT(*) FROM chapter_comments cc WHERE cc.user_id = ? AND cc.manga_id = m.id) AS comments_count,
        (SELECT COUNT(*) FROM page_bookmarks pb WHERE pb.user_id = ? AND pb.manga_id = m.id) AS bookmarks_count
      FROM mangas m
      LEFT JOIN manga_categories mg ON mg.manga_id = m.id
      LEFT JOIN categories g ON g.id = mg.category_id
      WHERE m.id IN (
        SELECT manga_id FROM favorites WHERE user_id = ?
        UNION
        SELECT manga_id FROM library_entries WHERE user_id = ?
        UNION
        SELECT manga_id FROM reading_history WHERE user_id = ?
        UNION
        SELECT manga_id FROM chapter_comments WHERE user_id = ?
        UNION
        SELECT manga_id FROM page_bookmarks WHERE user_id = ?
      )
      GROUP BY m.id
    `).all(uid, uid, uid, uid, uid, uid, uid, uid, uid, uid, uid);
  }

  function getCatalogGenreStats() {
    const totalRow = db.prepare('SELECT COUNT(*) AS c FROM mangas').get();
    const genreRows = db.prepare(`
      SELECT LOWER(TRIM(c.name)) AS genre, COUNT(DISTINCT mc.manga_id) AS doc_count
      FROM manga_categories mc
      JOIN categories c ON c.id = mc.category_id
      GROUP BY LOWER(TRIM(c.name))
    `).all();
    return {
      totalMangas: Math.max(1, Number(totalRow?.c) || 1),
      genreDocFreq: new Map(genreRows.map((r) => [r.genre, Number(r.doc_count) || 1]))
    };
  }

  return {
    findOriginMangaBySourceAndExternalId,
    findMangaByNormalizedTitle,
    findMangaByExactTitle,
    findMangaTitleById,
    insertManga,
    updateMangaFromSuwayomi,
    insertMangaLanguageIfMissing,
    upsertMangaOrigin,
    upsertMangaAlias,
    transaction,
    listMangaAliasesByMangaId,
    listMangaMatchCandidates,
    replaceMangaCategories,
    listRecommendedMangaRows,
    getUserTasteSignals,
    getCatalogGenreStats
  };
}

module.exports = {
  createMangaRepository
};
