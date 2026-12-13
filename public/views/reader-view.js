import { state, els, assetPath } from '../state.js';
import { request, authHeaders } from '../services/request.js';
import { formatLanguageLabel, formatDateTime } from '../utils/format.js';
import { emptyHtml, buildNumberOptions, clearReaderImageObserver, showToast, observeLazyImages } from '../utils/dom.js';

let pageObserver = null;
let lastPageObserver = null;
let firstPageObserver = null;
let clickTimer = null;
let allowPrevChapterAutoLoad = false;
let lastImageFallbackToastAt = 0;
const READER_PAGE_BATCH_SIZE = 40;
const loadingPageBatches = new Set();
const fallbackPagesCache = new Map();
const preloadedImageUrls = new Set();

function extractSourcePrefix(chapterId) {
  const match = /^sw:([^:]+):/i.exec(String(chapterId || '').trim());
  return match ? `sw:${match[1]}:` : '';
}

function recordSourceFailover(workingChapterId, failedChapterIds = []) {
  const workingPrefix = extractSourcePrefix(workingChapterId);
  if (!state.reader._failedSourcePrefixes) {
    state.reader._failedSourcePrefixes = new Set();
  }
  (Array.isArray(failedChapterIds) ? failedChapterIds : []).forEach((id) => {
    const failedPrefix = extractSourcePrefix(id);
    if (failedPrefix && failedPrefix !== workingPrefix) {
      state.reader._failedSourcePrefixes.add(failedPrefix);
    }
  });
  if (workingPrefix) {
    state.reader._preferredSourcePrefix = workingPrefix;
    state.reader._failedSourcePrefixes.delete(workingPrefix);
  }
}

function preloadUpcomingPagedImages(currentPage) {
  const pages = Array.isArray(state.reader.pages) ? state.reader.pages : [];
  if (pages.length === 0) return;
  const targets = pages.filter((p) => {
    const idx = Number(p?.index);
    return idx > currentPage && idx <= currentPage + 3 && p?.url;
  });
  targets.forEach((p) => {
    const url = String(p.url || '').trim();
    if (!url || preloadedImageUrls.has(url)) return;
    if (preloadedImageUrls.size > 120) preloadedImageUrls.clear();
    preloadedImageUrls.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
  });
}

function findReaderChapterById(chapterId) {
  return (state.reader.chapters || []).find((chapter) => String(chapter.id) === String(chapterId)) || null;
}

export async function goToReaderPage(page) {
  const targetPage = Math.max(1, Number(page) || 1);
  if (state.reader.mode === 'paged' && targetPage > state.reader.pages.length) {
    const loaded = await loadReaderPagesThrough(state.reader.currentChapterId, targetPage);
    if (!loaded) {
      showToast('Could not load the selected page.');
      return;
    }
  }
  state.reader.currentPage = targetPage;
  state.reader._pageSlice = null;
  renderReaderContent();
  renderReaderOverlay();
  updateReaderState(state.reader.currentChapterId, targetPage);
}

function getChapterFallbackIds(chapterId) {
  const chapter = findReaderChapterById(chapterId);
  const altIds = Array.isArray(chapter?.alternativeIds) ? chapter.alternativeIds : [];
  const ordered = [String(chapterId)];
  altIds.forEach((id) => {
    const normalized = String(id || '').trim();
    if (!normalized) return;
    if (!ordered.includes(normalized)) ordered.push(normalized);
  });

  const preferredPrefix = String(state.reader._preferredSourcePrefix || '');
  const failedPrefixes = state.reader._failedSourcePrefixes instanceof Set
    ? state.reader._failedSourcePrefixes
    : new Set();

  if (!preferredPrefix && failedPrefixes.size === 0) return ordered;

  return ordered.slice().sort((a, b) => {
    const aPref = preferredPrefix && a.startsWith(preferredPrefix) ? 1 : 0;
    const bPref = preferredPrefix && b.startsWith(preferredPrefix) ? 1 : 0;
    if (aPref !== bPref) return bPref - aPref;

    const aFailed = failedPrefixes.has(extractSourcePrefix(a)) ? 1 : 0;
    const bFailed = failedPrefixes.has(extractSourcePrefix(b)) ? 1 : 0;
    if (aFailed !== bFailed) return aFailed - bFailed;
    return 0;
  });
}

async function fetchChapterPagesWithFallback(chapterId, offset = 0) {
  const chapter = findReaderChapterById(chapterId);
  const candidateIds = getChapterFallbackIds(chapterId);
  const primaryId = candidateIds[0] || String(chapterId);
  const alternatives = candidateIds.slice(1);

  const query = new URLSearchParams({
    offset: String(Math.max(0, Number(offset) || 0)),
    limit: String(READER_PAGE_BATCH_SIZE),
    minimal: '1'
  });
  if (alternatives.length > 0) {
    query.set('alternatives', alternatives.join(','));
  }
  if (state.reader.mangaId) {
    query.set('mangaId', String(state.reader.mangaId));
  }
  if (chapter?.chapterNumber) {
    query.set('chapterNumber', String(chapter.chapterNumber));
  }
  if (state.reader.sourceLanguage || chapter?.language) {
    query.set('lang', String(state.reader.sourceLanguage || chapter?.language));
  }

  const payload = await request(`/api/chapters/${encodeURIComponent(primaryId)}/pages?${query}`, {
    headers: authHeaders(false)
  });

  const resolvedChapterId = String(payload?.resolvedChapterId || primaryId);
  const usedFallback = Boolean(payload?.usedFallback) || resolvedChapterId !== String(chapterId);
  if (usedFallback || (Array.isArray(payload?.failedChapterIds) && payload.failedChapterIds.length > 0)) {
    recordSourceFailover(resolvedChapterId, payload?.failedChapterIds || []);
  }

  return {
    payload,
    resolvedChapterId,
    usedFallback
  };
}

function updateChapterPageMetadata(chapterId, payload, loadedCount) {
  const chapter = findReaderChapterById(chapterId);
  if (!chapter) return;
  chapter.pages = Math.max(Number(chapter.pages) || 0, Number(payload?.totalPages) || 0);
  chapter.loadedPages = Math.max(0, Number(loadedCount) || 0);
  chapter.hasMorePages = Boolean(payload?.hasMore);
}

async function getAlternativePageUrlCached(candidateId, pageIndex) {
  let cachedPages = fallbackPagesCache.get(candidateId);
  if (!cachedPages) {
    const query = new URLSearchParams({
      offset: '0',
      limit: '120',
      minimal: '1'
    });
    const payload = await request(
      `/api/chapters/${encodeURIComponent(candidateId)}/pages?${query}`,
      { headers: authHeaders(false), cacheTtlMs: 120000 }
    );
    cachedPages = Array.isArray(payload?.pages) ? payload.pages : [];
    if (cachedPages.length > 0) {
      if (fallbackPagesCache.size > 30) {
        const firstKey = fallbackPagesCache.keys().next().value;
        fallbackPagesCache.delete(firstKey);
      }
      fallbackPagesCache.set(candidateId, cachedPages);
    }
  }
  const replacement = cachedPages.find((page) => Number(page.index) === Number(pageIndex));
  return replacement?.url || '';
}

