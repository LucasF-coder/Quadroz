import { state, els, FALLBACK_COVER } from '../state.js';
import { request, authHeaders } from '../services/request.js';
import { formatDateTime, formatReportReason, coverSrc, mangaCoverSrc, truncateText, escapeHtml } from '../utils/format.js';
import { safeRender, emptyHtml, showToast, updateModalBodyLock } from '../utils/dom.js';

async function fetchRemoteSuwayomiSources() {
  try {
    if (els.adminAllSourcesList) {
      els.adminAllSourcesList.innerHTML = '<p class="panel-subtitle">Carregando fontes disponíveis no Suwayomi...</p>';
    }
    const d = await request('/api/admin/sources/remote', { skipCache: true });
    state.admin.allSuwayomiSources = d.sources || [];
    renderAdminAllSources();
  } catch (err) {
    showToast(err.message);
  }
}

export async function loadAdminExtensions() {
  const listEl = document.getElementById('adminExtensionsList');
  if (listEl) {
    listEl.innerHTML = '<p class="panel-subtitle">Carregando catálogo de extensões Mihon (Keiyoushi)...</p>';
  }
  try {
    const d = await request('/api/admin/extensions', { skipCache: true });
    state.admin.extensions = Array.isArray(d?.extensions) ? d.extensions : [];
    renderAdminExtensions();
  } catch (err) {
    if (listEl) listEl.innerHTML = `<p class="color-danger">Erro: ${escapeHtml(err.message)}</p>`;
    showToast(err.message);
  }
}

const selectedExtensionPkgs = new Set();

export function bindAdminActions() {
  els.adminShowEnabledSourcesBtn?.addEventListener('click', () => {
    state.admin.sourceSubTab = 'enabled';
    renderAdminSourcesSubTabs();
    if (!Array.isArray(state.admin.enabledSources) || state.admin.enabledSources.length === 0) {
      loadAdminEnabledSources();
    }
  });
  els.adminShowAllSourcesBtn?.addEventListener('click', () => {
    state.admin.sourceSubTab = 'all';
    renderAdminSourcesSubTabs();
    const tasks = [];
    if (!Array.isArray(state.admin.enabledSources) || state.admin.enabledSources.length === 0) {
      tasks.push(loadAdminEnabledSources());
    }
    if (!Array.isArray(state.admin.allSuwayomiSources) || state.admin.allSuwayomiSources.length === 0) {
      tasks.push(fetchRemoteSuwayomiSources());
    }
    if (tasks.length > 0) Promise.all(tasks).then(() => renderAdminAllSources());
  });
  document.getElementById('adminShowExtensionsBtn')?.addEventListener('click', () => {
    state.admin.sourceSubTab = 'extensions';
    renderAdminSourcesSubTabs();
    if (!Array.isArray(state.admin.extensions) || state.admin.extensions.length === 0) {
      loadAdminExtensions();
    }
  });
  document.getElementById('adminEnabledSourceSearch')?.addEventListener('input', renderAdminEnabledSources);
  document.getElementById('adminEnabledSourceStatusFilter')?.addEventListener('change', renderAdminEnabledSources);
  document.getElementById('adminExtensionsSearch')?.addEventListener('input', renderAdminExtensions);
  document.getElementById('adminExtensionsLangFilter')?.addEventListener('change', renderAdminExtensions);
  document.getElementById('adminExtensionsShowNsfw')?.addEventListener('change', renderAdminExtensions);
  document.getElementById('adminFetchExtensionsBtn')?.addEventListener('click', loadAdminExtensions);
  els.adminCatalogSearch?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') loadAdminCatalog(true);
  });
  els.adminUsersSearch?.addEventListener('input', renderAdminUsers);
  document.getElementById('adminReportsStatusFilter')?.addEventListener('change', renderAdminReports);
  document.getElementById('adminCommentsSearch')?.addEventListener('input', renderAdminComments);
  document.getElementById('adminFetchAllSourcesBtn')?.addEventListener('click', fetchRemoteSuwayomiSources);
}

export async function loadAdminData() {
  if (!state.user?.isAdmin) return;
  const loadErrors = [];

  const safeReq = async (url) => {
    try {
      return await request(url, { headers: authHeaders(false), skipCache: true });
    } catch (error) {
      loadErrors.push(`${url}: ${error.message}`);
      return {};
    }
  };

  try {
    const [ov, sync, rep, users, feed, comm, banM, banU, health, dl, autoUp, enabledSrc] = await Promise.all([
      safeReq('/api/admin/overview'),
      safeReq('/api/admin/sync/status'),
      safeReq('/api/admin/reports'),
      safeReq('/api/admin/users'),
      safeReq('/api/admin/feedback'),
      safeReq('/api/admin/comments'),
      safeReq('/api/admin/banned-mangas'),
      safeReq('/api/admin/banned-users'),
      safeReq('/api/admin/catalog/health'),
      safeReq('/api/admin/downloads'),
      safeReq('/api/admin/settings/auto-update'),
      state.user?.isOwner ? safeReq('/api/admin/sources') : Promise.resolve({})
    ]);

    state.admin.loadErrors = loadErrors;
    state.admin.stats = ov.stats || {};
    state.admin.syncStatus = sync.sync || {};
    state.admin.sourceHealth = sync.sourceHealth || ov.sourceHealth || {};
    state.admin.reports = rep.reports || [];
    state.admin.users = users.users || [];
    state.admin.feedback = feed.feedback || [];
    state.admin.comments = comm.comments || [];
    state.admin.bannedMangas = banM.bannedMangas || [];
    state.admin.bannedUsers = banU.bannedUsers || banU.users || [];
    state.admin.catalogHealth = health.health || sync.catalogHealth || ov.catalogHealth || {};
    state.admin.downloads = dl.downloads || [];
    if (state.user?.isOwner && Array.isArray(enabledSrc?.sources)) {
      state.admin.enabledSources = enabledSrc.sources;
    }
    state.admin.autoUpdate = autoUp && typeof autoUp.enabled === 'boolean'
      ? autoUp
      : { enabled: true, intervalHours: 6, status: {} };
    state.admin.loaded = true;

    renderAdmin();
  } catch (error) {
    state.admin.loadErrors = loadErrors.concat(`Admin data: ${error.message}`);
    renderAdminLoadErrors();
  }
}

export function renderAdmin() {
  renderAdminTabs(); renderAdminLoadErrors(); renderAdminStats(); renderAdminSystemHealth();
  renderAdminAutoUpdate(); renderAdminDownSources(); renderAdminDownloads();
  renderAdminSyncStatus(); renderAdminCatalogHealth(); renderAdminUsers();
  renderAdminReports(); renderAdminFeedback(); renderAdminComments();
  renderAdminBannedMangas(); renderAdminBannedUsers(); renderAdminSourcesSubTabs(); renderAdminCatalog();
}

export function renderAdminAutoUpdate() {
  const cfg = state.admin.autoUpdate || { enabled: true, intervalHours: 6, status: {} };
  const btn = document.getElementById('adminAutoUpdateToggleBtn');
  if (btn) {
    btn.textContent = cfg.enabled ? 'Auto-Update Downloads: ON' : 'Auto-Update Downloads: OFF';
    btn.classList.toggle('btn-primary', Boolean(cfg.enabled));
    btn.classList.toggle('btn-danger', !cfg.enabled);
  }
  const statusEl = document.getElementById('adminAutoUpdateStatus');
  if (statusEl) {
    const st = cfg.status || {};
    const runState = st.running ? 'Executando agora...' : (cfg.enabled ? `Ativo (a cada ${cfg.intervalHours || 6}h)` : 'Desabilitado');
    const lastInfo = st.lastFinishedAt
      ? ` • Última verificação: ${formatDateTime(st.lastFinishedAt)} (${Number(st.lastCheckedMangas) || 0} mangás, ${Number(st.lastNewChapters) || 0} novos caps)`
      : '';
    statusEl.textContent = `Auto-update de mangás baixados: ${runState}${lastInfo}`;
  }
}

export async function handleAdminToggleAutoUpdate() {
  const current = state.admin.autoUpdate?.enabled !== false;
  const next = !current;
  try {
    const d = await request('/api/admin/settings/auto-update', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ enabled: next })
    });
    state.admin.autoUpdate = d;
    renderAdminAutoUpdate();
    showToast(next ? 'Auto-update de downloads habilitado.' : 'Auto-update de downloads desabilitado.');
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
}

