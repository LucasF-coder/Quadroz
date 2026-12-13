import { state, els } from '../state.js';
import { request, authHeaders } from '../services/request.js';
import { formatDateTime, normalizeUiProfileLanguage } from '../utils/format.js';
import { safeRender, emptyHtml, showToast } from '../utils/dom.js';
import { escapeHtml } from '../utils/format.js';

export function renderSettingsStats() {
  const stats = state.settings.stats || {};
  const cards = [
    { label: 'In library', value: stats.libraryCount || 0 },
    { label: 'Favorites', value: stats.favoriteCount || 0 },
    { label: 'Chapters read', value: stats.chaptersRead || 0 },
    { label: 'Pages read', value: stats.pagesRead || 0 },
    { label: 'Completed in library', value: stats.completedInLibrary || 0 },
    { label: 'Ongoing in library', value: stats.ongoingInLibrary || 0 },
    { label: 'Categories', value: stats.categoriesCount || 0 }
  ];

  safeRender(els.settingsStats, cards.map(item => `
      <div class="stat-card">
        <p class="stat-value">${item.value}</p>
        <p class="stat-label">${item.label}</p>
      </div>
    `).join(''));
}

export function renderSettingsCategories() {
  if (state.categories.length === 0) {
    safeRender(els.settingsCategoriesList, emptyHtml('No categories created.'));
    return;
  }

  safeRender(els.settingsCategoriesList, state.categories.map(category => `
      <div class="settings-cat-row">
        <input type="text" value="${escapeHtml(category.name)}" data-role="settings-category-name" data-category-id="${category.id}" maxlength="40" />
        <button class="btn" data-action="settings-save-category" data-category-id="${category.id}">Save</button>
        <button class="btn btn-danger" data-action="settings-delete-category" data-category-id="${category.id}">Delete</button>
      </div>
    `).join(''));
}

export function renderMyFeedback() {
  if (!Array.isArray(state.myFeedback) || state.myFeedback.length === 0) {
    safeRender(els.myFeedbackList, emptyHtml('No feedback sent yet.'));
    return;
  }

  safeRender(els.myFeedbackList, state.myFeedback.map(item => `
      <div class="settings-cat-row settings-list-col">
        <p><strong>${escapeHtml(String(item.category || 'general').toUpperCase())}</strong> - ${formatDateTime(item.createdAt)} - Status: ${escapeHtml(item.status || 'new')}</p>
        <p>${escapeHtml(item.message)}</p>
        ${item.adminNotes ? `<p><strong>Admin response:</strong> ${escapeHtml(item.adminNotes)}</p>` : ''}
      </div>
    `).join(''));
}

export function renderCommentsHistory() {
  if (!Array.isArray(state.commentsHistory) || state.commentsHistory.length === 0) {
    safeRender(els.settingsCommentsHistoryList, emptyHtml('You haven\'t commented on any chapters yet.'));
    return;
  }

  safeRender(els.settingsCommentsHistoryList, state.commentsHistory.map(comment => `
      <div class="settings-cat-row settings-list-col">
        <p><strong>${escapeHtml(comment.mangaTitle || 'Manga')}</strong> - Ch. ${escapeHtml(comment.chapterId || '-')} - ${formatDateTime(comment.createdAt)}</p>
        <p>${escapeHtml(comment.text)}</p>
      </div>
    `).join(''));
}

export async function loadSettings() {
  const data = await request('/api/settings', {
    headers: authHeaders(false)
  });

  state.settings.preferredLanguage = normalizeUiProfileLanguage(data.preferences?.preferredLanguage, 'pt-br');
  state.settings.nsfwProtection = Math.max(1, Math.min(3, Number(data.preferences?.nsfwProtection) || 1));
  // Invalida cache de generos ao carregar settings (NSFW pode ter mudado)
  if (window.invalidateGenreCache) window.invalidateGenreCache();
  
  if (els.commentLanguageSelect.querySelector(`option[value="${state.settings.preferredLanguage}"]`)) {
    els.commentLanguageSelect.value = state.settings.preferredLanguage;
  }
  if (els.settingsNsfwProtection) {
    els.settingsNsfwProtection.value = state.settings.nsfwProtection;
    updateNsfwDescription(state.settings.nsfwProtection);
  }
  state.settings.stats = data.stats || state.settings.stats;
  renderSettings();
}

export function renderSettings() {
  const preferred = normalizeUiProfileLanguage(state.settings.preferredLanguage, 'pt-br');
  state.settings.preferredLanguage = preferred;
  els.settingsLanguageSelect.value = preferred;
  renderSettingsStats();
  renderSettingsCategories();
  renderMyFeedback();
  renderCommentsHistory();
}

export async function loadCommentsHistory() {
  const data = await request('/api/comments/history', {
    headers: authHeaders(false)
  });
  state.commentsHistory = data.comments || [];
  renderCommentsHistory();
}

export async function loadMyFeedback() {
  const data = await request('/api/feedback/my', {
    headers: authHeaders(false)
  });
  state.myFeedback = data.feedback || [];
  renderMyFeedback();
}

