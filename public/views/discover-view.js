import { state, els, FALLBACK_COVER, getDefaultLibraryAdvancedFilters } from '../state.js';
import { 
  escapeHtml, truncateText, formatStatusLabel, formatLanguageLabel, formatCategories,
  normalizeUiProfileLanguage, mangaCoverSrc
} from '../utils/format.js';
import { observeLazyImages, updateDiscoverLoadMoreVisibility } from '../utils/dom.js';

export function renderDiscoverCards(mangas, emptyMessage = 'No manga found for this filter.') {
  const list = Array.isArray(mangas) ? mangas : [];
  if (list.length === 0) {
    return `<div class="empty">${emptyMessage}</div>`;
  }

  return list
    .map(
      (manga) => `
      <article class="card" data-manga-id="${manga.id}" data-open-details="true">
        <img class="card-cover lazy-image" src="${FALLBACK_COVER}" data-src="${mangaCoverSrc(manga.id)}" alt="Cover of ${escapeHtml(
          manga.title
        )}" loading="lazy" decoding="async" />
        <div class="card-body">
          <h3 class="card-title">${escapeHtml(truncateText(manga.title, 76))}</h3>
          <div class="card-meta">${escapeHtml(manga.author)} • ${formatStatusLabel(manga.publicationStatus)} • ${manga.favoriteCount} favorites</div>
          <div class="card-language">${
            (() => {
              const pref = normalizeUiProfileLanguage(state.settings.preferredLanguage, 'pt-br');
              const available = Array.isArray(manga.availableLanguages) ? manga.availableLanguages : [];
              const showLang = available.includes(pref) ? pref : (manga.sourceLang || available[0] || '');
              return formatLanguageLabel(showLang);
            })()
          }</div>
          ${manga.recommendationReason ? `<div class="card-ai-reason" style="font-size:0.78rem;color:#93c5fd;margin:4px 0 6px;font-weight:500;">${escapeHtml(manga.recommendationReason)}${manga.matchScore ? ` <span style="opacity:0.85;">(${Number(manga.matchScore)}% match)</span>` : ''}</div>` : ''}
          <p class="card-desc">${escapeHtml(truncateText(manga.description, 220))}</p>
          <div class="chips">${formatCategories(manga.genres, 'No genre')}</div>

          <div class="card-actions">
            <button class="btn ${manga.isFavorited ? 'btn-primary' : ''}" data-action="toggle-favorite" data-manga-id="${manga.id}">
              ${manga.isFavorited ? 'Unfavorite' : 'Favorite'}
            </button>
            <button class="btn ${manga.inLibrary ? 'btn-primary' : ''}" data-action="add-library" data-manga-id="${manga.id}">
              ${manga.inLibrary ? 'In library' : 'Add to library'}
            </button>
            <button class="btn" data-action="open-details" data-manga-id="${manga.id}">View details</button>
          </div>
        </div>
      </article>
    `
    )
    .join('');
}

export function resetDiscoverPagination() {
  state.discover.cursor = 0;
  state.discover.hasMore = true;
  state.discover.isLoadingMore = false;
}

export function updateRecommendationsVisibility() {
  if (!els.discoverRecommendHead) return;
  const hasAdvanced = countAdvancedFilterRules(state.discover.advanced) > 0;
  const isFiltering = Boolean(state.discover.search) || hasAdvanced || Boolean(state.discover.category) || Boolean(state.discover.status);
  
  // Recomendacoes: visiveis sem busca/filtros
  els.discoverRecommendHead.classList.toggle('hidden', isFiltering);
  els.discoverRecommendationsGrid.classList.toggle('hidden', isFiltering);
  
  // Grid de pesquisa: visivel com busca ou filtros
  els.mangaGrid.classList.toggle('hidden', !isFiltering);
  els.discoverFilterSummary.classList.toggle('hidden', !isFiltering);
  
  // Load more: visivel se tiver mais itens
  const hasMore = state.discover.hasMore || state.discover.isLoadingMore;
  els.discoverLoadMore.classList.toggle('hidden', !hasMore);
}

export function countAdvancedFilterRules(filtersState) {
  const source = filtersState && typeof filtersState === 'object' ? filtersState : getDefaultLibraryAdvancedFilters();
  return Object.values(source).reduce((acc, list) => acc + (Array.isArray(list) ? list.length : 0), 0);
}

export function renderDiscoverFilterSummary(totalItems, visibleItems) {
  if (!els.discoverFilterSummary) return;
  const selectedCount = countAdvancedFilterRules(state.discover.advanced);
  if (selectedCount > 0) {
    els.discoverFilterSummary.textContent = `${visibleItems}/${totalItems} items • ${selectedCount} advanced rules`;
    return;
  }
  els.discoverFilterSummary.textContent = `${visibleItems}/${totalItems} items`;
}

export function renderRecommendations() {
  if (!els.discoverRecommendationsGrid || !els.discoverRecommendationsMeta) return;
  const list = Array.isArray(state.recommendations) ? state.recommendations : [];
  const meta = state.recommendationsMeta || {};
  const topGenres = Array.isArray(meta.profileSummary?.topGenres) ? meta.profileSummary.topGenres.slice(0, 3) : [];
  const modeLabel = meta.mode === 'ai_personalized'
    ? `Recomendado para você${topGenres.length ? ` (${topGenres.join(', ')})` : ''}`
    : 'Descoberta (leia ou favorite mangás para personalizar)';
  const count = list.length;
  els.discoverRecommendationsMeta.textContent = `${modeLabel} • ${count} itens`;
  els.discoverRecommendationsGrid.innerHTML = renderDiscoverCards(
    list,
    'No recommendations available yet.'
  );
  observeLazyImages(els.discoverRecommendationsGrid);
  updateRecommendationsVisibility();
}

export function renderMangas() {
  const filteredMangas = getFilteredDiscoverMangas();
  const html = renderDiscoverCards(filteredMangas, 'No manga found for this filter.');
  
  els.mangaGrid.innerHTML = html;

  renderDiscoverFilterSummary(state.mangas.length, filteredMangas.length);
  observeLazyImages(els.mangaGrid);
  updateDiscoverLoadMoreVisibility();
  updateRecommendationsVisibility();
}

export function getFilteredDiscoverMangas() {
  return state.mangas || [];
}
