/**
 * Các tiện ích UI dùng chung: escape HTML, định dạng chip, toast, modal, icon SVG.
 * Không phụ thuộc thư viện ngoài.
 */
(function () {
  'use strict';

  const ICONS = {
    spade: '<path d="M12 2.5C9 6 4.5 8.3 4.5 12.1c0 2.5 2 4.1 4.4 4.1 1.1 0 2-.3 2.8-.9-.3 2-1.1 3.3-2.5 4.2h5.6c-1.4-.9-2.2-2.2-2.5-4.2.8.6 1.7.9 2.8.9 2.4 0 4.4-1.6 4.4-4.1C19.5 8.3 15 6 12 2.5z" fill="currentColor" stroke="none"/>',
    user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.8-3.6 3.6-5.6 7.2-5.6s6.4 2 7.2 5.6"/>',
    users: '<circle cx="9" cy="8" r="3.2"/><path d="M2.8 19.5c.6-3 3-4.8 6.2-4.8s5.6 1.8 6.2 4.8"/><path d="M16 5.3a3 3 0 0 1 0 5.6"/><path d="M17.5 14.9c2 .5 3.3 2 3.7 4.3"/>',
    lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><circle cx="12" cy="15.3" r="1.2" fill="currentColor" stroke="none"/>',
    unlock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 7.6-1.8"/>',
    mail: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="m4 7 8 6 8-6"/>',
    chip: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.2"/><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3"/>',
    trophy: '<path d="M8 4h8v4.5a4 4 0 0 1-8 0V4z"/><path d="M8 5.5H5.2v1.8A3.2 3.2 0 0 0 8.4 10.5M16 5.5h2.8v1.8a3.2 3.2 0 0 1-3.2 3.2"/><path d="M12 12.5V16M8.5 20h7M10 16h4l.7 4h-5.4l.7-4z"/>',
    chat: '<path d="M20.5 11.5a8 8 0 0 1-11.7 7.1L4 20l1.4-4.6A8 8 0 1 1 20.5 11.5z"/><path d="M8.5 10.5h7M8.5 14h4.5"/>',
    settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
    arrowLeft: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6.8a2.3 2.3 0 0 0-2.3-2.3H6.8a2.3 2.3 0 0 0-2.3 2.3v6.4a2.3 2.3 0 0 0 2.3 2.3h1.7"/>',
    crown: '<path d="m3.5 8 4.7 3.6L12 5l3.8 6.6L20.5 8l-1.7 10H5.2L3.5 8z"/><path d="M5.2 18h13.6"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.5"/><path d="m16 16 4.3 4.3"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.8-4M4 5v4h4"/><path d="M4 13a8 8 0 0 0 14.8 4M20 19v-4h-4"/>',
    edit: '<path d="M4 20h4.2L19.3 8.9a2.1 2.1 0 0 0 0-3L18.1 4.7a2.1 2.1 0 0 0-3 0L4 15.8V20z"/><path d="m13.8 6 4.2 4.2"/>',
    key: '<circle cx="8" cy="15.5" r="4"/><path d="m11 12.5 8.5-8.5M16 7.5l2.3 2.3M13.8 9.7l2 2"/>',
    logout: '<path d="M10 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20H10"/><path d="M14.5 8 19 12l-4.5 4M19 12H9"/>',
    shield: '<path d="M12 3 5 5.8v5.6c0 4.3 2.9 7.8 7 9.6 4.1-1.8 7-5.3 7-9.6V5.8L12 3z"/><path d="m9 12 2.2 2.2L15.3 10"/>',
    eye: '<path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M3 3l18 18"/><path d="M10.6 6.1c.5-.2 1-.3 1.4-.3 6 0 9.5 6.2 9.5 6.2a17 17 0 0 1-2.6 3.4M6.4 7.8A16.6 16.6 0 0 0 2.5 12S6 18.2 12 18.2c1.2 0 2.3-.2 3.4-.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    play: '<path d="M7 5.5v13l11-6.5-11-6.5z"/>',
    history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5"/><path d="M3.5 4v4.5H8"/><path d="M12 8v4.3l2.8 1.8"/>',
    warning: '<path d="M12 3.8 2.8 19.5h18.4L12 3.8z"/><path d="M12 9.5v4.3"/><circle cx="12" cy="16.6" r=".8" fill="currentColor" stroke="none"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".9" fill="currentColor" stroke="none"/>',
    chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    external: '<path d="M13 5h6v6M19 5l-8 8"/><path d="M18 14.5v3A2.5 2.5 0 0 1 15.5 20h-9A2.5 2.5 0 0 1 4 17.5v-9A2.5 2.5 0 0 1 6.5 6h3"/>',
    coin: '<ellipse cx="12" cy="6.8" rx="7" ry="3.2"/><path d="M5 6.8v4.4c0 1.8 3.1 3.2 7 3.2s7-1.4 7-3.2V6.8"/><path d="M5 11.2v4.4c0 1.8 3.1 3.2 7 3.2s7-1.4 7-3.2v-4.4"/>',
    flag: '<path d="M6 21V4M6 4.8c4.5-2.8 7.5 2.3 12 0v8.4c-4.5 2.3-7.5-2.8-12 0"/>',
  };

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function icon(name, size = 18, extraClass = '') {
    const body = ICONS[name] || ICONS.info;
    return `<svg class="icon ${extraClass}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  /** Avatar dạng ảnh (URL http(s) hoặc data URL JPEG/PNG/WebP đã crop 1:1) hay emoji. */
  function isImageAvatar(value) {
    if (typeof value !== 'string') return false;
    return /^(https?:\/\/|data:image\/(?:jpeg|png|webp);base64,)/i.test(value.trim());
  }

  /**
   * Render nội dung avatar dùng chung cho mọi nơi (header, ghế, chat bubble, hồ sơ, BXH, admin).
   * Ảnh được đặt trong khung vuông 1:1 (CSS aspect-ratio + object-fit: cover) ở container cha.
   */
  function avatarHtml(value, opts = {}) {
    const v = value === null || value === undefined ? '' : String(value).trim();
    const fallback = opts.fallback || '♠';
    if (isImageAvatar(v)) {
      return `<img class="avatar-img${opts.className ? ' ' + esc(opts.className) : ''}" src="${esc(v)}" alt="${esc(opts.alt || '')}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
    }
    return esc(v || fallback);
  }

  const chipFormatter = new Intl.NumberFormat('vi-VN');

  /** Định dạng đầy đủ: 1500 → 1.500 */
  function formatChips(value) {
    const n = Math.round(Number(value) || 0);
    return chipFormatter.format(n);
  }

  /** Định dạng gọn cho ghế chật hẹp: 1500 → 1.500; 10.000 → 10K; 2.500.000 → 2.5M */
  function compactChips(value) {
    const n = Number(value) || 0;
    const abs = Math.abs(n);
    if (abs >= 1_000_000_000) return `${trimZero((n / 1_000_000_000).toFixed(2))}B`;
    if (abs >= 1_000_000) return `${trimZero((n / 1_000_000).toFixed(2))}M`;
    if (abs >= 10_000) return `${trimZero((n / 1_000).toFixed(1))}K`;
    return formatChips(n);
  }

  function trimZero(str) {
    return String(str).replace(/\.?0+$/, '');
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  }

  function timeAgo(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const diff = Date.now() - d.getTime();
    if (diff < 60_000) return 'Vừa xong';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} phút trước`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} giờ trước`;
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} ngày trước`;
    return formatTime(iso);
  }

  function formatDuration(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  function debounce(fn, wait = 250) {
    let timer = null;
    return function debounced(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  // ------------------------------ Toast ------------------------------

  function toast(message, type = 'info', title = '') {
    const root = document.getElementById('toasts');
    if (!root) return;
    const iconName = { success: 'check', error: 'warning', warning: 'warning', info: 'info' }[type] || 'info';
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.innerHTML = `<span class="toast-icon">${icon(iconName, 18)}</span><div class="toast-body">${title ? `<strong>${esc(title)}</strong>` : ''}<span>${esc(message)}</span></div><button type="button" class="toast-close" aria-label="Đóng">${icon('close', 14)}</button>`;
    const remove = () => {
      el.classList.add('toast-out');
      setTimeout(() => el.remove(), 220);
    };
    el.querySelector('.toast-close').addEventListener('click', remove);
    root.appendChild(el);
    while (root.children.length > 4) root.firstElementChild.remove();
    setTimeout(remove, type === 'error' ? 5200 : 3800);
  }

  // ------------------------------ Modal ------------------------------

  let modalOnClose = null;
  let modalCloseTimer = null;

  function openModal(html, options = {}) {
    const root = document.getElementById('modal-root');
    if (!root) return;
    // Hủy lệnh xóa hẹn giờ của modal cũ (nếu có) và thay thế ngay lập tức,
    // để modal mới mở liền sau modal cũ không bị xóa nhầm.
    if (modalCloseTimer) {
      clearTimeout(modalCloseTimer);
      modalCloseTimer = null;
    }
    root.innerHTML = '';
    modalOnClose = options.onClose || null;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = options.id || 'app-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `<div class="modal-card ${options.size ? 'modal-' + options.size : ''} ${options.className || ''}">
      <button type="button" class="modal-x" data-modal-close aria-label="Đóng">${icon('close', 18)}</button>
      ${html}
    </div>`;
    root.appendChild(overlay);
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) closeModal();
    });
    overlay.querySelectorAll('[data-modal-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal());
    });
    requestAnimationFrame(() => overlay.classList.add('show'));
    const focusEl = overlay.querySelector('[data-autofocus]') || overlay.querySelector('input:not([type=hidden]), select, textarea, button:not([data-modal-close])');
    if (focusEl) setTimeout(() => focusEl.focus({ preventScroll: true }), 40);
    return overlay;
  }

  function closeModal(silent = false) {
    const root = document.getElementById('modal-root');
    if (!root) return;
    const overlays = Array.from(root.querySelectorAll('.modal-overlay'));
    if (!overlays.length) return;
    overlays.forEach((o) => o.classList.remove('show'));
    const cb = modalOnClose;
    modalOnClose = null;
    if (modalCloseTimer) clearTimeout(modalCloseTimer);
    modalCloseTimer = setTimeout(() => {
      modalCloseTimer = null;
      root.innerHTML = '';
    }, 160);
    if (!silent && typeof cb === 'function') cb();
  }

  /** Hộp thoại xác nhận, trả về Promise<boolean>. */
  function confirmDialog({ title = 'Xác nhận', message = '', confirmText = 'Xác nhận', cancelText = 'Hủy', danger = false } = {}) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay confirm-overlay';
      overlay.setAttribute('role', 'alertdialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.innerHTML = `<div class="modal-card modal-sm">
        <div class="confirm-icon ${danger ? 'danger' : ''}">${icon(danger ? 'warning' : 'info', 26)}</div>
        <h3>${esc(title)}</h3>
        <p class="confirm-message">${esc(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-confirm-cancel>${esc(cancelText)}</button>
          <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-gold'}" data-confirm-ok>${esc(confirmText)}</button>
        </div>
      </div>`;
      document.body.appendChild(overlay);
      requestAnimationFrame(() => overlay.classList.add('show'));
      const finish = (value) => {
        overlay.classList.remove('show');
        setTimeout(() => overlay.remove(), 160);
        document.removeEventListener('keydown', onKey);
        resolve(value);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(false);
        if (e.key === 'Enter') finish(true);
      };
      overlay.querySelector('[data-confirm-cancel]').addEventListener('click', () => finish(false));
      overlay.querySelector('[data-confirm-ok]').addEventListener('click', () => finish(true));
      overlay.addEventListener('mousedown', (e) => {
        if (e.target === overlay) finish(false);
      });
      document.addEventListener('keydown', onKey);
      setTimeout(() => overlay.querySelector('[data-confirm-ok]').focus(), 40);
    });
  }

  // Đóng modal hiện tại bằng Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const confirmOpen = document.querySelector('.confirm-overlay.show');
      if (!confirmOpen) closeModal();
    }
  });

  function setButtonLoading(btn, loading, loadingText) {
    if (!btn) return;
    if (loading) {
      if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
      btn.disabled = true;
      btn.classList.add('is-loading');
      btn.innerHTML = `<span class="spinner"></span><span>${esc(loadingText || 'Đang xử lý...')}</span>`;
    } else {
      btn.disabled = false;
      btn.classList.remove('is-loading');
      if (btn.dataset.originalHtml) {
        btn.innerHTML = btn.dataset.originalHtml;
        delete btn.dataset.originalHtml;
      }
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(String(text));
      return true;
    } catch (_) {
      return false;
    }
  }

  window.UI = {
    esc,
    icon,
    isImageAvatar,
    avatarHtml,
    formatChips,
    compactChips,
    formatTime,
    timeAgo,
    formatDuration,
    debounce,
    toast,
    openModal,
    closeModal,
    confirm: confirmDialog,
    setButtonLoading,
    copyText,
  };
})();
