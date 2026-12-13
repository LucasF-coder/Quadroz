import { state, FALLBACK_COVER } from '../state.js';
import { request, authHeaders } from '../services/request.js';
import { escapeHtml, formatDateTime, mangaCoverSrc } from '../utils/format.js';
import { showToast, emptyHtml } from '../utils/dom.js';

const MAX_AVATAR_CLIENT_BYTES = 5 * 1024 * 1024;
const ALLOWED_AVATAR_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);

const ICONS = {
  camera: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
  lock: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  globe: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  eye: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
  heart: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
  book: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
  trash: '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>'
};

function renderAvatarHtml(user, size = 92) {
  const url = String(user?.avatarUrl || '').trim();
  const initial = escapeHtml(String(user?.username || '?').trim().charAt(0).toUpperCase() || '?');
  if (url) {
    return `<img src="${escapeHtml(url)}" alt="Avatar" class="profile-avatar-img" style="width:${size}px;height:${size}px;" />`;
  }
  return `<div class="profile-avatar-fallback" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.4)}px;">${initial}</div>`;
}

export async function loadProfile(targetUserId = null) {
  const isSelfRequest = !targetUserId || Number(targetUserId) === Number(state.user?.id);
  const url = isSelfRequest ? '/api/profile' : `/api/users/${Number(targetUserId)}/profile`;

  const container = document.getElementById('profileContent');
  if (container) {
    container.innerHTML = '<p class="panel-subtitle">Carregando perfil...</p>';
  }

  try {
    const data = await request(url, { headers: authHeaders(false), skipCache: true });
    state.profile = data;
    if (data?.isSelf && state.user) {
      state.user.avatarUrl = data.user?.avatarUrl || '';
      updateTopbarAvatar();
    }
    renderProfile();
  } catch (err) {
    if (container) {
      container.innerHTML = `<p class="color-danger">Erro ao carregar perfil: ${escapeHtml(err.message)}</p>`;
    }
    showToast(err.message);
  }
}

export function updateTopbarAvatar() {
  const el = document.getElementById('topbarUserAvatar');
  if (!el) return;
  const avatarUrl = String(state.user?.avatarUrl || '').trim();
  if (avatarUrl) {
    el.innerHTML = `<img src="${escapeHtml(avatarUrl)}" alt="Avatar" style="width:28px;height:28px;border-radius:50%;object-fit:cover;display:block;" />`;
  } else {
    const initial = escapeHtml(String(state.user?.username || '?').charAt(0).toUpperCase() || '?');
    el.innerHTML = `<span style="width:28px;height:28px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:#2563eb;color:#fff;font-size:12px;font-weight:700;">${initial}</span>`;
  }
}

