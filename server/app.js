const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');

function resolveTrustProxySetting(rawValue) {
  const raw = String(rawValue ?? '1').trim().toLowerCase();
  if (raw === '' || raw === '1') return 1;
  if (raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === 'false' || raw === 'no' || raw === 'off' || raw === '0') return false;
  const asNumber = Number(raw);
  if (Number.isInteger(asNumber) && asNumber >= 0) return asNumber;
  return rawValue;
}

function resolveStaticRoot(baseDir = __dirname) {
  const defaultStaticRoot = path.join(baseDir, '..', 'public');
  const configuredStaticRoot = process.env.STATIC_DIR
    ? path.resolve(baseDir, '..', process.env.STATIC_DIR, 'public')
    : defaultStaticRoot;
  return fs.existsSync(configuredStaticRoot) ? configuredStaticRoot : defaultStaticRoot;
}

function createApp(options = {}) {
  const {
    globalLimiter,
    enforceIpBan,
    onAuthorizedRequestSeen,
    registerRoutes,
    routeDeps
  } = options;

  const app = express();
  app.disable('x-powered-by');
  const staticRoot = resolveStaticRoot(options.baseDir || __dirname);
  app.set('trust proxy', resolveTrustProxySetting(process.env.TRUST_PROXY));

  if (globalLimiter) {
    app.use(globalLimiter);
  }

  const defaultJsonParser = express.json({ limit: '512kb' });
  app.use((req, res, next) => {
    if (req.path === '/api/profile/avatar') return next();
    return defaultJsonParser(req, res, next);
  });

  app.use(async (req, res, next) => {
    if (typeof onAuthorizedRequestSeen === 'function') {
      try {
        await onAuthorizedRequestSeen(req);
      } catch {
        // Ignore heartbeat errors.
      }
    }
    next();
  });

  app.use(
    compression({
      level: 6,
      threshold: 1024,
      filter: (req, res) => {
        if (
          req.path.startsWith('/api/image-proxy')
          || req.path.startsWith('/api/suwayomi-image')
          || req.path.startsWith('/api/local-page')
        ) {
          return false;
        }
        return compression.filter(req, res);
      }
    })
  );

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https: http:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    );
    next();
  });

  if (enforceIpBan) {
    app.use('/api', enforceIpBan);
  }

  // Anti-scraping & anti-hotlink protection on /api
  const SCRAPER_UA_REGEX = /(tachiyomi|mihon|kotatsu|aniyomi|keiyoushi|paperback|aidoku|scrapy|python-requests|python-urllib|aiohttp|httpx|go-http-client|okhttp|dalvik|wget|libwww-perl|apache-httpclient|node-fetch|undici|axios\/|^curl\/|headlesschrome|phantomjs|slimerjs)/i;
  app.use('/api', (req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if (req.path === '/health') return next();

    const ua = String(req.headers['user-agent'] || '').trim();
    if (!ua || SCRAPER_UA_REGEX.test(ua)) {
      return res.status(403).json({ error: 'Acesso automatizado não permitido.' });
    }

    const isProtectedMediaOrReader =
      req.path.startsWith('/suwayomi-image')
      || req.path.startsWith('/image-proxy')
      || req.path.startsWith('/local-page')
      || req.path.startsWith('/chapters/');

    if (isProtectedMediaOrReader) {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return res.status(403).json({ error: 'Hotlink bloqueado.' });
      }

      const expectedHost = String(req.get('host') || '').trim().toLowerCase();
      const checkHeaderHost = (headerValue) => {
        if (!headerValue || !expectedHost) return true;
        try {
          return new URL(headerValue).host.toLowerCase() === expectedHost;
        } catch {
          return false;
        }
      };

      if (!checkHeaderHost(req.headers.origin) || !checkHeaderHost(req.headers.referer)) {
        return res.status(403).json({ error: 'Origem não autorizada.' });
      }
    }

    return next();
  });

  app.use(
    express.static(staticRoot, {
      etag: true,
      maxAge: '1d',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
          return;
        }

        const hasVersionQuery = Boolean(res.req?.query?.v);

        if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
          res.setHeader(
            'Cache-Control',
            hasVersionQuery
              ? 'public, max-age=604800, immutable'
              : 'public, max-age=300, stale-while-revalidate=86400'
          );
          return;
        }

        if (/\.(svg|png|jpe?g|webp|avif|woff2?)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
        }
      }
    })
  );

  if (typeof registerRoutes === 'function') {
    registerRoutes(app, routeDeps || {});
  }

  return {
    app,
    staticRoot
  };
}

module.exports = {
  createApp
};
