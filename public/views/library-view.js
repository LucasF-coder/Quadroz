import { state, els, getDefaultLibraryAdvancedFilters } from '../state.js';
import { escapeHtml, truncateText, mangaCoverSrc } from '../utils/format.js';
import { safeRender, observeLazyImages, updateModalBodyLock } from '../utils/dom.js';

let advancedFiltersDraft = null;
let advancedFiltersContext = 'library';

// Conta quantas regras de filtro avancado estao ativas
export function countAdvancedFilterRules(filtersState) {
  const source = filtersState && typeof filtersState === 'object' ? filtersState : getDefaultLibraryAdvancedFilters();
  return Object.values(source).reduce((acc, list) => acc + (Array.isArray(list) ? list.length : 0), 0);
}

// Generos que nao fazem sentido como filtro (formatos, status, ratings)
// NSFW genres sao filtrados pelo servidor baseado no nivel do usuario
const INVALID_GENRE_PATTERNS = [
  /^\d+[\s]*\+$/,          // "18+", "14+", "16+"
  /^\+[\s]*\d+$/,          // "+18"
  /^classifica[çc][ãa]o/i, // "Classificação: +10"
  /^(conclu[ií]dos?|em\s+andamento|completed|ongoing|hiatus|cancelled)$/i,
  /^(databook|infobook|light\s*novels?|oneshot|long\s*strip|webcomic|full\s*color|4-koma)$/i,
  /^(hq|mang[áa]|manhwa|manhua|comic|webtoon|adapta[çc][ãa]o)$/i,
  /^(fan.?coloring|official\s*colored|fan\s*color)$/i,
  /^(award\s*winning)$/i,
  /^(jeongyeon|fanart)$/i,
];

function normalizeGenre(g) {
  return String(g || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ōŌ]/g, 'o')
    .replace(/[ūŪ]/g, 'u')
    .replace(/[āĀ]/g, 'a')
    .replace(/[ēĒ]/g, 'e')
    .replace(/[īĪ]/g, 'i')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isValidGenre(g) {
  if (!g || g.length < 2) return false;
  const normalized = normalizeGenre(g);
  // Remove generos que sao so numeros
  if (/^\d+$/.test(normalized)) return false;
  // Remove generos que batem com padroes invalidos
  for (const pattern of INVALID_GENRE_PATTERNS) {
    if (pattern.test(g) || pattern.test(normalized)) return false;
  }
  return true;
}

export function renderLibrary() {
  if (!window.libraryView) {
    window.libraryView = {
      setStrict: () => {},
      toggleGenre: () => {},
      toggleSource: () => {}
    };
  }

  const items = filterAndSortItems(state.library, state.libraryFilters);
  safeRender(els.libraryGrid, items.map(m => `
    <article class="card" data-manga-id="${escapeHtml(String(m.mangaId))}">
      <img class="card-cover" src="${mangaCoverSrc(m.mangaId)}" data-action="open-details" data-manga-id="${escapeHtml(String(m.mangaId))}" />
      <div class="card-body">
        <h3 class="card-title">${escapeHtml(truncateText(m.title, 60))}</h3>
        <p class="card-meta">Chap. ${m.progress?.currentChapter || 1} • Page ${m.progress?.lastPage || 1}</p>
        <div class="card-actions">
          <button class="btn btn-primary" data-action="remove-library" data-manga-id="${escapeHtml(String(m.mangaId))}">In library</button>
        </div>
      </div>
    </article>
  `).join('') || `
    <div class="empty">
      <p>Your library is empty.</p>
      <button class="btn btn-sm" data-action="library-filters-clear">Clear filters</button>
    </div>
  `);
}