export async function loadCategories() {
  const data = await request('/api/categories', {
    headers: authHeaders(false)
  });
  state.categories = data.categories || [];
  renderSettingsCategories();
}

export async function handleSettingsAddCategory(options = {}) {
  const name = String(els.settingsNewCategoryInput.value || '').trim();
  if (!name) {
    showToast('Enter a category name.');
    return;
  }

  try {
    await request('/api/categories', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name })
    });

    els.settingsNewCategoryInput.value = '';
    const { loadMangas, loadLibrary, loadRanking } = options;
    await Promise.all([
      loadCategories(),
      loadMangas ? loadMangas() : Promise.resolve(),
      loadLibrary ? loadLibrary() : Promise.resolve(),
      loadRanking ? loadRanking() : Promise.resolve(),
      loadSettings()
    ]);
    showToast('Category created successfully.');
  } catch (error) {
    showToast(error.message);
  }
}

export async function handleSettingsSaveCategory(categoryId, inputEl, options = {}) {
  const name = String(inputEl?.value || '').trim();
  if (!name) {
    showToast('Category name cannot be empty.');
    return;
  }

  try {
    await request(`/api/categories/${categoryId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ name })
    });

    const { loadMangas, loadLibrary, loadRanking } = options;
    await Promise.all([
      loadCategories(),
      loadMangas ? loadMangas() : Promise.resolve(),
      loadLibrary ? loadLibrary() : Promise.resolve(),
      loadRanking ? loadRanking() : Promise.resolve(),
      loadSettings()
    ]);
    showToast('Category updated successfully.');
  } catch (error) {
    showToast(error.message);
  }
}

export async function handleSettingsDeleteCategory(categoryId, options = {}) {
  try {
    await request(`/api/categories/${categoryId}`, {
      method: 'DELETE',
      headers: authHeaders(false)
    });

    const { loadMangas, loadLibrary, loadRanking } = options;
    await Promise.all([
      loadCategories(),
      loadMangas ? loadMangas() : Promise.resolve(),
      loadLibrary ? loadLibrary() : Promise.resolve(),
      loadRanking ? loadRanking() : Promise.resolve(),
      loadSettings()
    ]);
    showToast('Category removed successfully.');
  } catch (error) {
    showToast(error.message);
  }
}

export async function handleSavePreferredLanguage(options = {}) {
  const preferredLanguage = normalizeUiProfileLanguage(els.settingsLanguageSelect.value, 'en');

  try {
    await request('/api/settings/language', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ preferredLanguage })
    });

    state.settings.preferredLanguage = preferredLanguage;
    if (els.commentLanguageSelect.querySelector(`option[value="${preferredLanguage}"]`)) {
      els.commentLanguageSelect.value = preferredLanguage;
    }
    
    const { loadMangas, loadRecommendedMangas, resetDiscoverPagination } = options;
    if (resetDiscoverPagination) resetDiscoverPagination();
    
    await Promise.all([
      loadMangas ? loadMangas() : Promise.resolve(),
      loadRecommendedMangas ? Promise.resolve(loadRecommendedMangas({ random: true })).catch(() => undefined) : Promise.resolve()
    ]);
    showToast('Language updated.');
  } catch (error) {
    showToast(error.message);
  }
}

export async function handleSendFeedback() {
  const category = String(els.feedbackCategorySelect.value || 'general');
  const message = String(els.feedbackInput.value || '').trim();

  if (!message) {
    showToast('Enter feedback before sending.');
    return;
  }

  try {
    await request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ category, message })
    });
    els.feedbackInput.value = '';
    await loadMyFeedback();
    showToast('Feedback sent.');
  } catch (error) {
    showToast(error.message);
  }
}

const NSFW_DESCRIPTIONS = {
  1: 'Blocks all adult, ecchi and suggestive content.',
  2: 'Allows ecchi and suggestive content. Blocks explicit pornography.',
  3: 'Allows all adult content (except extreme illegal content).'
};

function updateNsfwDescription(level) {
  const desc = document.getElementById('nsfwDescription');
  if (desc) desc.textContent = NSFW_DESCRIPTIONS[level] || NSFW_DESCRIPTIONS[1];
}

export async function handleSaveNsfwProtection(level) {
  try {
    const result = await request('/api/settings/nsfw', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ nsfwProtection: level })
    });
    state.settings.nsfwProtection = result.nsfwProtection;
    updateNsfwDescription(result.nsfwProtection);
    // Invalida cache de generos do filtro (novo nivel = novos generos)
    if (window.invalidateGenreCache) window.invalidateGenreCache();
    showToast('Content protection updated.');
  } catch (error) {
    showToast(error.message);
  }
}

// Bind do slider NSFW (chamado pelo app.js depois que settings-view carrega)
export function bindNsfwSlider() {
  const slider = els.settingsNsfwProtection;
  if (!slider) return;
  slider.addEventListener('input', () => {
    updateNsfwDescription(Number(slider.value));
  });
  slider.addEventListener('change', () => {
    handleSaveNsfwProtection(Number(slider.value));
  });
}