export async function handleAdminRunAutoUpdate() {
  try {
    const d = await request('/api/admin/downloads/auto-update/run', {
      method: 'POST',
      headers: authHeaders(false)
    });
    showToast(d?.alreadyRunning ? 'Verificação de downloads já está em andamento.' : 'Verificação de novos capítulos nos mangás baixados iniciada!');
    await loadAdminData();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
}

export function renderAdminDownSources() {
  const container = document.getElementById('adminDownSourcesList');
  if (!container) return;
  const downSources = Array.isArray(state.admin.sourceHealth?.downSources) ? state.admin.sourceHealth.downSources : [];
  if (downSources.length === 0) {
    container.innerHTML = '<p class="panel-subtitle"><span class="status-dot online"></span>Todas as fontes monitoradas estão saudáveis.</p>';
    return;
  }
  const canDelete = Boolean(state.user?.isOwner);
  const headerBar = canDelete
    ? `<div class="inline-tools margin-bottom" style="justify-content:space-between;">
         <span class="panel-subtitle">${downSources.length} fonte(s) caída(s) detectada(s).</span>
         <button class="btn btn-danger btn-sm" data-action="admin-delete-all-down-sources">Remover todas as caídas</button>
       </div>`
    : '';
  container.innerHTML = headerBar + downSources.map((src) => {
    const match = /^suwayomi:\/\/source\/(.+)$/i.exec(String(src.sourceUrl || '').trim());
    const sourceId = match ? match[1] : '';
    return `
      <div class="settings-cat-row">
        <div>
          <p><strong><span class="status-dot down"></span>${escapeHtml(src.sourceName || src.sourceUrl || 'Fonte desconhecida')}</strong> <span class="admin-status-badge">${Number(src.failureCount) || 1} falhas</span></p>
          <p class="panel-subtitle">${escapeHtml(src.lastError || 'Indisponível')} • ${formatDateTime(src.lastCheckedAt)}</p>
        </div>
        ${canDelete && sourceId ? `<div class="inline-tools"><button class="btn btn-danger btn-sm" data-action="admin-delete-source" data-source-id="${escapeHtml(sourceId)}">Remover</button></div>` : ''}
      </div>
    `;
  }).join('');
}

export function renderAdminDownloads() {
  const container = document.getElementById('adminDownloadsList');
  if (!container) return;
  const downloads = Array.isArray(state.admin.downloads) ? state.admin.downloads : [];
  if (downloads.length === 0) {
    container.innerHTML = '<p class="panel-subtitle">No locally downloaded mangas yet.</p>';
    return;
  }
  container.innerHTML = downloads.map((item) => `
    <div class="settings-cat-row">
      <div>
        <p><strong>${escapeHtml(item.title || `Manga #${item.mangaId}`)}</strong> <span class="chip">${escapeHtml(String(item.fileFormat || 'webp').toUpperCase())}</span></p>
        <p class="panel-subtitle">${Number(item.chaptersCount) || 0} ch. • ${Number(item.pagesCount) || 0} pages • Updated ${formatDateTime(item.updatedAt)}</p>
      </div>
      <div class="inline-tools">
        <button class="btn" data-action="open-details" data-manga-id="${Number(item.mangaId)}">Open</button>
      </div>
    </div>
  `).join('');
}

export async function handleAdminClearCache() {
  try {
    await request('/api/admin/cache/clear', { method: 'POST', headers: authHeaders(false) });
    showToast('Server caches cleared.');
  } catch (err) {
    showToast(`Failed to clear cache: ${err.message}`);
  }
}

export async function handleAdminResetSourceHealth() {
  try {
    const d = await request('/api/admin/sources/health/reset', { method: 'POST', headers: authHeaders(false) });
    showToast(`Reset ${Number(d?.resetCount) || 0} down sources.`);
    await loadAdminData();
  } catch (err) {
    showToast(`Reset failed: ${err.message}`);
  }
}

export async function handleAdminReplyFeedback(feedbackId, adminNotes, status = 'resolved') {
  const id = Number(feedbackId);
  if (!Number.isInteger(id)) return;
  try {
    await request(`/api/admin/feedback/${id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ status, adminNotes })
    });
    showToast('Feedback updated.');
    await loadAdminData();
  } catch (err) {
    showToast(`Failed to update feedback: ${err.message}`);
  }
}

function renderAdminLoadErrors() {
  if (!els.adminLoadErrors) return;
  const errors = Array.isArray(state.admin.loadErrors) ? state.admin.loadErrors : [];
  els.adminLoadErrors.classList.toggle('hidden', errors.length === 0);
  els.adminLoadErrors.innerHTML = errors.length
    ? `<strong>Some admin data could not be loaded.</strong><ul>${errors.map((error) => `<li>${escapeHtml(error)}</li>`).join('')}</ul>`
    : '';
}

export function renderAdminTabs() {
  const sourceTab = els.adminSubTabs?.querySelector('[data-admin-tab="sources"]');
  const sourcePanel = els.adminView?.querySelector('[data-admin-panel="sources"]');
  const canManageSources = Boolean(state.user?.isOwner);
  sourceTab?.classList.toggle('hidden', !canManageSources);
  sourcePanel?.classList.toggle('hidden', !canManageSources);

  if (!canManageSources && state.admin.activeTab === 'sources') {
    state.admin.activeTab = 'overview';
  }

  const active = state.admin.activeTab || 'overview';
  if (els.adminSubTabs) els.adminSubTabs.querySelectorAll('[data-admin-tab]').forEach(b => b.classList.toggle('active', b.dataset.adminTab === active));
  if (els.adminView) els.adminView.querySelectorAll('[data-admin-panel]').forEach(p => {
    p.classList.toggle('hidden', p.dataset.adminPanel !== active || (p.dataset.adminPanel === 'sources' && !canManageSources));
  });
}

export function renderAdminStats() {
  const s = state.admin.stats || {};
  const cards = [
    { label: 'Users', v: s.usersCount, t: 'users' },
    { label: 'Open reports', v: s.pendingReportsCount, t: 'reports' },
    { label: 'Pending feedback', v: s.pendingFeedbackCount, t: 'feedback' },
    { label: 'Catalog titles', v: s.mangasCount, t: 'catalog' },
    { label: 'Saved titles', v: s.savedMangasCount, t: 'catalog' },
    { label: 'Library entries', v: s.libraryEntriesCount, t: 'users' },
    { label: 'Comments', v: s.commentsCount, t: 'comments' }
  ];
  els.adminStats.innerHTML = cards.map(c => `<div class="stat-card" data-action="admin-switch-tab" data-admin-tab="${c.t}"><p class="stat-value">${c.v || 0}</p><p class="stat-label">${c.label}</p></div>`).join('');
}

function renderAdminSystemHealth() {
  if (!els.adminSystemHealth) return;
  const sync = state.admin.syncStatus || {};
  const sources = state.admin.sourceHealth || {};
  const catalog = state.admin.catalogHealth || {};
  const cards = [
    { label: 'Sync', value: sync.running ? 'Running' : 'Idle', detail: sync.error || sync.trigger || 'No active job', tab: 'sync' },
    { label: 'Sources online', value: Number(sources.upCount) || 0, detail: `${Number(sources.downCount) || 0} unavailable`, tab: state.user?.isOwner ? 'sources' : 'sync' },
    { label: 'Missing covers', value: Number(catalog.missingCover) || 0, detail: 'Catalog quality', tab: 'catalog' },
    { label: 'Duplicate groups', value: Number(catalog.duplicatedTitleGroups) || 0, detail: 'Review title matches', action: 'admin-load-duplicates' }
  ];
  els.adminSystemHealth.innerHTML = cards.map((card) => `
    <div class="stat-card" ${card.action ? `data-action="${card.action}"` : `data-action="admin-switch-tab" data-admin-tab="${card.tab}"`}>
      <p class="stat-value">${escapeHtml(String(card.value))}</p>
      <p class="stat-label">${escapeHtml(card.label)}</p>
      <p class="panel-subtitle">${escapeHtml(card.detail)}</p>
    </div>
  `).join('');
}

