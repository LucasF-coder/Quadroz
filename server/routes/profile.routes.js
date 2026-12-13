const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const sharp = require('sharp');

const AVATAR_STORAGE_ROOT = path.join(__dirname, '..', '..', 'storage', 'avatars');
const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5 MB raw upload cap
const AVATAR_MAX_PIXELS = 25_000_000; // Blocks decompression bombs (e.g. 5000x5000+)
const ALLOWED_RASTER_FORMATS = new Set(['jpeg', 'png', 'webp', 'avif', 'gif']);
const SAFE_AVATAR_FILENAME_REGEX = /^avatar-(\d+)-([a-f0-9]{16})\.webp$/;

function buildAvatarUrl(avatarFile) {
  const file = String(avatarFile || '').trim();
  if (!file || !SAFE_AVATAR_FILENAME_REGEX.test(file)) return '';
  return `/api/avatars/${encodeURIComponent(file)}`;
}

function registerProfileRoutes(app, deps = {}) {
  const {
    db,
    requireAuth,
    attachOptionalUser,
    isUserAdmin,
    ensureUserPreference
  } = deps;

  const ensureAvatarDir = async () => {
    await fs.promises.mkdir(AVATAR_STORAGE_ROOT, { recursive: true });
  };

  const buildUserProfilePayload = (targetUserId, viewerUserId) => {
    const userRow = db.prepare(`
      SELECT u.id, u.username, u.avatar_file, u.created_at,
             COALESCE(up.is_profile_private, 0) AS is_profile_private
      FROM users u
      LEFT JOIN user_preferences up ON up.user_id = u.id
      WHERE u.id = ?
      LIMIT 1
    `).get(targetUserId);

    if (!userRow) return null;

    const isSelf = Number(viewerUserId) === Number(targetUserId);
    const isAdmin = viewerUserId > 0 && typeof isUserAdmin === 'function' && isUserAdmin(viewerUserId);
    const isPrivate = Number(userRow.is_profile_private) === 1;

    if (isPrivate && !isSelf && !isAdmin) {
      return {
        private: true,
        isSelf: false,
        user: {
          id: userRow.id,
          username: userRow.username,
          avatarUrl: buildAvatarUrl(userRow.avatar_file),
          createdAt: userRow.created_at,
          isProfilePrivate: true
        },
        favorites: [],
        stats: null
      };
    }

    const favoritesRows = db.prepare(`
      SELECT
        f.manga_id AS mangaId,
        COALESCE(f.hidden_on_profile, 0) AS hiddenOnProfile,
        f.created_at AS favoritedAt,
        m.title,
        m.author,
        m.publication_status AS publicationStatus,
        m.total_chapters AS totalChapters,
        m.source_lang AS sourceLang
      FROM favorites f
      JOIN mangas m ON m.id = f.manga_id
      WHERE f.user_id = ?
        AND m.id NOT IN (SELECT manga_id FROM banned_mangas)
        ${isSelf || isAdmin ? '' : 'AND COALESCE(f.hidden_on_profile, 0) = 0'}
      ORDER BY f.created_at DESC
      LIMIT 200
    `).all(targetUserId);

    const chaptersRead = Number(
      db.prepare('SELECT COUNT(*) AS c FROM reading_history WHERE user_id = ?').get(targetUserId)?.c
    ) || 0;
    const totalFavorites = Number(
      db.prepare('SELECT COUNT(*) AS c FROM favorites WHERE user_id = ?').get(targetUserId)?.c
    ) || 0;

    return {
      private: false,
      isSelf,
      user: {
        id: userRow.id,
        username: userRow.username,
        avatarUrl: buildAvatarUrl(userRow.avatar_file),
        createdAt: userRow.created_at,
        isProfilePrivate: isPrivate
      },
      stats: {
        favoritesCount: isSelf || isAdmin ? totalFavorites : favoritesRows.length,
        chaptersRead
      },
      favorites: favoritesRows.map((row) => ({
        mangaId: row.mangaId,
        title: row.title,
        author: row.author,
        publicationStatus: row.publicationStatus || 'unknown',
        totalChapters: Number(row.totalChapters) || 0,
        sourceLang: row.sourceLang || '',
        hiddenOnProfile: Number(row.hiddenOnProfile) === 1,
        favoritedAt: row.favoritedAt
      }))
    };
  };

  app.get('/api/profile', requireAuth, (req, res) => {
    const userId = Number(req.user?.userId);
    ensureUserPreference(userId);
    const profile = buildUserProfilePayload(userId, userId);
    if (!profile) return res.status(404).json({ error: 'User not found.' });
    return res.json(profile);
  });

  app.get('/api/users/:id/profile', attachOptionalUser, (req, res) => {
    const targetUserId = Number(req.params.id);
    if (!Number.isInteger(targetUserId) || targetUserId < 1) {
      return res.status(400).json({ error: 'Invalid user ID.' });
    }
    const viewerUserId = Number(req.user?.userId) || -1;
    const profile = buildUserProfilePayload(targetUserId, viewerUserId);
    if (!profile) return res.status(404).json({ error: 'User not found.' });
    return res.json(profile);
  });

  app.patch('/api/profile/privacy', requireAuth, (req, res) => {
    const userId = Number(req.user?.userId);
    const isPrivate = req.body?.isProfilePrivate === true || Number(req.body?.isProfilePrivate) === 1 ? 1 : 0;
    ensureUserPreference(userId);
    db.prepare(`
      UPDATE user_preferences
      SET is_profile_private = ?, updated_at = datetime('now')
      WHERE user_id = ?
    `).run(isPrivate, userId);
    return res.json({ isProfilePrivate: isPrivate === 1 });
  });

  app.patch('/api/profile/favorites/:mangaId/visibility', requireAuth, (req, res) => {
    const userId = Number(req.user?.userId);
    const mangaId = Number(req.params.mangaId);
    if (!Number.isInteger(mangaId) || mangaId < 1) {
      return res.status(400).json({ error: 'Invalid manga ID.' });
    }
    const hidden = req.body?.hidden === true || Number(req.body?.hidden) === 1 ? 1 : 0;
    const result = db.prepare(`
      UPDATE favorites
      SET hidden_on_profile = ?
      WHERE user_id = ? AND manga_id = ?
    `).run(hidden, userId, mangaId);
    if (!result?.changes) {
      return res.status(404).json({ error: 'Favorite not found.' });
    }
    return res.json({ mangaId, hiddenOnProfile: hidden === 1 });
  });

  // Safe avatar upload: validates size, rejects SVG/scripts, re-encodes to clean 256x256 WebP stripping all metadata
  app.post('/api/profile/avatar', requireAuth, express.json({ limit: '7mb' }), async (req, res) => {
    const userId = Number(req.user?.userId);
    const rawDataUrl = String(req.body?.dataUrl || '').trim();
    if (!rawDataUrl) {
      return res.status(400).json({ error: 'Image data is required.' });
    }

    const dataUrlMatch = /^data:image\/(jpeg|jpg|png|webp|avif|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(rawDataUrl);
    if (!dataUrlMatch) {
      return res.status(400).json({ error: 'Unsupported image format. Use JPG, PNG, WebP, AVIF, or GIF.' });
    }

    const rawBuffer = Buffer.from(dataUrlMatch[2], 'base64');
    if (rawBuffer.length === 0) {
      return res.status(400).json({ error: 'Empty image file.' });
    }
    if (rawBuffer.length > AVATAR_MAX_BYTES) {
      return res.status(413).json({ error: 'Image too large. Maximum allowed size is 5 MB.' });
    }

    // Reject SVG/HTML polyglots explicitly before decoding
    const headerSample = rawBuffer.subarray(0, 256).toString('utf8').toLowerCase();
    if (headerSample.includes('<svg') || headerSample.includes('<script') || headerSample.includes('<html')) {
      return res.status(415).json({ error: 'Invalid image content.' });
    }

    try {
      const detector = sharp(rawBuffer, { limitInputPixels: AVATAR_MAX_PIXELS, animated: false });
      const meta = await detector.metadata();
      if (!meta || !ALLOWED_RASTER_FORMATS.has(String(meta.format || '').toLowerCase())) {
        return res.status(415).json({ error: 'File is not a valid raster image.' });
      }
      if (!meta.width || !meta.height || meta.width < 16 || meta.height < 16) {
        return res.status(400).json({ error: 'Image dimensions are too small (minimum 16x16).' });
      }

      // Full pixel re-encode strips EXIF/XMP/ICC/polyglot payloads and compacts to tiny WebP
      const cleanWebp = await sharp(rawBuffer, { limitInputPixels: AVATAR_MAX_PIXELS, animated: false })
        .rotate()
        .resize(256, 256, { fit: 'cover', position: 'centre' })
        .webp({ quality: 78, effort: 5, smartSubsample: true })
        .toBuffer();

      await ensureAvatarDir();
      const hash = crypto.createHash('sha256').update(cleanWebp).digest('hex').slice(0, 16);
      const fileName = `avatar-${userId}-${hash}.webp`;
      const targetPath = path.resolve(AVATAR_STORAGE_ROOT, fileName);
      if (!targetPath.startsWith(`${path.resolve(AVATAR_STORAGE_ROOT)}${path.sep}`)) {
        return res.status(400).json({ error: 'Invalid avatar path.' });
      }

      const previous = db.prepare('SELECT avatar_file FROM users WHERE id = ?').get(userId);
      await fs.promises.writeFile(targetPath, cleanWebp);
      db.prepare('UPDATE users SET avatar_file = ? WHERE id = ?').run(fileName, userId);

      if (previous?.avatar_file && previous.avatar_file !== fileName && SAFE_AVATAR_FILENAME_REGEX.test(previous.avatar_file)) {
        const oldPath = path.resolve(AVATAR_STORAGE_ROOT, previous.avatar_file);
        if (oldPath.startsWith(`${path.resolve(AVATAR_STORAGE_ROOT)}${path.sep}`)) {
          await fs.promises.unlink(oldPath).catch(() => {});
        }
      }

      return res.json({
        avatarUrl: buildAvatarUrl(fileName),
        bytes: cleanWebp.length,
        originalBytes: rawBuffer.length
      });
    } catch (error) {
      return res.status(415).json({ error: `Invalid or corrupted image: ${error.message}` });
    }
  });

  app.delete('/api/profile/avatar', requireAuth, async (req, res) => {
    const userId = Number(req.user?.userId);
    const previous = db.prepare('SELECT avatar_file FROM users WHERE id = ?').get(userId);
    db.prepare('UPDATE users SET avatar_file = NULL WHERE id = ?').run(userId);
    if (previous?.avatar_file && SAFE_AVATAR_FILENAME_REGEX.test(previous.avatar_file)) {
      const oldPath = path.resolve(AVATAR_STORAGE_ROOT, previous.avatar_file);
      if (oldPath.startsWith(`${path.resolve(AVATAR_STORAGE_ROOT)}${path.sep}`)) {
        await fs.promises.unlink(oldPath).catch(() => {});
      }
    }
    return res.json({ removed: true, avatarUrl: '' });
  });

  app.get('/api/avatars/:fileName', (req, res) => {
    const fileName = String(req.params.fileName || '').trim();
    if (!SAFE_AVATAR_FILENAME_REGEX.test(fileName)) {
      return res.status(400).json({ error: 'Invalid avatar filename.' });
    }
    const filePath = path.resolve(AVATAR_STORAGE_ROOT, fileName);
    if (!filePath.startsWith(`${path.resolve(AVATAR_STORAGE_ROOT)}${path.sep}`) || !fs.existsSync(filePath)) {
      return res.status(404).end();
    }
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    return res.sendFile(filePath);
  });
}

module.exports = {
  registerProfileRoutes,
  buildAvatarUrl
};