function filterAndSortItems(list, f) {
  const adv = f.advanced || getDefaultLibraryAdvancedFilters();
  const includeGenres = (Array.isArray(adv.includeGenres) ? adv.includeGenres : []).map(normalizeGenre).filter(Boolean);
  const excludeGenres = (Array.isArray(adv.excludeGenres) ? adv.excludeGenres : []).map(normalizeGenre).filter(Boolean);
  const sourcesFilter = Array.isArray(adv.sources) ? adv.sources.map(String).filter(Boolean) : [];

  let res = (list || []).map(item => {
    const genres = (Array.isArray(item.genres) ? item.genres : []).map(normalizeGenre).filter(Boolean);
    const matchCount = includeGenres.filter(g => genres.includes(g)).length;
    return { ...item, _matchCount: matchCount };
  });

  if (f.search) {
    const s = normalizeGenre(f.search);
    res = res.filter(i => normalizeGenre(i.title).includes(s) || normalizeGenre(i.author || '').includes(s));
  }

  res = res.filter(i => {
    const genres = (Array.isArray(i.genres) ? i.genres : []).map(normalizeGenre).filter(Boolean);

    if (includeGenres.length > 0) {
      const hasAll = includeGenres.every(g => genres.includes(g));
      const hasAny = includeGenres.some(g => genres.includes(g));
      if (adv.strictInclude && !hasAll) return false;
      if (!adv.strictInclude && !hasAny) return false;
    }

    if (excludeGenres.length > 0) {
      const hasAll = excludeGenres.every(g => genres.includes(g));
      const hasAny = excludeGenres.some(g => genres.includes(g));
      if (adv.strictExclude && hasAll) return false;
      if (!adv.strictExclude && hasAny) return false;
    }

    if (sourcesFilter.length > 0) {
      const itemSourceId = String(i.sourceId || '');
      const isMatch = sourcesFilter.some(sf => {
        if (itemSourceId === sf) return true;
        if (itemSourceId.startsWith('suwayomi://source/') && itemSourceId.includes(sf)) return true;
        return false;
      });
      if (!isMatch) return false;
    }
    return true;
  });

  return res.sort((a, b) => b._matchCount - a._matchCount || new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
}

let cachedAllGenres = null;

async function fetchGenresFromServer() {
  try {
    const { request } = await import('../services/request.js');
    const d = await request('/api/genres');
    return (d.genres || []).filter(g => g.mangaCount > 0).map(g => g.name);
  } catch {
    return [];
  }
}

async function collectAllGenres() {
  // Usa cache ou busca do servidor (independente dos mangas carregados)
  if (!cachedAllGenres) {
    const serverGenres = await fetchGenresFromServer();
    const genreSet = new Map(); // normalized -> display name

    for (const g of serverGenres) {
      const trimmed = String(g).trim();
      if (!trimmed || !isValidGenre(trimmed)) continue;
      const key = normalizeGenre(trimmed);
      if (!genreSet.has(key)) {
        const display = trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
        genreSet.set(key, display);
      }
    }

    cachedAllGenres = Array.from(genreSet.values()).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }
  return cachedAllGenres;
}

// Invalida cache de generos quando dados mudam (ex: sync, mudanca NSFW)
export function invalidateGenreCache() {
  cachedAllGenres = null;
}

// Exposed globally for settings-view to call
window.invalidateGenreCache = invalidateGenreCache;

export async function openAdvancedFiltersModal(context = 'library') {
  advancedFiltersContext = context;
  const current = (context === 'library' ? state.libraryFilters.advanced : state.discover.advanced) || {};
  advancedFiltersDraft = JSON.parse(JSON.stringify({
    ...getDefaultLibraryAdvancedFilters(),
    sources: [],
    ...current
  }));

  const allGenres = await collectAllGenres();

  const canUseSourceFilter = Boolean(state.user?.isAdmin || state.user?.isOwner);
  if (canUseSourceFilter && (!state.admin.enabledSources || state.admin.enabledSources.length === 0)) {
    try {
      const { request } = await import('../services/request.js');
      const d = await request('/api/sources/enabled');
      state.admin.enabledSources = d.sources || [];
    } catch {
      state.admin.enabledSources = [];
    }
  }
  const sources = canUseSourceFilter ? (state.admin.enabledSources || []) : [];

  safeRender(els.libraryFiltersModalBody, `
    <div class="filter-group">
      <h4>Genres to include</h4>
      <div class="inline-tools"><label class="auth-check"><input type="checkbox" ${advancedFiltersDraft.strictInclude ? 'checked' : ''} data-action="filter-strict" data-strict-type="include"><span class="auth-check-box"></span> Only if it has ALL</label></div>
      <div class="chips-grid">${allGenres.map(g => `<label class="chip-check"><input type="checkbox" ${advancedFiltersDraft.includeGenres.includes(g) ? 'checked' : ''} data-action="filter-genre" data-genre="${escapeHtml(g)}" data-type="include"><span>${escapeHtml(g)}</span></label>`).join('')}</div>
    </div>
    <div class="filter-group">
      <h4>Genres to exclude</h4>
      <div class="inline-tools"><label class="auth-check"><input type="checkbox" ${advancedFiltersDraft.strictExclude ? 'checked' : ''} data-action="filter-strict" data-strict-type="exclude"><span class="auth-check-box"></span> Only if it has ALL</label></div>
      <div class="chips-grid">${allGenres.map(g => `<label class="chip-check color-danger"><input type="checkbox" ${advancedFiltersDraft.excludeGenres.includes(g) ? 'checked' : ''} data-action="filter-genre" data-genre="${escapeHtml(g)}" data-type="exclude"><span>${escapeHtml(g)}</span></label>`).join('')}</div>
    </div>
    ${sources.length > 0 ? `
    <div class="filter-group">
      <h4>Sources</h4>
      <div class="chips-grid">${sources.map((s) => {
        const lang = String(s.lang || '').toUpperCase() || 'N/A';
        const mangaCount = Math.max(0, Number(s.manga_count || 0));
        const label = `${s.source_name} (${lang} • ${mangaCount} mangas)`;
        return `<label class="chip-check"><input type="checkbox" ${advancedFiltersDraft.sources?.includes(String(s.source_id)) ? 'checked' : ''} data-action="filter-source" data-source="${escapeHtml(String(s.source_id))}"><span>${escapeHtml(label)}</span></label>`;
      }).join('')}</div>
    </div>
    ` : ''}
  `);

  // Event delegation para checkboxes (onchange seria stripado pelo DOMPurify)
  const setStrict = (type, val) => { if (type === 'include') advancedFiltersDraft.strictInclude = val; else advancedFiltersDraft.strictExclude = val; };
  const toggleGenre = (type, g, c) => {
    const list = type === 'include' ? advancedFiltersDraft.includeGenres : advancedFiltersDraft.excludeGenres;
    if (c) { if(!list.includes(g)) list.push(g); } else { const idx = list.indexOf(g); if (idx > -1) list.splice(idx, 1); }
  };
  const toggleSource = (id, c) => {
    if (!advancedFiltersDraft.sources) advancedFiltersDraft.sources = [];
    if (c) { if(!advancedFiltersDraft.sources.includes(String(id))) advancedFiltersDraft.sources.push(String(id)); }
    else advancedFiltersDraft.sources = advancedFiltersDraft.sources.filter(i => i !== String(id));
  };

  els.libraryFiltersModalBody.onchange = (e) => {
    const input = e.target;
    if (!input || input.tagName !== 'INPUT') return;
    const action = input.dataset.action;
    if (action === 'filter-genre') {
      toggleGenre(input.dataset.type, input.dataset.genre, input.checked);
    } else if (action === 'filter-strict') {
      setStrict(input.dataset.strictType, input.checked);
    } else if (action === 'filter-source') {
      toggleSource(input.dataset.source, input.checked);
    }
  };

  window.libraryView = {
    setStrict: (type, val) => { if (type === 'include') advancedFiltersDraft.strictInclude = val; else advancedFiltersDraft.strictExclude = val; },
    toggleGenre: (type, g, c) => {
      const list = type === 'include' ? advancedFiltersDraft.includeGenres : advancedFiltersDraft.excludeGenres;
      if (c) { if(!list.includes(g)) list.push(g); } else { const idx = list.indexOf(g); if (idx > -1) list.splice(idx, 1); }
    },
    toggleSource: (id, c) => {
      if (!advancedFiltersDraft.sources) advancedFiltersDraft.sources = [];
      if (c) { if(!advancedFiltersDraft.sources.includes(String(id))) advancedFiltersDraft.sources.push(String(id)); }
      else advancedFiltersDraft.sources = advancedFiltersDraft.sources.filter(i => i !== String(id));
    }
  };

  els.libraryFiltersModal.classList.remove('hidden'); updateModalBodyLock();
}

export function applyAdvancedFilters() {
  if (advancedFiltersContext === 'library') state.libraryFilters.advanced = advancedFiltersDraft;
  else state.discover.advanced = advancedFiltersDraft;
  els.libraryFiltersModal.classList.add('hidden'); updateModalBodyLock();
  if (advancedFiltersContext === 'library') renderLibrary();
}

export function clearAdvancedFilters() {
  advancedFiltersDraft = { ...getDefaultLibraryAdvancedFilters(), sources: [] };
  applyAdvancedFilters();
}