export function renderAdminUsers() {
  if (!els.adminUsersList) return;
  const now = new Date().getTime();
  const allUsers = state.admin.users || [];
  const search = String(els.adminUsersSearch?.value || '').trim().toLowerCase();
  const users = allUsers.filter((user) => (
    !search
    || String(user.username || '').toLowerCase().includes(search)
    || String(user.email || '').toLowerCase().includes(search)
  ));
  const onlineCount = allUsers.filter((user) => {
    const lastSeen = user.lastSeenAt ? new Date(user.lastSeenAt.replace(' ', 'T') + 'Z').getTime() : 0;
    return now - lastSeen < 5 * 60 * 1000;
  }).length;
  if (els.adminUsersSummary) {
    els.adminUsersSummary.textContent = `${users.length} shown • ${onlineCount} active in the last 5 minutes`;
  }
  
  els.adminUsersList.innerHTML = users.map(u => {
    const lastSeen = u.lastSeenAt ? new Date(u.lastSeenAt.replace(' ', 'T') + 'Z').getTime() : 0;
    const isOnline = (now - lastSeen) < 5 * 60 * 1000;
    const status = isOnline ? '<span class="status-online" style="color: green;">● Online</span>' : `<span class="status-offline" style="color: grey;">● Last seen: ${escapeHtml(u.lastSeenAt || 'Never')}</span>`;
    const roleLabel = u.isOwner ? 'Owner' : (u.isAdmin ? 'Admin' : 'User');
    const normalizedIp = String(u.lastIp || '').trim();
    const ipLabel = normalizedIp || 'No IP';
    const ipStatus = u.isIpBanned ? '<span style="color:#c62828;">IP blocked</span>' : '<span style="color:#2e7d32;">IP allowed</span>';
    const ipAction = !normalizedIp
      ? '<button class="btn" disabled>No IP</button>'
      : (u.isIpBanned
        ? `<button class="btn" data-action="admin-unban-user-ip" data-ip="${escapeHtml(normalizedIp)}">Unban IP</button>`
        : `<button class="btn btn-danger" data-action="admin-ban-user-ip" data-user-id="${u.id}">Ban IP</button>`);
    
    return `
      <div class="settings-cat-row admin-catalog-row">
        <div>
          <p><strong>${escapeHtml(u.username)}</strong> (${escapeHtml(u.email)})</p>
          <p>${status} - ${roleLabel}</p>
          <p>IP: <code>${escapeHtml(ipLabel)}</code> - ${ipStatus}</p>
        </div>
        <div class="inline-tools">
          <button class="btn" data-action="toggle-admin-user" data-user-id="${u.id}" data-next-admin="${u.isAdmin?0:1}">${u.isAdmin?'Remove Admin':'Make Admin'}</button>
          <button class="btn btn-danger" data-action="admin-ban-user" data-user-id="${u.id}">Ban</button>
          ${ipAction}
          <button class="btn btn-danger" data-action="admin-delete-user" data-user-id="${u.id}">Delete</button>
        </div>
      </div>
    `;
  }).join('') || emptyHtml('No users.');
}

export function renderAdminReports() {
  if (!els.adminReportsList) return;
  const allReports = Array.isArray(state.admin.reports) ? state.admin.reports : [];
  const statusFilter = String(document.getElementById('adminReportsStatusFilter')?.value || 'open');
  const filtered = statusFilter === 'all'
    ? allReports
    : allReports.filter((r) => String(r.status || 'open') === statusFilter);
  const openCount = allReports.filter((r) => String(r.status || 'open') === 'open').length;
  const summaryEl = document.getElementById('adminReportsSummary');
  if (summaryEl) {
    summaryEl.textContent = `${filtered.length} shown • ${openCount} open / ${allReports.length} total`;
  }
  const repTab = els.adminSubTabs?.querySelector('[data-admin-tab="reports"]');
  if (repTab) repTab.textContent = openCount > 0 ? `Reports (${openCount})` : 'Reports';

  els.adminReportsList.innerHTML = filtered.map((r) => {
    const source = r?.reportSource;
    const sourcePieces = [];
    if (source?.sourceName) sourcePieces.push(source.sourceName);
    if (source?.sourceId) sourcePieces.push(`ID ${source.sourceId}`);
    if (source?.sourceLanguage) sourcePieces.push(String(source.sourceLanguage).toUpperCase());
    if (source?.chapterId) sourcePieces.push(`Chapter ${source.chapterId}`);
    const sourceHtml = sourcePieces.length > 0
      ? `<p><strong>Fonte no momento do report:</strong> ${escapeHtml(sourcePieces.join(' • '))}</p>`
      : '';
    const status = String(r.status || 'open');
    const moderationActions = [];
    if (r.targetType === 'manga' && status !== 'resolved') {
      moderationActions.push(`<button class="btn btn-danger" data-action="admin-ban-manga-from-report" data-report-id="${r.id}">Ban title</button>`);
    }
    if (r.targetType === 'comment' && status !== 'resolved') {
      moderationActions.push(`<button class="btn btn-danger" data-action="admin-delete-comment-from-report" data-report-id="${r.id}">Remove comment</button>`);
      moderationActions.push(`<button class="btn btn-danger" data-action="admin-ban-user-from-report" data-report-id="${r.id}">Ban commenter</button>`);
    }
    if (status === 'open') {
      moderationActions.push(`<button class="btn" data-action="admin-set-report-status" data-status="in_review" data-report-id="${r.id}">Mark in review</button>`);
    }
    if (!['resolved', 'dismissed'].includes(status)) {
      moderationActions.push(`<button class="btn btn-primary" data-action="admin-set-report-status" data-status="resolved" data-report-id="${r.id}">Resolve</button>`);
      moderationActions.push(`<button class="btn" data-action="admin-set-report-status" data-status="dismissed" data-report-id="${r.id}">Dismiss</button>`);
    } else {
      moderationActions.push(`<button class="btn" data-action="admin-set-report-status" data-status="open" data-report-id="${r.id}">Reopen</button>`);
    }
    const targetMangaId = Number(r.targetId);
    const targetAction = r.targetType === 'manga' && Number.isInteger(targetMangaId) && targetMangaId > 0
      ? `<button class="btn" data-action="open-details" data-manga-id="${targetMangaId}">Open title</button>`
      : '';

    return `
      <div class="settings-cat-row settings-list-col">
        <p><strong>#${r.id} - ${escapeHtml(formatReportReason(r.reason))}</strong> (${escapeHtml(r.targetType)}) <span class="admin-status-badge">${escapeHtml(status.replace('_', ' '))}</span></p>
        <p><strong>Denunciante:</strong> ${escapeHtml(r.reporterUsername || `Usuário ${r.reporterUserId || '-'}`)} • ${formatDateTime(r.createdAt)}</p>
        <p>${escapeHtml(r.details || '-')}</p>
        ${sourceHtml}
        <div class="inline-tools">
          ${moderationActions.join('')}
          <button class="btn btn-danger" data-action="admin-delete-report" data-report-id="${r.id}">Excluir</button>
          ${targetAction}
        </div>
      </div>
    `;
  }).join('') || emptyHtml('Nenhum report neste filtro.');
}

export function renderAdminFeedback() {
  if (!els.adminFeedbackList) return;
  const allFeedback = Array.isArray(state.admin.feedback) ? state.admin.feedback : [];
  const pendingCount = allFeedback.filter((f) => String(f.status || 'new') === 'new').length;
  const fbTab = els.adminSubTabs?.querySelector('[data-admin-tab="feedback"]');
  if (fbTab) fbTab.textContent = pendingCount > 0 ? `Feedback (${pendingCount})` : 'Feedback';

  els.adminFeedbackList.innerHTML = allFeedback.map(f => `
    <div class="settings-cat-row settings-list-col">
      <p><strong>${escapeHtml(f.username)}</strong> - ${escapeHtml(String(f.category || 'general').toUpperCase())} <span class="admin-status-badge">${escapeHtml(f.status || 'new')}</span> • ${formatDateTime(f.createdAt)}</p>
      <p>${escapeHtml(f.message)}</p>
      ${f.adminNotes ? `<p class="panel-subtitle"><strong>Admin reply:</strong> ${escapeHtml(f.adminNotes)}</p>` : ''}
      <div class="inline-tools">
        <button class="btn btn-primary" data-action="admin-reply-feedback" data-feedback-id="${f.id}">Reply / Resolve</button>
        <button class="btn btn-danger" data-action="admin-delete-feedback" data-feedback-id="${f.id}">Delete</button>
      </div>
    </div>
  `).join('') || emptyHtml('No feedback.');
}

