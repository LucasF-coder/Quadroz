import { 
  state, els, assetPath, FALLBACK_COVER, ASSET_VERSION, 
  UI_STATE_STORAGE_KEY, LEGACY_UI_STATE_STORAGE_KEY, 
  TOKEN_STORAGE_KEY, SESSION_TOKEN_STORAGE_KEY, LEGACY_TOKEN_STORAGE_KEY,
  getDefaultLibraryAdvancedFilters
} from './state.js';

import { escapeHtml, formatDateTime, normalizeSearchQuery, normalizeUiProfileLanguage, coverSrc } from './utils/format.js';
import { setModalVisibility, showToast, updateModalBodyLock, clearReaderImageObserver, initLazyLoader, updateDiscoverLoadMoreVisibility } from './utils/dom.js';
import { debounceWithTimer } from './utils/helpers.js';
import { request, authHeaders, initRequestCache } from './services/request.js';
import { setAuth, logout, renderAuthState, setDetailsTabVisible, setReaderTabVisible } from './services/auth.js';

let discoverObserver = null;
let requestCache = null;
let viewModules = null;
let dialogPromiseResolver = null;
let discoverLoadRequestVersion = 0;
let categoryModalState = null;
let notificationsPollTimer = null;

// --- MODULE LOADING ---

async function ensureBaseModulesLoaded() {
  if (!requestCache) {
    const { createRequestCache } = await import(assetPath('/services/request-cache.js'));
    requestCache = createRequestCache({ defaultTtlMs: 15000, maxEntries: 400 });
    initRequestCache(requestCache);
  }
  const { createLazyImageLoader } = await import(assetPath('/hooks/useLazyImage.js'));
  initLazyLoader(createLazyImageLoader({ rootMargin: '450px 0px', threshold: 0.01 }));
}

async function ensureViewModulesLoaded() {
  if (viewModules) return viewModules;
  const modules = await Promise.all([
    import(assetPath('/views/discover-view.js')), import(assetPath('/views/library-view.js')),
    import(assetPath('/views/history-view.js')), import(assetPath('/views/ranking-view.js')),
    import(assetPath('/views/details-view.js')), import(assetPath('/views/reader-view.js')),
    import(assetPath('/views/settings-view.js')), import(assetPath('/views/profile-view.js'))
  ]);
  viewModules = {
    discoverView: modules[0], libraryView: modules[1], historyView: modules[2], rankingView: modules[3],
    detailsView: modules[4], readerView: modules[5], settingsView: modules[6], profileView: modules[7], adminView: null
  };
  return viewModules;
}

async function ensureAdminModuleLoaded() {
  if (viewModules?.adminView) return viewModules.adminView;
  const mod = await import(assetPath('/views/admin-view.js'));
  viewModules.adminView = mod;
  mod.bindAdminActions();
  return mod;
}

// --- CORE ---

function renderViews() {
  if (state.view === 'reader' && !state.reader.currentChapterId && !state.reader.mangaId) {
    state.view = (state.previousView && state.previousView !== 'reader') ? state.previousView : 'discover';
  }
  const views = { discover: els.discoverView, library: els.libraryView, history: els.historyView, ranking: els.rankingView, profile: els.profileView, settings: els.settingsView, admin: els.adminView, details: els.detailsView, reader: els.readerView };
  Object.entries(views).forEach(([name, el]) => { if (el) el.classList.toggle('hidden', state.view !== name); });
  setDetailsTabVisible(state.view === 'details');
  setReaderTabVisible(state.view === 'reader');
  if (state.view !== 'reader') { state.reader.commentsOpen = false; els.readerCommentsPanel?.classList.add('hidden'); clearReaderImageObserver(); }
  updateModalBodyLock();
  document.querySelectorAll('#mainTabs .tab').forEach(t => t.classList.toggle('active', t.dataset.view === state.view));
  updateDiscoverLoadMoreVisibility();
}

function persistUiState() {
  if (!state.token) return;
  const p = { view: state.view, previousView: state.previousView, discover: state.discover, libraryFilters: state.libraryFilters, rankingFilters: state.rankingFilters, details: { mangaId: state.details.mangaId, selectedSourceId: state.details.selectedSourceId, selectedLanguage: state.details.selectedLanguage }, admin: { activeTab: state.admin.activeTab }, viewScroll: state.viewScroll };
  try { sessionStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(p)); } catch {}
}