function attachReaderImageFallback(image, chapterId, pageIndex) {
  if (!image) return;
  image.addEventListener('error', () => {
    window.setTimeout(async () => {
      const chapter = findReaderChapterById(chapterId);
      if (!chapter) return;

      const tried = new Set(String(image.dataset.fallbackTried || '').split(',').filter(Boolean));
      let currentUrl = '';
      try {
        const parsedUrl = new URL(image.dataset.src || image.src || '', window.location.href);
        currentUrl = parsedUrl.searchParams.get('url') || parsedUrl.href;
      } catch {}
      const currentMatch = /\/manga\/([^/?#]+)\/chapter\/([^/?#]+)/i.exec(currentUrl);
      const failedId = currentMatch ? `sw:${currentMatch[1]}:${currentMatch[2]}` : '';
      if (failedId) {
        tried.add(failedId);
      }

      let lastError = null;
      for (const candidateId of getChapterFallbackIds(chapterId)) {
        if (tried.has(candidateId)) continue;
        tried.add(candidateId);
        image.dataset.fallbackTried = Array.from(tried).join(',');
        try {
          const replacementUrl = await getAlternativePageUrlCached(candidateId, pageIndex);
          if (!replacementUrl) continue;

          recordSourceFailover(candidateId, failedId ? [failedId] : []);
          image.dataset.src = replacementUrl;
          image.classList.remove('lazy-image-error');
          image.classList.add('lazy-image-loading');
          image.src = replacementUrl;
          return;
        } catch (error) {
          lastError = error;
        }
      }
      if (Date.now() - lastImageFallbackToastAt > 5000) {
        lastImageFallbackToastAt = Date.now();
        showToast(lastError
          ? `This page is unavailable from the configured sources: ${lastError.message}`
          : 'This page is unavailable from the configured sources.');
      }
    }, 0);
  });
}

function createScrollPageElement(chapterId, page) {
  const item = document.createElement('div');
  item.className = 'reader-scroll-item';
  item.id = `p${chapterId}-${page.index}`;
  item.dataset.index = String(page.index);
  item.dataset.chapterId = String(chapterId);

  const image = document.createElement('img');
  image.className = 'reader-scroll-image lazy-image';
  image.dataset.src = String(page.url || '');
  image.alt = `Page ${page.index}`;
  image.draggable = false;
  attachReaderImageFallback(image, chapterId, page.index);
  item.appendChild(image);
  return item;
}

function observeChapterPages(chapterWrap, { prepend = false } = {}) {
  chapterWrap.querySelectorAll('.reader-scroll-item').forEach((item) => pageObserver.observe(item));
  const edgeObserver = prepend ? firstPageObserver : lastPageObserver;
  const edgeSelector = prepend ? '.reader-scroll-item:first-child' : '.reader-scroll-item:last-child';
  els.readerCanvas.querySelectorAll(edgeSelector).forEach((item) => edgeObserver.unobserve(item));
  const edge = chapterWrap.querySelector(edgeSelector);
  if (edge) edgeObserver.observe(edge);
}

const READER_PREFS_STORAGE_KEY = 'quadroz_reader_prefs_v1';
const MIN_READER_ZOOM = 1;
const MAX_READER_ZOOM = 4;
const DOUBLE_TAP_ZOOM = 2.2;
let suppressPageObserverUntil = 0;

function loadReaderPrefs() {
  try {
    const raw = localStorage.getItem(READER_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveReaderPrefs() {
  try {
    localStorage.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify({
      fitMode: state.reader.fitMode || 'contain',
      direction: state.reader.direction || 'ltr',
      mode: state.reader.mode || 'paged'
    }));
  } catch {}
}

function applyReaderFitClass() {
  if (!els.readerView) return;
  const fit = state.reader.fitMode || 'contain';
  els.readerView.classList.remove('reader-fit-contain', 'reader-fit-width', 'reader-fit-height');
  els.readerView.classList.add(`reader-fit-${fit}`);
  if (els.readerFitSelect) els.readerFitSelect.value = fit;
}

function updateReaderZoomUI() {
  const zoomPct = Math.round((Number(state.reader.zoom) || 1) * 100);
  if (els.readerZoomResetBtn) {
    els.readerZoomResetBtn.textContent = `${zoomPct}%`;
  }
  if (els.readerZoomOutBtn) {
    els.readerZoomOutBtn.disabled = zoomPct <= Math.round(MIN_READER_ZOOM * 100);
  }
  if (els.readerZoomInBtn) {
    els.readerZoomInBtn.disabled = zoomPct >= Math.round(MAX_READER_ZOOM * 100);
  }
  if (els.readerView) {
    els.readerView.classList.toggle('reader-is-zoomed', (Number(state.reader.zoom) || 1) > 1.01);
  }
  renderReaderFloatingBadge();
}

function renderReaderFloatingBadge() {
  if (!els.readerFloatingBadge) return;
  const c = state.reader.chapters.find(i => String(i.id) === String(state.reader.currentChapterId));
  const total = Math.max(1, state.reader.totalPages || state.reader.pages.length);
  const zoom = Number(state.reader.zoom) || 1;
  const zoomText = zoom > 1.02 ? ` • ${Math.round(zoom * 100)}%` : '';
  els.readerFloatingBadge.textContent = `Cap. ${c?.number || c?.chapterNumber || '?'} • ${state.reader.currentPage}/${total}${zoomText}`;
}

function clampReaderPan(zoom, panX, panY) {
  if (zoom <= 1.01) return { panX: 0, panY: 0 };
  const canvas = els.readerCanvas;
  const img = document.querySelector('.reader-single-page');
  if (!canvas || !img) return { panX: 0, panY: 0 };

  const vw = canvas.clientWidth || window.innerWidth || 1;
  const vh = canvas.clientHeight || window.innerHeight || 1;
  const baseW = img.offsetWidth || vw;
  const baseH = img.offsetHeight || vh;

  const scaledW = baseW * zoom;
  const scaledH = baseH * zoom;
  const maxPanX = Math.max(0, (scaledW - vw) / 2);
  const maxPanY = Math.max(0, (scaledH - vh) / 2);

  return {
    panX: Math.max(-maxPanX, Math.min(maxPanX, panX)),
    panY: Math.max(-maxPanY, Math.min(maxPanY, panY))
  };
}

export function applyReaderTransform({ animate = false } = {}) {
  const zoom = Math.max(MIN_READER_ZOOM, Math.min(MAX_READER_ZOOM, Number(state.reader.zoom) || 1));
  state.reader.zoom = zoom;

  if (state.reader.mode === 'scroll') {
    const wraps = els.readerCanvas?.querySelectorAll('.reader-chapter-wrap') || [];
    const widthPct = Math.round(zoom * 100);
    wraps.forEach((wrap) => {
      if (zoom > 1.01) {
        wrap.style.setProperty('width', `${widthPct}%`, 'important');
        wrap.style.setProperty('max-width', 'none', 'important');
      } else {
        wrap.style.removeProperty('width');
        wrap.style.removeProperty('max-width');
      }
    });
    if (els.readerCanvas) {
      els.readerCanvas.classList.toggle('scroll-zoomed', zoom > 1.01);
    }
    updateReaderZoomUI();
    return;
  }

  const img = document.querySelector('.reader-single-page');
  const wrap = img?.closest('.reader-single-wrap');
  if (!img) {
    updateReaderZoomUI();
    return;
  }

  img._zoomScale = zoom;
  const clamped = clampReaderPan(zoom, Number(state.reader.panX) || 0, Number(state.reader.panY) || 0);
  state.reader.panX = clamped.panX;
  state.reader.panY = clamped.panY;

  img.style.transition = animate ? 'transform 0.2s cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
  img.style.transformOrigin = 'center center';

  if (zoom > 1.01) {
    img.style.transform = `translate3d(${clamped.panX.toFixed(1)}px, ${clamped.panY.toFixed(1)}px, 0) scale(${zoom.toFixed(3)})`;
    wrap?.classList.add('reader-zoomed');
  } else {
    wrap?.classList.remove('reader-zoomed');
    updateSlicePosition();
  }
  updateReaderZoomUI();
}

export function setReaderZoom(nextZoom, { focalClientX = null, focalClientY = null, animate = true } = {}) {
  const prevZoom = Number(state.reader.zoom) || 1;
  const clampedZoom = Math.max(MIN_READER_ZOOM, Math.min(MAX_READER_ZOOM, Number(nextZoom) || 1));

  if (state.reader.mode === 'scroll') {
    const canvas = els.readerCanvas;
    if (canvas && Math.abs(prevZoom - clampedZoom) > 0.001) {
      const rect = canvas.getBoundingClientRect();
      const fx = focalClientX !== null ? focalClientX : (rect.left + rect.width / 2);
      const fy = focalClientY !== null ? focalClientY : (rect.top + rect.height / 2);

      // Anchor to the exact .reader-scroll-item currently under (fx, fy)
      const items = Array.from(canvas.querySelectorAll('.reader-scroll-item'));
      let anchorEl = null;
      let bestDist = Infinity;
      for (const item of items) {
        const ir = item.getBoundingClientRect();
        if (ir.height <= 0) continue;
        if (fy >= ir.top && fy <= ir.bottom) {
          anchorEl = item;
          break;
        }
        const dist = Math.min(Math.abs(fy - ir.top), Math.abs(fy - ir.bottom));
        if (dist < bestDist) {
          bestDist = dist;
          anchorEl = item;
        }
      }

      let relX = 0.5;
      let relY = 0;
      if (anchorEl) {
        const ir = anchorEl.getBoundingClientRect();
        relX = ir.width > 0 ? Math.max(0, Math.min(1, (fx - ir.left) / ir.width)) : 0.5;
        relY = ir.height > 0 ? Math.max(0, Math.min(1, (fy - ir.top) / ir.height)) : 0;
      }

      suppressPageObserverUntil = Date.now() + 500;
      state.reader.zoom = clampedZoom;
      applyReaderTransform({ animate: false });

      if (anchorEl && anchorEl.isConnected) {
        const restoreAnchor = () => {
          if (!anchorEl.isConnected) return;
          const newIr = anchorEl.getBoundingClientRect();
          const currentPointX = newIr.left + relX * newIr.width;
          const currentPointY = newIr.top + relY * newIr.height;
          canvas.scrollLeft = Math.max(0, canvas.scrollLeft + (currentPointX - fx));
          canvas.scrollTop = Math.max(0, canvas.scrollTop + (currentPointY - fy));
        };
        restoreAnchor();
        requestAnimationFrame(restoreAnchor);
      }
      return;
    }
    state.reader.zoom = clampedZoom;
    applyReaderTransform({ animate });
    return;
  }

  if (clampedZoom <= 1.01) {
    state.reader.zoom = 1;
    state.reader.panX = 0;
    state.reader.panY = 0;
    applyReaderTransform({ animate });
    return;
  }

  const canvas = els.readerCanvas;
  if (canvas && focalClientX !== null && focalClientY !== null) {
    const rect = canvas.getBoundingClientRect();
    const dx = focalClientX - (rect.left + rect.width / 2);
    const dy = focalClientY - (rect.top + rect.height / 2);
    const ratio = clampedZoom / prevZoom;
    state.reader.panX = dx - (dx - (Number(state.reader.panX) || 0)) * ratio;
    state.reader.panY = dy - (dy - (Number(state.reader.panY) || 0)) * ratio;
  } else if (prevZoom > 0) {
    const ratio = clampedZoom / prevZoom;
    state.reader.panX = (Number(state.reader.panX) || 0) * ratio;
    state.reader.panY = (Number(state.reader.panY) || 0) * ratio;
  }

  state.reader.zoom = clampedZoom;
  applyReaderTransform({ animate });
}

export function zoomReaderBy(delta, focal = {}) {
  const current = Number(state.reader.zoom) || 1;
  const next = Math.round((current + delta) * 100) / 100;
  setReaderZoom(next, { ...focal, animate: true });
}

export function resetReaderZoom({ animate = true } = {}) {
  setReaderZoom(1, { animate });
}

export function setReaderFitMode(fitMode) {
  const valid = ['contain', 'width', 'height'].includes(fitMode) ? fitMode : 'contain';
  state.reader.fitMode = valid;
  saveReaderPrefs();
  applyReaderFitClass();
  resetReaderZoom({ animate: false });
  if (state.reader.mode === 'paged') {
    const img = document.querySelector('.reader-single-page');
    if (img && typeof window.__readerSliceSetup === 'function') {
      window.__readerSliceSetup(img, 0);
    }
  }
}

export function toggleReaderDirection() {
  state.reader.direction = state.reader.direction === 'rtl' ? 'ltr' : 'rtl';
  saveReaderPrefs();
  if (els.readerDirectionBtn) {
    els.readerDirectionBtn.textContent = state.reader.direction === 'rtl' ? 'Dir: Dir→Esq' : 'Dir: Esq→Dir';
  }
  showToast(state.reader.direction === 'rtl' ? 'Leitura: Direita → Esquerda (Mangá)' : 'Leitura: Esquerda → Direita');
}

export async function toggleReaderFullscreen() {
  try {
    if (!document.fullscreenElement) {
      await (els.readerView?.requestFullscreen?.() || document.documentElement.requestFullscreen?.());
    } else {
      await document.exitFullscreen?.();
    }
  } catch {
    showToast('Tela cheia não suportada neste navegador.');
  }
}

export async function goToNextChapter() {
  const idx = state.reader.chapters.findIndex(i => String(i.id) === String(state.reader.currentChapterId));
  if (idx >= 0 && idx < state.reader.chapters.length - 1) {
    const nextId = state.reader.chapters[idx + 1].id;
    resetReaderZoom({ animate: false });
    showToast('Carregando próximo capítulo...');
    await changeReaderChapter(nextId, 1);
  } else {
    showToast('Você já está no último capítulo.');
  }
}

export async function goToPreviousChapter() {
  const idx = state.reader.chapters.findIndex(i => String(i.id) === String(state.reader.currentChapterId));
  if (idx > 0) {
    const prevId = state.reader.chapters[idx - 1].id;
    resetReaderZoom({ animate: false });
    showToast('Carregando capítulo anterior...');
    await changeReaderChapter(prevId, 1);
  } else {
    showToast('Você já está no primeiro capítulo.');
  }
}

function getReaderViewportHeight() {
  return els.readerCanvas?.clientHeight || window.innerHeight || document.documentElement?.clientHeight || 0;
}

export function renderReaderOverlay() {
  const chapters = state.reader.chapters || [];
  const currentChapterId = state.reader.currentChapterId;
  const bookmarkChapterId = state.reader.bookmark?.chapterId;
  const currentIdx = chapters.findIndex(c => String(c.id) === String(currentChapterId));

  if (els.readerCommentsPanel) {
    els.readerCommentsPanel.classList.toggle('hidden', !state.reader.commentsOpen);
  }

  els.readerChapterSelect.innerHTML = chapters.map(c => {
    const isMarked = String(c.id) === String(bookmarkChapterId);
    return `<option value="${c.id}" ${String(c.id) === String(currentChapterId) ? 'selected' : ''}>${isMarked ? '[★] ' : ''}Cap. ${c.number || c.chapterNumber || '?'}</option>`;
  }).join('');

  const currentChapter = chapters[currentIdx];
  const total = Math.max(1, state.reader.totalPages || currentChapter?.pages || 1);
  els.readerPageSelect.innerHTML = buildNumberOptions(total, state.reader.currentPage, 'Pág.');

  if (els.readerPageSlider) {
    els.readerPageSlider.min = '1';
    els.readerPageSlider.max = String(total);
    els.readerPageSlider.value = String(Math.min(total, Math.max(1, state.reader.currentPage || 1)));
  }
  if (els.readerScrubberLabel) {
    els.readerScrubberLabel.textContent = `${state.reader.currentPage || 1} / ${total}`;
  }
  if (els.readerPrevChapterBtn) {
    els.readerPrevChapterBtn.disabled = currentIdx <= 0;
  }
  if (els.readerNextChapterBtn) {
    els.readerNextChapterBtn.disabled = currentIdx < 0 || currentIdx >= chapters.length - 1;
  }
  if (els.readerModeSelect) {
    els.readerModeSelect.value = state.reader.mode || 'paged';
  }
  if (els.readerDirectionBtn) {
    els.readerDirectionBtn.textContent = state.reader.direction === 'rtl' ? 'Dir: Dir→Esq' : 'Dir: Esq→Dir';
  }
  applyReaderFitClass();
  updateReaderZoomUI();

  const isChapterMarked = String(currentChapterId) === String(bookmarkChapterId);
  els.readerBookmarkBtn.textContent = isChapterMarked ? 'Desmarcar cap.' : 'Marcar cap.';
  els.readerBookmarkBtn.classList.toggle('btn-primary', isChapterMarked);

  renderReaderSubtitle();
}

export function toggleReaderOverlay(forceState = null) {
  state.reader.showOverlay = typeof forceState === 'boolean' ? forceState : !state.reader.showOverlay;
  els.readerOverlay?.classList.toggle('hidden', !state.reader.showOverlay);
  els.readerBottomBar?.classList.toggle('hidden', !state.reader.showOverlay);
  els.readerView?.classList.toggle('reader-overlay-visible', state.reader.showOverlay);
  if (state.reader.showOverlay) {
    renderReaderOverlay();
    if (els.readerChapterSelect) els.readerChapterSelect.value = state.reader.currentChapterId;
    if (els.readerPageSelect) els.readerPageSelect.value = state.reader.currentPage;
  }
}

export function renderReaderSubtitle() {
  const c = state.reader.chapters.find(i => String(i.id) === String(state.reader.currentChapterId));
  const total = Math.max(1, state.reader.totalPages || state.reader.pages.length);
  els.readerSubtitle.textContent = `Cap. ${c?.number || c?.chapterNumber || '?'} • Página ${state.reader.currentPage}/${total}`;
  if (els.readerPageSlider) {
    els.readerPageSlider.max = String(total);
    els.readerPageSlider.value = String(Math.min(total, Math.max(1, state.reader.currentPage || 1)));
  }
  if (els.readerScrubberLabel) {
    els.readerScrubberLabel.textContent = `${state.reader.currentPage || 1} / ${total}`;
  }
  renderReaderFloatingBadge();
}

function updateReaderState(chapterId, pageIndex) {
  let changed = false;
  
  if (chapterId && String(state.reader.currentChapterId) !== String(chapterId)) {
    state.reader.currentChapterId = chapterId;
    const chapter = findReaderChapterById(chapterId);
    const chapterWrap = Array.from(els.readerCanvas?.querySelectorAll('.reader-chapter-wrap') || [])
      .find((wrap) => String(wrap.dataset.chapterId) === String(chapterId));
    const domPageCount = chapterWrap ? chapterWrap.querySelectorAll('.reader-scroll-item').length : 0;
    if (chapterWrap && state.reader.mode === 'scroll') {
      state.reader.pages = Array.from(chapterWrap.querySelectorAll('.reader-scroll-item')).map((item) => ({
        index: Number(item.dataset.index),
        url: item.querySelector('img')?.dataset.src || ''
      }));
      chapter.loadedPages = Math.max(Number(chapter.loadedPages) || 0, domPageCount);
    }
    state.reader.totalPages = Math.max(1, Number(chapter?.pages) || 0, domPageCount);
    if (els.readerChapterSelect) els.readerChapterSelect.value = chapterId;
    if (state.reader.showOverlay) renderReaderOverlay();
    if (state.reader.mode === 'scroll') pruneFarChapters(chapterId);
    changed = true;
  }
  
  if (pageIndex !== undefined && state.reader.currentPage !== pageIndex) {
    state.reader.currentPage = pageIndex;
    if (els.readerPageSelect) els.readerPageSelect.value = pageIndex;
    changed = true;
  }

  if (changed) {
    renderReaderSubtitle();
    if (typeof state.reader.onPageChange === 'function') {
      state.reader.onPageChange();
    }
  }
}

function pruneFarChapters(activeChapterId) {
  const allWraps = els.readerCanvas.querySelectorAll('.reader-chapter-wrap');
  const chapterIds = state.reader.chapters.map(c => String(c.id));
  const activeIdx = chapterIds.indexOf(String(activeChapterId));
  if (activeIdx === -1) return;
  allWraps.forEach(wrap => {
    const cid = String(wrap.dataset.chapterId);
    const idx = chapterIds.indexOf(cid);
    if (Math.abs(idx - activeIdx) > 1) {
      wrap.remove();
    }
  });
}

function initScrollObservers() {
  if (pageObserver) pageObserver.disconnect();
  if (lastPageObserver) lastPageObserver.disconnect();
  if (firstPageObserver) firstPageObserver.disconnect();

  pageObserver = new IntersectionObserver((entries) => {
    if (Date.now() < suppressPageObserverUntil) return;
    const visibleEntries = entries
      .filter((entry) => entry.isIntersecting && entry.intersectionRatio > 0)
      .sort((a, b) => {
        const aTop = Math.abs(Number(a.boundingClientRect?.top) || 0);
        const bTop = Math.abs(Number(b.boundingClientRect?.top) || 0);
        if (aTop !== bTop) return aTop - bTop;
        return (Number(b.intersectionRatio) || 0) - (Number(a.intersectionRatio) || 0);
      });
    const targetEntry = visibleEntries[0];
    if (!targetEntry) return;
    const pageIndex = parseInt(targetEntry.target.dataset.index, 10);
    const chapterId = targetEntry.target.dataset.chapterId;
    if (Number.isInteger(pageIndex) && pageIndex > 0 && chapterId) {
      updateReaderState(chapterId, pageIndex);
    }
  }, { 
    threshold: [0.01, 0.1, 0.35],
    root: els.readerCanvas,
    rootMargin: '0px 0px -85% 0px'
  });

  lastPageObserver = new IntersectionObserver((entries) => {
    const entry = entries[0];
    if (entry && entry.isIntersecting && !state.reader.isLoadingNextChapter) {
      const chapterId = String(entry.target.dataset.chapterId || '');
      const chapter = findReaderChapterById(chapterId);
      if (chapter?.hasMorePages) {
        loadMoreScrollPages(chapterId);
        return;
      }

      const idx = state.reader.chapters.findIndex((item) => String(item.id) === chapterId);
      if (idx >= 0 && idx < state.reader.chapters.length - 1) {
        const nextChapterId = state.reader.chapters[idx + 1].id;
        if (!document.querySelector(`.reader-chapter-wrap[data-chapter-id="${nextChapterId}"]`)) {
          changeReaderChapter(nextChapterId, 1, true);
        }
      }
    }
  }, {
    root: els.readerCanvas,
    rootMargin: '1200px' 
  });

  firstPageObserver = new IntersectionObserver((entries) => {
    const entry = entries[0];
    if (entry && entry.isIntersecting && !state.reader.isLoadingPrevChapter && allowPrevChapterAutoLoad) {
      const chapterId = entry.target.dataset.chapterId;
      if (!chapterId) return;
      const idx = state.reader.chapters.findIndex(i => String(i.id) === String(chapterId));
      if (idx > 0) {
        const prevChapterId = state.reader.chapters[idx - 1].id;
        if (!document.querySelector(`.reader-chapter-wrap[data-chapter-id="${prevChapterId}"]`)) {
          prependChapterContent(prevChapterId);
        }
      }
    }
  }, {
    root: els.readerCanvas,
    rootMargin: '1200px 0px 0px 0px'
  });
}

export function renderReaderContent() {
  clearReaderImageObserver();
  if (pageObserver) pageObserver.disconnect();
  if (lastPageObserver) lastPageObserver.disconnect();
  if (firstPageObserver) firstPageObserver.disconnect();
  
  const pages = state.reader.pages;
  
  if (state.reader.mode === 'scroll') {
    els.readerCanvas.classList.remove('reader-paged-sliced');
    els.readerCanvas.classList.add('scroll-mode');
    els.readerView.classList.add('reader-mode-scroll');
    if (!pages.length) { els.readerCanvas.innerHTML = emptyHtml('No pages.'); return; }
    
    initScrollObservers();
    els.readerCanvas.innerHTML = ''; 
    appendChapterContent(state.reader.currentChapterId, pages);
    allowPrevChapterAutoLoad = false;
    state.reader.isLoadingPrevChapter = false;
    if (els.readerCanvas) {
      if (els.readerCanvas._readerScrollTrackHandler) {
        els.readerCanvas.removeEventListener('scroll', els.readerCanvas._readerScrollTrackHandler);
      }
      els.readerCanvas._readerScrollTrackHandler = () => {
        if (Number(els.readerCanvas.scrollTop) > 120) {
          allowPrevChapterAutoLoad = true;
        }
      };
      els.readerCanvas.addEventListener('scroll', els.readerCanvas._readerScrollTrackHandler, { passive: true });
    }

    if (els.readerCanvas._scrollClickHandler) {
      els.readerCanvas.removeEventListener('click', els.readerCanvas._scrollClickHandler);
      els.readerCanvas._scrollClickHandler = null;
    }

    applyReaderTransform({ animate: false });

    if (state.reader.currentPage > 1) {
      const targetPage = Number(state.reader.currentPage);
      const targetChapterId = String(state.reader.currentChapterId);
      const targetEl = document.getElementById(`p${targetChapterId}-${targetPage}`);
      if (targetEl) {
        suppressPageObserverUntil = Date.now() + 2200;

        // Eager-load target page and neighboring pages immediately
        for (let idx = Math.max(1, targetPage - 2); idx <= targetPage + 2; idx += 1) {
          const nearImg = document.querySelector(`#p${targetChapterId}-${idx} img[data-src]`);
          if (nearImg && nearImg.dataset.src && nearImg.src !== nearImg.dataset.src) {
            nearImg.src = nearImg.dataset.src;
          }
        }

        let userInteracted = false;
        const stopAnchoring = () => { userInteracted = true; };
        els.readerCanvas?.addEventListener('touchstart', stopAnchoring, { passive: true, once: true });
        els.readerCanvas?.addEventListener('wheel', stopAnchoring, { passive: true, once: true });

        const scrollToTarget = () => {
          if (userInteracted || !targetEl.isConnected) return;
          targetEl.scrollIntoView({ behavior: 'auto', block: 'start' });
        };

        // Re-anchor as images above targetPage finish loading
        const allItems = Array.from(els.readerCanvas?.querySelectorAll('.reader-scroll-item') || []);
        for (const item of allItems) {
          if (Number(item.dataset.index) <= targetPage) {
            const img = item.querySelector('img');
            if (img && !img.complete) {
              img.addEventListener('load', scrollToTarget, { once: true });
            }
          }
        }

        requestAnimationFrame(scrollToTarget);
        setTimeout(scrollToTarget, 150);
        setTimeout(scrollToTarget, 500);
        setTimeout(scrollToTarget, 1100);
      }
    }
  } else {
    els.readerCanvas.classList.remove('scroll-mode', 'scroll-zoomed', 'reader-paged-sliced');
    els.readerView.classList.remove('reader-mode-scroll');
    state.reader.zoom = 1;
    state.reader.panX = 0;
    state.reader.panY = 0;
    updateReaderZoomUI();
    allowPrevChapterAutoLoad = false;
    if (els.readerCanvas && els.readerCanvas._readerScrollTrackHandler) {
      els.readerCanvas.removeEventListener('scroll', els.readerCanvas._readerScrollTrackHandler);
      els.readerCanvas._readerScrollTrackHandler = null;
    }
    if (els.readerCanvas._scrollClickHandler) {
      els.readerCanvas.removeEventListener('click', els.readerCanvas._scrollClickHandler);
      els.readerCanvas._scrollClickHandler = null;
    }
    if (!pages.length) { els.readerCanvas.innerHTML = emptyHtml('No pages.'); return; }
    const p = pages.find(i => Number(i.index) === state.reader.currentPage) || pages[0];
    const currentIdx = pages.findIndex(i => Number(i.index) === Number(p.index));
    const prevPageObj = currentIdx > 0 ? pages[currentIdx - 1] : null;
    const nextPageObj = currentIdx >= 0 && currentIdx < pages.length - 1 ? pages[currentIdx + 1] : null;
    const isRtl = state.reader.direction === 'rtl';
    const leftPageObj = isRtl ? nextPageObj : prevPageObj;
    const rightPageObj = isRtl ? prevPageObj : nextPageObj;

    // Guarda slice atual (reseta ao trocar de pagina)
    if (!state.reader._pageSlice || state.reader._pageSlice.pageIndex !== state.reader.currentPage) {
      state.reader._pageSlice = { pageIndex: state.reader.currentPage, slice: 0, totalSlices: 0, maxOffset: 0 };
    }
    const requestedStartSlice = state.reader._pageSlice.slice;

    els.readerCanvas.innerHTML = `
      <div class="reader-paged-track">
        <div class="reader-paged-slot slot-left">
          ${leftPageObj ? `<img class="reader-adjacent-page" src="${leftPageObj.url}" draggable="false" />` : ''}
        </div>
        <div class="reader-paged-slot slot-curr">
          <div class="reader-single-wrap">
            <img class="reader-single-page" src="${p.url}" draggable="false" />
          </div>
        </div>
        <div class="reader-paged-slot slot-right">
          ${rightPageObj ? `<img class="reader-adjacent-page" src="${rightPageObj.url}" draggable="false" />` : ''}
        </div>
      </div>
    `;
    const wrap = els.readerCanvas.querySelector('.reader-single-wrap');
    const imgEl = els.readerCanvas.querySelector('.reader-single-page');

    attachReaderImageFallback(imgEl, state.reader.currentChapterId, p.index);
    preloadUpcomingPagedImages(Number(p.index) || state.reader.currentPage);

    const setupPageSlicing = (img, startSlice) => {
      if (!img || !img.isConnected) return;
      const vh = getReaderViewportHeight();
      const vw = els.readerCanvas?.clientWidth || window.innerWidth || 0;
      const natW = Number(img.naturalWidth) || 0;
      const natH = Number(img.naturalHeight) || 0;

      // Reset classes before measuring so we compute cleanly on resize too
      wrap?.classList.remove('reader-sliced');
      els.readerCanvas?.classList.remove('reader-paged-sliced');
      img.style.transform = '';
      wrap?.querySelector('.reader-slice-indicator')?.remove();

      if (vh <= 0 || vw <= 0 || natW <= 0 || natH <= 0) {
        state.reader._pageSlice = { pageIndex: state.reader.currentPage, slice: 0, totalSlices: 0, maxOffset: 0 };
        return;
      }

      const aspectRatio = natH / natW;
      const targetWidth = Math.min(vw, 920);
      const projectedHeight = targetWidth * aspectRatio;
      const verticalOverflow = projectedHeight - vh;
      const isLongVerticalPage = (aspectRatio >= 2.1 || (vw <= vh && aspectRatio > (vh / vw) * 1.15))
        && verticalOverflow > Math.max(40, vh * 0.12);

      if (!isLongVerticalPage) {
        state.reader._pageSlice = { pageIndex: state.reader.currentPage, slice: 0, totalSlices: 0, maxOffset: 0 };
        return;
      }

      // Activate top-aligned sliced layout, then measure actual rendered height
      wrap?.classList.add('reader-sliced');
      els.readerCanvas?.classList.add('reader-paged-sliced');

      const renderedHeight = img.getBoundingClientRect().height || img.clientHeight || projectedHeight;
      const maxOffset = Math.max(0, renderedHeight - vh);
      if (maxOffset <= Math.max(24, vh * 0.08)) {
        wrap?.classList.remove('reader-sliced');
        els.readerCanvas?.classList.remove('reader-paged-sliced');
        state.reader._pageSlice = { pageIndex: state.reader.currentPage, slice: 0, totalSlices: 0, maxOffset: 0 };
        return;
      }

      // Use ~12% overlap between slices so speech bubbles/panels at borders are never cut off
      const effectiveStep = Math.max(120, vh * 0.88);
      const totalSlices = Math.max(2, Math.ceil(maxOffset / effectiveStep) + 1);
      const resolvedSlice = startSlice === 'last'
        ? totalSlices - 1
        : Math.max(0, Math.min(Number(startSlice) || 0, totalSlices - 1));

      state.reader._pageSlice = {
        pageIndex: state.reader.currentPage,
        slice: resolvedSlice,
        totalSlices,
        maxOffset
      };
      updateSlicePosition();
      updateSliceIndicator();
    };

    window.__readerSliceSetup = setupPageSlicing;
    if (imgEl) {
      imgEl.addEventListener('load', () => setupPageSlicing(imgEl, requestedStartSlice));
      if (imgEl.complete && imgEl.naturalHeight > 0) {
        setupPageSlicing(imgEl, requestedStartSlice);
      }
    }

    if (window.__readerSliceResizeHandler) {
      window.removeEventListener('resize', window.__readerSliceResizeHandler);
    }
    window.__readerSliceResizeHandler = () => {
      if (state.reader.mode !== 'paged' || !imgEl?.isConnected) return;
      const currentSlice = state.reader._pageSlice?.slice || 0;
      setupPageSlicing(imgEl, currentSlice);
    };
    window.addEventListener('resize', window.__readerSliceResizeHandler, { passive: true });
    
    window.__readerSliceNext = () => {
      const s = state.reader._pageSlice;
      if (s.totalSlices > 1 && s.slice < s.totalSlices - 1) {
        s.slice++;
        updateSlicePosition();
        updateSliceIndicator();
      } else {
        goToNextPage();
      }
    };
    
    window.__readerSlicePrev = () => {
      const s = state.reader._pageSlice;
      if (s.totalSlices > 1 && s.slice > 0) {
        s.slice--;
        updateSlicePosition();
        updateSliceIndicator();
      } else {
        goToPreviousPage();
      }
    };
    
    // Interactions (tap, double-tap, pinch-zoom, pan, swipe) are handled by initReaderInteractions()
  }
}

function appendChapterContent(chapterId, pages, prepend = false) {
  const chapterWrap = document.createElement('div');
  chapterWrap.className = 'reader-chapter-wrap';
  chapterWrap.dataset.chapterId = chapterId;
  
  const chapterHeader = document.createElement('div');
  chapterHeader.className = 'reader-chapter-divider';
  const chapterInfo = state.reader.chapters.find(c => String(c.id) === String(chapterId));
  chapterHeader.textContent = `Chapter ${chapterInfo?.number || '?'}`;
  chapterWrap.appendChild(chapterHeader);
  
  const scrollWrap = document.createElement('div');
  scrollWrap.className = 'reader-scroll-wrap';
  pages.forEach((page) => scrollWrap.appendChild(createScrollPageElement(chapterId, page)));
  chapterWrap.appendChild(scrollWrap);
  
  if (prepend) {
    const canvas = els.readerCanvas;
    const firstChild = canvas.firstChild;
    const previousTop = canvas.scrollTop;
    const previousHeight = canvas.scrollHeight;
    canvas.insertBefore(chapterWrap, firstChild);
    const nextHeight = canvas.scrollHeight;
    canvas.scrollTop = previousTop + (nextHeight - previousHeight);
  } else {
    els.readerCanvas.appendChild(chapterWrap);
  }
  
  observeChapterPages(chapterWrap, { prepend });
  observeLazyImages(chapterWrap);
}

async function loadMoreScrollPages(chapterId) {
  const chapter = findReaderChapterById(chapterId);
  if (!chapter?.hasMorePages || loadingPageBatches.has(chapterId)) return;
  loadingPageBatches.add(chapterId);
  try {
    const offset = Math.max(0, Number(chapter.loadedPages) || 0);
    const { payload, resolvedChapterId } = await fetchChapterPagesWithFallback(chapterId, offset);
    if (!Array.isArray(payload.pages) || payload.pages.length === 0) {
      chapter.hasMorePages = false;
      return;
    }

    updateChapterPageMetadata(chapterId, payload, offset + payload.pages.length);
    const resolvedChapter = findReaderChapterById(resolvedChapterId);
    if (resolvedChapter && resolvedChapter !== chapter) {
      updateChapterPageMetadata(resolvedChapterId, payload, offset + payload.pages.length);
    }
    if (String(state.reader.currentChapterId) === String(chapterId)) {
      state.reader.pages = state.reader.pages.concat(payload.pages);
      state.reader.totalPages = Math.max(state.reader.totalPages, Number(payload.totalPages) || 0);
      if (state.reader.showOverlay) renderReaderOverlay();
    }

    const chapterWrap = Array.from(els.readerCanvas.querySelectorAll('.reader-chapter-wrap'))
      .find((wrap) => String(wrap.dataset.chapterId) === String(chapterId));
    const scrollWrap = chapterWrap?.querySelector('.reader-scroll-wrap');
    if (!scrollWrap) return;
    payload.pages.forEach((page) => scrollWrap.appendChild(createScrollPageElement(chapterId, page)));
    observeChapterPages(chapterWrap);
    observeLazyImages(chapterWrap);
  } catch (error) {
    showToast(`Error loading more pages: ${error.message}`);
  } finally {
    loadingPageBatches.delete(chapterId);
  }
}

async function prependChapterContent(chapterId) {
  if (state.reader.isLoadingPrevChapter) return;
  state.reader.isLoadingPrevChapter = true;
  try {
    const { payload: d } = await fetchChapterPagesWithFallback(chapterId);
    const newPages = d.pages || [];
    updateChapterPageMetadata(chapterId, d, newPages.length);
    const chapterWrap = document.createElement('div');
    chapterWrap.className = 'reader-chapter-wrap';
    chapterWrap.dataset.chapterId = chapterId;
    const chapterHeader = document.createElement('div');
    chapterHeader.className = 'reader-chapter-divider';
    const chapterInfo = state.reader.chapters.find(c => String(c.id) === String(chapterId));
    chapterHeader.textContent = `Chapter ${chapterInfo?.number || '?'}`;
    chapterWrap.appendChild(chapterHeader);
    const scrollWrap = document.createElement('div');
    scrollWrap.className = 'reader-scroll-wrap';
    newPages.forEach((page) => scrollWrap.appendChild(createScrollPageElement(chapterId, page)));
    chapterWrap.appendChild(scrollWrap);
    const canvas = els.readerCanvas;
    const prevScrollHeight = canvas.scrollHeight;
    canvas.insertBefore(chapterWrap, canvas.firstChild);
    canvas.scrollTop += canvas.scrollHeight - prevScrollHeight;
    observeChapterPages(chapterWrap, { prepend: true });
    observeLazyImages(chapterWrap);
  } catch (err) {
    showToast(`Error loading previous chapter: ${err.message}`);
  } finally {
    state.reader.isLoadingPrevChapter = false;
  }
}

function syncAdjacentSliceSlots(img, maxOffset) {
  const s = state.reader._pageSlice;
  if (!s || !img) return;
  const track = els.readerCanvas?.querySelector('.reader-paged-track');
  if (!track) return;

  const isRtl = state.reader.direction === 'rtl';
  const prevSlot = track.querySelector(isRtl ? '.slot-right' : '.slot-left');
  const nextSlot = track.querySelector(isRtl ? '.slot-left' : '.slot-right');
  const pages = state.reader.pages || [];
  const currentIdx = pages.findIndex(i => Number(i.index) === Number(state.reader.currentPage));
  const prevPageObj = currentIdx > 0 ? pages[currentIdx - 1] : null;
  const nextPageObj = currentIdx >= 0 && currentIdx < pages.length - 1 ? pages[currentIdx + 1] : null;
  const currentSrc = img.currentSrc || img.src || '';

  const renderSliceInSlot = (slot, targetSlice) => {
    if (!slot) return;
    const targetRatio = s.totalSlices > 1
      ? Math.min(1, Math.max(0, targetSlice / (s.totalSlices - 1)))
      : 0;
    const targetOffsetY = Math.round(targetRatio * maxOffset);
    slot.innerHTML = `
      <div class="reader-single-wrap reader-sliced">
        <img class="reader-single-page" src="${currentSrc}" draggable="false" style="transition:none;transform:${targetOffsetY > 0 ? `translateY(-${targetOffsetY}px)` : 'none'}" />
      </div>
    `;
  };

  const renderPageInSlot = (slot, pageObj) => {
    if (!slot) return;
    slot.innerHTML = pageObj
      ? `<img class="reader-adjacent-page" src="${pageObj.url}" draggable="false" />`
      : '';
  };

  if (s.totalSlices > 1 && s.slice > 0) {
    renderSliceInSlot(prevSlot, s.slice - 1);
  } else {
    renderPageInSlot(prevSlot, prevPageObj);
  }

  if (s.totalSlices > 1 && s.slice < s.totalSlices - 1) {
    renderSliceInSlot(nextSlot, s.slice + 1);
  } else {
    renderPageInSlot(nextSlot, nextPageObj);
  }
}

// Slicing de paginas longas no modo paged
function updateSlicePosition() {
  const s = state.reader._pageSlice;
  const img = document.querySelector('.reader-single-page');
  const indicator = document.querySelector('.reader-slice-indicator');
  if (!s || !img) return;
  const scale = img._zoomScale || 1;
  const vh = getReaderViewportHeight();
  const renderedHeight = img.getBoundingClientRect().height || img.clientHeight || 0;
  const maxOffset = Math.max(0, renderedHeight - vh, Number(s.maxOffset) || 0);
  const ratio = s.totalSlices > 1
    ? Math.min(1, Math.max(0, (Number(s.slice) || 0) / (s.totalSlices - 1)))
    : 0;
  const offsetY = s.totalSlices > 1 && scale === 1
    ? Math.round(ratio * maxOffset)
    : 0;
  img.style.transform = offsetY > 0 ? `translateY(-${offsetY}px)` : '';
  img.closest('.reader-single-wrap')?.classList.toggle('reader-zoomed', scale > 1);
  if (indicator && s.totalSlices > 1) indicator.textContent = `${s.slice + 1}/${s.totalSlices}`;
  if (scale <= 1.01 && s.totalSlices > 1) {
    syncAdjacentSliceSlots(img, maxOffset);
  }
}

function updateSliceIndicator() {
  const s = state.reader._pageSlice;
  if (!s || s.totalSlices <= 1) return;
  let indicator = document.querySelector('.reader-slice-indicator');
  if (!indicator) {
    indicator = document.createElement('div');
    indicator.className = 'reader-slice-indicator';
    document.querySelector('.reader-single-wrap')?.appendChild(indicator);
  }
  indicator.textContent = `${s.slice + 1}/${s.totalSlices}`;
}

async function loadReaderPagesThrough(chapterId, targetPage) {
  const chapter = findReaderChapterById(chapterId);
  if (!chapter) return false;
  while (state.reader.pages.length < targetPage && chapter.hasMorePages) {
    const offset = Math.max(state.reader.pages.length, Number(chapter.loadedPages) || 0);
    const { payload } = await fetchChapterPagesWithFallback(chapterId, offset);
    if (!Array.isArray(payload.pages) || payload.pages.length === 0) {
      chapter.hasMorePages = false;
      break;
    }
    state.reader.pages = state.reader.pages.concat(payload.pages);
    updateChapterPageMetadata(chapterId, payload, offset + payload.pages.length);
    state.reader.totalPages = Math.max(state.reader.totalPages, Number(payload.totalPages) || 0);
  }
  return state.reader.pages.some((page) => Number(page.index) === Number(targetPage));
}

let isTurningPage = false;

export async function goToNextPage() {
  if (isTurningPage) return;
  isTurningPage = true;
  try {
    // Modo paged com slices: avanca slice antes de trocar pagina
    const s = state.reader._pageSlice;
    if (state.reader.mode === 'paged' && s && s.totalSlices > 1 && s.slice < s.totalSlices - 1) {
      s.slice++;
      updateSlicePosition();
      updateSliceIndicator();
      return;
    }

    const total = state.reader.totalPages || state.reader.pages.length;
    if (state.reader.currentPage < total) {
      const nextPage = state.reader.currentPage + 1;
      if (nextPage > state.reader.pages.length) {
        const loaded = await loadReaderPagesThrough(state.reader.currentChapterId, nextPage);
        if (!loaded) {
          showToast('Could not load the next page.');
          return;
        }
      }
      state.reader.currentPage = nextPage;
      if (state.reader.mode === 'paged') {
        state.reader._pageSlice = null;
        renderReaderContent();
      } else {
        const el = document.getElementById(`p${state.reader.currentChapterId}-${state.reader.currentPage}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      updateReaderState(state.reader.currentChapterId, state.reader.currentPage);
    } else {
      const idx = state.reader.chapters.findIndex(i => String(i.id) === String(state.reader.currentChapterId));
      if (idx < state.reader.chapters.length - 1) {
        const nextId = state.reader.chapters[idx + 1].id;
        if (state.reader.mode === 'scroll') {
          const nextElem = document.getElementById(`p${nextId}-1`);
          if (nextElem) nextElem.scrollIntoView({ behavior: 'smooth', block: 'start' });
          else await changeReaderChapter(nextId, 1, true);
        } else {
          showToast('Carregando próximo capítulo...');
          await changeReaderChapter(nextId, 1);
        }
      } else {
        showToast('Fim do mangá. Não há próximo capítulo.');
      }
    }
  } finally {
    isTurningPage = false;
  }
}

export async function goToPreviousPage() {
  if (isTurningPage) return;
  isTurningPage = true;
  try {
    // Modo paged com slices: volta slice antes de trocar pagina
    const s = state.reader._pageSlice;
    if (state.reader.mode === 'paged' && s && s.totalSlices > 1 && s.slice > 0) {
      s.slice--;
      updateSlicePosition();
      updateSliceIndicator();
      return;
    }
    if (state.reader.currentPage > 1) {
      state.reader.currentPage--;
      if (state.reader.mode === 'paged') {
        state.reader._pageSlice = { pageIndex: state.reader.currentPage, slice: 'last', totalSlices: 0, maxOffset: 0 };
        renderReaderContent();
      } else {
        const el = document.getElementById(`p${state.reader.currentChapterId}-${state.reader.currentPage}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      updateReaderState(state.reader.currentChapterId, state.reader.currentPage);
    } else {
      const idx = state.reader.chapters.findIndex(i => String(i.id) === String(state.reader.currentChapterId));
      if (idx > 0) {
        const prevId = state.reader.chapters[idx - 1].id;
        const prevChapter = state.reader.chapters[idx - 1];
        const prevLastPage = prevChapter?.pages || 1;
        if (state.reader.mode === 'scroll') {
          const prevElem = document.getElementById(`p${prevId}-${prevLastPage}`);
          if (prevElem) prevElem.scrollIntoView({ behavior: 'smooth', block: 'start' });
          else await changeReaderChapter(prevId, prevLastPage, true, true);
        } else {
          await changeReaderChapter(prevId, prevLastPage);
        }
      }
    }
  } finally {
    isTurningPage = false;
  }
}

export function handleReaderClick() {
  if (clickTimer) return;
  clickTimer = setTimeout(() => {
    clickTimer = null;
    toggleReaderOverlay();
  }, 250);
}

let lastDoubleTapExecAt = 0;

// Double-tap / double-click zoom no local clicado (paged e scroll)
export function handleReaderDoubleTap(e) {
  const now = Date.now();
  if (now - lastDoubleTapExecAt < 180) return;
  lastDoubleTapExecAt = now;

  const currentZoom = Number(state.reader.zoom) || 1;
  const clientX = typeof e?.clientX === 'number' ? e.clientX : null;
  const clientY = typeof e?.clientY === 'number' ? e.clientY : null;
  if (currentZoom > 1.05) {
    resetReaderZoom({ animate: true });
  } else {
    setReaderZoom(DOUBLE_TAP_ZOOM, {
      focalClientX: clientX,
      focalClientY: clientY,
      animate: true
    });
  }
}

let readerInteractionsBound = false;

export function initReaderInteractions() {
  if (readerInteractionsBound || !els.readerCanvas) return;
  readerInteractionsBound = true;

  const canvas = els.readerCanvas;
  let singleTapTimer = null;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  // Touch state
  let touchMode = 'none'; // 'none' | 'tap-or-swipe' | 'swipe' | 'pan' | 'pinch'
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchLastX = 0;
  let touchLastY = 0;
  let touchMoved = false;
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let pinchLastMidX = 0;
  let pinchLastMidY = 0;

  // Mouse drag state (desktop pan when zoomed, or swipe-to-turn when not zoomed)
  let mouseDown = false;
  let mouseMode = 'none'; // 'none' | 'pan' | 'swipe'
  let mouseDragging = false;
  let mouseStartX = 0;
  let mouseStartY = 0;
  let mouseStartTime = 0;
  let mouseLastX = 0;
  let mouseLastY = 0;
  let suppressNextClick = false;
  let isAnimatingSwipe = false;

  const setTrackOffset = (dx, { animate = false } = {}) => {
    const track = canvas.querySelector('.reader-paged-track');
    if (!track) return;
    track.style.transition = animate ? 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
    track.style.transform = dx === 0 ? '' : `translate3d(${dx.toFixed(1)}px, 0, 0)`;
  };

  const finishHorizontalSwipe = (dx, elapsedMs) => {
    const vw = canvas.clientWidth || window.innerWidth || 360;
    const velocity = Math.abs(dx) / Math.max(16, elapsedMs);
    const shouldTurn = Math.abs(dx) > vw * 0.2 || (Math.abs(dx) > 35 && velocity > 0.35);
    const isRtl = state.reader.direction === 'rtl';

    if (!shouldTurn) {
      setTrackOffset(0, { animate: true });
      return;
    }

    const goNext = dx < 0 ? !isRtl : isRtl;
    const targetOffset = dx < 0 ? -vw : vw;
    const startPage = state.reader.currentPage;
    const startChapterId = state.reader.currentChapterId;
    const startSlice = state.reader._pageSlice?.slice ?? 0;
    isAnimatingSwipe = true;
    setTrackOffset(targetOffset, { animate: true });

    setTimeout(async () => {
      try {
        if (goNext) {
          await goToNextPage();
        } else {
          await goToPreviousPage();
        }
        const samePage = state.reader.currentPage === startPage && String(state.reader.currentChapterId) === String(startChapterId);
        const sliceChanged = samePage && (state.reader._pageSlice?.slice ?? 0) !== startSlice;
        if (sliceChanged) {
          // Seamless swap: incoming slice matches new current slice, reset track without animation
          setTrackOffset(0, { animate: false });
        } else if (samePage) {
          setTrackOffset(0, { animate: true });
        }
      } finally {
        isAnimatingSwipe = false;
      }
    }, 220);
  };

  const handleSingleOrDoubleTap = (clientX, clientY) => {
    const now = Date.now();
    const isDoubleTap = (now - lastTapTime) < 340 && Math.hypot(clientX - lastTapX, clientY - lastTapY) < 56;
    if (isDoubleTap) {
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      lastTapTime = 0;
      handleReaderDoubleTap({ clientX, clientY });
    } else {
      lastTapTime = now;
      lastTapX = clientX;
      lastTapY = clientY;
      clearTimeout(singleTapTimer);
      singleTapTimer = setTimeout(() => {
        singleTapTimer = null;
        triggerZoneTap(clientX);
      }, 270);
    }
  };

  const triggerZoneTap = (clientX) => {
    const zoom = Number(state.reader.zoom) || 1;
    if (state.reader.mode === 'scroll' || zoom > 1.05) {
      toggleReaderOverlay();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const relX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
    const isRtl = state.reader.direction === 'rtl';

    if (relX < 0.25) {
      if (isRtl) goToNextPage();
      else goToPreviousPage();
    } else if (relX > 0.75) {
      if (isRtl) goToPreviousPage();
      else goToNextPage();
    } else {
      toggleReaderOverlay();
    }
  };

  const getTouchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

  canvas.addEventListener('touchstart', (e) => {
    if (isAnimatingSwipe) return;
    if (e.target.closest('a,button,select,option,input,textarea')) return;

    if (e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      touchMode = 'pinch';
      touchMoved = true;
      canvas.classList.add('reader-pinching');
      setTrackOffset(0, { animate: false });
      pinchStartDist = Math.max(10, getTouchDist(e.touches[0], e.touches[1]));
      pinchStartZoom = Number(state.reader.zoom) || 1;
      pinchLastMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      pinchLastMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      return;
    }

    if (e.touches.length === 1) {
      const t = e.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchStartTime = Date.now();
      touchLastX = t.clientX;
      touchLastY = t.clientY;
      touchMoved = false;
      const zoom = Number(state.reader.zoom) || 1;
      touchMode = (state.reader.mode === 'paged' && zoom > 1.05) ? 'pan' : 'tap-or-swipe';
    }
  }, { passive: false });

  canvas.addEventListener('touchmove', (e) => {
    if (isAnimatingSwipe) return;

    if (touchMode === 'pinch' && e.touches.length === 2) {
      e.preventDefault();
      const dist = getTouchDist(e.touches[0], e.touches[1]);
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const targetZoom = Math.max(MIN_READER_ZOOM, Math.min(MAX_READER_ZOOM, pinchStartZoom * (dist / pinchStartDist)));

      if (state.reader.mode === 'paged') {
        const dx = midX - pinchLastMidX;
        const dy = midY - pinchLastMidY;
        state.reader.panX = (Number(state.reader.panX) || 0) + dx;
        state.reader.panY = (Number(state.reader.panY) || 0) + dy;
      }
      setReaderZoom(targetZoom, { focalClientX: midX, focalClientY: midY, animate: false });
      pinchLastMidX = midX;
      pinchLastMidY = midY;
      return;
    }

    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const dxTotal = t.clientX - touchStartX;
    const dyTotal = t.clientY - touchStartY;
    const distTotal = Math.hypot(dxTotal, dyTotal);
    if (distTotal > 18) {
      touchMoved = true;
    }

    if (touchMode === 'pan' && state.reader.mode === 'paged' && (Number(state.reader.zoom) || 1) > 1.05) {
      if (distTotal > 6) {
        touchMoved = true;
        if (e.cancelable) e.preventDefault();
        const dx = t.clientX - touchLastX;
        const dy = t.clientY - touchLastY;
        state.reader.panX = (Number(state.reader.panX) || 0) + dx;
        state.reader.panY = (Number(state.reader.panY) || 0) + dy;
        applyReaderTransform({ animate: false });
      }
    } else if (touchMode === 'tap-or-swipe' && state.reader.mode === 'paged' && (Number(state.reader.zoom) || 1) <= 1.05) {
      if (Math.abs(dxTotal) > 16 && Math.abs(dxTotal) > Math.abs(dyTotal) * 1.15) {
        touchMode = 'swipe';
        touchMoved = true;
        if (e.cancelable) e.preventDefault();
        setTrackOffset(dxTotal, { animate: false });
      }
    } else if (touchMode === 'swipe') {
      if (e.cancelable) e.preventDefault();
      setTrackOffset(dxTotal, { animate: false });
    }

    touchLastX = t.clientX;
    touchLastY = t.clientY;
  }, { passive: false });

  canvas.addEventListener('touchend', (e) => {
    if (touchMode === 'pinch') {
      if (e.touches.length < 2) {
        touchMode = 'none';
        canvas.classList.remove('reader-pinching');
        if ((Number(state.reader.zoom) || 1) < 1.06) {
          resetReaderZoom({ animate: true });
        }
      }
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 350);
      return;
    }

    if (touchMode === 'swipe' && e.changedTouches.length === 1) {
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStartX;
      const elapsed = Date.now() - touchStartTime;
      touchMode = 'none';
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 350);
      finishHorizontalSwipe(dx, elapsed);
      return;
    }

    if (touchMode === 'pan') {
      const t = e.changedTouches[0];
      touchMode = 'none';
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 350);
      if (!touchMoved && t) {
        handleSingleOrDoubleTap(t.clientX, t.clientY);
      }
      return;
    }

    if (touchMode === 'tap-or-swipe' && e.changedTouches.length === 1) {
      const t = e.changedTouches[0];
      touchMode = 'none';
      if (!touchMoved) {
        suppressNextClick = true;
        setTimeout(() => { suppressNextClick = false; }, 350);
        handleSingleOrDoubleTap(t.clientX, t.clientY);
      }
    }
  }, { passive: true });

  canvas.addEventListener('touchcancel', () => {
    canvas.classList.remove('reader-pinching');
    if (touchMode === 'swipe') setTrackOffset(0, { animate: true });
    touchMode = 'none';
  }, { passive: true });

  // Desktop mouse pan (when zoomed) or swipe-to-turn (paged mode when not zoomed)
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || isAnimatingSwipe) return;
    if (e.target.closest('a,button,select,option,input,textarea')) return;
    const zoom = Number(state.reader.zoom) || 1;
    if (zoom > 1.05) {
      mouseDown = true;
      mouseMode = 'pan';
    } else if (state.reader.mode === 'paged') {
      mouseDown = true;
      mouseMode = 'swipe';
    } else {
      return;
    }
    mouseDragging = false;
    mouseStartX = e.clientX;
    mouseStartY = e.clientY;
    mouseStartTime = Date.now();
    mouseLastX = e.clientX;
    mouseLastY = e.clientY;
  });

  window.addEventListener('mousemove', (e) => {
    if (!mouseDown) return;
    const dx = e.clientX - mouseLastX;
    const dy = e.clientY - mouseLastY;
    const dxTotal = e.clientX - mouseStartX;
    const dyTotal = e.clientY - mouseStartY;
    if (!mouseDragging && Math.hypot(dxTotal, dyTotal) > 10) {
      mouseDragging = true;
      canvas.classList.add('reader-dragging');
    }
    if (mouseDragging && mouseMode === 'pan') {
      if (state.reader.mode === 'scroll') {
        canvas.scrollLeft -= dx;
        canvas.scrollTop -= dy;
      } else {
        state.reader.panX = (Number(state.reader.panX) || 0) + dx;
        state.reader.panY = (Number(state.reader.panY) || 0) + dy;
        applyReaderTransform({ animate: false });
      }
    } else if (mouseMode === 'swipe' && mouseDragging) {
      setTrackOffset(dxTotal, { animate: false });
    }
    mouseLastX = e.clientX;
    mouseLastY = e.clientY;
  });

  window.addEventListener('mouseup', (e) => {
    if (!mouseDown) return;
    const mode = mouseMode;
    const wasDragging = mouseDragging;
    const dxTotal = e.clientX - mouseStartX;
    const elapsed = Date.now() - mouseStartTime;
    mouseDown = false;
    mouseMode = 'none';
    mouseDragging = false;
    canvas.classList.remove('reader-dragging');
    if (wasDragging) {
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 120);
      if (mode === 'swipe') {
        finishHorizontalSwipe(dxTotal, elapsed);
      }
    }
  });

  // Desktop single click & double click
  canvas.addEventListener('click', (e) => {
    if (suppressNextClick) return;
    if (e.target.closest('a,button,select,option,input,textarea')) return;
    if (e.detail >= 2) {
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      lastTapTime = 0;
      handleReaderDoubleTap(e);
      return;
    }
    handleSingleOrDoubleTap(e.clientX, e.clientY);
  });

  canvas.addEventListener('dblclick', (e) => {
    if (suppressNextClick) return;
    if (e.target.closest('a,button,select,option,input,textarea')) return;
    clearTimeout(singleTapTimer);
    singleTapTimer = null;
    lastTapTime = 0;
    handleReaderDoubleTap(e);
  });

  // Desktop Ctrl + Wheel (and trackpad pinch) zoom
  canvas.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.2 : -0.2;
    zoomReaderBy(step, { focalClientX: e.clientX, focalClientY: e.clientY });
  }, { passive: false });

  // Desktop keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (state.view !== 'reader') return;
    const tag = String(document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;

    const isRtl = state.reader.direction === 'rtl';

    if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      if (isRtl) goToPreviousPage();
      else goToNextPage();
    } else if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') {
      e.preventDefault();
      if (isRtl) goToNextPage();
      else goToPreviousPage();
    } else if (e.key === ' ') {
      e.preventDefault();
      if (state.reader.mode === 'scroll') {
        const delta = Math.round((canvas.clientHeight || window.innerHeight) * 0.85);
        canvas.scrollBy({ top: e.shiftKey ? -delta : delta, behavior: 'smooth' });
      } else if (e.shiftKey) {
        goToPreviousPage();
      } else {
        goToNextPage();
      }
    } else if (e.key === ']' || e.key === 'PageDown') {
      e.preventDefault();
      goToNextChapter();
    } else if (e.key === '[' || e.key === 'PageUp') {
      e.preventDefault();
      goToPreviousChapter();
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomReaderBy(0.35);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      zoomReaderBy(-0.35);
    } else if (e.key === '0') {
      e.preventDefault();
      resetReaderZoom({ animate: true });
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      toggleReaderFullscreen();
    } else if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      state.reader.mode = state.reader.mode === 'scroll' ? 'paged' : 'scroll';
      saveReaderPrefs();
      if (els.readerModeSelect) els.readerModeSelect.value = state.reader.mode;
      renderReaderContent();
      showToast(state.reader.mode === 'scroll' ? 'Modo: Rolagem vertical' : 'Modo: Página única');
    } else if (e.key === 'Escape') {
      if (state.reader.commentsOpen) {
        state.reader.commentsOpen = false;
        renderReaderOverlay();
      } else if ((Number(state.reader.zoom) || 1) > 1.05) {
        resetReaderZoom({ animate: true });
      } else if (state.reader.showOverlay) {
        toggleReaderOverlay(false);
      }
    }
  });
}