export function renderAdminComments() {
  if (!els.adminCommentsList) return;
  const allComments = Array.isArray(state.admin.comments) ? state.admin.comments : [];
  const query = String(document.getElementById('adminCommentsSearch')?.value || '').trim().toLowerCase();
  const filtered = query
    ? allComments.filter((c) => (
      String(c.username || '').toLowerCase().includes(query)
      || String(c.mangaTitle || '').toLowerCase().includes(query)
      || String(c.body || '').toLowerCase().includes(query)
    ))
    : allComments;
  const summaryEl = document.getElementById('adminCommentsSummary');
  if (summaryEl) {
    summaryEl.textContent = `${filtered.length} of ${allComments.length} comments`;
  }

  els.adminCommentsList.innerHTML = filtered.map(c => `
    <div class="settings-cat-row settings-list-col">
      <p><strong>${escapeHtml(c.username)}</strong> in <em>${escapeHtml(c.mangaTitle || `Manga #${c.mangaId}`)}</em> • ${formatDateTime(c.createdAt)}</p>
      <p>${escapeHtml(c.body)}</p>
      <div class="inline-tools">
        ${c.mangaId ? `<button class="btn" data-action="open-details" data-manga-id="${Number(c.mangaId)}">Open manga</button>` : ''}
        ${c.userId ? `<button class="btn btn-danger" data-action="admin-ban-user" data-user-id="${Number(c.userId)}">Ban user</button>` : ''}
        <button class="btn btn-danger" data-action="admin-delete-comment" data-comment-id="${c.id}">Remove</button>
      </div>
    </div>
  `).join('') || emptyHtml('No comments.');
}

export function renderAdminBannedMangas() {
  if (!els.adminBannedMangasList) return;
  els.adminBannedMangasList.innerHTML = (state.admin.bannedMangas || []).map(m => `
    <div class="settings-cat-row">
      <p><strong>ID: ${m.mangaId || m.manga_id}</strong> - ${escapeHtml(m.title || m.mangaTitle || 'Banned Manga')}</p>
      <button class="btn" data-action="admin-unban-manga" data-manga-id="${m.id}">Unban</button>
    </div>
  `).join('') || emptyHtml('No banned manga.');
}

export function renderAdminBannedUsers() {
  if (!els.adminBannedUsersList) return;
  els.adminBannedUsersList.innerHTML = (state.admin.bannedUsers || []).map(u => `
    <div class="settings-cat-row">
      <p><strong>${u.username || 'User ID: ' + (u.userId || u.user_id)}</strong> (${u.email || ''})</p>
      <button class="btn" data-action="admin-unban-user" data-user-id="${u.id}">Unban</button>
    </div>
  `).join('') || emptyHtml('No banned users.');
}

export function renderAdminSyncStatus() {
  if (!els.adminSyncStatus) return;
  const s = state.admin.syncStatus || {};
  const status = s.running ? 'Running' : 'Idle';
  const details = [
    `Last run: ${formatDateTime(s.endedAt)}`,
    s.trigger ? `Trigger: ${s.trigger}` : '',
    s.exitCode !== null && s.exitCode !== undefined ? `Exit: ${s.exitCode}` : '',
    s.error ? `Error: ${s.error}` : ''
  ].filter(Boolean);
  els.adminSyncStatus.innerHTML = `
    <div class="settings-cat-row">
      <div><p><strong>Sync: ${escapeHtml(status)}</strong></p><p>${details.map(escapeHtml).join(' • ') || 'No sync history.'}</p></div>
      <span class="admin-status-badge ${s.running ? 'is-running' : ''}">${s.running ? 'ACTIVE' : 'IDLE'}</span>
    </div>
  `;
}

export function renderAdminCatalogHealth() {
  if (!els.adminCatalogHealth) return;
  const h = state.admin.catalogHealth || {};
  const stats = [
    { label: 'Total Manga', v: h.totalMangas },
    { label: 'No Cover', v: h.missingCover },
    { label: 'No Description', v: h.missingDescription },
    { label: 'No Genres', v: h.missingGenres },
    { label: 'Duplicates', v: h.duplicatedTitleGroups, action: 'admin-load-duplicates' }
  ];

  els.adminCatalogHealth.innerHTML = stats.map(s => {
    const actionAttr = s.action ? `data-action="${s.action}"` : '';
    return `
      <div class="stat-card" ${actionAttr} style="${s.action ? 'cursor: pointer; border: 1px solid var(--primary-color);' : ''}">
        <p class="stat-value">${s.v || 0}</p>
        <p class="stat-label">${s.label}</p>
      </div>
    `;
  }).join('');
}

export async function loadAdminDuplicates() {
  try {
    const d = await request('/api/admin/catalog/duplicates', { headers: authHeaders(false) });
    state.admin.duplicateGroups = d.groups || [];
    state.admin.duplicateGroupsLoaded = true;
    renderAdminDuplicates();
  } catch (err) {
    showToast(err.message);
  }
}

export function renderAdminDuplicates() {
  const container = els.adminDuplicateGroups;
  if (!container) return;

  if (!state.admin.duplicateGroupsLoaded) {
    container.innerHTML = '';
    return;
  }

  const groups = state.admin.duplicateGroups || [];
  if (groups.length === 0) {
    container.innerHTML = '<h3>Duplicate review</h3><p class="panel-subtitle">No duplicate title groups found.</p>';
    return;
  }

  container.innerHTML = `
    <h3>Duplicate Title Groups</h3>
    <p>Select the version you want to <strong>KEEP</strong> (target). All others will be merged into it.</p>
    <div class="settings-list">
      ${groups.map((g, gi) => `
        <div class="settings-cat-row settings-list-col" style="border-bottom: 2px solid var(--border-color); padding-bottom: 15px;">
          <p><strong>Group: "${escapeHtml(g.normalizedTitle)}"</strong> (${g.count} versions)</p>
          <div class="duplicates-group">
            ${g.members.map((m, mi) => `
              <div class="duplicate-item" style="display: flex; gap: 10px; align-items: center; margin-bottom: 8px;">
                <input type="radio" name="target-${gi}" value="${m.id}" id="m-${m.id}" ${mi === 0 ? 'checked' : ''}>
                <img src="${mangaCoverSrc(m.id)}" style="width: 40px; height: 60px; object-fit: cover; border-radius: 4px;" />
                <div style="flex: 1;">
                  <label for="m-${m.id}" style="cursor: pointer;">
                    <p><strong>${escapeHtml(m.title)}</strong> (ID: ${m.id})</p>
                    <p class="text-muted" style="font-size: 0.85em;">${escapeHtml(m.author || 'No author')} • ${m.total_chapters || 0} chapters • ${m.source_lang || '?'}</p>
                  </label>
                </div>
                <button class="btn btn-sm" data-action="open-details" data-manga-id="${m.id}">Open</button>
              </div>
            `).join('')}
          </div>
          <div class="inline-tools">
            <button class="btn btn-primary" data-action="admin-merge-group" data-group-index="${gi}">Merge Group</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

export async function loadAdminCatalog(reset = false) {
  if (!els.adminCatalogList) return;
  const catalog = state.admin.catalog;
  if (reset) {
    catalog.search = String(els.adminCatalogSearch?.value || '').trim();
    catalog.offset = 0;
  }
  els.adminCatalogList.innerHTML = '<p class="loading-message">Loading catalog...</p>';
  try {
    const query = new URLSearchParams({
      limit: String(catalog.limit || 50),
      offset: String(catalog.offset || 0),
      search: catalog.search || ''
    });
    const payload = await request(`/api/admin/mangas?${query}`, { headers: authHeaders(false) });
    catalog.mangas = payload.mangas || [];
    catalog.total = Number(payload.total) || 0;
    catalog.offset = Number(payload.offset) || 0;
    renderAdminCatalog();
  } catch (error) {
    els.adminCatalogList.innerHTML = `<p class="color-danger">Catalog could not be loaded: ${escapeHtml(error.message)}</p>`;
    showToast(error.message);
  }
}

export function renderAdminCatalog() {
  if (!els.adminCatalogList) return;
  const catalog = state.admin.catalog;
  const bannedIds = new Set((state.admin.bannedMangas || []).map((item) => Number(item.mangaId || item.manga_id)));
  els.adminCatalogList.innerHTML = (catalog.mangas || []).map((manga) => {
    const banned = bannedIds.has(Number(manga.id));
    return `
      <div class="settings-cat-row">
        <div>
          <p><strong>${escapeHtml(manga.title || `Manga ${manga.id}`)}</strong> <span class="text-muted">#${Number(manga.id)}</span></p>
          <p>${escapeHtml(manga.author || 'Unknown author')} • ${Number(manga.total_chapters) || 0} chapters • ${escapeHtml(manga.source_lang || 'unknown')}</p>
        </div>
        <div class="inline-tools">
          <button class="btn" data-action="open-details" data-manga-id="${Number(manga.id)}">Open</button>
          ${banned
            ? '<span class="admin-status-badge">Banned</span>'
            : `<button class="btn btn-danger" data-action="admin-ban-catalog-manga" data-manga-id="${Number(manga.id)}">Ban</button>`}
        </div>
      </div>
    `;
  }).join('') || emptyHtml(catalog.search ? 'No catalog titles match this search.' : 'The catalog is empty.');

  const start = catalog.total ? catalog.offset + 1 : 0;
  const end = Math.min(catalog.total, catalog.offset + catalog.limit);
  els.adminCatalogPagination.innerHTML = `
    <span class="panel-subtitle">${start}-${end} of ${catalog.total}</span>
    <button class="btn" data-action="admin-catalog-page" data-offset="${Math.max(0, catalog.offset - catalog.limit)}" ${catalog.offset <= 0 ? 'disabled' : ''}>Previous</button>
    <button class="btn" data-action="admin-catalog-page" data-offset="${catalog.offset + catalog.limit}" ${end >= catalog.total ? 'disabled' : ''}>Next</button>
  `;

  renderAdminDuplicates();
}

export async function loadAdminCatalogPage(offset) {
  state.admin.catalog.offset = Math.max(0, Number(offset) || 0);
  await loadAdminCatalog(false);
}

export async function handleAdminBanCatalogManga(mangaId) {
  const id = Number(mangaId);
  if (!Number.isInteger(id) || id < 1) return;
  if (!confirm(`Ban manga #${id} from the catalog?`)) return;
  try {
    await request('/api/admin/banned-mangas', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ mangaId: id, reason: 'Banned from catalog management.' })
    });
    showToast('Manga banned.');
    await loadAdminData();
    await loadAdminCatalog(false);
  } catch (error) {
    showToast(error.message);
  }
}

