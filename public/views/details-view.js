import { state, els, FALLBACK_COVER } from '../state.js';
import { 
  escapeHtml, formatStatusLabel, formatLanguageLabel, formatCategories, 
  mangaCoverSrc, normalizeUiProfileLanguage 
} from '../utils/format.js';
import { 
  observeLazyImages, buildNumberOptions, showToast
} from '../utils/dom.js';
import { request, authHeaders } from '../services/request.js';
import { createTtlCache } from '../utils/helpers.js';

const DETAILS_CACHE_TTL_MS = 5 * 60 * 1000;
const DETAILS_CACHE_MAX_ENTRIES = 50;
const detailsMangaCache = createTtlCache(DETAILS_CACHE_MAX_ENTRIES, DETAILS_CACHE_TTL_MS);
export { detailsMangaCache };
export const detailsChaptersCache = createTtlCache(DETAILS_CACHE_MAX_ENTRIES, DETAILS_CACHE_TTL_MS);
export const mangaDetailsPrefetching = new Set();

export function findMangaPreviewById(mangaId) {
  const target = Number(mangaId);
  if (!Number.isInteger(target)) return null;

  const discoverMatch = state.mangas.find((item) => Number(item.id) === target);
  if (discoverMatch) return { ...discoverMatch };

  const libraryMatch = state.library.find((item) => Number(item.mangaId) === target);
  if (libraryMatch) {
    return {
      id: libraryMatch.mangaId,
      title: libraryMatch.title,
      description: libraryMatch.description,
      author: libraryMatch.author,
      coverUrl: libraryMatch.coverUrl,
      totalChapters: libraryMatch.totalChapters,
      favoriteCount: libraryMatch.favoriteCount,
      isFavorited: Boolean(libraryMatch.isFavorited),
      inLibrary: true,
      publicationStatus: libraryMatch.publicationStatus,
      sourceLang: libraryMatch.sourceLanguage || libraryMatch.sourceLang,
      genres: libraryMatch.genres || []
    };
  }

  return null;
}

export function prefetchMangaDetails(mangaId) {
  const id = Number(mangaId);
  if (!Number.isInteger(id) || detailsMangaCache.has(id) || mangaDetailsPrefetching.has(id)) return;

  mangaDetailsPrefetching.add(id);
  request(`/api/mangas/${id}`, {
    headers: authHeaders(false),
    cacheTtlMs: 120000
  })
    .then((data) => {
      detailsMangaCache.set(id, data);
    })
    .catch(() => {})
    .finally(() => {
      mangaDetailsPrefetching.delete(id);
    });
}

export function applyMangaStatePatch(mangaId, patch = {}) {
  const targetId = Number(mangaId);
  if (!Number.isInteger(targetId)) return;

  const applyPatch = (item) => {
    if (!item) return item;
    const id = Number(item.id || item.mangaId);
    if (id !== targetId) return item;
    return { ...item, ...patch };
  };

  state.mangas = state.mangas.map(applyPatch);
  state.recommendations = state.recommendations.map(applyPatch);
  state.ranking = state.ranking.map(applyPatch);
  state.library = state.library.map(applyPatch);

  if (Number(state.details.mangaId) === targetId) {
    const currentManga = state.details.manga;
    if (currentManga) {
      state.details.manga = { ...currentManga, ...patch };
      renderDetails();
    }
  }
}