export async function changeReaderChapter(id, page = 1, append = false, prepend = false) {
  if (append && state.reader.isLoadingNextChapter) return;
  try {
    if (append) state.reader.isLoadingNextChapter = true;
    else state.reader.currentChapterId = id;
    const { payload: d, resolvedChapterId, usedFallback } = await fetchChapterPagesWithFallback(id);
    const newPages = d.pages || [];
    const newTotal = d.totalPages || newPages.length;
    updateChapterPageMetadata(id, d, newPages.length);

    const requestedChapter = findReaderChapterById(id);
    if (requestedChapter) {
      requestedChapter.pages = Math.max(1, Number(requestedChapter.pages) || 0, Number(newTotal) || 0);
    }
    if (resolvedChapterId) {
      const resolvedChapter = findReaderChapterById(resolvedChapterId);
      if (resolvedChapter) {
        updateChapterPageMetadata(resolvedChapterId, d, newPages.length);
        resolvedChapter.pages = Math.max(1, Number(resolvedChapter.pages) || 0, Number(newTotal) || 0);
      }
    }

    if (append && state.reader.mode === 'scroll') {
      appendChapterContent(id, newPages, prepend);
    } else {
      state.reader.pages = newPages;
      state.reader.totalPages = newTotal;
      if (page > newPages.length) {
        await loadReaderPagesThrough(id, page);
      }
      state.reader.currentPage = Math.min(page, state.reader.totalPages);
      renderReaderContent(); 
    }
    if (usedFallback) {
      const fallbackChapter = findReaderChapterById(resolvedChapterId);
      const fallbackLabel = fallbackChapter?.sourceName || fallbackChapter?.sourceId || 'alternative source';
      showToast(`Chapter loaded from fallback source: ${fallbackLabel}`);
    }
    if (typeof state.reader.onPageChange === 'function') {
      state.reader.onPageChange();
    }
    if (state.reader.showOverlay) renderReaderOverlay();
    else renderReaderSubtitle();
    await loadReaderComments();
  } catch (err) {
    showToast(`Error loading pages: ${err.message}`);
    if (!append) {
      state.reader.pages = [];
      renderReaderContent();
    }
  } finally {
    state.reader.isLoadingNextChapter = false;
  }
}