export async function handleAdminSetReportStatus(reportId, status) {
  try {
    await request(`/api/admin/reports/${Number(reportId)}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ status })
    });
    showToast(`Report marked ${String(status).replace('_', ' ')}.`);
    await loadAdminData();
  } catch (error) {
    showToast(error.message);
  }
}

export async function handleAdminMergeGroup(groupIndex) {
  const group = state.admin.duplicateGroups[groupIndex];
  if (!group) return;

  const radios = document.getElementsByName(`target-${groupIndex}`);
  let targetMangaId = null;
  for (const r of radios) { if (r.checked) { targetMangaId = Number(r.value); break; } }
  
  if (!targetMangaId) { showToast('Select a manga to keep.'); return; }

  const sourceMangaIds = group.members.map(m => m.id).filter(id => id !== targetMangaId);

  if (!confirm(`Merge ${sourceMangaIds.length} manga(s) into ID ${targetMangaId}? This cannot be undone.`)) return;

  try {
    await request('/api/admin/mangas/merge', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ targetMangaId, sourceMangaIds })
    });
    showToast('Manga merged successfully.');
    await loadAdminDuplicates();
    await loadAdminCatalog(false);
  } catch (err) {
    showToast(err.message);
  }
}

export function renderAdminSourcesSubTabs() {
  const sub = state.admin.sourceSubTab || 'enabled';
  const extBtn = document.getElementById('adminShowExtensionsBtn');
  const extPanel = document.getElementById('adminExtensionsSubPanel');
  els.adminShowEnabledSourcesBtn?.classList.toggle('active', sub === 'enabled');
  els.adminShowAllSourcesBtn?.classList.toggle('active', sub === 'all');
  extBtn?.classList.toggle('active', sub === 'extensions');
  els.adminEnabledSourcesSubPanel?.classList.toggle('hidden', sub !== 'enabled');
  els.adminAllSourcesSubPanel?.classList.toggle('hidden', sub !== 'all');
  extPanel?.classList.toggle('hidden', sub !== 'extensions');
  if (sub === 'enabled') renderAdminEnabledSources();
  else if (sub === 'all') renderAdminAllSources();
  else if (sub === 'extensions') renderAdminExtensions();
}

function getFilteredExtensions() {
  const all = Array.isArray(state.admin.extensions) ? state.admin.extensions : [];
  const query = String(document.getElementById('adminExtensionsSearch')?.value || '').trim().toLowerCase();
  const langFilter = String(document.getElementById('adminExtensionsLangFilter')?.value || 'pt');
  const showNsfw = Boolean(document.getElementById('adminExtensionsShowNsfw')?.checked);

  return all.filter((ext) => {
    if (ext.obsolete) return false;
    if (!showNsfw && ext.isNsfw) return false;
    if (query && !ext.name.toLowerCase().includes(query) && !ext.pkgName.toLowerCase().includes(query)) return false;
    const lang = String(ext.lang || '').toLowerCase();
    if (langFilter === 'installed') return ext.installed;
    if (langFilter === 'pt') return lang.startsWith('pt');
    if (langFilter === 'en') return lang === 'en';
    if (langFilter === 'es') return lang.startsWith('es');
    if (langFilter === 'all') return lang === 'all';
    return true;
  });
}

function updateExtensionSelectionToolbar() {
  const installBtn = document.getElementById('adminExtensionsInstallSelectedBtn');
  if (installBtn) {
    const count = selectedExtensionPkgs.size;
    installBtn.textContent = count > 0 ? `Instalar selecionadas (${count})` : 'Instalar selecionadas';
    installBtn.disabled = count === 0;
  }
}

export function renderAdminExtensions(options = {}) {
  const listEl = document.getElementById('adminExtensionsList');
  const countEl = document.getElementById('adminExtensionsCount');
  if (!listEl) return;

  const savedScrollY = options.preserveScroll ? window.scrollY : null;
  const all = Array.isArray(state.admin.extensions) ? state.admin.extensions : [];
  if (all.length === 0) {
    if (countEl) countEl.textContent = '';
    listEl.innerHTML = emptyHtml('Clique em "Atualizar catálogo Mihon" para carregar as extensões.');
    return;
  }

  const filtered = getFilteredExtensions();
  const installedCount = all.filter((e) => e.installed).length;
  if (countEl) {
    countEl.textContent = `Mostrando ${filtered.length} extensão(ões) • ${installedCount} instalada(s) no Suwayomi (de ${all.length} no repositório Mihon)`;
  }

  const MAX_RENDER = 120;
  const visible = filtered.slice(0, MAX_RENDER);
  const selectedCount = selectedExtensionPkgs.size;

  const batchBar = `
    <div class="settings-cat-row" style="position:sticky;top:64px;z-index:5;background:var(--panel-bg,#121a2b);border:1px solid rgba(148,163,184,0.22);margin-bottom:10px;">
      <div class="inline-tools" style="flex-wrap:wrap;gap:8px;">
        <button class="btn btn-sm" data-action="admin-extensions-select-visible">Selecionar visíveis</button>
        <button class="btn btn-sm" data-action="admin-extensions-clear-selection">Limpar seleção</button>
      </div>
      <div class="inline-tools">
        <button id="adminExtensionsInstallSelectedBtn" class="btn btn-primary btn-sm" data-action="admin-extensions-install-selected" ${selectedCount === 0 ? 'disabled' : ''}>
          ${selectedCount > 0 ? `Instalar selecionadas (${selectedCount})` : 'Instalar selecionadas'}
        </button>
      </div>
    </div>
  `;

  listEl.innerHTML = (visible.length > 0 ? batchBar : '') + visible.map((ext) => {
    const isSelected = !ext.installed && selectedExtensionPkgs.has(ext.pkgName);
    const badges = [
      `<span class="chip">${escapeHtml(String(ext.lang || '').toUpperCase())}</span>`,
      ext.isNsfw ? '<span class="chip" style="background:rgba(239,68,68,0.18);color:#f87171;">NSFW</span>' : '',
      ext.installed ? '<span class="chip" style="background:rgba(34,197,94,0.18);color:#4ade80;">Instalada</span>' : '',
      ext.hasUpdate ? '<span class="chip" style="background:rgba(234,179,8,0.2);color:#facc15;">Atualização</span>' : ''
    ].filter(Boolean).join(' ');

    const buttons = ext.installed
      ? `${ext.hasUpdate ? `<button class="btn btn-sm btn-primary" data-action="admin-extension-action" data-ext-action="update" data-pkg-name="${escapeHtml(ext.pkgName)}">Atualizar</button>` : ''}
         <button class="btn btn-sm btn-danger" data-action="admin-extension-action" data-ext-action="uninstall" data-pkg-name="${escapeHtml(ext.pkgName)}">Desinstalar</button>`
      : `<button class="btn btn-sm btn-primary" data-action="admin-extension-action" data-ext-action="install" data-pkg-name="${escapeHtml(ext.pkgName)}">Instalar</button>`;

    const checkboxHtml = ext.installed
      ? '<span class="status-dot online" title="Instalada"></span>'
      : `<input type="checkbox" data-action="admin-extension-select" data-pkg-name="${escapeHtml(ext.pkgName)}" ${isSelected ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;flex-shrink:0;" />`;

    return `
      <div class="settings-cat-row" data-ext-pkg="${escapeHtml(ext.pkgName)}">
        <div style="display:flex;align-items:center;gap:12px;">
          ${checkboxHtml}
          <div>
            <p><strong>${escapeHtml(ext.name)}</strong> ${badges}</p>
            <p class="panel-subtitle">v${escapeHtml(ext.versionName || '1.0')} • ${escapeHtml(ext.pkgName)}</p>
          </div>
        </div>
        <div class="inline-tools">${buttons}</div>
      </div>
    `;
  }).join('') + (filtered.length > MAX_RENDER ? `<p class="panel-subtitle" style="margin-top:8px;">Mostrando as primeiras ${MAX_RENDER} de ${filtered.length}. Use a busca acima para refinar.</p>` : '') || emptyHtml('Nenhuma extensão encontrada com este filtro.');

  if (savedScrollY !== null) {
    requestAnimationFrame(() => window.scrollTo(0, savedScrollY));
  }
}

export function handleAdminToggleExtensionSelect(pkgName, checked) {
  if (!pkgName) return;
  if (checked) selectedExtensionPkgs.add(pkgName);
  else selectedExtensionPkgs.delete(pkgName);
  updateExtensionSelectionToolbar();
}

export function handleAdminSelectVisibleExtensions() {
  const visible = getFilteredExtensions().slice(0, 120);
  visible.forEach((ext) => {
    if (!ext.installed) selectedExtensionPkgs.add(ext.pkgName);
  });
  renderAdminExtensions({ preserveScroll: true });
}

export function handleAdminClearExtensionSelection() {
  selectedExtensionPkgs.clear();
  renderAdminExtensions({ preserveScroll: true });
}

export async function handleAdminInstallSelectedExtensions(btnEl = null) {
  const pkgs = Array.from(selectedExtensionPkgs);
  if (pkgs.length === 0) return;

  const all = Array.isArray(state.admin.extensions) ? state.admin.extensions : [];
  let installedOk = 0;
  let failed = 0;

  if (btnEl) {
    btnEl.disabled = true;
  }

  for (let i = 0; i < pkgs.length; i += 1) {
    const pkgName = pkgs[i];
    const ext = all.find((e) => e.pkgName === pkgName);
    const label = ext?.name || pkgName;
    if (btnEl) {
      btnEl.textContent = `Instalando ${i + 1}/${pkgs.length}: ${label}...`;
    }
    try {
      await request('/api/admin/extensions/install', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ pkgName })
      });
      if (ext) {
        ext.installed = true;
        ext.hasUpdate = false;
      }
      selectedExtensionPkgs.delete(pkgName);
      installedOk += 1;
    } catch {
      failed += 1;
    }
  }

  state.admin.allSuwayomiSources = [];
  renderAdminExtensions({ preserveScroll: true });
  showToast(
    failed > 0
      ? `${installedOk} extensão(ões) instalada(s), ${failed} falhou(aram).`
      : `${installedOk} extensão(ões) instalada(s)! Já aparecem em "Adicionar Fontes (Suwayomi)".`
  );
}

