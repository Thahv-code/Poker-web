/**
 * Poker Arena — Admin Panel.
 * - Đăng nhập bằng tài khoản role = admin (kiểm tra quyền ở cả server và client).
 * - Thống kê tổng quan, danh sách người chơi (tìm kiếm, online, số dư),
 *   chỉnh số dư chip (cộng / trừ / đặt lại) kèm lý do bắt buộc,
 *   khóa / mở khóa tài khoản, đặt lại mật khẩu, xem Audit Log và phòng đang mở.
 * - Tự động làm mới dữ liệu mỗi 5 giây khi tab đang hiển thị.
 */
(function () {
  'use strict';

  const esc = UI.esc;
  const fmt = UI.formatChips;
  const icon = UI.icon;
  const $ = (id) => document.getElementById(id);

  /** Gửi sự kiện tới Firebase Analytics nếu SDK đã sẵn sàng (không chặn luồng quản trị). */
  function track(eventName, params) {
    try {
      if (window.FirebaseClient) window.FirebaseClient.track(eventName, params || {});
    } catch (_) {
      // bỏ qua
    }
  }

  const MAX_ADJUST = 1_000_000_000;
  const MAX_BALANCE = 1_000_000_000_000;
  const POLL_MS = 5000;

  const state = {
    user: null,
    tab: 'users',
    stats: null,
    users: [],
    usersLoaded: false,
    usersLoading: false,
    userSearch: '',
    logs: [],
    logsLoaded: false,
    logsLoading: false,
    logSearch: '',
    rooms: [],
    roomsLoaded: false,
    roomsLoading: false,
    statsLoading: false,
    pollTimer: null,
    loggedOut: false,
  };

  // ===========================================================================
  // Tiện ích
  // ===========================================================================

  function showFormError(id, message) {
    const el = $(id);
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function hideFormError(id) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }

  function loadingHtml(text) {
    return `<div class="empty-state"><span class="spinner"></span><p>${esc(text)}</p></div>`;
  }

  function emptyHtml(iconName, title, desc) {
    return `<div class="empty-state">
      <span class="empty-icon">${icon(iconName, 28)}</span>
      <strong>${esc(title)}</strong>
      <p>${esc(desc)}</p>
    </div>`;
  }

  function setSync() {
    const el = $('admin-sync');
    if (!el) return;
    el.textContent = `Đồng bộ lúc ${new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  }

  function findUser(id) {
    return state.users.find((u) => Number(u.id) === Number(id)) || null;
  }

  // ===========================================================================
  // Xác thực quản trị
  // ===========================================================================

  function showLogin(message) {
    stopPolling();
    $('admin-app').classList.add('hidden');
    $('admin-login').classList.remove('hidden');
    hideFormError('admin-login-error');
    if (message) showFormError('admin-login-error', message);
  }

  function forceLogin(message) {
    if (state.loggedOut) return;
    state.loggedOut = true;
    API.clearSession();
    state.user = null;
    state.users = [];
    state.logs = [];
    state.rooms = [];
    state.stats = null;
    state.usersLoaded = false;
    state.logsLoaded = false;
    state.roomsLoaded = false;
    UI.closeModal(true);
    showLogin(message || 'Phiên đăng nhập không còn hiệu lực. Vui lòng đăng nhập lại.');
  }

  async function handleLogin(e) {
    e.preventDefault();
    hideFormError('admin-login-error');
    const identifier = $('admin-identifier').value.trim();
    const password = $('admin-password').value;
    if (!identifier || !password) {
      showFormError('admin-login-error', 'Vui lòng nhập đầy đủ tên đăng nhập/email và mật khẩu.');
      return;
    }
    const btn = $('admin-login-submit');
    UI.setButtonLoading(btn, true, 'Đang kiểm tra quyền...');
    try {
      const data = await API.post('/api/auth/login', { identifier, password }, { auth: false });
      if (!data || !data.user || data.user.role !== 'admin') {
        API.clearSession();
        showFormError('admin-login-error', 'Tài khoản này không có quyền truy cập trang quản trị (yêu cầu role admin).');
        return;
      }
      API.setToken(data.token);
      API.saveUser(data.user);
      $('admin-login-form').reset();
      state.loggedOut = false;
      track('admin_login', { method: 'password' });
      enterApp(data.user);
      UI.toast(`Xin chào quản trị viên ${data.user.displayName}.`, 'success');
    } catch (err) {
      API.clearSession();
      showFormError('admin-login-error', err.message || 'Đăng nhập thất bại.');
    } finally {
      UI.setButtonLoading(btn, false);
    }
  }

  async function bootstrap() {
    if (!API.getToken()) {
      showLogin();
      return;
    }
    try {
      const data = await API.get('/api/auth/me');
      if (data && data.user && data.user.role === 'admin') {
        state.loggedOut = false;
        enterApp(data.user);
      } else {
        API.clearSession();
        showLogin('Tài khoản đang đăng nhập không có quyền quản trị. Vui lòng đăng nhập bằng tài khoản admin.');
      }
    } catch (_) {
      API.clearSession();
      showLogin();
    }
  }

  function enterApp(user) {
    state.user = user;
    $('admin-login').classList.add('hidden');
    $('admin-app').classList.remove('hidden');
    $('admin-avatar').textContent = user.avatar || '♠';
    $('admin-name').textContent = user.displayName || user.username;
    renderTabs();
    renderTab();
    renderStats();
    refreshAll(false);
    startPolling();
  }

  async function handleLogout() {
    const ok = await UI.confirm({
      title: 'Đăng xuất khỏi trang quản trị?',
      message: 'Bạn sẽ cần đăng nhập lại để tiếp tục quản lý người chơi và số dư chip.',
      confirmText: 'Đăng xuất',
      cancelText: 'Ở lại',
    });
    if (!ok) return;
    stopPolling();
    API.clearSession();
    state.user = null;
    state.loggedOut = true;
    state.users = [];
    state.logs = [];
    state.rooms = [];
    state.stats = null;
    state.usersLoaded = false;
    state.logsLoaded = false;
    state.roomsLoaded = false;
    showLogin();
    UI.toast('Đã đăng xuất khỏi trang quản trị.', 'info');
  }

  // ===========================================================================
  // Thống kê
  // ===========================================================================

  function renderStats() {
    const root = $('admin-stats');
    if (!root) return;
    const s = state.stats;
    if (!s) {
      root.innerHTML = Array.from({ length: 6 })
        .map(() => '<div class="admin-stat"><span class="admin-stat-icon"></span><div class="admin-stat-info"><span>Đang tải...</span><strong>—</strong></div></div>')
        .join('');
      return;
    }
    const cards = [
      { ic: 'users', cls: '', label: 'Tổng tài khoản', value: fmt(s.totalUsers), title: 'Bao gồm cả quản trị viên' },
      { ic: 'user', cls: 'green', label: 'Người chơi', value: fmt(s.totalPlayers), title: `${fmt(s.lockedPlayers)} tài khoản đang bị khóa` },
      { ic: 'eye', cls: 'blue', label: 'Đang online', value: fmt(s.onlinePlayers), title: 'Số kết nối realtime hiện tại' },
      { ic: 'chip', cls: '', label: 'Tổng chip người chơi', value: fmt(s.totalChips), title: 'Tổng số dư khả dụng của role player' },
      { ic: 'play', cls: 'purple', label: 'Tổng ván đã chơi', value: fmt(s.totalHands), title: `Tổng pot tích lũy: ${fmt(s.totalVolume)} chip` },
      { ic: 'spade', cls: 'green', label: 'Phòng đang mở', value: fmt(s.activeRooms), title: 'Số bàn chơi đang hoạt động' },
    ];
    root.innerHTML = cards
      .map(
        (c) => `<div class="admin-stat" title="${esc(c.title)}">
          <span class="admin-stat-icon ${c.cls}">${icon(c.ic, 19)}</span>
          <div class="admin-stat-info"><span>${esc(c.label)}</span><strong>${esc(c.value)}</strong></div>
        </div>`
      )
      .join('');
  }

  async function refreshStats() {
    if (state.statsLoading || !state.user) return;
    state.statsLoading = true;
    try {
      const data = await API.get('/api/admin/stats');
      if (!state.user) return;
      state.stats = data;
      renderStats();
    } catch (_) {
      // Lỗi 401 đã được xử lý qua sự kiện api:unauthorized
    } finally {
      state.statsLoading = false;
    }
  }

  // ===========================================================================
  // Tab
  // ===========================================================================

  function renderTabs() {
    document.querySelectorAll('.admin-tab').forEach((el) => {
      const active = el.dataset.tab === state.tab;
      el.classList.toggle('active', active);
      el.setAttribute('aria-selected', String(active));
    });
  }

  function setTab(tab) {
    if (!['users', 'logs', 'rooms'].includes(tab) || tab === state.tab) return;
    state.tab = tab;
    renderTabs();
    renderTab();
    if (tab === 'logs') refreshLogs(false);
    if (tab === 'rooms') refreshRooms(false);
    if (tab === 'users') refreshUsers(false);
  }

  function renderTab() {
    const panel = $('admin-panel');
    if (!panel) return;
    if (state.tab === 'users') {
      panel.innerHTML = usersShellHtml();
      renderUsersSlot();
    } else if (state.tab === 'logs') {
      panel.innerHTML = logsShellHtml();
      renderLogsSlot();
    } else {
      panel.innerHTML = roomsShellHtml();
      renderRoomsSlot();
    }
  }

  // ===========================================================================
  // Tab Người chơi
  // ===========================================================================

  function usersShellHtml() {
    return `<div class="panel">
      <div class="lobby-toolbar">
        <div class="toolbar-title">${icon('users', 18)} Người chơi <span class="count" id="admin-users-count">${state.users.length}</span></div>
        <div class="search-box">
          ${icon('search', 15)}
          <input id="admin-user-search" type="search" placeholder="Tìm theo tên, email, username hoặc ID..." value="${esc(state.userSearch)}" maxlength="80" aria-label="Tìm người chơi">
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-users">${icon('refresh', 14)} Làm mới</button>
      </div>
      <div class="admin-table-wrap" id="admin-users-slot"></div>
    </div>`;
  }

  function usersTableHtml() {
    const meId = state.user ? state.user.id : null;
    const rows = state.users
      .map((u) => {
        const isSelf = Number(u.id) === Number(meId);
        const roleTag =
          u.role === 'admin'
            ? `<span class="role-tag admin">${icon('shield', 11)} Quản trị</span>`
            : '<span class="role-tag player">Người chơi</span>';
        const onlinePill = u.online
          ? '<span class="online-pill on"><span class="online-dot"></span>Online</span>'
          : `<span class="online-pill" title="${esc(u.lastSeenAt ? 'Truy cập gần nhất: ' + UI.formatTime(u.lastSeenAt) : 'Chưa từng đăng nhập')}"><span class="online-dot"></span>Offline</span>`;
        const statusPill = u.isLocked
          ? '<span class="status-pill locked">Đang khóa</span>'
          : '<span class="status-pill active">Hoạt động</span>';
        const seatedNote =
          Number(u.seatedStack) > 0 ? `<small>Trên bàn: ${fmt(u.seatedStack)} chip</small>` : `<small>ID #${u.id}</small>`;
        const lockBtn = isSelf
          ? '<span class="self-tag">Tài khoản của bạn</span>'
          : `<button type="button" class="btn ${u.isLocked ? 'btn-green' : 'btn-ghost'}" data-action="toggle-lock" data-id="${u.id}" title="${u.isLocked ? 'Mở khóa tài khoản' : 'Tạm khóa tài khoản'}">${icon(u.isLocked ? 'unlock' : 'lock', 13)} ${u.isLocked ? 'Mở khóa' : 'Khóa'}</button>`;
        return `<tr class="${u.isLocked ? 'is-locked-row' : ''}">
          <td>
            <div class="user-cell">
              <span class="avatar avatar-sm">${esc(u.avatar || '♠')}</span>
              <div class="user-cell-info">
                <strong title="${esc(u.displayName)}">${esc(u.displayName)}</strong>
                <span title="@${esc(u.username)} · ${esc(u.email)}">@${esc(u.username)} · ${esc(u.email)}</span>
              </div>
            </div>
          </td>
          <td>${roleTag}</td>
          <td>
            <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start">${onlinePill}${statusPill}</div>
          </td>
          <td>
            <div class="balance-cell">
              <strong>${fmt(u.balance)}</strong>
              ${seatedNote}
            </div>
          </td>
          <td>
            <div class="balance-cell">
              <strong style="color:var(--text)">${fmt(u.totalHands)} ván</strong>
              <small>${fmt(u.handsWon)} thắng · ${Number(u.winRate || 0)}%</small>
            </div>
          </td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-gold" data-action="adjust" data-id="${u.id}" title="Cộng / trừ / đặt lại số dư chip">${icon('chip', 13)} Chỉnh chip</button>
              ${lockBtn}
              <button type="button" class="btn btn-ghost" data-action="reset-password" data-id="${u.id}" title="Đặt lại mật khẩu người chơi">${icon('key', 13)} Đặt lại MK</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');

    return `<table class="admin-table">
      <thead>
        <tr>
          <th>Người chơi</th>
          <th>Vai trò</th>
          <th>Trạng thái</th>
          <th>Số dư chip</th>
          <th>Thống kê</th>
          <th>Hành động</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  function renderUsersSlot() {
    const slot = $('admin-users-slot');
    if (!slot) return;
    const countEl = $('admin-users-count');
    if (countEl) countEl.textContent = String(state.users.length);
    if (!state.usersLoaded) {
      slot.innerHTML = loadingHtml('Đang tải danh sách người chơi...');
      return;
    }
    if (!state.users.length) {
      slot.innerHTML = state.userSearch.trim()
        ? emptyHtml('search', 'Không tìm thấy người chơi', `Không có kết quả nào khớp với “${state.userSearch.trim()}”. Hãy thử từ khóa khác.`)
        : emptyHtml('users', 'Chưa có người chơi nào', 'Người dùng đăng ký tài khoản sẽ xuất hiện tại đây.');
      return;
    }
    slot.innerHTML = usersTableHtml();
  }

  async function refreshUsers(silent) {
    if (state.usersLoading || !state.user) return;
    state.usersLoading = true;
    try {
      const q = state.userSearch.trim();
      const data = await API.get(`/api/admin/users?search=${encodeURIComponent(q)}`);
      if (!state.user) return;
      state.users = Array.isArray(data.users) ? data.users : [];
      state.usersLoaded = true;
      if (state.tab === 'users') renderUsersSlot();
    } catch (err) {
      if (!silent && state.user) UI.toast(err.message || 'Không thể tải danh sách người chơi.', 'error');
    } finally {
      state.usersLoading = false;
    }
  }

  // ===========================================================================
  // Tab Lịch sử điều chỉnh (Audit Log)
  // ===========================================================================

  function logsShellHtml() {
    return `<div class="panel">
      <div class="lobby-toolbar">
        <div class="toolbar-title">${icon('history', 18)} Lịch sử điều chỉnh số dư <span class="count" id="admin-logs-count">${state.logs.length}</span></div>
        <div class="search-box">
          ${icon('search', 15)}
          <input id="admin-log-search" type="search" placeholder="Tìm theo admin, người nhận, lý do..." value="${esc(state.logSearch)}" maxlength="80" aria-label="Tìm trong lịch sử điều chỉnh">
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-logs">${icon('refresh', 14)} Làm mới</button>
      </div>
      <div class="admin-table-wrap" id="admin-logs-slot"></div>
    </div>`;
  }

  function actionChip(action) {
    if (action === 'add') return '<span class="action-chip add">Cộng chip</span>';
    if (action === 'subtract') return '<span class="action-chip subtract">Trừ chip</span>';
    return '<span class="action-chip set">Đặt lại số dư</span>';
  }

  function logsTableHtml() {
    const rows = state.logs
      .map((l) => {
        const delta = Number(l.amount) || 0;
        const cls = delta > 0 ? 'plus' : delta < 0 ? 'minus' : 'zero';
        const deltaText = `${delta > 0 ? '+' : ''}${fmt(delta)}`;
        return `<tr>
          <td>
            <div class="balance-cell">
              <strong style="color:var(--text);font-weight:600">${esc(UI.formatTime(l.createdAt))}</strong>
              <small title="${esc(l.createdAt)}">${esc(UI.timeAgo(l.createdAt))}</small>
            </div>
          </td>
          <td>
            <div class="user-cell-info">
              <strong title="${esc(l.adminName || l.adminUsername)}">${esc(l.adminName || l.adminUsername)}</strong>
              <span>@${esc(l.adminUsername)} · #${l.adminId}</span>
            </div>
          </td>
          <td>
            <div class="user-cell-info">
              <strong title="${esc(l.targetName || l.targetUsername)}">${esc(l.targetName || l.targetUsername)}</strong>
              <span title="${esc(l.targetEmail || '')}">@${esc(l.targetUsername)} · #${l.targetUserId}</span>
            </div>
          </td>
          <td>${actionChip(l.action)}</td>
          <td><span class="delta ${cls}">${esc(deltaText)}</span></td>
          <td><span class="balance-flow">${fmt(l.balanceBefore)} <strong>→ ${fmt(l.balanceAfter)}</strong></span></td>
          <td><div class="reason-text">${esc(l.reason)}</div></td>
        </tr>`;
      })
      .join('');

    return `<table class="admin-table">
      <thead>
        <tr>
          <th>Thời gian</th>
          <th>Người thực hiện</th>
          <th>Người nhận</th>
          <th>Hành động</th>
          <th>Thay đổi</th>
          <th>Số dư trước → sau</th>
          <th>Lý do</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  function renderLogsSlot() {
    const slot = $('admin-logs-slot');
    if (!slot) return;
    const countEl = $('admin-logs-count');
    if (countEl) countEl.textContent = String(state.logs.length);
    if (!state.logsLoaded) {
      slot.innerHTML = loadingHtml('Đang tải lịch sử điều chỉnh...');
      return;
    }
    if (!state.logs.length) {
      slot.innerHTML = state.logSearch.trim()
        ? emptyHtml('search', 'Không tìm thấy bản ghi phù hợp', `Không có lịch sử điều chỉnh nào khớp với “${state.logSearch.trim()}”.`)
        : emptyHtml('history', 'Chưa có điều chỉnh nào', 'Mọi thao tác cộng / trừ / đặt lại số dư chip sẽ được ghi lại tại đây.');
      return;
    }
    slot.innerHTML = logsTableHtml();
  }

  async function refreshLogs(silent) {
    if (state.logsLoading || !state.user) return;
    state.logsLoading = true;
    if (state.tab === 'logs' && !state.logsLoaded) renderLogsSlot();
    try {
      const q = state.logSearch.trim();
      const data = await API.get(`/api/admin/logs?limit=150&search=${encodeURIComponent(q)}`);
      if (!state.user) return;
      state.logs = Array.isArray(data.logs) ? data.logs : [];
      state.logsLoaded = true;
      if (state.tab === 'logs') renderLogsSlot();
    } catch (err) {
      if (!silent && state.user) UI.toast(err.message || 'Không thể tải lịch sử điều chỉnh.', 'error');
    } finally {
      state.logsLoading = false;
    }
  }

  // ===========================================================================
  // Tab Phòng đang mở
  // ===========================================================================

  function roomsShellHtml() {
    return `<div class="panel">
      <div class="lobby-toolbar">
        <div class="toolbar-title">${icon('spade', 18)} Phòng đang mở <span class="count" id="admin-rooms-count">${state.rooms.length}</span></div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-rooms">${icon('refresh', 14)} Làm mới</button>
      </div>
      <div id="admin-rooms-slot"></div>
    </div>`;
  }

  function roomCardHtml(r) {
    const seated = Array.isArray(r.seated) ? r.seated : [];
    const seatsHtml = seated.length
      ? seated
          .map((p) => {
            const tags = [];
            if (p.isBot) tags.push('<span class="tag">Bot</span>');
            if (p.disconnected) tags.push('<span class="tag red">Mất kết nối</span>');
            if (p.sittingOut) tags.push('<span class="tag">Chờ ván</span>');
            if (p.inHand) tags.push('<span class="tag green">Trong ván</span>');
            return `<div class="admin-room-seat">
              <span class="seat-no">${p.seat + 1}</span>
              <span class="seat-name">${esc(p.displayName)} ${tags.join(' ')}</span>
              <span class="seat-stack">${fmt(p.stack)}</span>
            </div>`;
          })
          .join('')
      : '<div class="admin-room-empty">Chưa có người chơi nào ngồi vào bàn.</div>';

    const statusTag =
      r.status === 'playing' ? '<span class="tag green">● Đang chơi</span>' : '<span class="tag">Đang chờ</span>';
    const privateTag = r.isPrivate
      ? `<span class="tag gold">${icon('lock', 11)} Riêng tư</span>`
      : '<span class="tag">Công khai</span>';

    return `<article class="admin-room-card">
      <div class="admin-room-head">
        <div>
          <h3>${esc(r.name)}</h3>
          <div class="admin-room-host">Chủ bàn: ${esc(r.hostName || 'Ẩn danh')} · Mã #${r.id}</div>
        </div>
        ${statusTag}
      </div>
      <div class="room-tags">
        <span class="tag blue">Blinds ${fmt(r.smallBlind)}/${fmt(r.bigBlind)}</span>
        <span class="tag">${seated.length}/${r.maxSeats} ghế</span>
        ${privateTag}
        <span class="tag">Ván #${r.handNumber || 0}</span>
      </div>
      <div class="admin-room-stats">
        <div class="admin-room-stat"><span>Pot hiện tại</span><strong>${fmt(r.totalPot || 0)}</strong></div>
        <div class="admin-room-stat"><span>Buy-in</span><strong title="${fmt(r.minBuyIn)} – ${fmt(r.maxBuyIn)} chip">${UI.compactChips(r.minBuyIn)}–${UI.compactChips(r.maxBuyIn)}</strong></div>
        <div class="admin-room-stat"><span>Trong ván</span><strong>${fmt(r.inHandCount || 0)}/${seated.length}</strong></div>
      </div>
      <div class="admin-room-seats">${seatsHtml}</div>
    </article>`;
  }

  function renderRoomsSlot() {
    const slot = $('admin-rooms-slot');
    if (!slot) return;
    const countEl = $('admin-rooms-count');
    if (countEl) countEl.textContent = String(state.rooms.length);
    if (!state.roomsLoaded) {
      slot.innerHTML = loadingHtml('Đang tải danh sách phòng...');
      return;
    }
    if (!state.rooms.length) {
      slot.innerHTML = emptyHtml('spade', 'Chưa có phòng nào đang mở', 'Khi người chơi tạo bàn hoặc vào bàn, thông tin phòng sẽ hiển thị tại đây.');
      return;
    }
    slot.innerHTML = `<div class="admin-room-grid">${state.rooms.map(roomCardHtml).join('')}</div>`;
  }

  async function refreshRooms(silent) {
    if (state.roomsLoading || !state.user) return;
    state.roomsLoading = true;
    if (state.tab === 'rooms' && !state.roomsLoaded) renderRoomsSlot();
    try {
      const data = await API.get('/api/admin/rooms');
      if (!state.user) return;
      state.rooms = Array.isArray(data.rooms) ? data.rooms : [];
      state.roomsLoaded = true;
      if (state.tab === 'rooms') renderRoomsSlot();
    } catch (err) {
      if (!silent && state.user) UI.toast(err.message || 'Không thể tải danh sách phòng.', 'error');
    } finally {
      state.roomsLoading = false;
    }
  }

  // ===========================================================================
  // Làm mới tổng hợp & polling
  // ===========================================================================

  async function refreshAll(showToast) {
    if (!state.user) return;
    const btn = $('admin-refresh');
    if (showToast && btn) UI.setButtonLoading(btn, true, 'Đang làm mới...');
    try {
      const tasks = [refreshStats(), refreshUsers(true), refreshRooms(true)];
      if (state.tab === 'logs' || state.logsLoaded) tasks.push(refreshLogs(true));
      await Promise.allSettled(tasks);
      setSync();
      if (showToast && state.user) UI.toast('Đã làm mới dữ liệu quản trị.', 'success');
    } finally {
      if (btn) UI.setButtonLoading(btn, false);
    }
  }

  async function pollTick() {
    if (!state.user || document.hidden) return;
    const tasks = [refreshStats()];
    if (state.tab === 'users') tasks.push(refreshUsers(true));
    else if (state.tab === 'logs') tasks.push(refreshLogs(true));
    else if (state.tab === 'rooms') tasks.push(refreshRooms(true));
    await Promise.allSettled(tasks);
    if (state.user) setSync();
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(pollTick, POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  // ===========================================================================
  // Modal chỉnh số dư chip
  // ===========================================================================

  function openAdjustModal(userId) {
    const u = findUser(userId);
    if (!u) {
      UI.toast('Không tìm thấy người chơi. Danh sách vừa được làm mới.', 'warning');
      refreshUsers(true);
      return;
    }
    const before = Number(u.balance) || 0;
    let action = 'add';

    const overlay = UI.openModal(`
      <div class="modal-head">
        <div class="modal-icon">${icon('chip', 22)}</div>
        <h3>Điều chỉnh số dư chip</h3>
        <p>Mọi thay đổi được ghi vào Audit Log kèm người thực hiện, số dư trước/sau, lý do và thời gian.</p>
      </div>
      <form class="modal-form" id="adjust-form" novalidate>
        <div class="adjust-target">
          <span class="avatar">${esc(u.avatar || '♠')}</span>
          <div class="adjust-target-info">
            <strong>${esc(u.displayName)}</strong>
            <span>@${esc(u.username)} · ID #${u.id} · ${esc(u.email)}</span>
          </div>
          <div class="adjust-target-balance"><span>Số dư hiện tại</span><strong>${fmt(before)}</strong></div>
        </div>
        <div class="field">
          <span>Hành động</span>
          <div class="segmented" id="adjust-seg" role="group" aria-label="Loại điều chỉnh">
            <button type="button" class="active" data-adjust="add">${icon('plus', 15)} Cộng chip</button>
            <button type="button" data-adjust="subtract">${icon('close', 13)} Trừ chip</button>
            <button type="button" data-adjust="set">${icon('edit', 14)} Đặt lại</button>
          </div>
        </div>
        <label class="field">
          <span id="adjust-amount-label">Số chip cộng thêm</span>
          <input id="adjust-amount" type="number" inputmode="numeric" min="0" max="${MAX_ADJUST}" step="1" placeholder="Nhập số chip, VD: 1000" data-autofocus>
        </label>
        <div class="quick-amounts" id="adjust-quick" aria-label="Mức chip nhanh">
          ${[100, 1000, 10000, 100000, 1000000]
            .map((n) => `<button type="button" class="preset-chip" data-amount="${n}">+${fmt(n)}</button>`)
            .join('')}
        </div>
        <div class="adjust-preview"><span>Số dư sau điều chỉnh</span><strong id="adjust-after">—</strong></div>
        <label class="field">
          <span>Lý do / ghi chú điều chỉnh (bắt buộc)</span>
          <input id="adjust-reason" type="text" maxlength="200" autocomplete="off" placeholder="VD: Nạp chip sự kiện tháng 12, hoàn chip do lỗi kỹ thuật...">
        </label>
        <div class="form-error hidden" id="adjust-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="adjust-submit" disabled>Xác nhận điều chỉnh</button>
        </div>
      </form>
    `);

    const amountInput = overlay.querySelector('#adjust-amount');
    const reasonInput = overlay.querySelector('#adjust-reason');
    const afterEl = overlay.querySelector('#adjust-after');
    const submit = overlay.querySelector('#adjust-submit');
    const labelEl = overlay.querySelector('#adjust-amount-label');
    const quickWrap = overlay.querySelector('#adjust-quick');
    const segWrap = overlay.querySelector('#adjust-seg');

    const readAmount = () => {
      const raw = amountInput.value.trim();
      if (!/^\d+$/.test(raw)) return null;
      const v = Number(raw);
      return Number.isSafeInteger(v) ? v : null;
    };

    const computeAfter = (act, amt) => {
      if (amt === null) return null;
      if (act === 'add') return before + amt;
      if (act === 'subtract') return before - amt;
      return amt;
    };

    const labels = { add: 'Số chip cộng thêm', subtract: 'Số chip trừ đi', set: 'Số dư mới (đặt lại)' };

    const updatePreview = () => {
      labelEl.textContent = labels[action];
      quickWrap.querySelectorAll('.preset-chip').forEach((b) => {
        const n = Number(b.dataset.amount);
        b.textContent = action === 'subtract' ? `-${fmt(n)}` : action === 'set' ? fmt(n) : `+${fmt(n)}`;
      });
      const amt = readAmount();
      let valid = false;
      let note = '—';
      if (amt !== null) {
        const after = computeAfter(action, amt);
        if (action !== 'set' && amt <= 0) note = 'Số tiền phải lớn hơn 0';
        else if (amt > MAX_ADJUST) note = `Tối đa ${fmt(MAX_ADJUST)} chip mỗi lần`;
        else if (after < 0) note = `Không đủ số dư để trừ (còn ${fmt(before)})`;
        else if (after === before) note = 'Số dư không thay đổi';
        else if (after > MAX_BALANCE) note = 'Vượt quá giới hạn số dư hệ thống';
        else {
          valid = true;
          const delta = after - before;
          note = `${fmt(after)} (${delta > 0 ? '+' : ''}${fmt(delta)})`;
        }
      }
      afterEl.textContent = note;
      afterEl.classList.toggle('invalid', !valid && amt !== null);
      submit.disabled = !valid;
      if (valid) hideFormError('adjust-error');
    };

    segWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-adjust]');
      if (!btn) return;
      action = btn.dataset.adjust;
      segWrap.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      updatePreview();
    });

    quickWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-amount]');
      if (!btn) return;
      amountInput.value = btn.dataset.amount;
      updatePreview();
      amountInput.focus();
    });

    amountInput.addEventListener('input', updatePreview);

    overlay.querySelector('#adjust-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('adjust-error');
      const amt = readAmount();
      if (amt === null) {
        showFormError('adjust-error', 'Vui lòng nhập số chip là số nguyên không âm.');
        return;
      }
      if (action !== 'set' && amt <= 0) {
        showFormError('adjust-error', 'Số tiền cộng/trừ phải lớn hơn 0.');
        return;
      }
      if (amt > MAX_ADJUST) {
        showFormError('adjust-error', `Số tiền vượt quá giới hạn ${fmt(MAX_ADJUST)} chip mỗi lần.`);
        return;
      }
      const after = computeAfter(action, amt);
      if (after < 0) {
        showFormError('adjust-error', 'Số dư sau điều chỉnh không được âm.');
        return;
      }
      if (after === before) {
        showFormError('adjust-error', 'Số dư không thay đổi — hãy nhập số khác.');
        return;
      }
      const reason = reasonInput.value.trim();
      if (reason.length < 2) {
        showFormError('adjust-error', 'Vui lòng nhập lý do/ghi chú điều chỉnh (ít nhất 2 ký tự).');
        reasonInput.focus();
        return;
      }

      UI.setButtonLoading(submit, true, 'Đang lưu thay đổi...');
      try {
        const data = await API.post(`/api/admin/users/${u.id}/balance`, { action, amount: amt, reason });
        UI.closeModal();
        track('admin_adjust_balance', { action, amount: amt });
        const verb = action === 'add' ? 'cộng' : action === 'subtract' ? 'trừ' : 'đặt lại';
        UI.toast(
          `Đã ${verb} chip cho ${u.displayName}: ${fmt(before)} → ${fmt(data.user.balance)} (lý do: ${reason}).`,
          'success'
        );
        if (state.user && Number(state.user.id) === Number(u.id)) {
          state.user = { ...state.user, balance: data.user.balance };
          API.saveUser(state.user);
        }
        refreshUsers(true);
        refreshStats();
        if (state.logsLoaded) refreshLogs(true);
        if (state.tab === 'rooms') refreshRooms(true);
      } catch (err) {
        UI.setButtonLoading(submit, false);
        showFormError('adjust-error', err.message || 'Không thể điều chỉnh số dư.');
        // Nếu số dư trên server đã khác (ví dụ người chơi vừa chơi thắng/thua), tải lại danh sách
        if (err.code === 'INSUFFICIENT_BALANCE' || err.code === 'NO_CHANGE' || err.code === 'USER_NOT_FOUND') {
          refreshUsers(true);
        }
      }
    });
  }

  // ===========================================================================
  // Khóa / mở khóa & đặt lại mật khẩu
  // ===========================================================================

  async function toggleLock(userId) {
    const u = findUser(userId);
    if (!u) {
      refreshUsers(true);
      return;
    }
    const locking = !u.isLocked;
    const ok = await UI.confirm({
      title: locking ? 'Khóa tài khoản người chơi?' : 'Mở khóa tài khoản?',
      message: locking
        ? `Tài khoản ${u.displayName} (@${u.username}) sẽ bị tạm khóa. Mọi phiên đăng nhập hiện tại bị ngắt và người chơi không thể đăng nhập cho đến khi được mở khóa.`
        : `Tài khoản ${u.displayName} (@${u.username}) sẽ được phép đăng nhập và chơi trở lại.`,
      confirmText: locking ? 'Khóa tài khoản' : 'Mở khóa',
      cancelText: 'Hủy',
      danger: locking,
    });
    if (!ok) return;
    try {
      await API.patch(`/api/admin/users/${u.id}/lock`, { locked: locking });
      UI.toast(locking ? `Đã khóa tài khoản ${u.displayName}.` : `Đã mở khóa tài khoản ${u.displayName}.`, 'success');
      refreshUsers(true);
      refreshStats();
      if (state.tab === 'rooms') refreshRooms(true);
    } catch (err) {
      UI.toast(err.message || 'Không thể thay đổi trạng thái khóa.', 'error');
      refreshUsers(true);
    }
  }

  function generatePassword(len = 12) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
    const out = [];
    const cryptoObj = window.crypto || window.msCrypto;
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const arr = new Uint32Array(len);
      cryptoObj.getRandomValues(arr);
      for (let i = 0; i < len; i += 1) out.push(chars[arr[i] % chars.length]);
    } else {
      for (let i = 0; i < len; i += 1) out.push(chars[Math.floor(Math.random() * chars.length)]);
    }
    return out.join('');
  }

  function openResetPasswordModal(userId) {
    const u = findUser(userId);
    if (!u) {
      refreshUsers(true);
      return;
    }
    const isSelf = state.user && Number(state.user.id) === Number(u.id);
    const overlay = UI.openModal(`
      <div class="modal-head">
        <div class="modal-icon">${icon('key', 22)}</div>
        <h3>Đặt lại mật khẩu</h3>
        <p>Đặt mật khẩu mới cho <strong>${esc(u.displayName)}</strong> (@${esc(u.username)}). Người chơi sẽ bị buộc đăng nhập lại.</p>
      </div>
      <form class="modal-form" id="reset-form" novalidate>
        <div class="adjust-target">
          <span class="avatar">${esc(u.avatar || '♠')}</span>
          <div class="adjust-target-info">
            <strong>${esc(u.displayName)}</strong>
            <span>@${esc(u.username)} · ID #${u.id} · ${esc(u.email)}</span>
          </div>
        </div>
        ${isSelf ? `<div class="adjust-preview" style="border-color:rgba(240,100,100,.35);background:var(--red-soft)"><span>Bạn đang đặt lại mật khẩu cho chính mình — bạn sẽ phải đăng nhập lại ngay sau đó.</span></div>` : ''}
        <label class="field">
          <span>Mật khẩu mới (ít nhất 6 ký tự)</span>
          <input id="reset-new" type="text" autocomplete="off" maxlength="72" placeholder="Nhập hoặc tạo mật khẩu ngẫu nhiên" data-autofocus>
        </label>
        <div class="quick-amounts">
          <button type="button" class="btn btn-ghost btn-sm" id="reset-generate">${icon('refresh', 14)} Tạo mật khẩu mạnh</button>
          <button type="button" class="btn btn-ghost btn-sm" id="reset-copy-new">${icon('copy', 14)} Sao chép</button>
        </div>
        <div class="form-error hidden" id="reset-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="reset-submit">Đặt lại mật khẩu</button>
        </div>
      </form>
    `);

    const input = overlay.querySelector('#reset-new');
    const submit = overlay.querySelector('#reset-submit');

    overlay.querySelector('#reset-generate').addEventListener('click', () => {
      input.value = generatePassword(12);
      input.focus();
      hideFormError('reset-error');
    });
    overlay.querySelector('#reset-copy-new').addEventListener('click', async () => {
      if (!input.value) {
        UI.toast('Chưa có mật khẩu để sao chép.', 'warning');
        return;
      }
      const ok = await UI.copyText(input.value);
      UI.toast(ok ? 'Đã sao chép mật khẩu.' : 'Không thể sao chép tự động — hãy chọn và sao chép thủ công.', ok ? 'success' : 'warning');
    });

    overlay.querySelector('#reset-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('reset-error');
      const newPassword = input.value;
      if (newPassword.length < 6) {
        showFormError('reset-error', 'Mật khẩu mới phải có ít nhất 6 ký tự.');
        input.focus();
        return;
      }
      let bytes = newPassword.length;
      try {
        bytes = new TextEncoder().encode(newPassword).length;
      } catch (_) {
        bytes = newPassword.length;
      }
      if (bytes > 72) {
        showFormError('reset-error', 'Mật khẩu quá dài (tối đa 72 byte).');
        return;
      }

      UI.setButtonLoading(submit, true, 'Đang đặt lại...');
      try {
        await API.post(`/api/admin/users/${u.id}/reset-password`, { newPassword });
        if (isSelf) {
          UI.closeModal(true);
          await UI.copyText(newPassword);
          forceLogin(`Mật khẩu của bạn đã được đặt lại. Vui lòng đăng nhập lại bằng mật khẩu mới: ${newPassword}`);
          return;
        }
        // Hiển thị mật khẩu mới cho admin gửi lại người chơi
        const result = UI.openModal(`
          <div class="modal-head">
            <div class="modal-icon">${icon('check', 22)}</div>
            <h3>Đã đặt lại mật khẩu</h3>
            <p>Hãy gửi mật khẩu mới này cho <strong>${esc(u.displayName)}</strong> (@${esc(u.username)}). Các phiên đăng nhập cũ của họ đã bị ngắt.</p>
          </div>
          <div class="modal-form">
            <label class="field">
              <span>Mật khẩu mới</span>
              <input id="reset-result-input" type="text" readonly value="${esc(newPassword)}" data-autofocus>
            </label>
            <div class="modal-actions">
              <button type="button" class="btn btn-ghost" data-modal-close>Đóng</button>
              <button type="button" class="btn btn-gold" id="reset-result-copy">${icon('copy', 15)} Sao chép mật khẩu</button>
            </div>
          </div>
        `);
        result.querySelector('#reset-result-copy').addEventListener('click', async () => {
          const ok = await UI.copyText(newPassword);
          UI.toast(ok ? 'Đã sao chép mật khẩu mới.' : 'Không thể sao chép tự động — hãy chọn và sao chép thủ công.', ok ? 'success' : 'warning');
        });
        UI.toast(`Đã đặt lại mật khẩu cho ${u.displayName}.`, 'success');
        refreshUsers(true);
      } catch (err) {
        UI.setButtonLoading(submit, false);
        showFormError('reset-error', err.message || 'Không thể đặt lại mật khẩu.');
      }
    });
  }

  // ===========================================================================
  // Sự kiện
  // ===========================================================================

  function bindEvents() {
    $('admin-login-form').addEventListener('submit', handleLogin);
    $('admin-logout').addEventListener('click', handleLogout);
    $('admin-refresh').addEventListener('click', () => refreshAll(true));

    document.querySelectorAll('.admin-tab').forEach((el) => {
      el.addEventListener('click', () => setTab(el.dataset.tab));
    });

    const panel = $('admin-panel');
    panel.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'refresh-users') {
        refreshUsers(false);
        refreshStats();
        return;
      }
      if (action === 'refresh-logs') {
        refreshLogs(false);
        return;
      }
      if (action === 'refresh-rooms') {
        refreshRooms(false);
        return;
      }
      const id = Number(target.dataset.id);
      if (!Number.isFinite(id)) return;
      if (action === 'adjust') openAdjustModal(id);
      else if (action === 'toggle-lock') toggleLock(id);
      else if (action === 'reset-password') openResetPasswordModal(id);
    });

    // Tìm kiếm (uỷ quyền sự kiện vì ô input được tạo lại theo tab)
    let userSearchTimer = null;
    let logSearchTimer = null;
    panel.addEventListener('input', (e) => {
      const el = e.target;
      if (el.id === 'admin-user-search') {
        state.userSearch = el.value;
        clearTimeout(userSearchTimer);
        userSearchTimer = setTimeout(() => refreshUsers(false), 320);
      } else if (el.id === 'admin-log-search') {
        state.logSearch = el.value;
        clearTimeout(logSearchTimer);
        logSearchTimer = setTimeout(() => refreshLogs(false), 320);
      }
    });

    window.addEventListener('api:unauthorized', () => {
      forceLogin('Phiên đăng nhập đã hết hạn hoặc không còn hiệu lực. Vui lòng đăng nhập lại.');
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.user) pollTick();
    });
  }

  function showDeployNotice() {
    const el = $('deploy-notice');
    if (!el) return;
    if (API.isBackendConfigured()) {
      el.classList.add('hidden');
      return;
    }
    el.innerHTML = `${icon('warning', 16)} <span>Trang quản trị trên GitHub Pages <strong>chưa được cấu hình máy chủ game</strong> (<code>BACKEND_URL</code>). Vui lòng triển khai backend và build lại GitHub Pages (xem README).</span>`;
    el.classList.remove('hidden');
  }

  function init() {
    showDeployNotice();
    bindEvents();
    bootstrap();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
