const { extractBearerToken, verifyToken } = require('./auth');
const { db } = require('./db');

function loadActiveUserState(userId) {
  const idNum = Number(userId);
  if (!Number.isInteger(idNum) || idNum < 1) return { exists: false, banned: false, isAdmin: false, isOwner: false };
  try {
    const user = db.prepare('SELECT id, is_admin, is_owner FROM users WHERE id = ? LIMIT 1').get(idNum);
    if (!user) return { exists: false, banned: false, isAdmin: false, isOwner: false };
    const banned = Boolean(db.prepare('SELECT 1 FROM banned_users WHERE user_id = ? LIMIT 1').get(idNum));
    return {
      exists: true,
      banned,
      isAdmin: user.is_admin === 1 || user.is_owner === 1,
      isOwner: user.is_owner === 1
    };
  } catch {
    return { exists: false, banned: false, isAdmin: false, isOwner: false };
  }
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = extractBearerToken(authHeader);
  if (!token) {
    return res.status(401).json({ error: 'Token missing.' });
  }

  try {
    const payload = verifyToken(token);
    const state = loadActiveUserState(payload?.userId);
    if (!state.exists) {
      return res.status(401).json({ error: 'Invalid or expired token.' });
    }
    if (state.banned) {
      return res.status(403).json({ error: 'Sua conta foi banida por um administrador.' });
    }
    req.user = {
      ...payload,
      isAdmin: state.isAdmin,
      isOwner: state.isOwner
    };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token.' });
  }
}

function attachOptionalUser(req, _res, next) {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    req.user = null;
    return next();
  }

  try {
    const payload = verifyToken(token);
    const state = loadActiveUserState(payload?.userId);
    if (!state.exists || state.banned) {
      req.user = null;
    } else {
      req.user = {
        ...payload,
        isAdmin: state.isAdmin,
        isOwner: state.isOwner
      };
    }
  } catch {
    req.user = null;
  }
  return next();
}

function requireAdmin(req, res, next) {
  const state = loadActiveUserState(req.user?.userId);
  if (!state.exists || state.banned || !state.isAdmin) {
    return res.status(403).json({ error: 'Access denied. Administrators only.' });
  }
  return next();
}

module.exports = {
  requireAuth,
  attachOptionalUser,
  requireAdmin
};