export function renderProfile() {
  const container = document.getElementById('profileContent');
  if (!container) return;

  const profile = state.profile;
  if (!profile || !profile.user) {
    container.innerHTML = emptyHtml('Perfil indisponível.');
    return;
  }

  const { user, isSelf, stats, favorites = [] } = profile;
  const isPrivate = Boolean(user.isProfilePrivate);

  const controlsHtml = isSelf
    ? `
      <div class="profile-actions">
        <label class="btn btn-primary profile-action-btn">
          ${ICONS.camera}
          <span>Alterar foto</span>
          <input id="profileAvatarInput" type="file" accept="image/jpeg,image/png,image/webp,image/avif,image/gif" style="display:none;" />
        </label>
        ${user.avatarUrl ? `<button class="btn profile-action-btn" data-action="profile-remove-avatar">${ICONS.trash}<span>Remover foto</span></button>` : ''}
        <button class="btn profile-action-btn ${isPrivate ? 'profile-privacy-private' : 'profile-privacy-public'}" data-action="profile-toggle-privacy" data-next-private="${isPrivate ? '0' : '1'}">
          ${isPrivate ? ICONS.lock : ICONS.globe}
          <span>${isPrivate ? 'Perfil Privado (tornar público)' : 'Perfil Público (privar perfil)'}</span>
        </button>
      </div>
    `
    : `<div class="profile-actions"><button class="btn" data-action="open-my-profile">Voltar ao meu perfil</button></div>`;

  if (profile.private) {
    container.innerHTML = `
      <article class="panel panel-full profile-hero-card">
        <div class="profile-hero-top">
          ${renderAvatarHtml(user, 92)}
          <div class="profile-identity">
            <div class="profile-name-row">
              <h3>${escapeHtml(user.username)}</h3>
              <span class="profile-badge profile-badge-private">${ICONS.lock} Privado</span>
            </div>
            <p class="panel-subtitle">Este perfil é privado e seus favoritos não estão visíveis.</p>
          </div>
        </div>
        ${controlsHtml}
      </article>
    `;
    return;
  }

  const favCardsHtml = favorites.length === 0
    ? emptyHtml(isSelf ? 'Você ainda não favoritou nenhum mangá.' : 'Nenhum mangá favoritado visível neste perfil.')
    : `<div class="profile-favorites-grid">${favorites.map((m) => `
        <article class="profile-fav-card ${m.hiddenOnProfile ? 'is-hidden-fav' : ''}">
          <div class="profile-fav-cover-wrap" data-action="open-details" data-manga-id="${Number(m.mangaId)}">
            <img class="profile-fav-cover" src="${mangaCoverSrc(m.mangaId)}" alt="${escapeHtml(m.title)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${FALLBACK_COVER}'" />
            ${m.hiddenOnProfile ? '<span class="profile-fav-hidden-tag">Oculto</span>' : ''}
          </div>
          <div class="profile-fav-body">
            <h4 class="profile-fav-title" data-action="open-details" data-manga-id="${Number(m.mangaId)}" title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</h4>
            <p class="profile-fav-meta">${escapeHtml(m.author || 'Autor desconhecido')}</p>
            ${isSelf ? `
              <button class="btn btn-sm profile-fav-vis-btn" data-action="profile-toggle-fav-visibility" data-manga-id="${Number(m.mangaId)}" data-hidden="${m.hiddenOnProfile ? '0' : '1'}">
                ${m.hiddenOnProfile ? ICONS.eye : ICONS.eyeOff}
                <span>${m.hiddenOnProfile ? 'Mostrar no perfil' : 'Ocultar do perfil'}</span>
              </button>
            ` : ''}
          </div>
        </article>
      `).join('')}</div>`;

  container.innerHTML = `
    <article class="panel panel-full profile-hero-card">
      <div class="profile-hero-top">
        ${renderAvatarHtml(user, 92)}
        <div class="profile-identity">
          <div class="profile-name-row">
            <h3>${escapeHtml(user.username)}</h3>
            <span class="profile-badge ${isPrivate ? 'profile-badge-private' : 'profile-badge-public'}">
              ${isPrivate ? ICONS.lock : ICONS.globe}
              ${isPrivate ? 'Privado' : 'Público'}
            </span>
          </div>
          <p class="panel-subtitle">Membro desde ${formatDateTime(user.createdAt)}</p>
          <div class="profile-stats-row">
            <span class="profile-stat-pill">${ICONS.heart} <strong>${Number(stats?.favoritesCount) || 0}</strong> favoritos</span>
            <span class="profile-stat-pill">${ICONS.book} <strong>${Number(stats?.chaptersRead) || 0}</strong> capítulos lidos</span>
          </div>
        </div>
      </div>
      ${controlsHtml}
    </article>

    <article class="panel panel-full profile-favorites-panel">
      <div class="profile-section-head">
        <div>
          <h3>Mangás Favoritados</h3>
          ${isSelf ? '<p class="panel-subtitle">Clique em qualquer capa para abrir ou gerencie quais títulos ficam visíveis no seu perfil público.</p>' : ''}
        </div>
        <span class="chip">${favorites.length} ${favorites.length === 1 ? 'título' : 'títulos'}</span>
      </div>
      ${favCardsHtml}
    </article>
  `;

  const fileInput = document.getElementById('profileAvatarInput');
  if (fileInput) {
    fileInput.addEventListener('change', handleAvatarFileSelected);
  }
}

async function handleAvatarFileSelected(event) {
  const file = event.target?.files?.[0];
  if (!file) return;

  if (!ALLOWED_AVATAR_MIMES.has(String(file.type || '').toLowerCase())) {
    showToast('Formato não suportado. Use JPG, PNG, WebP, AVIF ou GIF.');
    event.target.value = '';
    return;
  }
  if (file.size > MAX_AVATAR_CLIENT_BYTES) {
    showToast('Imagem muito grande. Máximo permitido: 5 MB.');
    event.target.value = '';
    return;
  }

  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Falha ao ler imagem.'));
      reader.readAsDataURL(file);
    });

    showToast('Compactando e validando foto...');
    const res = await request('/api/profile/avatar', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ dataUrl })
    });
    const kb = Math.max(1, Math.round((Number(res?.bytes) || 0) / 1024));
    showToast(`Foto atualizada e compactada (${kb} KB WebP).`);
    await loadProfile();
  } catch (err) {
    showToast(`Erro no upload: ${err.message}`);
  } finally {
    event.target.value = '';
  }
}

export async function handleRemoveAvatar() {
  try {
    await request('/api/profile/avatar', {
      method: 'DELETE',
      headers: authHeaders(false)
    });
    showToast('Foto de perfil removida.');
    await loadProfile();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
}

export async function handleToggleProfilePrivacy(nextPrivate, btnEl = null) {
  const isProfilePrivate = Boolean(nextPrivate);
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await request('/api/profile/privacy', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ isProfilePrivate })
    });
    const confirmedState = typeof res?.isProfilePrivate === 'boolean' ? res.isProfilePrivate : isProfilePrivate;
    if (state.profile?.user) state.profile.user.isProfilePrivate = confirmedState;
    showToast(confirmedState ? 'Perfil definido como privado.' : 'Perfil definido como público.');
    renderProfile();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
    if (btnEl) btnEl.disabled = false;
  }
}

export async function handleToggleFavoriteVisibility(mangaId, hidden) {
  const id = Number(mangaId);
  if (!Number.isInteger(id)) return;
  try {
    await request(`/api/profile/favorites/${id}/visibility`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ hidden: Boolean(hidden) })
    });
    const item = (state.profile?.favorites || []).find((f) => Number(f.mangaId) === id);
    if (item) item.hiddenOnProfile = Boolean(hidden);
    renderProfile();
    showToast(hidden ? 'Mangá ocultado do perfil público.' : 'Mangá visível no perfil público.');
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
}