function restoreUiState() {
  try {
    const raw = sessionStorage.getItem(UI_STATE_STORAGE_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    state.previousView = p.previousView || 'discover';
    // Não restaura busca/filtros antigos no Discover para nunca ocultar as recomendações ao recarregar a página
    state.discover = {
      ...state.discover,
      search: '',
      category: '',
      status: '',
      advanced: getDefaultLibraryAdvancedFilters()
    };
    if (p.libraryFilters) state.libraryFilters = { ...state.libraryFilters, ...p.libraryFilters };
    if (p.rankingFilters) state.rankingFilters = { ...state.rankingFilters, ...p.rankingFilters };
    if (p.details) state.details = { ...state.details, ...p.details };
    if (p.admin) state.admin.activeTab = p.admin.activeTab;
    const restoredView = p.view || 'discover';
    if (restoredView === 'reader') {
      state.view = state.details?.mangaId
        ? 'details'
        : ((p.previousView && p.previousView !== 'reader') ? p.previousView : 'discover');
    } else {
      state.view = restoredView;
    }
  } catch {}
}

function goToView(next, o = {}) {
  const target = next?.trim(); if (!target || target === state.view) return;
  if (o.rememberCurrent !== false && state.view in state.viewScroll) state.viewScroll[state.view] = window.scrollY;
  state.view = target; renderViews();
  if (target !== 'reader') window.scrollTo({ top: state.viewScroll[target] || 0, behavior: 'auto' });
  persistUiState();
  if (target === 'discover' && (!Array.isArray(state.recommendations) || state.recommendations.length === 0)) {
    loadRecommendedMangas({ random: true });
  }
  if (target === 'profile' && state.token && !o.skipProfileReload) {
    viewModules?.profileView?.loadProfile?.();
  }
  if (target === 'admin' && state.user?.isAdmin) {
    ensureAdminModuleLoaded()
      .then((mod) => {
        if (!state.admin.loaded) return mod.loadAdminData();
        mod.renderAdmin();
        return undefined;
      })
      .catch(() => {});
  }
}

// --- GLOBAL DIALOGS ---

function openAppDialog(options = {}) {
  if (!els.appDialogModal) return Promise.resolve(null);
  els.appDialogTitle.textContent = options.title || 'Confirmation';
  els.appDialogMessage.textContent = options.message || '';
  els.appDialogConfirmBtn.textContent = options.confirmText || 'Confirm';
  els.appDialogCancelBtn.textContent = options.cancelText || 'Cancel';
  const mode = options.mode || 'confirm';
  els.appDialogInput.classList.toggle('hidden', mode !== 'prompt');
  els.appDialogSelect.classList.toggle('hidden', mode !== 'select');
  if (mode === 'select' && options.selectOptions) {
    els.appDialogSelect.innerHTML = options.selectOptions.map(v => `<option value="${escapeHtml(v)}" ${v === options.defaultValue ? 'selected' : ''}>${escapeHtml(options.selectValueToLabel ? options.selectValueToLabel(v) : v)}</option>`).join('');
  }
  els.appDialogModal.classList.remove('hidden'); updateModalBodyLock();
  return new Promise((resolve) => {
    dialogPromiseResolver = resolve;
    els.appDialogCancelBtn.onclick = () => { els.appDialogModal.classList.add('hidden'); updateModalBodyLock(); resolve(null); };
    els.appDialogConfirmBtn.onclick = () => {
      els.appDialogModal.classList.add('hidden'); updateModalBodyLock();
      if (mode === 'select') return resolve(els.appDialogSelect.value);
      if (mode === 'prompt') return resolve(els.appDialogInput.value);
      resolve(true);
    };
  });
}
async function showConfirmDialog(o) { return await openAppDialog({ mode: 'confirm', ...o }) === true; }
async function showSelectDialog(o) { return await openAppDialog({ mode: 'select', ...o }); }
async function showPromptDialog(o) { return await openAppDialog({ mode: 'prompt', ...o }); }

function renderNotificationsBadge() {
  const unreadCount = Math.max(0, Number(state.notifications?.unreadCount) || 0);
  if (els.notificationsBadge) {
    els.notificationsBadge.classList.toggle('hidden', unreadCount <= 0);
    els.notificationsBadge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
  }
  if (els.notificationsBellBtn) {
    els.notificationsBellBtn.classList.toggle('has-unread', unreadCount > 0);
    els.notificationsBellBtn.title = unreadCount > 0
      ? `Notifications (${unreadCount} unread)`
      : 'Notifications';
  }
}

function renderNotificationsModal() {
  if (!els.notificationsList) return;
  const allNotifications = Array.isArray(state.notifications?.items) ? state.notifications.items : [];
  const activeTab = state.notifications?.activeTab || 'all';

  const counts = {
    all: allNotifications.filter((n) => !n.readAt).length,
    new_chapter: allNotifications.filter((n) => n.type === 'new_chapter' && !n.readAt).length,
    comment_reply: allNotifications.filter((n) => n.type === 'comment_reply' && !n.readAt).length,
    feedback_reply: allNotifications.filter((n) => n.type === 'feedback_reply' && !n.readAt).length,
    source_down: allNotifications.filter((n) => n.type === 'source_down' && !n.readAt).length
  };
  const tabLabels = {
    all: 'Todas',
    new_chapter: 'Capítulos',
    comment_reply: 'Comentários',
    feedback_reply: 'Feedback',
    source_down: 'Fontes'
  };
  const sourcesTabBtn = document.getElementById('notificationsSourcesTab');
  if (sourcesTabBtn) {
    sourcesTabBtn.classList.toggle('hidden', !state.user?.isAdmin);
  }
  const tabsWrap = document.getElementById('notificationsCategoryTabs');
  if (tabsWrap) {
    tabsWrap.querySelectorAll('[data-notif-tab]').forEach((btn) => {
      const tabKey = btn.dataset.notifTab;
      btn.classList.toggle('active', tabKey === activeTab);
      const unread = counts[tabKey] || 0;
      btn.textContent = unread > 0 ? `${tabLabels[tabKey]} (${unread})` : tabLabels[tabKey];
    });
  }

  const notifications = activeTab === 'all'
    ? allNotifications
    : allNotifications.filter((item) => String(item?.type || '') === activeTab);

  if (notifications.length === 0) {
    els.notificationsList.innerHTML = '<p class="empty">Nenhuma notificação nesta categoria.</p>';
    return;
  }

  const typeMeta = {
    new_chapter: { label: 'Novo Capítulo' },
    comment_reply: { label: 'Resposta de Comentário' },
    feedback_reply: { label: 'Resposta de Feedback' },
    source_down: { label: 'Fonte Caída' }
  };

  els.notificationsList.innerHTML = notifications.map((item) => {
    const id = Number(item?.id);
    const mangaId = Number(item?.mangaId);
    const type = String(item?.type || 'generic');
    const meta = typeMeta[type] || { label: 'Aviso' };
    const isUnread = !item?.readAt;
    const title = escapeHtml(item?.title || 'Notification');
    const body = escapeHtml(item?.body || '');
    const createdAt = escapeHtml(formatDateTime(item?.createdAt));
    const openBtn = Number.isInteger(mangaId) && mangaId > 0
      ? `<button class="btn btn-primary" data-action="notification-open-details" data-manga-id="${mangaId}" data-notification-id="${id}">Abrir mangá</button>`
      : (type === 'feedback_reply'
        ? `<button class="btn btn-primary" data-action="notification-open-feedback" data-notification-id="${id}">Ver feedback</button>`
        : (type === 'source_down' && state.user?.isAdmin
          ? `<button class="btn btn-primary" data-action="notification-open-admin-sources" data-notification-id="${id}">Gerenciar fontes</button>`
          : ''));
    const unreadMark = isUnread ? '<span class="notification-meta">Não lida</span>' : '';
    return `
      <article class="notification-item ${isUnread ? 'unread' : ''}">
        <p class="notification-meta">${meta.label} • ${createdAt}</p>
        <p class="notification-title">${title}</p>
        <p class="notification-body">${body}</p>
        ${unreadMark}
        <div class="notification-actions">
          ${openBtn}
          <button class="btn" data-action="notification-delete" data-notification-id="${id}">Delete</button>
        </div>
      </article>
    `;
  }).join('');
}

async function loadNotifications(options = {}) {
  const silent = options.silent !== false;
  if (!state.token) return;

  try {
    const data = await request('/api/notifications', { headers: authHeaders(false) });
    state.notifications.items = Array.isArray(data.notifications) ? data.notifications : [];
    state.notifications.unreadCount = Math.max(0, Number(data.unreadCount) || 0);
    state.notifications.lastSyncedAt = data.syncedAt || null;
    renderNotificationsBadge();
    if (els.notificationsModal && !els.notificationsModal.classList.contains('hidden')) {
      renderNotificationsModal();
    }
  } catch (err) {
    if (!silent) showToast(`Error loading notifications: ${err.message}`);
  }
}

function openNotificationsModal() {
  if (!els.notificationsModal) return;
  els.notificationsModal.classList.remove('hidden');
  updateModalBodyLock();
  renderNotificationsModal();
}

function closeNotificationsModal() {
  if (!els.notificationsModal) return;
  els.notificationsModal.classList.add('hidden');
  updateModalBodyLock();
}

function startNotificationsPolling() {
  if (notificationsPollTimer) clearInterval(notificationsPollTimer);
  if (!state.token) return;
  notificationsPollTimer = setInterval(() => {
    if (!state.token) return;
    loadNotifications({ silent: true });
  }, 90_000);
}

// --- AUTHENTICATION ---

async function loadMe() {
  try {
    const d = await request('/api/auth/me', { headers: authHeaders(false) });
    state.user = { ...d.user, isAdmin: !!d.user?.isAdmin, isOwner: !!d.user?.isOwner };
  } catch { state.user = null; }
}

async function afterAuthLoad(options = {}) {
  restoreUiState();
  if (!options.skipLoadMe || !state.user) {
    await loadMe();
  }
  renderAuthState();
  viewModules?.profileView?.updateTopbarAvatar?.();
  renderNotificationsBadge();
  setReaderTabVisible(false);
  setDetailsTabVisible(false);
  if (state.view === 'admin' && !state.user?.isAdmin) state.view = 'discover';
  renderViews();

  // Carrega primeiro apenas o essencial da tela inicial (settings + recomendações)
  await Promise.all([
    viewModules.settingsView.loadSettings().catch(() => {}),
    loadRecommendedMangas({ random: true }).catch(() => {})
  ]);
  renderAll();
  startNotificationsPolling();

  // Carrega dados secundários em segundo plano sem travar o login
  Promise.allSettled([
    viewModules.settingsView.loadCategories(),
    loadLibrary(),
    loadHistory(),
    loadRanking(),
    loadNotifications({ silent: true })
  ]).then(() => {
    renderAll();
  });

  if (state.view === 'details' && state.details.mangaId) {
    openDetails(state.details.mangaId, true);
  }
  if (state.view === 'profile') {
    viewModules.profileView.loadProfile();
  }
  if (state.view === 'admin' && state.user?.isAdmin) {
    ensureAdminModuleLoaded().then((mod) => mod.loadAdminData()).catch(() => {});
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const f = new FormData(e.target);
  const submitBtn = e.target.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const d = await request('/api/auth/login', {
      method: 'POST',
      headers: authHeaders(false),
      body: JSON.stringify({ email: f.get('email'), password: f.get('password') })
    });
    setAuth(d.token, d.user, { persistence: f.get('remember') === 'on' ? 'local' : 'session' });
    await afterAuthLoad({ skipLoadMe: true });
    e.target.reset();
    showToast('Welcome!');
  } catch (err) {
    showToast(err.message);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleRegister(e) { 
  e.preventDefault(); const f = new FormData(e.target); 
  try {
    const d = await request('/api/auth/register', { 
      method: 'POST', 
      headers: { 'Content-Type': 'application/json' }, 
      body: JSON.stringify({ 
        username: f.get('username'), email: f.get('email'), 
        password: f.get('password'), preferredLanguage: f.get('preferredLanguage') 
      }) 
    }); 
    setAuth(d.token, d.user); await afterAuthLoad(); e.target.reset(); showToast('Account created successfully!'); 
  } catch (err) { showToast(err.message); }
}

// --- DATA FETCHING ---

async function loadRecommendedMangas(o = {}) {
  try {
    const limit = 16;
    const isAppend = o.append === true;
    if (!isAppend) {
      state.recommendations = [];
      state.discover.cursor = 0;
      state.discover.hasMore = true;
    }
    
    state.discover.isLoadingMore = true;
    updateDiscoverLoadMoreVisibility();

    const d = await request(`/api/mangas/recommended?limit=${limit}&random=${o.random ? 1 : 0}&offset=${state.discover.cursor}`, { headers: authHeaders(false), skipCache: !isAppend });
    state.recommendationsMeta = {
      mode: d?.mode || 'discovery',
      profileSummary: d?.profileSummary || null
    };
    const newMangas = d.mangas || [];
    if (isAppend) {
      const seenIds = new Set(state.recommendations.map(m => m.id));
      const uniqueNew = newMangas.filter(m => !seenIds.has(m.id));
      state.recommendations = [...state.recommendations, ...uniqueNew];
    } else {
      state.recommendations = newMangas;
    }

    state.discover.hasMore = newMangas.length >= limit;
    state.discover.cursor = (state.discover.cursor || 0) + newMangas.length;
    
    viewModules.discoverView.renderRecommendations();
  } catch (err) {
    console.error('Failed to load recommendations:', err);
  } finally {
    state.discover.isLoadingMore = false;
    updateDiscoverLoadMoreVisibility();
    viewModules.discoverView.updateRecommendationsVisibility();
  }
}

async function loadLibrary() { const d = await request('/api/library', { headers: authHeaders(false) }); state.library = d.library || []; viewModules.libraryView.renderLibrary(); }
async function loadHistory() { const d = await request('/api/history', { headers: authHeaders(false) }); state.history = d.history || []; viewModules.historyView.renderHistory(); }
async function loadRanking() {
  const params = new URLSearchParams();
  if (state.rankingFilters.category) params.set('genre', state.rankingFilters.category);
  if (state.rankingFilters.status) params.set('status', state.rankingFilters.status);
  if (state.rankingFilters.language) params.set('language', state.rankingFilters.language);
  const query = params.toString();
  const d = await request(`/api/ranking${query ? `?${query}` : ''}`, { headers: authHeaders(false) });
  state.ranking = d.ranking || [];
  viewModules.rankingView.renderRanking();
}

async function loadMangas(o = {}) {
  const hasAdvanced = viewModules.discoverView.countAdvancedFilterRules(state.discover.advanced) > 0;
  const hasSearchText = Boolean(state.discover.search);
  const isFiltering = hasSearchText || hasAdvanced || Boolean(state.discover.category) || Boolean(state.discover.status);

  if (!isFiltering) {
    return loadRecommendedMangas(o);
  }

  if (!o.append) viewModules.discoverView.resetDiscoverPagination();
  const v = ++discoverLoadRequestVersion;
  state.discover.isLoadingMore = true; updateDiscoverLoadMoreVisibility();
  try {
    const adv = state.discover.advanced || {};
    const p = new URLSearchParams({ 
      search: state.discover.search || '', 
      category: state.discover.category || '',
      status: state.discover.status || '',
      limit: String(state.discover.limit), 
      offset: String(o.append ? state.discover.cursor : 0), 
      language: state.settings.preferredLanguage || 'en',
      includeGenres: (adv.includeGenres || []).join(','),
      excludeGenres: (adv.excludeGenres || []).join(','),
      sources: (adv.sources || []).join(','),
      strictInclude: adv.strictInclude ? '1' : '0',
      strictExclude: adv.strictExclude ? '1' : '0'
    });
    const d = await request(`/api/mangas?${p.toString()}`, { headers: authHeaders(false) });
    if (v !== discoverLoadRequestVersion) return;
    
    const newMangas = d.mangas || [];
    if (o.append) {
      const seenIds = new Set(state.mangas.map(m => m.id));
      const uniqueNew = newMangas.filter(m => !seenIds.has(m.id));
      state.mangas = [...state.mangas, ...uniqueNew];
    } else {
      state.mangas = newMangas;
    }
    state.discover.hasMore = !!d.pagination?.hasMore; state.discover.cursor = d.pagination?.nextOffset || d.pagination?.nextCursor || 0;
    viewModules.discoverView.renderMangas();
  } finally { if (v === discoverLoadRequestVersion) { state.discover.isLoadingMore = false; updateDiscoverLoadMoreVisibility(); } }
}

// --- ACTIONS ---

async function fetchDetailsChaptersForManga(id, options = {}) {
  const { chap = '', pg = 1, sourceId = '', preserveChapterNumber = null } = options;
  const requestedLang = state.details.selectedLanguage || state.settings.preferredLanguage || 'pt-br';
  const p = new URLSearchParams({ lang: requestedLang });
  if (sourceId) p.set('sourceId', sourceId);

  const d = await request(`/api/mangas/${id}/chapters?${p.toString()}`, {
    headers: authHeaders(false),
    skipCache: Boolean(sourceId)
  });
  state.details.chapters = d.chapters || [];
  state.details.sources = d.sources || [];
  state.details.availableLanguages = d.availableLanguages || [];

  if (d.searchInfo?.fallbackToAllLanguages && d.selectedSourceLanguage && d.selectedSourceLanguage !== requestedLang) {
    state.details.selectedLanguage = d.selectedSourceLanguage;
    showToast(`No chapters in ${requestedLang.toUpperCase()}. Showing ${String(d.selectedSourceLanguage).toUpperCase()}.`);
  }

  if (sourceId) {
    state.details.selectedSourceId = d.selectedSourceId || sourceId;
  } else if (d.selectedSourceId) {
    state.details.selectedSourceId = d.selectedSourceId;
  }

  let nextChapterId = chap || '';
  if (!nextChapterId && Number.isFinite(Number(preserveChapterNumber))) {
    const num = Number(preserveChapterNumber);
    const matching = state.details.chapters.find((c) => Number(c.chapterNumber) === num);
    if (matching) nextChapterId = matching.id;
  }
  if (!nextChapterId || !state.details.chapters.some((c) => String(c.id) === String(nextChapterId))) {
    nextChapterId = state.details.chapters[0]?.id || '';
  }

  state.details.selectedChapterId = nextChapterId;
  state.details.selectedPage = pg || 1;
  return d;
}

async function openDetails(mid, resume = false) {
  await viewModules.detailsView.openDetails(mid, resume, {
    goToView, setDetailsTabVisible, persistUiState,
    renderDetails: viewModules.detailsView.renderDetails,
    loadDetailsChapters: async (id, chap, pg) => {
      await fetchDetailsChaptersForManga(id, { chap, pg });
    }
  });
  if (state.user?.isAdmin) els.detailsAdminToolsBtn?.classList.remove('hidden');
}

async function handleFavoriteToggle(mid) {
  try {
    const r = await request(`/api/favorites/${mid}`, { method: 'POST', headers: authHeaders(false) });
    viewModules.detailsView.applyMangaStatePatch(mid, { isFavorited: !!r.isFavorited, favoriteCount: r.favoriteCount });
    viewModules.discoverView.renderMangas(); viewModules.detailsView.renderDetails();
  } catch (err) { showToast(err.message); }
}

async function handleAddLibrary(mid) {
  try {
    const isDet = Number(state.details.mangaId) === Number(mid);
    const body = isDet ? JSON.stringify({ sourceId: state.details.selectedSourceId, sourceName: state.details.selectedSourceName, sourceLanguage: state.details.selectedLanguage }) : undefined;
    await request(`/api/library/${mid}`, { method: 'POST', headers: authHeaders(!!body), body });
    viewModules.detailsView.applyMangaStatePatch(mid, { inLibrary: true });
    await loadLibrary(); viewModules.discoverView.renderMangas(); viewModules.detailsView.renderDetails(); showToast('Added.');
  } catch (err) { showToast(err.message); }
}

async function handleRemoveLibrary(mid) {
  try {
    await request(`/api/library/${mid}`, { method: 'DELETE', headers: authHeaders(false) });
    viewModules.detailsView.applyMangaStatePatch(mid, { inLibrary: false });
    await loadLibrary(); viewModules.discoverView.renderMangas(); viewModules.detailsView.renderDetails(); showToast('Removed.');
  } catch (err) { showToast(err.message); }
}

async function openReaderFromDetails() {
  if (!state.token) {
    showToast('Faça login para ler os capítulos.');
    els.authModal?.classList.remove('hidden');
    updateModalBodyLock();
    return;
  }

  const { manga, chapters, selectedChapterId, selectedPage, selectedSourceId, selectedSourceName, selectedLanguage } = state.details;
  
  if (!manga) {
    console.error('[openReader] Failed: Manga not loaded in state.');
    return showToast('Error: Manga details not loaded.');
  }
  
  if (!selectedChapterId) {
    console.error('[openReader] Failed: No chapter selected.');
    return showToast('Select a chapter before reading.');
  }

  let effectiveStartPage = Math.max(1, Number(selectedPage) || 1);
  if (effectiveStartPage === 1 && Array.isArray(state.history) && state.history.length > 0) {
    const selectedChap = (chapters || []).find((c) => String(c.id) === String(selectedChapterId));
    const hist = state.history.find((h) => Number(h.mangaId) === Number(manga.id));
    if (hist && Number(hist.pageIndex) > 1) {
      const sameId = String(hist.chapterId) === String(selectedChapterId);
      const sameNum = selectedChap && Number(hist.chapterNumber) === Number(selectedChap.chapterNumber || selectedChap.number);
      if (sameId || sameNum) {
        effectiveStartPage = Math.max(1, Number(hist.pageIndex) || 1);
      }
    }
  }

  try {
    await viewModules.readerView.openReader({
      mangaId: manga.id, title: manga.title, coverUrl: manga.coverUrl, author: manga.author,
      publicationStatus: manga.publicationStatus, sourceId: selectedSourceId, sourceName: selectedSourceName,
      sourceLanguage: selectedLanguage, sourceLang: manga.sourceLang, chapters, chapterId: selectedChapterId, page: effectiveStartPage
    }, { 
      goToView, 
      persistUiState, 
      onPageChange: () => viewModules.historyView.queueSaveReadingHistory(state.reader, viewModules.readerView.getCurrentReaderChapter()) 
    });
  } catch (err) {
    console.error('[openReader] Error captured:', err);
    showToast(`Error opening reader: ${err.message}`);
  }
}

function getHistoryEntryById(historyId) {
  const targetId = Number(historyId);
  if (!Number.isInteger(targetId)) return null;
  return (state.history || []).find((item) => Number(item.id) === targetId) || null;
}

async function openReaderFromHistory(historyId) {
  let entry = getHistoryEntryById(historyId);
  if (!entry) {
    await loadHistory();
    entry = getHistoryEntryById(historyId);
  }
  if (!entry) {
    showToast('History entry not found.');
    return;
  }

  await openDetails(entry.mangaId, false);
  const chapters = Array.isArray(state.details.chapters) ? state.details.chapters : [];
  if (chapters.length === 0) {
    showToast('No chapters available for this manga.');
    return;
  }

  let targetChapter = chapters.find((chapter) => String(chapter.id) === String(entry.chapterId));
  const targetChapterNumber = Number(entry.chapterNumber);
  if (!targetChapter && Number.isFinite(targetChapterNumber)) {
    targetChapter = chapters.find((chapter) => Number(chapter.chapterNumber) === targetChapterNumber)
      || chapters.find((chapter) => Number(chapter.number) === targetChapterNumber);
  }
  if (!targetChapter) {
    targetChapter = chapters[0];
  }

  state.details.selectedChapterId = String(targetChapter.id);
  const savedPage = Math.max(1, Number(entry.pageIndex) || 1);
  state.details.selectedPage = savedPage;
  viewModules.detailsView.renderDetails();
  await openReaderFromDetails();
}

async function handleReportManga(mangaId) {
  const reasons = [{ value: 'source_mismatch', label: 'Wrong chapters' }, { value: 'bad_quality', label: 'Bad quality' }, { value: 'missing_chapters', label: 'Missing chapters' }, { value: 'other', label: 'Other' }];
  const reason = await showSelectDialog({ title: 'Report', message: 'Reason:', selectOptions: reasons.map(r=>r.value), selectValueToLabel: v=>reasons.find(r=>r.value===v).label });
  if (!reason) return;
  let details = ''; if (reason === 'other') { details = await showPromptDialog({ title: 'Details', required: true }); if (!details) return; }
  const reportPayload = {
    targetType: 'manga',
    targetId: String(mangaId),
    reason,
    details,
    source: {
      sourceId: String(state.details?.selectedSourceId || '').trim(),
      sourceName: String(state.details?.selectedSourceName || '').trim(),
      sourceLanguage: String(state.details?.selectedLanguage || '').trim(),
      chapterId: String(state.details?.selectedChapterId || '').trim()
    }
  };
  try {
    await request('/api/reports', { method: 'POST', headers: authHeaders(), body: JSON.stringify(reportPayload) });
    showToast('Reported.');
  } catch (err) { showToast(err.message); }
}

async function openMangaAdminTools() {
  if (!state.user?.isAdmin) { showToast('Access restricted to administrators.'); return; }
  const mid = Number(state.details.mangaId);
  if (!Number.isInteger(mid)) {
    showToast('Invalid manga ID.');
    return;
  }

  if (els.mangaAdminToolsSubtitle) els.mangaAdminToolsSubtitle.textContent = `Manga ID: ${mid}`;
  
  if (els.adminMangaRenameInput) {
    els.adminMangaRenameInput.value = state.details.manga?.title || '';
  }

  if (els.mangaAdminDownloadBtn) {
    els.mangaAdminDownloadBtn.disabled = false;
    els.mangaAdminDownloadBtn.textContent = 'Save New Chapters';
    els.mangaAdminDownloadBtn.title = 'Save the selected chapters, skipping chapters and pages already stored on this server.';
  }
  if (els.mangaAdminDeleteDownloadBtn) {
    els.mangaAdminDeleteDownloadBtn.classList.add('hidden');
    els.mangaAdminDeleteDownloadBtn.disabled = true;
  }
  
  els.mangaAdminToolsModal.classList.remove('hidden'); 
  updateModalBodyLock();
  
  const list = document.getElementById('mangaAdminSourcesList'); 
  list.innerHTML = '<div class="loading-spinner"></div> Loading sources...';
  
  try {
    const [sourcesData, downloadData] = await Promise.all([
      request(`/api/admin/mangas/${mid}/sources`, { headers: authHeaders() }),
      request(`/api/admin/mangas/${mid}/download`, { headers: authHeaders() })
    ]);

    list.innerHTML = (sourcesData.sources || []).map(s => `
      <div class="settings-cat-row">
        <p>${s.sourceName} (${s.lang || 'unknown'}) • ${s.chapterCount || 0} chaps ${s.isRemoved ? '' : ''}</p>
        <button class="btn" data-action="admin-toggle-manga-source" data-source-id="${s.sourceId}" data-removed="${s.isRemoved?0:1}">
          ${s.isRemoved ? 'Activate' : 'Remove'}
        </button>
      </div>
    `).join('') || 'No linked sources.';

    if (downloadData?.downloaded) {
      const chaptersCount = Number(downloadData?.download?.chaptersCount) || 0;
      const pagesCount = Number(downloadData?.download?.pagesCount) || 0;
      const bytesOnDisk = Number(downloadData?.download?.bytesOnDisk) || 0;
      const diskLabel = bytesOnDisk > 0 ? ` • ${(bytesOnDisk / (1024 * 1024)).toFixed(1)} MB` : '';
      const fmtLabel = downloadData?.download?.fileFormat ? ` (${String(downloadData.download.fileFormat).toUpperCase()})` : '';
      if (els.mangaAdminToolsSubtitle) {
        els.mangaAdminToolsSubtitle.textContent = `Manga ID: ${mid} • Local cache: ${chaptersCount} ch. / ${pagesCount} pages${diskLabel}${fmtLabel}`;
      }
      if (els.mangaAdminDownloadBtn) {
        els.mangaAdminDownloadBtn.textContent = 'Refresh Local Cache';
      }
      if (els.mangaAdminDeleteDownloadBtn) {
        els.mangaAdminDeleteDownloadBtn.classList.remove('hidden');
        els.mangaAdminDeleteDownloadBtn.disabled = false;
      }
    }

    if (downloadData?.activeJob?.status === 'running') {
      pollAdminDownloadJob(mid);
    }
  } catch (err) {
    list.innerHTML = `<p class="color-danger">Error loading sources: ${escapeHtml(err.message)}</p>`;
  }
}

let adminDownloadPollTimer = null;

function stopAdminDownloadPolling() {
  if (adminDownloadPollTimer) {
    clearInterval(adminDownloadPollTimer);
    adminDownloadPollTimer = null;
  }
}

function updateAdminDownloadJobUi(mid, job) {
  if (!job) return;
  const btn = els.mangaAdminDownloadBtn;
  const total = Math.max(1, Number(job.totalChapters) || 1);
  const done = Math.max(0, Number(job.processedChapters) || 0);
  const savedLabel = job.savedPercent > 0 ? ` • -${job.savedPercent}% size` : '';
  const storedMb = job.storedBytes > 0 ? ` (${(job.storedBytes / (1024 * 1024)).toFixed(1)} MB)` : '';

  if (job.status === 'running') {
    if (btn) {
      btn.disabled = true;
      btn.textContent = `Downloading ${done}/${total}...`;
    }
    if (els.mangaAdminToolsSubtitle && Number(state.details?.mangaId) === Number(mid)) {
      els.mangaAdminToolsSubtitle.textContent = `Manga ID: ${mid} • Saving ch. ${job.currentChapter || done}/${total} • ${job.pagesDownloaded} pages${storedMb}${savedLabel}`;
    }
  }
}

function pollAdminDownloadJob(mid) {
  stopAdminDownloadPolling();
  const poll = async () => {
    try {
      const data = await request(`/api/admin/mangas/${mid}/download`, {
        headers: authHeaders(false),
        skipCache: true
      });
      const job = data?.activeJob;
      if (!job) {
        stopAdminDownloadPolling();
        return;
      }
      updateAdminDownloadJobUi(mid, job);

      if (job.status !== 'running') {
        stopAdminDownloadPolling();
        if (els.mangaAdminDownloadBtn) {
          els.mangaAdminDownloadBtn.disabled = false;
          els.mangaAdminDownloadBtn.textContent = data?.downloaded ? 'Refresh Local Cache' : 'Save New Chapters';
        }
        if (els.mangaAdminDeleteDownloadBtn) {
          els.mangaAdminDeleteDownloadBtn.disabled = false;
        }

        if (job.status === 'completed') {
          const sizeLabel = job.storedBytes > 0 ? ` • ${(job.storedBytes / (1024 * 1024)).toFixed(1)} MB stored` : '';
          const savedLabel = job.savedPercent > 0 ? ` (-${job.savedPercent}% compactado)` : '';
          const failedLabel = job.failedChaptersCount > 0 ? ` • ${job.failedChaptersCount} failed` : '';
          showToast(`Saved ${job.chaptersDownloaded} ch. / ${job.pagesDownloaded} pages (${String(job.format || 'webp').toUpperCase()})${sizeLabel}${savedLabel}${failedLabel}.`);
        } else if (job.status === 'failed') {
          showToast(`Download failed: ${job.error || 'Could not download chapters.'}`);
        }
        if (Number(state.details?.mangaId) === Number(mid) && !els.mangaAdminToolsModal?.classList.contains('hidden')) {
          await openMangaAdminTools();
        }
      }
    } catch {
      stopAdminDownloadPolling();
    }
  };
  poll();
  adminDownloadPollTimer = setInterval(poll, 1500);
}

async function handleAdminRenameManga() {
  const mid = Number(state.details.mangaId);
  const newTitle = String(els.adminMangaRenameInput?.value || '').trim();
  if (!mid || !newTitle) return;

  if (!confirm(`Rename to "${newTitle}"?`)) return;

  try {
    await request(`/api/admin/mangas/${mid}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ title: newTitle })
    });
    showToast('Manga renamed.');
    if (state.details.manga) state.details.manga.title = newTitle;
    viewModules.detailsView.renderDetails();
  } catch (err) {
    showToast(err.message);
  }
}

async function handleAdminDownloadManga() {
  if (!state.user?.isAdmin) {
    showToast('Access restricted to administrators.');
    return;
  }

  const mid = Number(state.details?.mangaId);
  if (!Number.isInteger(mid)) {
    showToast('Invalid manga ID.');
    return;
  }

  const btn = els.mangaAdminDownloadBtn;
  const previousLabel = btn?.textContent || 'Save New Chapters';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Checking online chapters...';
  }
  if (els.mangaAdminDeleteDownloadBtn) {
    els.mangaAdminDeleteDownloadBtn.disabled = true;
  }

  try {
    const selectedScope = String(document.getElementById('mangaAdminDownloadScope')?.value || '50');
    let allChapters = Array.isArray(state.details?.chapters) ? state.details.chapters : [];
    const isUsingLocalSource = String(state.details?.selectedSourceId || '').startsWith('local:')
      || allChapters.every((ch) => !String(ch?.id || '').startsWith('sw:'));

    // Always fetch online chapters when local cache is active so newly released chapters can be downloaded.
    if (isUsingLocalSource || allChapters.length === 0) {
      const lang = state.details.selectedLanguage || state.settings.preferredLanguage || 'pt-br';
      const onlinePayload = await request(
        `/api/mangas/${mid}/chapters?lang=${encodeURIComponent(lang)}&onlineOnly=1`,
        { headers: authHeaders(false), skipCache: true }
      );
      allChapters = Array.isArray(onlinePayload?.chapters) ? onlinePayload.chapters : [];
    }

    const chaptersInScope = selectedScope === 'all'
      ? allChapters
      : allChapters.slice(-Math.max(1, Number(selectedScope) || 50));
    const chapters = chaptersInScope
      .map((chapter) => ({
        id: chapter?.id,
        number: chapter?.number,
        chapterNumber: chapter?.chapterNumber,
        sourceName: chapter?.sourceName || '',
        sourceLanguage: chapter?.sourceLanguage || chapter?.language || '',
        alternativeIds: Array.isArray(chapter?.alternativeIds) ? chapter.alternativeIds : []
      }))
      .filter((chapter) => chapter.id && String(chapter.id).startsWith('sw:'));

    if (chapters.length === 0) {
      showToast('No online chapters available to download.');
      if (btn) {
        btn.disabled = false;
        btn.textContent = previousLabel;
      }
      if (els.mangaAdminDeleteDownloadBtn) {
        els.mangaAdminDeleteDownloadBtn.disabled = false;
      }
      return;
    }

    if (btn) btn.textContent = 'Starting download...';

    const payload = await request(`/api/admin/mangas/${mid}/download`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ chapters })
    });

    if (payload?.job) {
      updateAdminDownloadJobUi(mid, payload.job);
      showToast(payload.alreadyRunning
        ? 'Download already running in background.'
        : `Background download started (${payload.job.totalChapters} chapters).`);
      pollAdminDownloadJob(mid);
      return;
    }

    const duplicatesSkipped = Number(payload?.localCache?.duplicateChaptersSkipped) || 0;
    showToast(payload?.message || `All ${duplicatesSkipped} chapters are already downloaded.`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = previousLabel;
    }
    if (els.mangaAdminDeleteDownloadBtn) {
      els.mangaAdminDeleteDownloadBtn.disabled = false;
    }
  } catch (err) {
    showToast(`Save failed: ${err.message}`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = previousLabel;
    }
    if (els.mangaAdminDeleteDownloadBtn) {
      els.mangaAdminDeleteDownloadBtn.disabled = false;
    }
  }
}

async function handleAdminDeleteDownloadedManga() {
  if (!state.user?.isAdmin) {
    showToast('Access restricted to administrators.');
    return;
  }

  const mid = Number(state.details?.mangaId);
  if (!Number.isInteger(mid)) {
    showToast('Invalid manga ID.');
    return;
  }

  const confirmed = await showConfirmDialog({
    title: 'Delete local cache',
    message: 'Remove all locally downloaded pages for this manga from the server?',
    danger: true
  });
  if (!confirmed) return;

  try {
    await request(`/api/admin/mangas/${mid}/download`, {
      method: 'DELETE',
      headers: authHeaders(false)
    });
    showToast('Local cache removed.');
    await openMangaAdminTools();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`);
  }
}

async function openMangaCategoriesModal(mangaId) {
  try {
    const data = await request(`/api/mangas/${mangaId}/categories`, { headers: authHeaders(false) });
    categoryModalState = { mangaId, selectedIds: new Set(data.categoryIds || []) };
    els.mangaCategoriesList.innerHTML = state.categories.map(c => `<label class="category-item"><input type="checkbox" value="${Number(c.id)}" ${categoryModalState.selectedIds.has(c.id) ? 'checked' : ''} /><span>${escapeHtml(c.name)}</span></label>`).join('') || '<p>Create categories in settings.</p>';
    els.mangaCategoriesModal.classList.remove('hidden'); updateModalBodyLock();
  } catch (err) { showToast(err.message); }
}

// --- EVENTS ---

function bindEvents() {
  els.loginForm.addEventListener('submit', handleLogin);
  els.registerForm.addEventListener('submit', handleRegister);
  
  els.showLogin?.addEventListener('click', () => {
    els.showLogin.classList.add('active');
    els.showRegister.classList.remove('active');
    els.loginForm.classList.remove('hidden');
    els.registerForm.classList.add('hidden');
  });

  els.showRegister?.addEventListener('click', () => {
    els.showRegister.classList.add('active');
    els.showLogin.classList.remove('active');
    els.registerForm.classList.remove('hidden');
    els.loginForm.classList.add('hidden');
  });

  els.logoutBtn.addEventListener('click', () => {
    if (notificationsPollTimer) clearInterval(notificationsPollTimer);
    logout();
    renderAuthState();
    goToView('discover');
  });

  els.mainTabs.addEventListener('click', async (e) => {
    const tab = e.target.closest('[data-view]'); if (!tab) return;
    const v = tab.dataset.view; goToView(v);
    if (v === 'admin' && state.user?.isAdmin) { await ensureAdminModuleLoaded(); await viewModules.adminView.loadAdminData(); }
    if (v === 'ranking') await loadRanking();
    if (v === 'history') await loadHistory();
    if (v === 'settings') { await viewModules.settingsView.loadSettings(); viewModules.settingsView.bindNsfwSlider(); }
  });

  document.body.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-action]'); if (!el) return;
    const action = el.dataset.action; const mid = el.dataset.mangaId || state.details.mangaId;

    switch(action) {
      case 'notifications-open':
        await loadNotifications({ silent: false });
        openNotificationsModal();
        break;
      case 'notifications-close':
        closeNotificationsModal();
        break;
      case 'notifications-mark-read':
        try {
          await request('/api/notifications/read-all', { method: 'POST', headers: authHeaders(false) });
          await loadNotifications({ silent: true });
          renderNotificationsModal();
          showToast('Notifications marked as read.');
        } catch (err) {
          showToast(err.message);
        }
        break;
      case 'notifications-clear-all':
        if (await showConfirmDialog({ title: 'Delete notifications', message: 'Delete all notifications?', danger: true })) {
          try {
            await request('/api/notifications', { method: 'DELETE', headers: authHeaders(false) });
            await loadNotifications({ silent: true });
            renderNotificationsModal();
            showToast('Notifications deleted.');
          } catch (err) {
            showToast(err.message);
          }
        }
        break;
      case 'notification-delete':
        try {
          const notificationId = Number(el.dataset.notificationId);
          if (Number.isInteger(notificationId) && notificationId > 0) {
            await request(`/api/notifications/${notificationId}`, { method: 'DELETE', headers: authHeaders(false) });
            await loadNotifications({ silent: true });
            renderNotificationsModal();
          }
        } catch (err) {
          showToast(err.message);
        }
        break;
      case 'notification-open-details':
        try {
          const notificationId = Number(el.dataset.notificationId);
          if (Number.isInteger(notificationId) && notificationId > 0) {
            await request(`/api/notifications/${notificationId}/read`, { method: 'PATCH', headers: authHeaders(false) });
          }
        } catch {}
        closeNotificationsModal();
        await loadNotifications({ silent: true });
        if (el.dataset.mangaId) {
          await openDetails(el.dataset.mangaId, false);
        }
        break;
      case 'notification-open-admin-sources':
        try {
          const notificationId = Number(el.dataset.notificationId);
          if (Number.isInteger(notificationId) && notificationId > 0) {
            await request(`/api/notifications/${notificationId}/read`, { method: 'PATCH', headers: authHeaders(false) });
          }
        } catch {}
        closeNotificationsModal();
        await loadNotifications({ silent: true });
        if (state.user?.isAdmin) {
          state.admin.activeTab = 'sources';
          goToView('admin');
          const mod = await ensureAdminModuleLoaded();
          await mod.loadAdminData();
        }
        break;
      case 'open-details': await openDetails(el.dataset.mangaId); break;
      case 'details-back': goToView(state.previousView || 'discover'); break;
      case 'toggle-favorite': await handleFavoriteToggle(mid); break;
      case 'add-library': await handleAddLibrary(mid); break;
      case 'remove-library': await handleRemoveLibrary(mid); break;
      case 'manage-categories': await openMangaCategoriesModal(mid); break;
      case 'report-manga': await handleReportManga(mid); break;
      case 'open-manga-config':
        if (state.user?.isAdmin) await openMangaAdminTools();
        else showToast('Advanced settings available only for administrators.');
        break;
      case 'close-manga-admin-tools': els.mangaAdminToolsModal.classList.add('hidden'); updateModalBodyLock(); break;
      case 'admin-rename-manga':
        await handleAdminRenameManga();
        break;
      case 'discover-advanced-filters':
      case 'library-advanced-filters': await viewModules.libraryView.openAdvancedFiltersModal(action.startsWith('discover') ? 'discover' : 'library'); break;
      case 'discover-refresh-recommendations':
        // Limpa pesquisa e filtros anteriores
        state.discover.search = '';
        state.discover.advanced = getDefaultLibraryAdvancedFilters();
        els.mangaSearch.value = '';
        await loadRecommendedMangas({ random: true });
        viewModules.discoverView.renderMangas();
        showToast('New recommendations loaded.');
        break;
      case 'library-filters-close':
      case 'library-filters-cancel': els.libraryFiltersModal.classList.add('hidden'); updateModalBodyLock(); break;
      case 'library-filters-apply': viewModules.libraryView.applyAdvancedFilters(); break;
      case 'history-clear-all':
        if (await showConfirmDialog({ title: 'Clear history', message: 'Delete ALL reading history? This action cannot be undone.', danger: true })) {
          try {
            await request('/api/history', { method: 'DELETE', headers: authHeaders() });
            state.history = [];
            loadHistory();
            if (state.view === 'details') viewModules.detailsView.renderDetails();
            showToast('History cleared.');
          } catch (err) { showToast(err.message); }
        }
        break;
      case 'history-open-reader':
        await openReaderFromHistory(el.dataset.historyId);
        break;
      case 'history-open-details':
        if (el.dataset.mangaId) {
          await openDetails(el.dataset.mangaId, false);
        } else if (el.dataset.historyId) {
          const entry = getHistoryEntryById(el.dataset.historyId);
          if (entry?.mangaId) {
            await openDetails(entry.mangaId, false);
          }
        }
        break;
      case 'history-remove-item':
        await viewModules.historyView.handleRemoveHistoryItem(el.dataset.historyId);
        break;
      case 'library-filters-clear': viewModules.libraryView.clearAdvancedFilters(); break;
      case 'settings-add-category': await viewModules.settingsView.handleSettingsAddCategory({ loadMangas, loadLibrary }); break;
      case 'send-feedback': await viewModules.settingsView.handleSendFeedback(); break;
      case 'settings-save-language': await viewModules.settingsView.handleSavePreferredLanguage({ loadMangas, loadRecommendedMangas, resetDiscoverPagination: viewModules.discoverView.resetDiscoverPagination }); break;
      case 'open-reader-from-details': await openReaderFromDetails(); break;
      case 'select-chapter':
        state.details.selectedChapterId = el.dataset.chapterId;
        state.details.selectedPage = 1;
        viewModules.detailsView.renderDetails();
        break;
      case 'reader-back':
        if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
        }
        viewModules.readerView?.toggleReaderOverlay?.(false);
        goToView(state.previousView || 'discover');
        break;
      case 'reader-toggle-comments': state.reader.commentsOpen = !state.reader.commentsOpen; viewModules.readerView.renderReaderOverlay(); break;
      case 'reader-toggle-bookmark': await viewModules.readerView.toggleCurrentBookmark(); break;
      case 'reader-save-progress': await viewModules.historyView.saveCurrentReadingHistory(state.reader, viewModules.readerView.getCurrentReaderChapter()); showToast('Saved.'); break;
      case 'notifications-filter':
        state.notifications.activeTab = el.dataset.notifTab || 'all';
        renderNotificationsModal();
        break;
      case 'notification-open-feedback':
        try {
          const notificationId = Number(el.dataset.notificationId);
          if (Number.isInteger(notificationId) && notificationId > 0) {
            await request(`/api/notifications/${notificationId}/read`, { method: 'PATCH', headers: authHeaders(false) });
          }
        } catch {}
        closeNotificationsModal();
        await loadNotifications({ silent: true });
        goToView('settings');
        await viewModules.settingsView.loadMyFeedback();
        break;
      case 'open-my-profile':
        goToView('profile', { skipProfileReload: true });
        await viewModules.profileView.loadProfile();
        break;
      case 'open-user-profile': {
        const targetUid = Number(el.dataset.userId);
        if (Number.isInteger(targetUid) && targetUid > 0) {
          goToView('profile', { skipProfileReload: true });
          await viewModules.profileView.loadProfile(targetUid);
        }
        break;
      }
      case 'profile-remove-avatar':
        await viewModules.profileView.handleRemoveAvatar();
        break;
      case 'profile-toggle-privacy':
        await viewModules.profileView.handleToggleProfilePrivacy(el.dataset.nextPrivate === '1', el);
        break;
      case 'profile-toggle-fav-visibility':
        await viewModules.profileView.handleToggleFavoriteVisibility(el.dataset.mangaId, el.dataset.hidden === '1');
        break;
      case 'reply-reader-comment':
        viewModules.readerView.setReplyingToComment(el.dataset.commentId, el.dataset.username);
        break;
      case 'cancel-reply-reader-comment':
        viewModules.readerView.setReplyingToComment(null, '');
        break;
      case 'translate-reader-comment': await viewModules.readerView.handleTranslateReaderComment(el.dataset.commentId); break;
      case 'delete-reader-comment':
        if (await showConfirmDialog({ title: 'Delete comment', message: 'Remove this comment?', danger: true })) {
          await viewModules.readerView.handleDeleteReaderComment(el.dataset.commentId);
        }
        break;
      case 'report-reader-comment': {
        const commentReasons = [
          { value: 'spam', label: 'Spam' },
          { value: 'harassment', label: 'Harassment / Abuse' },
          { value: 'spoiler', label: 'Unmarked Spoiler' },
          { value: 'other', label: 'Other' }
        ];
        const reason = await showSelectDialog({
          title: 'Report comment',
          message: 'Reason:',
          selectOptions: commentReasons.map((r) => r.value),
          selectValueToLabel: (v) => commentReasons.find((r) => r.value === v)?.label || v
        });
        if (!reason) break;
        const details = reason === 'other'
          ? (await showPromptDialog({ title: 'Details', required: false })) || ''
          : '';
        await viewModules.readerView.handleReportReaderComment(el.dataset.commentId, reason, details);
        break;
      }
      case 'admin-refresh-all':
        if (state.user?.isAdmin) {
          const mod = await ensureAdminModuleLoaded();
          await mod.loadAdminData();
          showToast('Admin panel refreshed.');
        }
        break;
      case 'admin-toggle-auto-update': await viewModules.adminView.handleAdminToggleAutoUpdate(); break;
      case 'admin-run-auto-update': await viewModules.adminView.handleAdminRunAutoUpdate(); break;
      case 'admin-clear-cache': await viewModules.adminView.handleAdminClearCache(); break;
      case 'admin-reset-source-health': await viewModules.adminView.handleAdminResetSourceHealth(); break;
      case 'admin-reply-feedback': {
        const reply = await showPromptDialog({
          title: 'Reply to feedback',
          message: 'Write an admin response (optional, marks feedback as resolved):',
          required: false
        });
        if (reply === null) break;
        await viewModules.adminView.handleAdminReplyFeedback(el.dataset.feedbackId, reply, 'resolved');
        break;
      }
      case 'admin-switch-tab': viewModules.adminView.switchAdminTab(el.dataset.adminTab); break;
      case 'admin-run-sync': await viewModules.adminView.handleAdminRunSync(); break;
      case 'admin-stop-sync': await viewModules.adminView.handleAdminStopSync(); break;
      case 'admin-refresh-sync-status': await viewModules.adminView.handleAdminRefreshSyncStatus(); break;
      case 'admin-cleanup-orphans': await viewModules.adminView.handleAdminCleanupOrphans(); break;
      case 'admin-cleanup-history': await viewModules.adminView.handleAdminCleanupHistory(); break;
      case 'admin-vacuum-db': await viewModules.adminView.handleAdminVacuumDb(); break;
      case 'admin-migrate-nsfw': await viewModules.adminView.handleAdminMigrateNsfw(); break;
      case 'admin-delete-report': await viewModules.adminView.handleAdminDeleteReport(el.dataset.reportId); break;
      case 'admin-ban-manga-from-report': await viewModules.adminView.handleAdminBanMangaFromReport(el.dataset.reportId, el.dataset.mangaId); break;
      case 'admin-ban-user-from-report': await viewModules.adminView.handleAdminBanUserFromReport(el.dataset.reportId, el.dataset.userId); break;
      case 'admin-delete-comment-from-report': await viewModules.adminView.handleAdminDeleteCommentFromReport(el.dataset.reportId, el.dataset.commentId); break;
      case 'admin-set-report-status': await viewModules.adminView.handleAdminSetReportStatus(el.dataset.reportId, el.dataset.status); break;
      case 'admin-search-catalog': await viewModules.adminView.loadAdminCatalog(true); break;
      case 'admin-load-duplicates': await viewModules.adminView.loadAdminDuplicates(); break;
      case 'admin-catalog-page': await viewModules.adminView.loadAdminCatalogPage(el.dataset.offset); break;
      case 'admin-ban-catalog-manga': await viewModules.adminView.handleAdminBanCatalogManga(el.dataset.mangaId); break;
      case 'admin-delete-user': await viewModules.adminView.handleAdminDeleteUser(el.dataset.userId); break;
      case 'admin-ban-user': await viewModules.adminView.handleAdminBanUser(el.dataset.userId); break;
      case 'admin-ban-user-ip': await viewModules.adminView.handleAdminBanUserIp(el.dataset.userId); break;
      case 'admin-unban-user-ip': await viewModules.adminView.handleAdminUnbanUserIp(el.dataset.ip); break;
      case 'admin-unban-manga': await viewModules.adminView.handleAdminUnbanManga(el.dataset.mangaId); break;
      case 'admin-toggle-source': await viewModules.adminView.handleAdminToggleSource(el.dataset.sourceId, el.dataset.sourceName, el.dataset.lang, el.dataset.nextState, el.dataset.provider, el); break;
      case 'admin-toggle-source-nsfw': await viewModules.adminView.handleAdminToggleSourceNsfw(el.dataset.sourceId, el.checked); break;
      case 'admin-delete-source': await viewModules.adminView.handleAdminDeleteSource(el.dataset.sourceId); break;
      case 'admin-delete-all-down-sources': await viewModules.adminView.handleAdminDeleteAllDownSources(); break;
      case 'admin-extension-action': await viewModules.adminView.handleAdminExtensionAction(el.dataset.pkgName, el.dataset.extAction, el); break;
      case 'admin-extension-select': viewModules.adminView.handleAdminToggleExtensionSelect(el.dataset.pkgName, el.checked); break;
      case 'admin-extensions-select-visible': viewModules.adminView.handleAdminSelectVisibleExtensions(); break;
      case 'admin-extensions-clear-selection': viewModules.adminView.handleAdminClearExtensionSelection(); break;
      case 'admin-extensions-install-selected': await viewModules.adminView.handleAdminInstallSelectedExtensions(el); break;
      case 'review-duplicates': await viewModules.adminView.loadAdminDuplicates(); break;
      case 'admin-merge-group': await viewModules.adminView.handleAdminMergeGroup(el.dataset.groupIndex); break;
      case 'admin-view-source-mangas': await viewModules.adminView.loadAdminSourceMangas(el.dataset.sourceId, el.dataset.sourceName); break;
      case 'admin-preview-source': await viewModules.adminView.loadAdminRemoteSourceMangas(el.dataset.sourceId, el.dataset.sourceName); break;
      case 'admin-remote-search': await viewModules.adminView.handleAdminRemoteSearch(); break;
      case 'admin-remote-source-close': els.adminRemoteSourceModal.classList.add('hidden'); updateModalBodyLock(); break;
      case 'admin-delete-feedback': await viewModules.adminView.handleAdminDeleteFeedback(el.dataset.feedbackId); break;
      case 'admin-delete-comment': await viewModules.adminView.handleAdminDeleteComment(el.dataset.commentId); break;
      case 'admin-unban-user': await viewModules.adminView.handleAdminUnbanUser(el.dataset.userId); break;
      case 'toggle-admin-user': await viewModules.adminView.handleToggleAdminUser(el.dataset.userId, el.dataset.nextAdmin === '1'); break;
      case 'admin-merge-manga-prompt':
        {
          const targetIdRaw = await showPromptDialog({ title: 'Merge Manga', message: 'Enter the ID of the manga you want to KEEP (target). This manga (ID ' + state.details.mangaId + ') will be merged INTO it and then deleted.', required: true });
          const targetMangaId = Number(targetIdRaw);
          if (!targetIdRaw) return;
          if (!Number.isInteger(targetMangaId) || targetMangaId <= 0) { showToast('Invalid target ID.'); return; }
          if (targetMangaId === Number(state.details.mangaId)) { showToast('Target ID cannot be the same as current ID.'); return; }

          if (await showConfirmDialog({ title: 'Confirm Merge', message: `Are you sure you want to merge ID ${state.details.mangaId} INTO ID ${targetMangaId}? This cannot be undone.`, danger: true })) {
            try {
              await request('/api/admin/mangas/merge', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({ targetMangaId, sourceMangaIds: [state.details.mangaId] })
              });
              showToast('Manga merged successfully.');
              els.mangaAdminToolsModal.classList.add('hidden');
              updateModalBodyLock();
              await openDetails(targetMangaId);
            } catch (err) {
              showToast(`Error merging: ${err.message}`);
            }
          }
        }
        break;
      case 'admin-ban-manga-now':        if (await showConfirmDialog({ title: 'Ban', message: 'Ban for good? It will disappear from all catalogs and libraries.', danger: true })) {
          try {
            await request(`/api/admin/banned-mangas`, { 
              method: 'POST', 
              headers: authHeaders(), 
              body: JSON.stringify({ mangaId: state.details.mangaId, reason: 'Manual ban via admin' }) 
            });
            showToast('Manga banned successfully.');
            goToView('discover');
            await loadMangas();
            await loadLibrary();
            if (viewModules.adminView) await viewModules.adminView.loadAdminData();
          } catch (err) {
            showToast(`Error banning: ${err.message}`);
          }
        }
        break;
      case 'admin-download-manga':
        await handleAdminDownloadManga();
        break;
      case 'admin-delete-downloaded-manga':
        await handleAdminDeleteDownloadedManga();
        break;
      case 'admin-toggle-manga-source': 
        try {
          await request(`/api/admin/mangas/${state.details.mangaId}/sources/${el.dataset.sourceId}`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ removed: el.dataset.removed === '1' }) });
          await openMangaAdminTools();
        } catch (err) { showToast(err.message); }
        break;
      case 'review-duplicates':
        await viewModules.adminView.loadAdminDuplicates();
        break;
      case 'admin-merge-group':
        await viewModules.adminView.handleAdminMergeGroup(el.dataset.groupIndex);
        break;
      case 'close-manga-categories': els.mangaCategoriesModal.classList.add('hidden'); updateModalBodyLock(); break;
      case 'manga-categories-save':
        if (!categoryModalState) return;
        try {
          await request(`/api/mangas/${categoryModalState.mangaId}/categories`, { method: 'PUT', headers: authHeaders(), body: JSON.stringify({ categoryIds: Array.from(categoryModalState.selectedIds) }) });
          els.mangaCategoriesModal.classList.add('hidden'); updateModalBodyLock(); showToast('Categories saved.'); await loadLibrary();
        } catch (err) { showToast(err.message); }
        break;
    }
  });

  els.mangaSearchBtn.addEventListener('click', () => {
    const q = normalizeSearchQuery(els.mangaSearch.value);
    state.discover.search = q;
    try {
      const hasAdvanced = viewModules.libraryView.countAdvancedFilterRules(state.discover.advanced) > 0;
      if (q || hasAdvanced) { loadMangas(); }
      else { state.discover.advanced = getDefaultLibraryAdvancedFilters(); loadRecommendedMangas({ random: true }); viewModules.discoverView.renderMangas(); }
    } catch(e) { console.error('Search error:', e); loadMangas(); }
  });
  els.mangaSearch.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      const q = normalizeSearchQuery(els.mangaSearch.value);
      state.discover.search = q;
      const hasAdvanced = viewModules.libraryView.countAdvancedFilterRules(state.discover.advanced) > 0;
      if (q || hasAdvanced) loadMangas();
      else { state.discover.advanced = getDefaultLibraryAdvancedFilters(); loadRecommendedMangas({ random: true }); viewModules.discoverView.renderMangas(); }
    }
  });
  els.commentForm.addEventListener('submit', viewModules.readerView.handleCommentSubmit);
  els.librarySearch.addEventListener('input', (e) => {
    librarySearchTimer = debounceWithTimer(librarySearchTimer, 300, () => { state.libraryFilters.search = normalizeSearchQuery(e.target.value); viewModules.libraryView.renderLibrary(); });
  });

  els.rankingGenreFilter.addEventListener('change', (e) => { state.rankingFilters.category = e.target.value; loadRanking(); });
  els.rankingStatusFilter.addEventListener('change', (e) => { state.rankingFilters.status = e.target.value; loadRanking(); });
  els.rankingLanguageFilter.addEventListener('change', (e) => { state.rankingFilters.language = e.target.value; loadRanking(); });
  els.adminRemoteSearchInput?.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      viewModules?.adminView?.handleAdminRemoteSearch?.();
    }
  });

  if (els.discoverLoadMore) {
    discoverObserver = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && state.discover.hasMore && !state.discover.isLoadingMore) loadMangas({ append: true });
    }, { rootMargin: '300px' });
    discoverObserver.observe(els.discoverLoadMore);
  }

  els.readerTapCenter?.addEventListener('click', () => viewModules.readerView.toggleReaderOverlay());
  els.readerTapLeft?.addEventListener('click', () => viewModules.readerView.goToPreviousPage());
  els.readerTapRight?.addEventListener('click', () => viewModules.readerView.goToNextPage());

  // Double-tap zoom (so paged mode)
  const forwardDblClick = (e) => {
    if (state.reader.mode === 'paged') {
      viewModules.readerView.handleReaderDoubleTap?.(e);
    }
  };
  els.readerTapCenter?.addEventListener('dblclick', forwardDblClick);
  els.readerTapLeft?.addEventListener('dblclick', forwardDblClick);
  els.readerTapRight?.addEventListener('dblclick', forwardDblClick);

  els.readerModeSelect.addEventListener('change', (e) => {
    state.reader.mode = e.target.value;
    viewModules.readerView.saveReaderPrefs?.();
    viewModules.readerView.renderReaderContent();
  });

  els.readerFitSelect?.addEventListener('change', (e) => {
    viewModules.readerView.setReaderFitMode?.(e.target.value);
  });

  els.readerDirectionBtn?.addEventListener('click', () => {
    viewModules.readerView.toggleReaderDirection?.();
  });

  els.readerZoomInBtn?.addEventListener('click', () => {
    viewModules.readerView.zoomReaderBy?.(0.35);
  });

  els.readerZoomOutBtn?.addEventListener('click', () => {
    viewModules.readerView.zoomReaderBy?.(-0.35);
  });

  els.readerZoomResetBtn?.addEventListener('click', () => {
    viewModules.readerView.resetReaderZoom?.({ animate: true });
  });

  els.readerFullscreenBtn?.addEventListener('click', () => {
    viewModules.readerView.toggleReaderFullscreen?.();
  });

  els.readerPrevChapterBtn?.addEventListener('click', () => {
    viewModules.readerView.goToPreviousChapter?.();
  });

  els.readerNextChapterBtn?.addEventListener('click', () => {
    viewModules.readerView.goToNextChapter?.();
  });

  els.readerPageSlider?.addEventListener('input', (e) => {
    const val = Number(e.target.value) || 1;
    const max = Number(e.target.max) || 1;
    if (els.readerScrubberLabel) {
      els.readerScrubberLabel.textContent = `${val} / ${max}`;
    }
  });

  els.readerPageSlider?.addEventListener('change', (e) => {
    const val = Number(e.target.value) || 1;
    viewModules.readerView.goToReaderPage?.(val);
  });
}

