import { state, els, TOKEN_STORAGE_KEY, LEGACY_TOKEN_STORAGE_KEY, SESSION_TOKEN_STORAGE_KEY } from '../state.js';

const ADMIN_ELEMENT_IDS = [
  'adminTab', 'adminView',
  'detailsConfigBtn',
  'mangaAdminToolsModal', 'adminRemoteSourceModal'
];

const removedAdminElements = new Map();

function removeAdminElementsFromDom() {
  for (const id of ADMIN_ELEMENT_IDS) {
    const el = els[id];
    if (!el || !el.parentNode || removedAdminElements.has(id)) continue;
    removedAdminElements.set(id, { el, parent: el.parentNode, nextSibling: el.nextSibling });
    el.remove();
  }
}

function restoreAdminElementsToDom() {
  if (removedAdminElements.size === 0) return;
  for (const [id, { el, parent, nextSibling }] of removedAdminElements) {
    if (!el || !parent) continue;
    try {
      if (nextSibling && nextSibling.parentNode === parent) {
        parent.insertBefore(el, nextSibling);
      } else {
        parent.appendChild(el);
      }
    } catch { /* element may have been re-added elsewhere */ }
  }
  removedAdminElements.clear();
}

export function setAdminTabVisible(visible) {
  if (els.adminTab) els.adminTab.classList.toggle('hidden', !visible);
}

export function setDetailsTabVisible(visible) {
  if (els.detailsTab) els.detailsTab.classList.toggle('hidden', !visible);
}

export function setReaderTabVisible(visible) {
  if (els.readerTab) els.readerTab.classList.toggle('hidden', !visible);
}

export function renderAuthState() {
  const loggedIn = Boolean(state.token && state.user);

  els.authSection.classList.toggle('hidden', loggedIn);
  els.topbar.classList.toggle('hidden', !loggedIn);
  els.contentSection.classList.toggle('hidden', !loggedIn);

  if (loggedIn) {
    els.userName.textContent = state.user.username;
    const isAdmin = Boolean(state.user?.isAdmin);
    if (isAdmin) {
      restoreAdminElementsToDom();
      setAdminTabVisible(true);
    } else {
      removeAdminElementsFromDom();
      setAdminTabVisible(false);
    }
  } else {
    removeAdminElementsFromDom();
    setAdminTabVisible(false);
  }
}

export function setAuth(token, user, options = {}) {
  state.token = token || '';
  state.user = user || null;
  state.authPersistence = options.persistence === 'session' ? 'session' : 'local';

  if (state.token) {
    if (state.authPersistence === 'session') {
      sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, state.token);
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
    } else {
      localStorage.setItem(TOKEN_STORAGE_KEY, state.token);
      localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
      sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
    }
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
  }

  renderAuthState();
}

export function logout() {
  setAuth('', null);
  state.library = [];
  state.history = [];
  state.mangas = [];
  state.user = null;
  state.token = '';
  
  sessionStorage.clear(); 
  
  window.location.hash = '';
  window.location.reload(); 
}