export function renderDetails() {
  const manga = state.details.manga;
  const isLoading = state.details.isLoadingChapters && !manga;

  // Safety: if els.detailsCover or other fundamental elements don't exist, abort
  if (!els.detailsCover || !els.detailsTitle) return;

  if (!manga) {
    els.detailsCover.src = FALLBACK_COVER;
    delete els.detailsCover.dataset.src;
    els.detailsCover.classList.remove('lazy-image');
    els.detailsTitle.textContent = isLoading ? 'Loading details...' : 'Select a manga';
    els.detailsMeta.textContent = isLoading ? 'Fetching manga information.' : 'Status and manga information.';
    els.detailsCategories.innerHTML = '';
    els.detailsDescription.textContent = '';
    els.detailsFavoriteBtn.textContent = 'Favorite';
    els.detailsLibraryBtn.textContent = 'Add to library';
    return;
  }

  const chapters = state.details.chapters || [];
  let selectedChapter = chapters.find((chapter) => chapter.id === state.details.selectedChapterId);
  
  // If selected chapter doesn't exist, pick the first one
  if (!selectedChapter && chapters.length > 0) {
    selectedChapter = chapters[0];
    state.details.selectedChapterId = selectedChapter.id;
  }
  
  const chapterPages = Math.max(1, Number(selectedChapter?.pages) || 1);
  const selectedPage = Math.max(1, Number(state.details.selectedPage) || 1);
  const pageOptionsMax = Math.max(chapterPages, selectedPage, 1);
  
  els.detailsCover.src = mangaCoverSrc(manga.id);
  delete els.detailsCover.dataset.src;
  els.detailsCover.classList.remove('lazy-image');
  
  const availableLangs = state.details.availableLanguages || [];
  const langBadges = availableLangs.length > 1 
    ? `<div class="lang-badges">${availableLangs.map(l => `<span class="lang-badge ${l === state.details.selectedLanguage ? 'active' : ''}">${formatLanguageLabel(l)}</span>`).join('')}</div>`
    : '';

  const displayedChapterCount = chapters.length > 0
    ? chapters.length
    : (state.details.isLoadingChapters ? (manga.totalChapters || 0) : 0);

  els.detailsTitle.textContent = manga.title;
  els.detailsMeta.innerHTML = `
    <div>${manga.author || 'Unknown author'} • ${formatStatusLabel(manga.publicationStatus)} • ${displayedChapterCount} chapters • ${formatLanguageLabel(manga.sourceLang || manga.sourceLanguage)}</div>
    ${langBadges}
  `;
  els.detailsCategories.innerHTML = formatCategories(manga.genres, 'No genre');
  els.detailsDescription.textContent = manga.description || 'No description available.';
  els.detailsFavoriteBtn.textContent = manga.isFavorited ? 'Unfavorite' : 'Favorite';
  els.detailsFavoriteBtn.classList.toggle('btn-primary', Boolean(manga.isFavorited));
  els.detailsFavoriteBtn.dataset.mangaId = manga.id;

  els.detailsLibraryBtn.textContent = manga.inLibrary ? 'In library' : 'Add to library';
  els.detailsLibraryBtn.classList.toggle('btn-primary', Boolean(manga.inLibrary));
  els.detailsLibraryBtn.dataset.mangaId = manga.id;
  els.detailsLibraryBtn.dataset.action = manga.inLibrary ? 'remove-library' : 'add-library';

  els.detailsManageCategoriesBtn.dataset.mangaId = manga.id;
  els.detailsManageCategoriesBtn.classList.toggle('hidden', !manga.inLibrary);

  els.detailsReportBtn.dataset.mangaId = manga.id;
  els.detailsOpenReaderBtn.dataset.mangaId = manga.id;

  const isAdmin = state.user?.isAdmin;
  if (els.detailsConfigBtn) {
    els.detailsConfigBtn.classList.toggle('hidden', !isAdmin);
    els.detailsConfigBtn.dataset.mangaId = manga.id;
  }

  if (els.detailsAdminToolsBtn) {
    els.detailsAdminToolsBtn.classList.toggle('hidden', !isAdmin);
    els.detailsAdminToolsBtn.dataset.mangaId = manga.id;
  }

  const sources = (Array.isArray(state.details.sources) ? state.details.sources : []).slice().sort((a, b) => {
    const chapterDiff = Math.max(0, Number(b.chaptersInLanguage) || 0) - Math.max(0, Number(a.chaptersInLanguage) || 0);
    if (chapterDiff !== 0) return chapterDiff;
    return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
  });
  
  const selectedSourceCandidate = String(state.details.selectedSourceId || '').trim();
  const sourceExists = sources.some((source) => String(source.id || '').trim() === selectedSourceCandidate);
  const selectedSourceId = sourceExists ? selectedSourceCandidate : String(sources[0]?.id || '').trim();
  state.details.selectedSourceId = selectedSourceId;

  if (els.detailsSourceSelect) {
    const sourceOptions = sources
      .map((source, index) => {
        const sId = String(source.id || '').trim();
        const sName = String(source.name || 'External source').trim();
        const hiddenUserLabel = `Source ${index + 1}`;
        const visibleLabel = isAdmin ? sName : hiddenUserLabel;
        const sLang = String(source.language || source.sourceLang || '').trim();
        const chaptersInLanguage = Math.max(0, Number(source.chaptersInLanguage) || 0);
        const totalChapters = Math.max(chaptersInLanguage, Number(source.totalChapters) || 0);
        const countLabel = chaptersInLanguage === 1 ? '1 chap.' : `${chaptersInLanguage} chaps.`;
        const totalLabel = totalChapters > chaptersInLanguage ? ` / total ${totalChapters}` : '';
        const languageLabel = sLang ? ` • ${formatLanguageLabel(sLang)}` : '';
        return `<option value="${escapeHtml(sId)}" ${sId === selectedSourceId ? 'selected' : ''}>${escapeHtml(`${visibleLabel}${languageLabel} (${countLabel}${totalLabel})`)}</option>`;
      })
      .join('');

    els.detailsSourceSelect.innerHTML = sourceOptions || '<option value="">No sources</option>';
    els.detailsSourceSelect.value = selectedSourceId;
  }

  const mergedLangs = Array.from(new Set([
    ...(Array.isArray(state.details.availableLanguages) ? state.details.availableLanguages : []),
    state.details.selectedLanguage
  ].filter(Boolean)));
  const langOptions = mergedLangs
    .map(lang => `<option value="${escapeHtml(lang)}" ${lang === state.details.selectedLanguage ? 'selected' : ''}>${formatLanguageLabel(lang)}</option>`)
    .join('');
  els.detailsLanguageFilter.innerHTML = langOptions || `<option value="${escapeHtml(state.details.selectedLanguage)}">${formatLanguageLabel(state.details.selectedLanguage)}</option>`;
  els.detailsLanguageFilter.value = state.details.selectedLanguage;

  const selectedSource = sources.find((s) => String(s.id || '').trim() === selectedSourceId);
  if (selectedSource) {
    state.details.selectedSourceName = selectedSource.name;
    state.details.selectedSourceLanguage = selectedSource.language || selectedSource.sourceLang;
  }

  const infoEl = els.detailsChapterInfo;
  const isChaptersLoading = state.details.isLoadingChapters;
  const spinnerHtml = `<span class="loading-spinner ${isChaptersLoading ? '' : 'hidden'}"></span>`;

  if (selectedChapter) {
    const sourceLabel = isAdmin && selectedSource?.name ? `Source ${selectedSource.name} • ` : '';
    infoEl.innerHTML = `${spinnerHtml} ${sourceLabel}Chapter ${selectedChapter.number} • ${formatLanguageLabel(selectedChapter.language)} • ${chapterPages} pages`;
  } else {
    infoEl.innerHTML = `${spinnerHtml} ${
      sources.length === 0 ? 'No sources available in the selected language.' : 'No chapter selected.'
    }`;
  }

  // Lista de capitulos como botoes com estado lido/atual (cross-source por chapterNumber)
  const readChapterNumbers = new Set(
    (state.history || [])
      .filter(h => Number(h.mangaId) === Number(manga.id) && h.chapterNumber != null)
      .map(h => Number(h.chapterNumber))
  );
  const currentChapter = state.details.manga?.progress?.currentChapter;
  // Bookmark via chapterNumber pra funcionar cross-source
  const bookmarkedChapterNum = state.details.manga?.bookmark?.chapterNumber;

  const chapterHtml = chapters.map(ch => {
    const chNum = ch.number || ch.chapterNumber || '?';
    const chNumVal = Number(ch.chapterNumber);
    const isSelected = String(ch.id) === String(state.details.selectedChapterId);
    const isRead = !isNaN(chNumVal) && readChapterNumbers.has(chNumVal);
    const isCurrent = currentChapter != null && Number(ch.chapterNumber) === Number(currentChapter);
    const isBookmarked = bookmarkedChapterNum != null && !isNaN(bookmarkedChapterNum) && Number(ch.chapterNumber) === Number(bookmarkedChapterNum);
    const cls = ['chapter-item', isSelected ? 'active' : '', isRead && !isSelected ? 'read' : ''].filter(Boolean).join(' ');
    const bookmarkSvg = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
    const currentSvg = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>';
    const icon = isBookmarked ? bookmarkSvg : isCurrent ? currentSvg : '';
    const iconTitle = isBookmarked ? 'Capítulo marcado' : isCurrent ? 'Capítulo atual' : '';
    const iconHtml = icon ? `<span class="chapter-bookmark" title="${iconTitle}">${icon}</span>` : '';
    return `
      <div class="${cls}" data-action="select-chapter" data-chapter-id="${escapeHtml(String(ch.id))}">
        ${iconHtml}
        <div class="chapter-main">
          <span class="chapter-number">Chap. ${escapeHtml(String(chNum))}</span>
          <span class="chapter-lang">${formatLanguageLabel(ch.language)}</span>
        </div>
      </div>
    `;
  }).join('');

  els.detailsChapterList.innerHTML = chapterHtml || '<p class="empty">No chapters found.</p>';

  // Scroll para o capitulo ativo/selecionado
  const activeEl = els.detailsChapterList?.querySelector('.chapter-item.active') || els.detailsChapterList?.querySelector('.chapter-item');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

  observeLazyImages(els.detailsView);
}