export function getCurrentReaderChapter() {
  return state.reader.chapters.find(c => String(c.id) === String(state.reader.currentChapterId));
}

export async function openReader(cfg, o = {}) {
  const isDifferentManga = Number(state.reader.mangaId) !== Number(cfg.mangaId);
  const savedPrefs = loadReaderPrefs();
  Object.assign(state.reader, cfg);
  if (savedPrefs.fitMode) state.reader.fitMode = savedPrefs.fitMode;
  if (savedPrefs.direction) state.reader.direction = savedPrefs.direction;
  if (savedPrefs.mode && !cfg.mode) state.reader.mode = savedPrefs.mode;
  state.reader.zoom = 1;
  state.reader.panX = 0;
  state.reader.panY = 0;

  if (isDifferentManga) {
    state.reader._preferredSourcePrefix = '';
    state.reader._failedSourcePrefixes = new Set();
    fallbackPagesCache.clear();
  }
  state.reader.onPageChange = o.onPageChange || null;
  els.readerTitle.textContent = cfg.title;
  o.goToView?.('reader');
  initReaderInteractions();
  applyReaderFitClass();
  updateReaderZoomUI();
  
  // Sync bookmark if not present
  if (!state.reader.bookmark) {
    try {
      const d = await request(`/api/bookmarks/${cfg.mangaId}`, { headers: authHeaders() });
      state.reader.bookmark = d.bookmark;
    } catch (e) {
      console.warn('[openReader] Falha ao carregar marcador:', e);
    }
  }

  await changeReaderChapter(cfg.chapterId, cfg.page);
  await loadReaderComments();
}

