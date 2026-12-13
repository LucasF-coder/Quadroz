function createSecurityMiddleware(deps = {}) {
  const {
    db,
    getRequestIp,
    authAttemptWindowMs,
    authAttemptMaxFailures,
    authAttemptLockMs
  } = deps;

  const authAttemptStore = new Map();

  function pruneAuthAttempts(now = Date.now()) {
    for (const [key, value] of authAttemptStore.entries()) {
      if (!value || typeof value !== 'object') {
        authAttemptStore.delete(key);
        continue;
      }

      const failedAt = Array.isArray(value.failedAt) ? value.failedAt : [];
      const active = failedAt.filter((timestamp) => now - Number(timestamp || 0) <= authAttemptWindowMs);
      const lockedUntil = Number(value.lockedUntil || 0);
      if (active.length === 0 && lockedUntil <= now) {
        authAttemptStore.delete(key);
        continue;
      }

      value.failedAt = active;
      authAttemptStore.set(key, value);
    }
  }

  function getAuthAttemptState(key, now = Date.now()) {
    pruneAuthAttempts(now);
    const existing = authAttemptStore.get(key);
    if (!existing) {
      return {
        failedAt: [],
        lockedUntil: 0
      };
    }

    const filtered = Array.isArray(existing.failedAt)
      ? existing.failedAt.filter((timestamp) => now - Number(timestamp || 0) <= authAttemptWindowMs)
      : [];

    return {
      failedAt: filtered,
      lockedUntil: Number(existing.lockedUntil || 0)
    };
  }

  function registerAuthFailure(key, now = Date.now()) {
    const state = getAuthAttemptState(key, now);
    state.failedAt.push(now);
    if (state.failedAt.length >= authAttemptMaxFailures) {
      state.lockedUntil = now + authAttemptLockMs;
      state.failedAt = [];
    }
    authAttemptStore.set(key, state);
    return state;
  }

  function clearAuthFailures(key) {
    authAttemptStore.delete(key);
  }

  function enforceIpBan(req, res, next) {
    const clientIp = getRequestIp(req);
    req.clientIp = clientIp;

    if (!clientIp) {
      return next();
    }

    const banned = db.prepare('SELECT id FROM banned_ips WHERE ip = ?').get(clientIp);
    if (banned) {
      return res.status(403).json({ error: 'Seu IP foi bloqueado por um administrador.' });
    }

    return next();
  }

  return {
    authAttemptStore,
    pruneAuthAttempts,
    getAuthAttemptState,
    registerAuthFailure,
    clearAuthFailures,
    enforceIpBan
  };
}

module.exports = {
  createSecurityMiddleware
};