export async function handleAdminExtensionAction(pkgName, action, btnEl = null) {
  if (!pkgName || !action) return;
  const labels = { install: 'Instalando...', update: 'Atualizando...', uninstall: 'Removendo...' };
  const prevText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = labels[action] || 'Aguarde...';
  }
  try {
    await request(`/api/admin/extensions/${encodeURIComponent(action)}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ pkgName })
    });
    const all = Array.isArray(state.admin.extensions) ? state.admin.extensions : [];
    const ext = all.find((e) => e.pkgName === pkgName);
    if (ext) {
      if (action === 'install') { ext.installed = true; ext.hasUpdate = false; selectedExtensionPkgs.delete(pkgName); }
      else if (action === 'update') { ext.hasUpdate = false; }
      else if (action === 'uninstall') { ext.installed = false; ext.hasUpdate = false; }
    }
    const successMsg = action === 'install'
      ? 'Extensão instalada! As fontes dela já aparecem em "Adicionar Fontes (Suwayomi)".'
      : action === 'update'
        ? 'Extensão atualizada!'
        : 'Extensão desinstalada.';
    showToast(successMsg);
    state.admin.allSuwayomiSources = [];
    // Atualiza apenas a lista em memória mantendo exatamente a posição de scroll
    renderAdminExtensions({ preserveScroll: true });
  } catch (err) {
    showToast(`Erro: ${err.message}`);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prevText;
    }
  }
}

export function renderAdminEnabledSources() {
  if (!els.adminEnabledSourcesList) return;
  const allSources = Array.isArray(state.admin.enabledSources) ? state.admin.enabledSources : [];

  const downSources = allSources.filter((s) => s.health_status === 'down');
  const upSources = allSources.filter((s) => s.health_status === 'up');
  const unknownSources = allSources.filter((s) => s.health_status !== 'up' && s.health_status !== 'down');

  const summaryEl = document.getElementById('adminSourcesSummary');
  if (summaryEl) {
    summaryEl.textContent = `Total: ${allSources.length} fonte(s) • ${upSources.length} Online • ${downSources.length} Caída(s) • ${unknownSources.length} Não verificada(s)`;
  }

  const downAlertEl = document.getElementById('adminSourcesDownAlert');
  const downTitleEl = document.getElementById('adminSourcesDownTitle');
  const downListEl = document.getElementById('adminSourcesDownList');
  if (downAlertEl && downListEl) {
    downAlertEl.classList.toggle('hidden', downSources.length === 0);
    if (downTitleEl) {
      downTitleEl.textContent = `Fontes Caídas (${downSources.length})`;
    }
    downListEl.innerHTML = downSources.map((s) => `
      <div class="settings-cat-row">
        <div>
          <p><strong><span class="status-dot down"></span>${escapeHtml(s.source_name)}</strong> <span class="chip">${escapeHtml(String(s.lang || '').toUpperCase())}</span> <span class="admin-status-badge">${Number(s.failure_count) || 1} falhas</span></p>
          <p class="panel-subtitle">${escapeHtml(s.last_error || 'Fonte indisponível no Suwayomi')} • ${Number(s.manga_count || 0)} mangá(s)</p>
        </div>
        <div class="inline-tools">
          <button class="btn btn-danger btn-sm" data-action="admin-delete-source" data-source-id="${escapeHtml(String(s.source_id))}">Remover</button>
        </div>
      </div>
    `).join('');
  }

  const searchTerm = String(document.getElementById('adminEnabledSourceSearch')?.value || '').trim().toLowerCase();
  const statusFilter = String(document.getElementById('adminEnabledSourceStatusFilter')?.value || 'all');

  const filtered = allSources.filter((s) => {
    const matchesSearch = !searchTerm
      || String(s.source_name || '').toLowerCase().includes(searchTerm)
      || String(s.lang || '').toLowerCase().includes(searchTerm);
    const st = s.health_status === 'up' || s.health_status === 'down' ? s.health_status : 'unknown';
    const matchesStatus = statusFilter === 'all' || st === statusFilter;
    return matchesSearch && matchesStatus;
  });

  const statusBadge = (s) => {
    if (s.health_status === 'up') return '<span class="chip" style="background:rgba(34,197,94,0.18);color:#4ade80;"><span class="status-dot online"></span>Online</span>';
    if (s.health_status === 'down') return `<span class="chip" style="background:rgba(239,68,68,0.18);color:#f87171;"><span class="status-dot down"></span>Caída (${Number(s.failure_count) || 1}x)</span>`;
    return '<span class="chip"><span class="status-dot unknown"></span>Não verificada</span>';
  };

  els.adminEnabledSourcesList.innerHTML = filtered.map((s) => `
    <div class="settings-cat-row">
      <div>
        <p><strong>${escapeHtml(s.source_name)}</strong> <span class="chip">${escapeHtml(String(s.lang || '').toUpperCase())}</span> ${statusBadge(s)}</p>
        <p class="panel-subtitle">${Number(s.manga_count || 0)} mangá(s) no catálogo${s.health_status === 'down' && s.last_error ? ` • ${escapeHtml(s.last_error)}` : ''}</p>
      </div>
      <div class="inline-tools">
        <label class="checkbox-label" title="Marcar fonte como NSFW">
          <input type="checkbox" data-action="admin-toggle-source-nsfw" data-source-id="${escapeHtml(String(s.source_id))}" ${s.is_nsfw ? 'checked' : ''}> NSFW
        </label>
        <button class="btn" data-action="admin-view-source-mangas" data-source-id="${escapeHtml(String(s.source_id))}" data-source-name="${escapeHtml(s.source_name)}">Ver Mangás</button>
        <button class="btn btn-danger" data-action="admin-delete-source" data-source-id="${escapeHtml(String(s.source_id))}">Remover</button>
      </div>
    </div>
  `).join('') || emptyHtml('Nenhuma fonte encontrada com este filtro.');
}

export function renderAdminAllSources() {
  if (!els.adminAllSourcesList) return;
  const sources = Array.isArray(state.admin.allSuwayomiSources) ? state.admin.allSuwayomiSources : [];

  // Restrict to supported languages
  const supportedLangs = ['pt', 'es', 'en', 'all'];
  
  // Inject filters if not present
  if (!document.getElementById('adminSourceFilters')) {
    els.adminAllSourcesList.insertAdjacentHTML('beforebegin', `
      <div id="adminSourceFilters" class="settings-cat-row" style="flex-wrap: wrap; gap: 10px; margin-bottom: 10px;">
        <input type="text" id="adminSourceSearch" placeholder="Buscar fonte..." class="form-control" style="width: 220px;" />
        <div style="display: flex; gap: 8px; flex-wrap: wrap;">
          ${supportedLangs.map(l => `<label><input type="checkbox" class="admin-lang-filter" value="${l}" checked> ${l.toUpperCase()}</label>`).join('')}
        </div>
      </div>
    `);
    
    // Bind listeners
    document.getElementById('adminSourceSearch').addEventListener('input', renderAdminAllSources);
    document.querySelectorAll('.admin-lang-filter').forEach(el => el.addEventListener('change', renderAdminAllSources));
  }

  // Get active filters
  const searchTerm = document.getElementById('adminSourceSearch')?.value.toLowerCase() || '';
  const activeLangs = Array.from(document.querySelectorAll('.admin-lang-filter:checked')).map(el => el.value);

  const filtered = sources.filter(s => {
    const sourceLang = (s.lang || '').toLowerCase();
    const langMatch = activeLangs.some(l => sourceLang.startsWith(l.toLowerCase()));
    return (s.name || '').toLowerCase().includes(searchTerm) && langMatch;
  });

  els.adminAllSourcesList.innerHTML = filtered.map(s => {
    const isEnabled = (state.admin.enabledSources || []).some(
      (es) => String(es.source_id) === String(s.id) && Number(es.is_active) !== 0
    );
    return `
    <div class="settings-cat-row">
      <p><strong>${escapeHtml(s.name)}</strong> <span class="chip">${escapeHtml(String(s.lang || '').toUpperCase())}</span> ${isEnabled ? '<span class="chip" style="background:rgba(34,197,94,0.18);color:#4ade80;">Habilitada</span>' : ''}</p>
      <div class="row-actions">
        <button class="btn btn-sm btn-outline" data-action="admin-preview-source" data-source-id="${s.id}" data-source-name="${escapeHtml(s.name)}">Explorar</button>
        ${isEnabled 
          ? `<button class="btn btn-sm btn-danger" data-action="admin-toggle-source" data-source-id="${s.id}" data-source-name="${escapeHtml(s.name)}" data-lang="${s.lang}" data-next-state="disable" data-provider="suwayomi">Desativar</button>`
          : `<button class="btn btn-sm btn-primary" data-action="admin-toggle-source" data-source-id="${s.id}" data-source-name="${escapeHtml(s.name)}" data-lang="${s.lang}" data-next-state="enable" data-provider="suwayomi">Adicionar</button>`
        }
      </div>
    </div>
  `}).join('') || emptyHtml('Nenhuma fonte encontrada. Instale mais extensões na aba Extensões (Mihon).');
}

export function switchAdminTab(t) { 
  if (t === 'sources' && !state.user?.isOwner) return;
  state.admin.activeTab = t; 
  renderAdmin(); 
  if (t === 'sources') loadAdminEnabledSources(); 
  if (t === 'sync') loadAdminData();
  if (t === 'catalog') loadAdminCatalog(false);
}
export async function loadAdminEnabledSources() {
  if (!state.user?.isOwner) return;
  try {
    const d = await request('/api/admin/sources', { skipCache: true });
    state.admin.enabledSources = d.sources || [];
    renderAdminEnabledSources();
    if (state.admin.sourceSubTab === 'all') renderAdminAllSources();
  } catch (err) { showToast(err.message); }
}
export async function handleAdminToggleSource(id, name, lang, next, prov, btnEl = null) {
  const prevText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = next === 'enable' ? 'Validando...' : 'Removendo...';
  }
  try {
    await request('/api/admin/sources', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ sourceId: id, sourceName: name, lang, provider: prov, isActive: next === 'enable' })
    });
    showToast(next === 'enable' ? `Fonte "${name}" adicionada!` : `Fonte "${name}" desativada.`);
    await loadAdminEnabledSources();
    renderAdminAllSources();
  } catch (err) {
    showToast(err.message);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prevText;
    }
  }
}
export async function handleAdminToggleSourceNsfw(sourceId, isNsfw) {
  try {
    await request(`/api/admin/sources/${sourceId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ isNsfw })
    });
    showToast('Status NSFW da fonte atualizado.');
    await loadAdminEnabledSources();
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminDeleteSource(id) {
  if (!confirm('Remover esta fonte? Os dados dos usuários (favoritos, biblioteca, histórico e comentários) serão preservados.')) return;
  try {
    await request(`/api/admin/sources/${id}`, { method: 'DELETE', headers: authHeaders() });
    showToast('Fonte removida.');
    await Promise.all([loadAdminEnabledSources(), loadAdminData()]);
  } catch (err) {
    showToast(`Erro ao remover fonte: ${err.message}`);
  }
}
export async function handleAdminDeleteAllDownSources() {
  if (!confirm('Remover TODAS as fontes caídas de uma vez? Os dados dos usuários (favoritos, biblioteca, histórico e comentários) serão preservados.')) return;
  try {
    const d = await request('/api/admin/sources/down/all', { method: 'DELETE', headers: authHeaders() });
    const count = Number(d?.removedCount) || 0;
    showToast(count > 0 ? `${count} fonte(s) caída(s) removida(s) com segurança.` : 'Nenhuma fonte caída para remover.');
    await Promise.all([loadAdminEnabledSources(), loadAdminData()]);
  } catch (err) {
    showToast(`Erro ao remover fontes caídas: ${err.message}`);
  }
}
export async function handleAdminRunSync() { await request('/api/admin/sync/run', { method: 'POST', headers: authHeaders() }); showToast('Sync started.'); }
export async function handleAdminStopSync() {
  try {
    await request('/api/admin/sync/stop', { method: 'POST', headers: authHeaders() });
    showToast('Sync stop signal sent.');
    await handleAdminRefreshSyncStatus();
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminRefreshSyncStatus() { const d = await request('/api/admin/sync/status', { headers: authHeaders(false) }); state.admin.syncStatus = d.sync; renderAdminSyncStatus(); }
export async function handleAdminCleanupHistory() {
  const daysRaw = prompt('Delete history older than how many days?', '90');
  if (daysRaw === null) return;
  const days = Math.max(30, Number(daysRaw) || 90);
  try {
    const d = await request('/api/admin/maintenance', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ action: 'cleanup-old-history', days }) });
    showToast(`Deleted ${Number(d?.deleted || 0)} history entries older than ${days} days.`);
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminVacuumDb() {
  if (!confirm('Run VACUUM now? This may lock the database for a short period.')) return;
  try {
    await request('/api/admin/maintenance', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ action: 'vacuum' }) });
    showToast('Database vacuum completed.');
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminMigrateNsfw() {
  if (!confirm('Rebuild NSFW flag from genres for all manga?')) return;
  try {
    const d = await request('/api/admin/migrate-nsfw', { method: 'POST', headers: authHeaders() });
    showToast(`NSFW flags updated for ${Number(d?.updatedCount || 0)} manga(s).`);
    await loadAdminData();
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminCleanupOrphans() {
  const btn = document.getElementById('adminCleanupOrphansBtn');
  if (!btn || btn.disabled) return;
  if (!confirm('Remove all manga without a source? This action cannot be undone.')) return;
  
  btn.disabled = true;
  btn.textContent = 'Checking orphans...';
  
  try {
    const d = await request('/api/admin/maintenance', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ action: 'cleanup-orphans' }) });
    if (d.removed > 0) {
      showToast(`${d.removed} orphan manga removed.`);
    } else {
      showToast('No orphan manga found.');
    }
    await loadAdminData();
  } catch (err) {
    showToast(`Error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Clean orphan mangas';
  }
}
export async function handleAdminDeleteReport(id) { await request(`/api/admin/reports/${id}`, { method: 'DELETE', headers: authHeaders() }); await loadAdminData(); }
export async function handleAdminDeleteFeedback(id) { await request(`/api/admin/feedback/${id}`, { method: 'DELETE', headers: authHeaders() }); await loadAdminData(); }
export async function handleAdminDeleteComment(id) { await request(`/api/admin/comments/${id}`, { method: 'DELETE', headers: authHeaders() }); await loadAdminData(); }
export async function handleAdminDeleteUser(userId) {
  if (!confirm('Are you sure you want to delete this user?')) return;
  try {
    await request('/api/admin/users', {
      method: 'DELETE',
      headers: authHeaders(),
      body: JSON.stringify({ userIds: [userId] })
    });
    showToast('User deleted.');
    await loadAdminData();
  } catch (err) { showToast(err.message); }
}

export async function handleAdminBanUser(userId) {
  const reason = prompt('Reason for banning:');
  if (reason === null) return;
  try {
    await request('/api/admin/banned-users', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ userId, reason })
    });
    showToast('User banned.');
    await loadAdminData();
  } catch (err) { showToast(err.message); }
}
export async function handleAdminBanUserIp(userId) {
  if (!confirm('Ban this user IP? Users sharing this IP will also be blocked.')) return;
  try {
    const result = await request('/api/admin/users/ban-ip', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ userIds: [userId] })
    });
    showToast(result.message || 'IP banned.');
    await loadAdminData();
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminUnbanUserIp(ip) {
  if (!ip) {
    showToast('Invalid IP.');
    return;
  }
  if (!confirm(`Unban IP ${ip}?`)) return;
  try {
    const result = await request('/api/admin/users/ban-ip', {
      method: 'DELETE',
      headers: authHeaders(),
      body: JSON.stringify({ ip })
    });
    showToast(result.message || 'IP unbanned.');
    await loadAdminData();
  } catch (err) {
    showToast(err.message);
  }
}
export async function handleAdminUnbanManga(mid) { await request(`/api/admin/banned-mangas/${mid}`, { method: 'DELETE', headers: authHeaders() }); await loadAdminData(); }
export async function handleAdminUnbanUser(uid) { await request(`/api/admin/banned-users/${uid}`, { method: 'DELETE', headers: authHeaders() }); await loadAdminData(); }
export async function handleToggleAdminUser(uid, adm) { await request(`/api/admin/users/${uid}/admin`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ isAdmin: adm }) }); await loadAdminData(); }
export async function handleAdminBanMangaFromReport(reportId) {
  try {
    await request(`/api/admin/reports/${reportId}`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ action: 'ban_manga' }) });
    showToast('Manga banned from report.');
    await loadAdminData();
  } catch (error) { showToast(error.message); }
}
export async function handleAdminBanUserFromReport(reportId) {
  if (!confirm('Ban the commenter and remove their comments?')) return;
  try {
    await request(`/api/admin/reports/${reportId}`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ action: 'ban_user' }) });
    showToast('Commenter banned.');
    await loadAdminData();
  } catch (error) { showToast(error.message); }
}
export async function handleAdminDeleteCommentFromReport(reportId) {
  if (!confirm('Remove the reported comment?')) return;
  try {
    await request(`/api/admin/reports/${reportId}`, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ action: 'delete_comment' }) });
    showToast('Comment removed.');
    await loadAdminData();
  } catch (error) { showToast(error.message); }
}
export async function loadAdminSourceMangas(id, name) {
  els.adminSourceMangasTitle.textContent = `Mangás de: ${name}`;
  document.getElementById('adminRemoteSearchTools')?.classList.add('hidden');
  els.adminRemoteSourceModal.classList.remove('hidden');
  updateModalBodyLock();
  els.adminSourceMangasGrid.innerHTML = '<p class="panel-subtitle">Carregando mangás...</p>';
  try {
    const d = await request(`/api/admin/sources/${id}/mangas`, { skipCache: true });
    els.adminSourceMangasGrid.innerHTML = (d.mangas || []).map((m) => `
      <article class="card card-compact" data-action="open-details" data-manga-id="${Number(m.id)}" style="cursor:pointer;">
        <img class="card-cover" src="${mangaCoverSrc(m.id)}" alt="${escapeHtml(m.title)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${FALLBACK_COVER}'" />
        <div class="card-body"><h4 class="card-title">${escapeHtml(m.title)}</h4></div>
      </article>
    `).join('') || emptyHtml('Nenhum mangá sincronizado nesta fonte.');
  } catch (err) {
    els.adminSourceMangasGrid.innerHTML = `<p class="color-danger">Erro: ${escapeHtml(err.message)}</p>`;
  }
}
export async function loadAdminRemoteSourceMangas(id, name) {
  state.admin.remoteSourceId = String(id || '');
  state.admin.remoteSourceName = String(name || '');
  els.adminSourceMangasTitle.textContent = 'Explorar fonte: ' + name;
  document.getElementById('adminRemoteSearchTools')?.classList.remove('hidden');
  els.adminRemoteSourceModal.classList.remove('hidden');
  updateModalBodyLock();
  if (els.adminRemoteSearchInput) {
    els.adminRemoteSearchInput.value = '';
    els.adminRemoteSearchInput.focus();
  }
  els.adminSourceMangasGrid.innerHTML = '<p class="panel-subtitle">Buscando no Suwayomi...</p>';
  try {
    const d = await request(`/api/admin/sources/${id}/remote-search`, { skipCache: true });
    els.adminSourceMangasGrid.innerHTML = (d.mangas || []).map((m) => `
      <article class="card card-compact">
        <img class="card-cover" src="${coverSrc(m.coverUrl)}" alt="${escapeHtml(m.title)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${FALLBACK_COVER}'" />
        <div class="card-body"><h4 class="card-title">${escapeHtml(m.title)}</h4></div>
      </article>
    `).join('') || emptyHtml('Nenhum resultado.');
  } catch (err) {
    els.adminSourceMangasGrid.innerHTML = `<p class="color-danger">Erro: ${escapeHtml(err.message)}</p>`;
  }
}

export async function handleAdminRemoteSearch() {
  const sourceId = String(state.admin.remoteSourceId || '').trim();
  if (!sourceId) {
    showToast('Abra uma fonte primeiro.');
    return;
  }
  const query = String(els.adminRemoteSearchInput?.value || '').trim();
  const endpoint = query
    ? `/api/admin/sources/${encodeURIComponent(sourceId)}/remote-search?q=${encodeURIComponent(query)}`
    : `/api/admin/sources/${encodeURIComponent(sourceId)}/remote-search`;

  els.adminSourceMangasGrid.innerHTML = '<p class="panel-subtitle">Buscando...</p>';
  try {
    const d = await request(endpoint, { skipCache: true });
    els.adminSourceMangasGrid.innerHTML = (d.mangas || []).map((m) => `
      <article class="card card-compact">
        <img class="card-cover" src="${coverSrc(m.coverUrl)}" alt="${escapeHtml(m.title)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${FALLBACK_COVER}'" />
        <div class="card-body"><h4 class="card-title">${escapeHtml(m.title)}</h4></div>
      </article>
    `).join('') || emptyHtml('Nenhum resultado.');
  } catch (err) {
    els.adminSourceMangasGrid.innerHTML = `<p class="color-danger">Erro: ${escapeHtml(err.message)}</p>`;
  }
}