export async function toggleCurrentBookmark() {
  const currentChapterId = state.reader.currentChapterId;
  const isMarked = String(state.reader.bookmark?.chapterId) === String(currentChapterId);
  if (isMarked) {
    await request(`/api/bookmarks/${state.reader.mangaId}`, { method: 'DELETE', headers: authHeaders() });
    state.reader.bookmark = null;
    if (state.details.manga) state.details.manga.bookmark = null;
    showToast('Chapter bookmark removed.');
  } else {
    const chapterNum = state.reader.chapters.find(c => String(c.id) === String(currentChapterId))?.chapterNumber || 0;
    const d = await request(`/api/bookmarks/${state.reader.mangaId}`, { method: 'PUT', headers: authHeaders(), body: JSON.stringify({ chapterId: currentChapterId, chapterNumber: chapterNum, pageIndex: state.reader.currentPage }) });
    state.reader.bookmark = d.bookmark;
    if (state.details.manga) state.details.manga.bookmark = d.bookmark;
    showToast('Chapter bookmarked.');
  }
  renderReaderOverlay();
}
export function setReplyingToComment(commentId, username) {
  state.reader.replyingTo = commentId ? { id: Number(commentId), username: String(username || '') } : null;
  renderCommentReplyBanner();
  if (commentId && els.commentInput) {
    els.commentInput.focus();
  }
}