export async function openDetails(mangaId, resumeFromLibrary = false, callbacks = {}) {
  const { goToView, setDetailsTabVisible, persistUiState, renderDetails, loadDetailsChapters } = callbacks;
  const nextMangaId = Number(mangaId);
  if (!Number.isInteger(nextMangaId)) return;

  const isDifferentManga = Number(state.details.mangaId) !== nextMangaId;
  if (state.view !== 'details' && state.view !== 'reader') {
    state.previousView = state.view;
  }

  setDetailsTabVisible(true);
  goToView('details');
  persistUiState();

  state.details.mangaId = nextMangaId;
  state.details.isLoadingChapters = true;

  if (isDifferentManga) {
    state.details.selectedSourceId = '';
    state.details.selectedSourceName = '';
    state.details.selectedSourceLanguage = '';
    state.details.selectedLanguage = normalizeUiProfileLanguage(state.settings.preferredLanguage, 'pt-br');
    state.details.sources = [];
    state.details.selectedChapterId = '';
    state.details.selectedPage = 1;
    state.details.chapters = [];
    state.details.availableLanguages = [];
  }

  const preview = findMangaPreviewById(nextMangaId);
  if (preview) {
    state.details.manga = preview;
    if (isDifferentManga) {
      const previewSourceId = String(preview?.progress?.sourceId || preview?.sourceId || '').trim();
      const previewSourceLanguage = normalizeUiProfileLanguage(
        preview?.progress?.sourceLanguage || preview?.sourceLanguage || preview?.sourceLang,
        state.settings.preferredLanguage || 'pt-br'
      );
      if (previewSourceId) {
        state.details.selectedSourceId = previewSourceId;
      }
      if (previewSourceLanguage) {
        state.details.selectedLanguage = previewSourceLanguage;
      }
    }
  }

  renderDetails();

  try {
    const previewProgressChapter = resumeFromLibrary ? (preview?.progress?.chapterId || null) : null;
    const previewProgressPage = resumeFromLibrary ? Math.max(1, Number(preview?.progress?.lastPage) || 1) : 1;

    let data = detailsMangaCache.get(nextMangaId);
    if (!data) {
      data = await request(`/api/mangas/${nextMangaId}`, {
        headers: authHeaders(false),
        cacheTtlMs: 90000
      });
      detailsMangaCache.set(nextMangaId, data);
    }
    
    if (Number(state.details.mangaId) !== nextMangaId) return;
    
    state.details.manga = data.manga || data;
    applyMangaStatePatch(nextMangaId, { ...state.details.manga });

    await loadDetailsChapters(nextMangaId, previewProgressChapter, previewProgressPage);

    if (Number(state.details.mangaId) !== nextMangaId) return;
    state.details.isLoadingChapters = false;
    renderDetails();
  } catch (err) {
    state.details.isLoadingChapters = false;
    renderDetails();
    showToast(err.message);
  }
}