function bindDetailsSelects() {
  const reloadForSelection = async ({ sourceId = '' } = {}) => {
    const mid = Number(state.details.mangaId);
    if (!Number.isInteger(mid)) return;

    const currentChapter = (state.details.chapters || []).find(
      (c) => String(c.id) === String(state.details.selectedChapterId)
    );
    const preserveChapterNumber = currentChapter ? currentChapter.chapterNumber : null;

    state.details.isLoadingChapters = true;
    viewModules.detailsView.renderDetails();
    try {
      await fetchDetailsChaptersForManga(mid, {
        sourceId,
        preserveChapterNumber,
        pg: 1
      });
    } catch (err) {
      showToast(`Error loading chapters: ${err.message}`);
    } finally {
      state.details.isLoadingChapters = false;
      viewModules.detailsView.renderDetails();
    }
  };

  els.detailsLanguageFilter?.addEventListener('change', async (e) => {
    state.details.selectedLanguage = e.target.value;
    state.details.selectedSourceId = '';
    await reloadForSelection();
  });

  els.detailsSourceSelect?.addEventListener('change', async (e) => {
    const nextSourceId = String(e.target.value || '').trim();
    state.details.selectedSourceId = nextSourceId;
    await reloadForSelection({ sourceId: nextSourceId });
  });
}

function bindReaderSelects() {
  els.readerChapterSelect.addEventListener('change', async (e) => {
    await viewModules.readerView.changeReaderChapter(e.target.value, 1);
  });
  els.readerPageSelect.addEventListener('change', (e) => {
    viewModules.readerView.goToReaderPage(Number(e.target.value));
  });
}

function renderAll() {
  viewModules.discoverView.renderMangas(); viewModules.libraryView.renderLibrary(); viewModules.historyView.renderHistory();
  viewModules.rankingView.renderRanking(); viewModules.settingsView.renderSettings();
  if (viewModules.adminView) viewModules.adminView.renderAdmin();
  viewModules.detailsView.renderDetails(); renderViews();
}

async function init() {
  await ensureBaseModulesLoaded(); await ensureViewModulesLoaded();
  restoreUiState(); bindEvents(); bindDetailsSelects(); bindReaderSelects();
  renderViews();
  if (state.token) {
    await afterAuthLoad();
  } else {
    if (notificationsPollTimer) clearInterval(notificationsPollTimer);
    state.notifications.items = [];
    state.notifications.unreadCount = 0;
    renderNotificationsBadge();
    renderAuthState();
    loadRecommendedMangas({ random: true });
  }
}

init();