function renderCommentReplyBanner() {
  const form = els.commentForm || els.commentInput?.closest('form');
  if (!form) return;
  let banner = document.getElementById('readerCommentReplyBanner');
  const replyingTo = state.reader.replyingTo;
  if (!replyingTo) {
    banner?.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'readerCommentReplyBanner';
    banner.className = 'inline-tools';
    banner.style.cssText = 'justify-content:space-between;margin-bottom:6px;padding:4px 8px;border-radius:6px;background:rgba(37,99,235,0.18);font-size:0.85rem;';
    form.insertBefore(banner, form.firstChild);
  }
  banner.innerHTML = `
    <span>↪ Respondendo a <strong>${escapeHtml(replyingTo.username || 'usuário')}</strong></span>
    <button type="button" class="btn btn-sm" data-action="cancel-reply-reader-comment">Cancelar</button>
  `;
}

export async function handleCommentSubmit(e) {
  e.preventDefault();
  const body = els.commentInput.value.trim();
  const lang = els.commentLanguageSelect.value;
  if (!body) return;

  try {
    const payload = {
      mangaId: state.reader.mangaId,
      body,
      language: lang
    };
    if (state.reader.replyingTo?.id) {
      payload.parentCommentId = state.reader.replyingTo.id;
    }

    await request(`/api/chapters/${encodeURIComponent(state.reader.currentChapterId)}/comments`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });
    els.commentInput.value = '';
    setReplyingToComment(null, '');
    showToast('Comment posted!');
    await loadReaderComments();
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
}

