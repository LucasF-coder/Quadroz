const rateLimit = require('express-rate-limit');

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const registerLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de cadastro. Tente novamente mais tarde.' }
});

function registerAuthRoutes(app, deps = {}) {
  const {
    db,
    bcrypt,
    signToken,
    requireAuth,
    getRequestIp,
    normalizeProfileLanguage,
    PROFILE_LANGUAGES,
    normalizeIpAddress,
    ensureUserPreference,
    serializeUserRow,
    getAuthAttemptKey,
    getAuthAttemptState,
    registerAuthFailure,
    clearAuthFailures,
    touchUserLastIp,
    getUserById,
    getUserPreferredLanguage
  } = deps;

  app.post('/api/auth/register', registerLimiter, async (req, res) => {
    let { username, email, password } = req.body || {};

    username = String(username || '').replace(/[^a-zA-Z0-9 ]/g, '').trim().substring(0, 30);
    if (username.length < 3) return res.status(400).json({ error: 'Username must be 3-30 alphanumeric characters.' });

    const preferredLanguage = normalizeProfileLanguage(req.body?.preferredLanguage, 'pt-br');
    const clientIp = getRequestIp(req);

    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Preencha username, email e senha.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (!EMAIL_FORMAT_REGEX.test(normalizedEmail) || normalizedEmail.length > 254) {
      return res.status(400).json({ error: 'Informe um endereço de e-mail válido.' });
    }

    if (password.length < 8 || !/[a-z]/i.test(password) || !/\d/.test(password)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long, with letters and numbers.' });
    }

    const normalizedUsername = String(username).trim();

    const existing = db
      .prepare('SELECT id FROM users WHERE lower(email) = ? OR lower(username) = lower(?)')
      .get(normalizedEmail, normalizedUsername);
    if (existing) {
      return res.status(409).json({ error: 'Email or username already registered.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const result = db
      .prepare('INSERT INTO users (username, email, password_hash, last_ip) VALUES (?, ?, ?, ?)')
      .run(normalizedUsername, normalizedEmail, passwordHash, normalizeIpAddress(clientIp) || null);

    const userId = Number(result.lastInsertRowid);
    ensureUserPreference(userId);
    if (PROFILE_LANGUAGES.has(preferredLanguage)) {
      db.prepare(`
        UPDATE user_preferences
        SET preferred_language = ?, updated_at = datetime('now')
        WHERE user_id = ?
      `).run(preferredLanguage, userId);
    }

    const user = db.prepare('SELECT id, username, email, is_admin, created_at FROM users WHERE id = ?').get(userId);
    const token = signToken(user);

    return res.status(201).json({
      token,
      user: {
        ...serializeUserRow(user),
        preferredLanguage
      }
    });
  });

  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body || {};
    const clientIp = getRequestIp(req);
    const now = Date.now();
    const attemptKey = getAuthAttemptKey(clientIp, email);
    const attemptState = getAuthAttemptState(attemptKey, now);

    if (attemptState.lockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((attemptState.lockedUntil - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: `Muitas tentativas de login. Tente novamente em ${retryAfterSeconds}s.`
      });
    }

    if (!email || !password) {
      return res.status(400).json({ error: 'Preencha email e senha.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizedEmail);
    if (!userRow) {
      registerAuthFailure(attemptKey, now);
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const valid = await bcrypt.compare(password, userRow.password_hash);
    if (!valid) {
      registerAuthFailure(attemptKey, now);
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const isBanned = db.prepare('SELECT 1 FROM banned_users WHERE user_id = ? LIMIT 1').get(userRow.id);
    if (isBanned) {
      return res.status(403).json({ error: 'Sua conta foi banida por um administrador.' });
    }

    clearAuthFailures(attemptKey);
    ensureUserPreference(userRow.id);
    touchUserLastIp(userRow.id, clientIp);

    const user = {
      id: userRow.id,
      username: userRow.username,
      email: userRow.email,
      is_admin: userRow.is_admin,
      is_owner: userRow.is_owner
    };

    const token = signToken(user);
    return res.json({
      token,
      user: {
        id: userRow.id,
        username: userRow.username,
        email: userRow.email,
        isAdmin: (userRow.is_admin === 1 || userRow.is_owner === 1),
        isOwner: userRow.is_owner === 1
      }
    });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const user = getUserById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const preferredLanguage = getUserPreferredLanguage(req.user.userId);
    return res.json({ user: { ...serializeUserRow(user), preferredLanguage } });
  });
}

module.exports = {
  registerAuthRoutes
};