export async function loadReaderComments() {
  if (!state.reader.currentChapterId) return;
  const lang = state.reader.commentsLanguageFilter || 'all';
  try {
    const d = await request(
      `/api/chapters/${encodeURIComponent(state.reader.currentChapterId)}/comments?language=${encodeURIComponent(lang)}`,
      { headers: authHeaders(false), skipCache: true }
    );
    state.reader.comments = d.comments || [];
    renderReaderComments();
  } catch (err) {
    console.error('Failed to load comments:', err);
  }
}

export async function handleDeleteReaderComment(commentId) {
  const id = Number(commentId);
  if (!Number.isInteger(id)) return;
  try {
    await request(`/api/comments/${id}`, {
      method: 'DELETE',
      headers: authHeaders(false)
    });
    showToast('Comment deleted.');
    await loadReaderComments();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`);
  }
}

export async function handleReportReaderComment(commentId, reason, details = '') {
  const id = Number(commentId);
  if (!Number.isInteger(id) || !reason) return;
  try {
    await request(`/api/comments/${id}/report`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ reason, details })
    });
    showToast('Comment reported.');
  } catch (err) {
    showToast(`Report failed: ${err.message}`);
  }
}

export async function handleTranslateReaderComment(commentId) {
  const id = Number(commentId);
  const comment = (state.reader.comments || []).find((c) => Number(c.id) === id);
  if (!comment) return;
  const targetLanguage = state.settings?.preferredLanguage || 'pt-br';
  try {
    const d = await request('/api/comments/translate', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ text: comment.body, targetLanguage })
    });
    if (!state.reader.translatedComments) state.reader.translatedComments = {};
    state.reader.translatedComments[id] = d.translatedText || d.text || comment.body;
    renderReaderComments();
  } catch (err) {
    showToast(`Translate failed: ${err.message}`);
  }
}

export function renderReaderComments() {
  if (!els.commentsList) return;
  const comments = state.reader.comments || [];
  if (comments.length === 0) {
    els.commentsList.innerHTML = '<p class="empty-text">No comments yet. Be the first!</p>';
    return;
  }

  const currentUserId = Number(state.user?.id || 0);
  const isAdmin = Boolean(state.user?.isAdmin);
  const translated = state.reader.translatedComments || {};

  els.commentsList.innerHTML = comments.map((c) => {
    const canDelete = isAdmin || (currentUserId > 0 && Number(c.userId) === currentUserId);
    const langTag = c.language ? `<span class="chip">${escapeHtml(formatLanguageLabel(c.language))}</span>` : '';
    const avatarHtml = c.avatarUrl
      ? `<img src="${escapeHtml(c.avatarUrl)}" alt="" style="width:22px;height:22px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:6px;" />`
      : '';
    const replyBadge = c.replyToUsername
      ? `<div style="font-size:0.8rem;opacity:0.75;margin-bottom:4px;">↪ Em resposta a <strong>@${escapeHtml(c.replyToUsername)}</strong></div>`
      : '';
    const translatedBody = translated[c.id]
      ? `<div class="comment-translated" style="margin-top:4px;opacity:0.85;font-style:italic;">${escapeHtml(translated[c.id])}</div>`
      : '';
    return `
      <div class="comment-item" data-comment-id="${c.id}">
        <div class="comment-header">
          <span class="comment-author" data-action="open-user-profile" data-user-id="${Number(c.userId) || 0}" style="cursor:pointer;text-decoration:underline dotted;">${avatarHtml}${escapeHtml(c.username)}</span>
          ${langTag}
          <span class="comment-date">${formatDateTime(c.createdAt)}</span>
        </div>
        ${replyBadge}
        <div class="comment-body">${escapeHtml(c.body)}</div>
        ${translatedBody}
        <div class="inline-tools" style="margin-top:6px;">
          <button class="btn btn-sm" data-action="reply-reader-comment" data-comment-id="${c.id}" data-username="${escapeHtml(c.username)}">Reply</button>
          <button class="btn btn-sm" data-action="translate-reader-comment" data-comment-id="${c.id}">Translate</button>
          ${!canDelete ? `<button class="btn btn-sm" data-action="report-reader-comment" data-comment-id="${c.id}">Report</button>` : ''}
          ${canDelete ? `<button class="btn btn-sm btn-danger" data-action="delete-reader-comment" data-comment-id="${c.id}">Delete</button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
