/**
 * Poker Arena — Ứng dụng chính (SPA):
 *   - Xác thực: đăng nhập / đăng ký / khôi phục phiên
 *   - Sảnh chờ: danh sách bàn, bộ lọc, tạo bàn, lịch sử, bảng xếp hạng
 *   - Kết nối Socket.IO realtime, vào bàn, mua chip (buy-in), đứng dậy, rời bàn
 *   - Hồ sơ cá nhân, đổi mật khẩu, bộ bài 4 màu
 * Phần hiển thị bàn chơi nằm ở /js/table.js (PokerTable).
 */
(function () {
  'use strict';

  const esc = UI.esc;
  const fmt = UI.formatChips;
  const icon = UI.icon;
  const $ = (id) => document.getElementById(id);

  const AVATARS = ['♠', '♥', '♦', '♣', '🦊', '🐯', '🐼', '🦁', '🐸', '🐺', '🦅', '🐲', '😎', '🧠', '🎯', '⚡'];

  const state = {
    view: 'auth',
    user: null,
    socket: null,
    socketConnected: false,
    rooms: [],
    lobbyTab: 'rooms',
    history: [],
    historyLoaded: false,
    historyLoading: false,
    leaderboard: [],
    leaderboardLoaded: false,
    leaderboardLoading: false,
    filters: { search: '', blinds: 'all', onlyOpen: false, onlyPublic: false },
    currentRoom: null,
    currentRoomPassword: null,
  };

  const FOUR_COLOR_KEY = 'poker_fourcolor';
  const CHIP_ICON = '<span class="chip-icon">₵</span>';
  // Avatar ảnh: đầu vào tối đa 8MB, sau khi crop 1:1 + nén ≤ 256×256 phải ≤ 150KB (khớp server)
  const AVATAR_INPUT_MAX_BYTES = 8 * 1024 * 1024;
  const AVATAR_MAX_BYTES = 150 * 1024;
  const AVATAR_DATA_MAX_LENGTH = Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 80;
  const AVATAR_URL_MAX_LENGTH = 500;

  /** Kiểm tra URL ảnh http(s) hợp lệ cho avatar (giống validateAvatar phía server). */
  function isValidAvatarUrl(value) {
    if (typeof value !== 'string') return false;
    const v = value.trim();
    if (!v || v.length > AVATAR_URL_MAX_LENGTH || /[\s"'<>\\]/.test(v)) return false;
    try {
      const u = new URL(v);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch (_) {
      return false;
    }
  }

  /** Đọc File ảnh thành data URL. */
  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Không đọc được tệp ảnh.'));
      reader.readAsDataURL(file);
    });
  }

  /** Tải ảnh từ data URL / URL để lấy kích thước gốc trước khi crop. */
  function loadAvatarImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Không tải được ảnh. Hãy chọn ảnh JPG, PNG hoặc WebP hợp lệ.'));
      img.src = src;
    });
  }

  /**
   * Crop giữa 1:1 + resize ≤ 256×256 bằng Canvas rồi nén WebP/JPEG tới khi ≤ 150KB.
   * Đây là bước bắt buộc trước khi lưu DB để avatar luôn vuông, nhẹ và đồng bộ nhanh.
   */
  async function fileToSquareAvatar(file) {
    if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      throw new Error('Chỉ nhận ảnh JPG, PNG hoặc WebP.');
    }
    if (file.size > AVATAR_INPUT_MAX_BYTES) {
      throw new Error('Ảnh quá lớn (tối đa 8MB). Hãy chọn ảnh nhỏ hơn.');
    }
    const dataUrl = await readFileAsDataUrl(file);
    const img = await loadAvatarImage(dataUrl);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('Không đọc được kích thước ảnh.');

    const SIZE = 256;
    const side = Math.min(w, h);
    const sx = Math.floor((w - side) / 2);
    const sy = Math.floor((h - side) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Trình duyệt không hỗ trợ xử lý ảnh.');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // Vẽ phần vuông giữa của ảnh gốc lên canvas 256×256 → crop 1:1 + resize
    ctx.drawImage(img, sx, sy, side, side, 0, 0, SIZE, SIZE);

    let encoded = '';
    for (const mime of ['image/webp', 'image/jpeg']) {
      for (const quality of [0.86, 0.78, 0.7, 0.6, 0.5]) {
        const candidate = canvas.toDataURL(mime, quality);
        if (!candidate.startsWith(`data:${mime};base64,`)) continue; // trình duyệt không hỗ trợ định dạng
        encoded = candidate;
        if (candidate.length <= AVATAR_DATA_MAX_LENGTH) return candidate;
      }
    }
    if (!encoded || !/^data:image\/(jpeg|png|webp);base64,/.test(encoded) || encoded.length > AVATAR_DATA_MAX_LENGTH) {
      throw new Error('Ảnh sau khi nén vẫn quá lớn, hãy chọn ảnh khác.');
    }
    return encoded;
  }

  // ===========================================================================
  // Firebase Analytics (không bắt buộc — mọi lỗi đều bị bỏ qua để không ảnh hưởng game)
  // ===========================================================================

  /** Gửi sự kiện Analytics nếu bundle Firebase đã khởi tạo xong. */
  function track(eventName, params) {
    try {
      if (window.FirebaseClient) window.FirebaseClient.track(eventName, params || {});
    } catch (_) {
      // bỏ qua
    }
  }

  /** Gắn ID người chơi (số nguyên) vào Analytics; truyền null khi đăng xuất. */
  function identify(userId) {
    try {
      if (window.FirebaseClient) window.FirebaseClient.identify(userId === undefined ? null : userId);
    } catch (_) {
      // bỏ qua
    }
  }

  // ===========================================================================
  // Firebase Realtime Database (chỉ ĐỌC bản sao công khai do server ghi)
  // - Sảnh chờ: danh sách bàn lấy từ node `lobby`
  // - Bàn chơi: theo dõi `poker_rooms/{id}` để hiển thị trạng thái đồng bộ trực tiếp
  // - Socket.IO vẫn là kênh điều khiển chính; RTDB lỗi/không có cấu hình → bỏ qua
  // ===========================================================================

  const rtdb = {
    available: false,
    lobbyLive: false,
    roomLive: false,
    lastUpdate: 0,
    roomId: null,
    lobbyUnsub: null,
    roomUnsub: null,
  };

  function hasRtdb() {
    return Boolean(rtdb.available && window.FirebaseClient && window.FirebaseClient.isRealtimeReady());
  }

  function updateRtdbPills() {
    const pills = document.querySelectorAll('.js-rtdb-pill');
    if (!pills.length) return;
    let stateName = 'off';
    let label = '';
    let title = '';
    if (hasRtdb()) {
      if (state.view === 'table') {
        if (rtdb.roomLive && rtdb.roomId === (state.currentRoom && Number(state.currentRoom.id))) {
          stateName = 'live';
          label = 'RTDB trực tiếp';
          const t = new Date(rtdb.lastUpdate || Date.now());
          title = `Bản sao công khai trên Firebase Realtime Database đang cập nhật trực tiếp (lần cuối ${t.toLocaleTimeString('vi-VN')}).`;
        } else {
          stateName = 'connecting';
          label = 'RTDB…';
          title = 'Đang kết nối Firebase Realtime Database…';
        }
      } else if (state.view === 'lobby') {
        if (rtdb.lobbyLive) {
          stateName = 'live';
          label = 'RTDB trực tiếp';
          title = 'Danh sách bàn được đồng bộ trực tiếp từ Firebase Realtime Database.';
        } else {
          stateName = 'connecting';
          label = 'RTDB…';
          title = 'Đang kết nối Firebase Realtime Database…';
        }
      }
    }
    pills.forEach((el) => {
      el.classList.toggle('hidden', stateName === 'off');
      el.classList.toggle('is-live', stateName === 'live');
      el.classList.toggle('is-connecting', stateName === 'connecting');
      el.title = title;
      if (stateName !== 'off') el.innerHTML = `<span class="rtdb-dot"></span><span class="rtdb-text">${label}</span>`;
    });
  }

  /** Lấy cấu hình công khai từ backend rồi mở kết nối đọc RTDB (nếu server đã cấu hình). */
  function initRealtime() {
    if (window.FirebaseBackend && window.FirebaseBackend.enabled) return;
    if (!window.FirebaseClient || typeof window.FirebaseClient.initRealtime !== 'function') return;
    if (!API.isBackendConfigured()) return;
    API.get('/api/config', { auth: false })
      .then((cfg) => {
        if (!cfg || !cfg.rtdbUrl) return;
        if (window.FirebaseClient.initRealtime(cfg.rtdbUrl)) {
          rtdb.available = true;
          if (state.view === 'lobby') subscribeLobbyRealtime();
          else if (state.view === 'table' && state.currentRoom) subscribeRoomRealtime(state.currentRoom.id);
        }
        updateRtdbPills();
      })
      .catch(() => {
        // Backend chưa bật RTDB hoặc chưa kết nối được — game vẫn chạy bằng Socket.IO
      });
  }

  function unsubscribeLobbyRealtime() {
    if (rtdb.lobbyUnsub) {
      try { rtdb.lobbyUnsub(); } catch (_) { /* bỏ qua */ }
    }
    rtdb.lobbyUnsub = null;
    rtdb.lobbyLive = false;
  }

  function subscribeLobbyRealtime() {
    unsubscribeLobbyRealtime();
    if (!hasRtdb() || state.view !== 'lobby') {
      updateRtdbPills();
      return;
    }
    rtdb.lobbyUnsub = window.FirebaseClient.subscribeLobby(
      (data) => {
        if (!data || typeof data !== 'object' || !data.rooms || typeof data.rooms !== 'object') return;
        rtdb.lobbyLive = true;
        const rooms = Object.keys(data.rooms)
          .map((k) => data.rooms[k])
          .filter((r) => r && r.id !== undefined)
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        if (state.view === 'lobby') {
          state.rooms = rooms;
          if (state.lobbyTab === 'rooms') renderRoomGrid();
        }
        updateRtdbPills();
      },
      () => {
        rtdb.lobbyLive = false;
        updateRtdbPills();
      }
    );
    updateRtdbPills();
  }

  function unsubscribeRoomRealtime() {
    if (rtdb.roomUnsub) {
      try { rtdb.roomUnsub(); } catch (_) { /* bỏ qua */ }
    }
    rtdb.roomUnsub = null;
    rtdb.roomLive = false;
    rtdb.roomId = null;
    rtdb.lastUpdate = 0;
    state.rtdbRoom = null;
    updateRtdbPills();
  }

  function subscribeRoomRealtime(roomId) {
    unsubscribeRoomRealtime();
    if (!hasRtdb() || roomId === undefined || roomId === null) {
      updateRtdbPills();
      return;
    }
    rtdb.roomId = Number(roomId);
    rtdb.roomUnsub = window.FirebaseClient.subscribeRoom(
      roomId,
      (data) => {
        if (!data || typeof data !== 'object') return;
        if (!state.currentRoom || Number(state.currentRoom.id) !== Number(roomId)) return;
        rtdb.roomLive = true;
        rtdb.lastUpdate = Date.now();
        state.rtdbRoom = data;
        updateRtdbPills();
        updateConnBanner();
      },
      () => {
        rtdb.roomLive = false;
        updateRtdbPills();
        updateConnBanner();
      }
    );
    updateRtdbPills();
  }

  /** Hiển thị thông báo nếu đang chạy bản tĩnh GitHub Pages nhưng chưa có URL backend. */
  function showDeployNotice() {
    const el = $('deploy-notice');
    if (!el) return;
    if (API.isBackendConfigured()) {
      el.classList.add('hidden');
      return;
    }
    el.innerHTML = `${icon('warning', 16)} <span>Đây là bản giao diện tĩnh trên GitHub Pages và <strong>chưa được cấu hình máy chủ game</strong> (<code>BACKEND_URL</code>). Đăng nhập và chơi sẽ chưa hoạt động cho tới khi backend được triển khai và GitHub Pages được build lại (xem README mục triển khai).</span>`;
    el.classList.remove('hidden');
  }

  // ===========================================================================
  // Tiện ích chung
  // ===========================================================================

  function setView(view) {
    const changed = state.view !== view;
    state.view = view;
    $('auth-view').classList.toggle('hidden', view !== 'auth');
    $('lobby-view').classList.toggle('hidden', view !== 'lobby');
    $('table-view').classList.toggle('hidden', view !== 'table');
    document.body.classList.toggle('in-auth', view === 'auth');
    if (view !== 'lobby') toggleUserMenu(false);
    updateConnBanner();
    updateRtdbPills();
    if (changed) track('screen_view', { screen_name: view });
  }

  function updateBalanceDisplays() {
    if (!state.user) return;
    document.querySelectorAll('[data-balance]').forEach((el) => {
      el.textContent = fmt(state.user.balance);
    });
  }

  function setUser(user) {
    if (!user) return;
    state.user = user;
    API.saveUser(user);
    updateBalanceDisplays();
  }

  function applyFourColor() {
    let on = false;
    try {
      on = localStorage.getItem(FOUR_COLOR_KEY) === '1';
    } catch (_) {
      on = false;
    }
    document.body.classList.toggle('four-color', on);
  }

  function toggleFourColor() {
    const on = !document.body.classList.contains('four-color');
    document.body.classList.toggle('four-color', on);
    try {
      localStorage.setItem(FOUR_COLOR_KEY, on ? '1' : '0');
    } catch (_) {
      // bỏ qua
    }
    UI.toast(on ? 'Đã bật bộ bài 4 màu (bích/chuồn/tép/cơ).' : 'Đã tắt bộ bài 4 màu.', 'info');
  }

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

  // ===========================================================================
  // Socket.IO
  // ===========================================================================

  function connectSocket() {
    if (state.socket) {
      if (!state.socket.connected) state.socket.connect();
      return;
    }
    let socket;
    if (window.FirebaseBackend && window.FirebaseBackend.enabled) {
      socket = window.FirebaseBackend.createSocket(() => API.getToken());
    } else {
      if (typeof window.io !== 'function') {
        UI.toast('Không tải được thư viện kết nối realtime.', 'error');
        return;
      }
      const socketOptions = {
        auth: { token: API.getToken() },
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 700,
        reconnectionDelayMax: 5000,
      };
      // Trên GitHub Pages: socketUrl là URL backend riêng; cùng origin thì để trống
      const socketUrl = String((window.POKER_CONFIG && window.POKER_CONFIG.socketUrl) || '').trim().replace(/\/+$/, '');
      socket = socketUrl ? window.io(socketUrl, socketOptions) : window.io(socketOptions);
    }
    state.socket = socket;

    socket.on('connect', () => {
      state.socketConnected = true;
      updateConnBanner();
      if (state.view === 'table' && state.currentRoom) {
        resubscribeCurrentRoom();
      } else if (state.view === 'lobby') {
        refreshRooms(true);
      }
    });

    socket.on('disconnect', () => {
      state.socketConnected = false;
      updateConnBanner();
    });

    socket.on('connect_error', (err) => {
      state.socketConnected = false;
      updateConnBanner();
      const msg = err && err.message ? String(err.message) : '';
      if (msg === 'UNAUTHORIZED' || msg === 'LOCKED') {
        forceLogout('Phiên đăng nhập không hợp lệ hoặc tài khoản đã bị khóa. Vui lòng đăng nhập lại.');
      }
    });

    socket.on('lobby:update', (rooms) => {
      if (!Array.isArray(rooms)) return;
      state.rooms = rooms;
      if (state.view === 'lobby' && state.lobbyTab === 'rooms') renderRoomGrid();
    });

    socket.on('account:update', (user) => {
      if (!state.user || !user || user.id !== state.user.id) return;
      setUser({ ...state.user, ...user });
      if (state.currentRoom) state.currentRoom.me.balance = state.user.balance;
    });

    socket.on('account:locked', (payload) => {
      const reason = payload && payload.reason === 'password_reset'
        ? 'Mật khẩu của bạn đã được quản trị viên đặt lại. Vui lòng đăng nhập bằng mật khẩu mới.'
        : 'Tài khoản của bạn đã bị tạm khóa. Vui lòng liên hệ quản trị viên.';
      forceLogout(reason);
    });

    socket.on('room:state', (roomState) => {
      if (!roomState || !state.currentRoom || roomState.id !== state.currentRoom.id) return;
      applyRoomState(roomState);
    });

    socket.on('room:chat', (msg) => {
      if (!msg || !state.currentRoom || state.view !== 'table') return;
      PokerTable.appendChat(msg);
    });

    // Phòng đã bị xóa (rỗng) hoặc không còn tồn tại (chế độ serverless / máy chủ đóng phòng)
    socket.on('room:closed', () => {
      if (state.view !== 'table' || !state.currentRoom) return;
      handleRoomClosed('Phòng chơi đã đóng do không còn người chơi.');
    });
  }

  /** Đưa người chơi về sảnh khi phòng hiện tại không còn tồn tại. */
  function handleRoomClosed(message) {
    PokerTable.close();
    unsubscribeRoomRealtime();
    state.currentRoom = null;
    state.currentRoomPassword = null;
    state.history = [];
    $('table-view').classList.remove('side-open', 'side-collapsed');
    setView('lobby');
    renderHeader();
    renderLobby();
    subscribeLobbyRealtime();
    refreshRooms(true);
    if (message) UI.toast(message, 'warning');
  }

  function disconnectSocket() {
    if (state.socket) {
      state.socket.removeAllListeners();
      state.socket.disconnect();
      state.socket = null;
    }
    state.socketConnected = false;
  }

  function updateConnBanner() {
    const banner = $('conn-banner');
    if (!banner) return;
    const show = state.view === 'table' && !state.socketConnected;
    banner.classList.toggle('hidden', !show);
    if (show) {
      const rtdbLive = hasRtdb() && rtdb.roomLive && state.rtdbRoom;
      banner.innerHTML = `${icon('refresh', 14)} Mất kết nối — đang thử kết nối lại...${rtdbLive ? ' · Bản đồng bộ RTDB vẫn trực tiếp' : ''}`;
    }
  }

  function emitAck(event, payload) {
    return new Promise((resolve) => {
      const socket = state.socket;
      if (!socket || !socket.connected) {
        resolve({ ok: false, error: 'Mất kết nối máy chủ. Vui lòng thử lại.' });
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ ok: false, error: 'Máy chủ phản hồi quá lâu. Vui lòng thử lại.' });
      }, 7000);
      socket.emit(event, payload, (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res || { ok: false, error: 'Không có phản hồi từ máy chủ.' });
      });
    });
  }

  async function resubscribeCurrentRoom() {
    const s = state.currentRoom;
    if (!s) return;
    const res = await emitAck('room:subscribe', { roomId: s.id, password: state.currentRoomPassword || undefined });
    if (res && res.ok) {
      applyRoomState(res.state);
      PokerTable.setChat(res.chat);
    } else if (res && res.code === 'ROOM_NOT_FOUND') {
      PokerTable.close();
      unsubscribeRoomRealtime();
      state.currentRoom = null;
      state.currentRoomPassword = null;
      setView('lobby');
      renderHeader();
      renderLobby();
      subscribeLobbyRealtime();
      refreshRooms(true);
      UI.toast('Phòng chơi không còn tồn tại.', 'error');
    }
  }

  function applyRoomState(roomState) {
    state.currentRoom = roomState;
    if (state.user && roomState.me && Number(roomState.me.balance) !== Number(state.user.balance)) {
      setUser({ ...state.user, balance: Number(roomState.me.balance) });
    }
    if (state.view === 'table') PokerTable.update(roomState);
    updateBalanceDisplays();
  }

  // ===========================================================================
  // Xác thực
  // ===========================================================================

  function switchAuthTab(tab) {
    const isLogin = tab !== 'register';
    document.querySelectorAll('[data-auth-tab]').forEach((el) => {
      if (el.classList.contains('auth-tab')) {
        const active = el.dataset.authTab === (isLogin ? 'login' : 'register');
        el.classList.toggle('active', active);
        el.setAttribute('aria-selected', String(active));
      }
    });
    $('login-form').classList.toggle('hidden', !isLogin);
    $('register-form').classList.toggle('hidden', isLogin);
    hideFormError('login-error');
    hideFormError('register-error');
  }

  function showAuth(tab) {
    setView('auth');
    switchAuthTab(tab || 'login');
  }

  async function handleLogin(e) {
    e.preventDefault();
    hideFormError('login-error');
    const identifier = $('login-identifier').value.trim();
    const password = $('login-password').value;
    if (!identifier || !password) {
      showFormError('login-error', 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.');
      return;
    }
    const btn = $('login-submit');
    UI.setButtonLoading(btn, true, 'Đang đăng nhập...');
    try {
      const data = await API.post('/api/auth/login', { identifier, password }, { auth: false });
      API.setToken(data.token);
      setUser(data.user);
      identify(data.user.id);
      track('login', { method: 'password' });
      $('login-form').reset();
      enterLobby();
      UI.toast(`Chào mừng trở lại, ${data.user.displayName}!`, 'success');
    } catch (err) {
      showFormError('login-error', err.message || 'Đăng nhập thất bại.');
    } finally {
      UI.setButtonLoading(btn, false);
    }
  }

  async function handleRegister(e) {
    e.preventDefault();
    hideFormError('register-error');
    const username = $('reg-username').value.trim();
    const displayName = $('reg-display-name').value.trim();
    const password = $('reg-password').value;
    const confirm = $('reg-confirm').value;

    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      showFormError('register-error', 'Tên đăng nhập gồm 3–20 ký tự chữ, số hoặc dấu gạch dưới (không dấu cách).');
      return;
    }
    if (password.length < 6) {
      showFormError('register-error', 'Mật khẩu phải có ít nhất 6 ký tự.');
      return;
    }
    if (password !== confirm) {
      showFormError('register-error', 'Mật khẩu nhập lại không khớp.');
      return;
    }

    const btn = $('register-submit');
    UI.setButtonLoading(btn, true, 'Đang tạo tài khoản...');
    try {
      const data = await API.post(
        '/api/auth/register',
        { username, password, displayName: displayName || username },
        { auth: false }
      );
      API.setToken(data.token);
      setUser(data.user);
      identify(data.user.id);
      track('sign_up', { method: 'password' });
      $('register-form').reset();
      enterLobby();
      UI.toast(`Tài khoản đã được tạo! Bạn nhận được ${fmt(data.user.balance)} chip khởi tạo.`, 'success');
    } catch (err) {
      showFormError('register-error', err.message || 'Đăng ký thất bại.');
    } finally {
      UI.setButtonLoading(btn, false);
    }
  }

  function logout(message) {
    if (state.user) track('logout');
    identify(null);
    unsubscribeLobbyRealtime();
    unsubscribeRoomRealtime();
    disconnectSocket();
    PokerTable.close();
    API.clearSession();
    state.user = null;
    state.rooms = [];
    state.currentRoom = null;
    state.currentRoomPassword = null;
    state.history = [];
    state.historyLoaded = false;
    state.leaderboard = [];
    state.leaderboardLoaded = false;
    state.lobbyTab = 'rooms';
    $('table-view').classList.remove('side-open');
    showAuth('login');
    if (message) UI.toast(message, 'info');
  }

  function forceLogout(message) {
    if (state.view === 'auth' && !state.user) {
      API.clearSession();
      return;
    }
    logout(message || 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
  }

  async function restoreSession() {
    if (!API.getToken()) {
      showAuth('login');
      return;
    }
    try {
      const data = await API.get('/api/auth/me');
      setUser(data.user);
      identify(data.user.id);
      enterLobby();
    } catch (_) {
      API.clearSession();
      state.user = null;
      showAuth('login');
    }
  }

  async function refreshMe() {
    if (!state.user) return;
    try {
      const data = await API.get('/api/auth/me');
      if (!state.user) return;
      setUser(data.user);
      if (state.view === 'lobby') {
        renderHero();
        if (state.lobbyTab === 'leaderboard' && state.leaderboardLoaded) loadLeaderboard();
      }
    } catch (_) {
      // bỏ qua — lỗi 401 đã được xử lý qua sự kiện api:unauthorized
    }
  }

  // ===========================================================================
  // Header sảnh chờ
  // ===========================================================================

  function renderHeader() {
    const header = $('lobby-header');
    if (!header || !state.user) return;
    const u = state.user;
    const tabs = [
      ['rooms', 'Bàn chơi', 'spade'],
      ['history', 'Lịch sử', 'history'],
      ['leaderboard', 'Xếp hạng', 'trophy'],
    ];
    header.innerHTML = `
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="22" height="22"><path d="M32 10c-8.5 9.5-19 14.8-19 24.3 0 6.4 5.3 10.6 11.6 10.6 3.1 0 5.5-1 7.4-2.9-1 5.2-3.1 8.5-6.4 10.8h12.8c-3.3-2.3-5.4-5.6-6.4-10.8 1.9 1.9 4.3 2.9 7.4 2.9C45.7 44.9 51 40.7 51 34.3 51 24.8 40.5 19.5 32 10z" fill="currentColor"/></svg>
        </span>
        <span class="brand-text"><strong>POKER</strong><small>ARENA</small></span>
      </div>
      <nav class="lobby-nav" aria-label="Điều hướng sảnh chờ">
        ${tabs
          .map(
            ([id, label, ic]) => `<button type="button" data-action="lobby-tab" data-tab="${id}" class="${state.lobbyTab === id ? 'active' : ''}">
              ${icon(ic, 15)}<span>${label}</span></button>`
          )
          .join('')}
      </nav>
      <div class="header-spacer"></div>
      <span class="rtdb-pill js-rtdb-pill hidden" role="status"></span>
      <div class="balance-pill" title="Số dư chip khả dụng của bạn">${CHIP_ICON}<small>SỐ DƯ</small><span data-balance>${fmt(u.balance)}</span></div>
      <button type="button" class="user-menu-btn" data-action="toggle-user-menu" aria-haspopup="true" aria-expanded="false" aria-label="Mở menu người dùng">
        <span class="avatar avatar-sm">${UI.avatarHtml(u.avatar || '♠')}</span>
        <span class="user-name">${esc(u.displayName)}</span>
        ${icon('chevronDown', 14)}
      </button>
      <div class="user-menu hidden" id="user-menu" role="menu">
        <div class="user-menu-head">
          <span class="avatar">${UI.avatarHtml(u.avatar || '♠')}</span>
          <div>
            <strong>${esc(u.displayName)}</strong>
            <span>@${esc(u.username)} · ${u.role === 'admin' ? 'Quản trị viên' : 'Người chơi'}</span>
          </div>
        </div>
        ${u.role === 'admin' ? `<a class="user-menu-item admin-link" href="admin.html" role="menuitem">${icon('shield', 16)} Trang quản trị</a>` : ''}
        <button type="button" class="user-menu-item" data-action="menu-profile" role="menuitem">${icon('user', 16)} Hồ sơ cá nhân</button>
        <button type="button" class="user-menu-item" data-action="menu-password" role="menuitem">${icon('key', 16)} Đổi mật khẩu</button>
        <button type="button" class="user-menu-item danger" data-action="menu-logout" role="menuitem">${icon('logout', 16)} Đăng xuất</button>
      </div>
    `;
    updateRtdbPills();
  }

  function toggleUserMenu(force) {
    const menu = $('user-menu');
    const btn = document.querySelector('[data-action="toggle-user-menu"]');
    if (!menu) return;
    const show = force === undefined ? menu.classList.contains('hidden') : Boolean(force);
    menu.classList.toggle('hidden', !show);
    if (btn) btn.setAttribute('aria-expanded', String(show));
  }

  // ===========================================================================
  // Sảnh chờ
  // ===========================================================================

  function enterLobby() {
    unsubscribeRoomRealtime();
    setView('lobby');
    renderHeader();
    renderLobby();
    refreshRooms(true);
    refreshMe();
    connectSocket();
    subscribeLobbyRealtime();
  }

  function setLobbyTab(tab) {
    if (!['rooms', 'history', 'leaderboard'].includes(tab)) return;
    state.lobbyTab = tab;
    renderHeader();
    renderLobbyContent();
    if (tab === 'history' && !state.historyLoaded) loadHistory();
    if (tab === 'leaderboard' && !state.leaderboardLoaded) loadLeaderboard();
  }

  function renderLobby() {
    renderHero();
    renderLobbyContent();
  }

  function renderHero() {
    const root = $('lobby-hero');
    const u = state.user;
    if (!root || !u) return;
    // Đọc thống nhất tên field giữa Node (totalHands/handsWon) và serverless (alias gamesPlayed/gamesWon)
    const totalHands = Number(u.totalHands ?? u.gamesPlayed ?? (u.stats && u.stats.handsPlayed) ?? 0) || 0;
    const handsWon = Number(u.handsWon ?? u.gamesWon ?? (u.stats && u.stats.handsWon) ?? 0) || 0;
    const winRate = u.winRate !== undefined && u.winRate !== null
      ? Number(u.winRate) || 0
      : totalHands > 0 ? Math.round((handsWon / totalHands) * 100) : 0;
    root.innerHTML = `
      <div class="lobby-hero">
        <div>
          <h1>Xin chào, <em>${esc(u.displayName)}</em> 👋</h1>
          <p>Sẵn sàng cho ván bài tiếp theo? Chọn bàn phù hợp hoặc tạo bàn riêng cho bạn bè.</p>
        </div>
        <div class="lobby-hero-actions">
          <button type="button" class="btn btn-gold" data-action="create-room">${icon('plus', 16)} Tạo bàn mới</button>
          <button type="button" class="btn btn-ghost" data-action="refresh-lobby">${icon('refresh', 15)} Làm mới</button>
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat-card">
          <span class="stat-icon">${icon('chip', 21)}</span>
          <div class="stat-info"><span>Số dư chip</span><strong>${fmt(u.balance)}</strong><small>Chip khả dụng</small></div>
        </div>
        <div class="stat-card">
          <span class="stat-icon green">${icon('play', 20)}</span>
          <div class="stat-info"><span>Tổng ván đã chơi</span><strong>${fmt(totalHands)}</strong><small>${fmt(handsWon)} ván thắng</small></div>
        </div>
        <div class="stat-card">
          <span class="stat-icon blue">${icon('trophy', 20)}</span>
          <div class="stat-info"><span>Tỷ lệ thắng</span><strong>${winRate}%</strong><small>Trên tổng số ván</small></div>
        </div>
        <div class="stat-card">
          <span class="stat-icon purple">${icon('crown', 20)}</span>
          <div class="stat-info"><span>Ván thắng</span><strong>${fmt(handsWon)}</strong><small>Tích lũy</small></div>
        </div>
      </div>
    `;
  }

  function renderLobbyContent() {
    const root = $('lobby-content');
    if (!root) return;
    if (state.lobbyTab === 'rooms') {
      root.innerHTML = roomsPanelHtml();
      renderRoomGrid();
    } else if (state.lobbyTab === 'history') {
      root.innerHTML = historyPanelHtml();
    } else {
      root.innerHTML = leaderboardPanelHtml();
    }
  }

  // ------------------------------ Bàn chơi ------------------------------

  function roomsPanelHtml() {
    const f = state.filters;
    const blindOptions = [
      ['all', 'Tất cả mức blind'],
      ['le20', 'Blind nhỏ (BB ≤ 20)'],
      ['le100', 'Blind vừa (BB ≤ 100)'],
      ['le1000', 'Blind lớn (BB ≤ 1.000)'],
      ['gt1000', 'Blind rất lớn (BB > 1.000)'],
    ];
    return `<div class="panel">
      <div class="lobby-toolbar">
        <div class="toolbar-title">${icon('spade', 18)} Bàn chơi đang mở <span class="count" id="room-count">0</span></div>
        <div class="search-box">
          ${icon('search', 15)}
          <input id="room-search" type="search" placeholder="Tìm theo tên bàn, chủ bàn hoặc mã..." value="${esc(f.search)}" maxlength="60" aria-label="Tìm bàn chơi">
        </div>
        <select id="filter-blinds" class="toolbar-select" aria-label="Lọc theo mức blind">
          ${blindOptions.map(([v, l]) => `<option value="${v}" ${f.blinds === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <label class="check-pill"><input type="checkbox" id="filter-open" ${f.onlyOpen ? 'checked' : ''}> Còn ghế trống</label>
        <label class="check-pill"><input type="checkbox" id="filter-public" ${f.onlyPublic ? 'checked' : ''}> Chỉ bàn công khai</label>
        <button type="button" class="icon-btn" data-action="refresh-lobby" title="Làm mới danh sách bàn" aria-label="Làm mới">${icon('refresh', 16)}</button>
      </div>
      <div id="room-grid-wrap"></div>
    </div>`;
  }

  function filteredRooms() {
    const f = state.filters;
    const q = f.search.trim().toLowerCase();
    return state.rooms.filter((r) => {
      if (f.onlyOpen && r.seatedCount >= r.maxSeats) return false;
      if (f.onlyPublic && r.isPrivate) return false;
      if (f.blinds === 'le20' && r.bigBlind > 20) return false;
      if (f.blinds === 'le100' && r.bigBlind > 100) return false;
      if (f.blinds === 'le1000' && r.bigBlind > 1000) return false;
      if (f.blinds === 'gt1000' && r.bigBlind <= 1000) return false;
      if (q) {
        const hay = `${r.name} ${r.hostName || ''} ${r.id}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function roomCardHtml(r) {
    const free = r.maxSeats - r.seatedCount;
    const avatars = Array.isArray(r.seatedAvatars) ? r.seatedAvatars : [];
    let dots = '';
    for (let i = 0; i < r.maxSeats; i += 1) {
      if (i < r.seatedCount) {
        dots += `<span class="seat-dot filled" title="Đã có người">${UI.avatarHtml(avatars[i] || '♠')}</span>`;
      } else {
        dots += '<span class="seat-dot empty" title="Ghế trống">+</span>';
      }
    }
    const statusTag = r.status === 'playing'
      ? '<span class="tag green">● Đang chơi</span>'
      : '<span class="tag">Đang chờ</span>';
    const privateTag = r.isPrivate
      ? `<span class="tag gold">${icon('lock', 11)} Có mật khẩu</span>`
      : '<span class="tag">Công khai</span>';
    return `<article class="room-card">
      <div class="room-card-top">
        <div>
          <h3>${esc(r.name)}</h3>
          <div class="room-card-host">${icon('user', 12)} ${esc(r.hostName || 'Ẩn danh')} · Mã #${r.id}</div>
        </div>
        <div class="room-tags">${statusTag}</div>
      </div>
      <div class="room-tags">
        <span class="tag blue">Blinds ${fmt(r.smallBlind)}/${fmt(r.bigBlind)}</span>
        <span class="tag">${r.maxSeats} ghế</span>
        ${privateTag}
      </div>
      <div class="room-meta">
        <div class="room-meta-item"><span>Buy-in</span><strong>Tự chọn theo số dư</strong></div>
      </div>
      <div class="room-seats-row">
        <div class="seat-dots">${dots}</div>
        <span class="room-seat-count ${free <= 0 ? 'full' : ''}">${r.seatedCount}/${r.maxSeats}${free <= 0 ? ' · Đầy' : ''}</span>
      </div>
      <div class="room-card-actions">
        <button type="button" class="btn ${free > 0 ? 'btn-gold' : 'btn-ghost'}" data-action="join-room" data-room-id="${r.id}">
          ${r.isPrivate ? icon('lock', 14) : icon('play', 14)} ${free > 0 ? 'Vào bàn' : 'Xem bàn'}
        </button>
      </div>
    </article>`;
  }

  function renderRoomGrid() {
    const wrap = $('room-grid-wrap');
    if (!wrap) return;
    const list = filteredRooms();
    const count = $('room-count');
    if (count) count.textContent = list.length === state.rooms.length ? String(state.rooms.length) : `${list.length}/${state.rooms.length}`;

    if (!state.rooms.length) {
      wrap.innerHTML = `<div class="empty-state">
        <span class="empty-icon">${icon('spade', 28)}</span>
        <strong>Chưa có bàn chơi nào</strong>
        <p>Hãy là người đầu tiên mở bàn! Tạo bàn mới, mời bạn bè vào chơi và bắt đầu ván Texas Hold'em đầu tiên.</p>
        <button type="button" class="btn btn-gold" data-action="create-room">${icon('plus', 16)} Tạo bàn mới</button>
      </div>`;
      return;
    }
    if (!list.length) {
      wrap.innerHTML = `<div class="empty-state">
        <span class="empty-icon">${icon('search', 26)}</span>
        <strong>Không tìm thấy bàn phù hợp</strong>
        <p>Thử xóa bộ lọc hoặc tìm với từ khóa khác. Bạn cũng có thể tự tạo bàn mới cho riêng mình.</p>
      </div>`;
      return;
    }
    wrap.innerHTML = `<div class="room-grid">${list.map(roomCardHtml).join('')}</div>`;
  }

  async function refreshRooms(silent) {
    try {
      const data = await API.get('/api/rooms');
      state.rooms = Array.isArray(data.rooms) ? data.rooms : [];
      if (state.view === 'lobby' && state.lobbyTab === 'rooms') renderRoomGrid();
    } catch (err) {
      if (!silent) UI.toast(err.message || 'Không thể tải danh sách bàn.', 'error');
    }
  }

  // ------------------------------ Lịch sử ------------------------------

  function historyItemHtml(h) {
    // Thống nhất đọc winners từ summary (Node & serverless đều trả shape này), fallback bản ghi cũ
    const winners = (h.summary && h.summary.winners) || h.winners || [];
    const winnerText = winners.length
      ? `Thắng: ${winners
          .map((w) => `${esc(w.displayName || w.username || 'Người chơi')}${w.handName ? ` (${esc(w.handName)})` : ''} +${fmt(w.amount ?? w.amountWon ?? 0)}`)
          .join(', ')}`
      : 'Không có người thắng';
    const net = h.me ? Number(h.me.net) : 0;
    const netClass = net > 0 ? 'num-green' : net < 0 ? 'num-red' : 'num-muted';
    const netText = h.me ? `${net > 0 ? '+' : ''}${fmt(net)}` : '—';
    const board = (h.board || []).length
      ? `<div class="history-cards">${h.board.map((c) => Cards.cardHtml(c, { size: 'mini' })).join('')}</div>`
      : '';
    const myHand = h.me && h.me.handName ? ` · Tay bài của bạn: ${esc(h.me.handName)}` : '';
    const folded = h.me && h.me.folded ? ' · Bạn đã úp bài' : '';
    return `<div class="history-item">
      <div class="history-main">
        <div class="history-title">Ván #${h.handNumber} <span>· ${esc(h.roomName || 'Bàn chơi')} · ${esc(UI.timeAgo(h.endedAt))}</span></div>
        <div class="history-sub">Pot ${fmt(h.pot)} · ${winnerText}${myHand}${folded}</div>
      </div>
      ${board}
      <div class="history-net ${netClass}">${netText}</div>
    </div>`;
  }

  function historyPanelHtml() {
    let body;
    if (state.historyLoading && !state.historyLoaded) {
      body = `<div class="empty-state"><span class="spinner"></span><p>Đang tải lịch sử ván...</p></div>`;
    } else if (!state.history.length) {
      body = `<div class="empty-state">
        <span class="empty-icon">${icon('history', 28)}</span>
        <strong>Chưa có lịch sử ván</strong>
        <p>Các ván bạn đã tham gia sẽ được lưu lại tại đây, kèm kết quả, bài chung và số chip thắng/thua.</p>
      </div>`;
    } else {
      body = `<div class="history-list">${state.history.map(historyItemHtml).join('')}</div>
        <div class="section-note">Bài tẩy của đối thủ chỉ hiển thị khi họ lật bài ở Showdown.</div>`;
    }
    return `<div class="panel">
      <div class="lobby-toolbar">
        <div class="toolbar-title">${icon('history', 18)} Lịch sử ván của bạn <span class="count">${state.history.length}</span></div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-history">${icon('refresh', 14)} Làm mới</button>
      </div>
      ${body}
    </div>`;
  }

  async function loadHistory() {
    state.historyLoading = true;
    if (state.view === 'lobby' && state.lobbyTab === 'history') renderLobbyContent();
    try {
      const data = await API.get('/api/history?limit=40');
      state.history = Array.isArray(data.hands) ? data.hands : [];
      state.historyLoaded = true;
    } catch (err) {
      UI.toast(err.message || 'Không thể tải lịch sử ván.', 'error');
    } finally {
      state.historyLoading = false;
      if (state.view === 'lobby' && state.lobbyTab === 'history') renderLobbyContent();
    }
  }

  // ------------------------------ Bảng xếp hạng ------------------------------

  function leaderboardPanelHtml() {
    let body;
    if (state.leaderboardLoading && !state.leaderboardLoaded) {
      body = `<div class="empty-state"><span class="spinner"></span><p>Đang tải bảng xếp hạng...</p></div>`;
    } else if (!state.leaderboard.length) {
      body = `<div class="empty-state">
        <span class="empty-icon">${icon('trophy', 28)}</span>
        <strong>Bảng xếp hạng đang trống</strong>
        <p>Chưa có người chơi nào trong bảng xếp hạng.</p>
      </div>`;
    } else {
      body = `<div class="table-scroll"><table class="data-table">
        <thead><tr><th>Hạng</th><th>Người chơi</th><th>Số dư chip</th><th>Tổng ván</th><th>Ván thắng</th><th>Tỷ lệ thắng</th></tr></thead>
        <tbody>
          ${state.leaderboard
            .map(
              (p) => `<tr class="${p.isMe ? 'is-me' : ''}">
                <td><span class="rank-badge ${p.rank <= 3 ? 'rank-' + p.rank : ''}">${p.rank}</span></td>
                <td>
                  <div class="player-cell">
                    <span class="avatar avatar-sm">${UI.avatarHtml(p.avatar || '♠')}</span>
                    <div class="player-cell-info">
                      <strong>${esc(p.displayName)}${p.isMe ? ' <span class="tag gold">Bạn</span>' : ''}</strong>
                      <span>@${esc(p.username)}${p.isLocked ? ' · Đã khóa' : ''}</span>
                    </div>
                  </div>
                </td>
                <td class="num num-gold">${fmt(p.balance)}</td>
                <td class="num">${fmt(p.totalHands ?? p.gamesPlayed ?? 0)}</td>
                <td class="num">${fmt(p.handsWon ?? p.gamesWon ?? 0)}</td>
                <td class="num num-green">${Number(p.winRate ?? 0)}%</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table></div>
      <div class="section-note">Xếp hạng theo số dư chip khả dụng, sau đó theo số ván thắng.</div>`;
    }
    return `<div class="panel">
      <div class="lobby-toolbar">
        <div class="toolbar-title">${icon('trophy', 18)} Bảng xếp hạng người chơi <span class="count">${state.leaderboard.length}</span></div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-leaderboard">${icon('refresh', 14)} Làm mới</button>
      </div>
      ${body}
    </div>`;
  }

  async function loadLeaderboard() {
    state.leaderboardLoading = true;
    if (state.view === 'lobby' && state.lobbyTab === 'leaderboard') renderLobbyContent();
    try {
      const data = await API.get('/api/leaderboard?limit=50');
      state.leaderboard = Array.isArray(data.players) ? data.players : [];
      state.leaderboardLoaded = true;
    } catch (err) {
      UI.toast(err.message || 'Không thể tải bảng xếp hạng.', 'error');
    } finally {
      state.leaderboardLoading = false;
      if (state.view === 'lobby' && state.lobbyTab === 'leaderboard') renderLobbyContent();
    }
  }

  // ===========================================================================
  // Vào bàn / rời bàn / mua chip
  // ===========================================================================

  async function enterRoom(room, password) {
    if (!state.socket || !state.socket.connected) {
      UI.toast('Chưa kết nối được máy chủ. Vui lòng thử lại sau vài giây.', 'error');
      return { ok: false, error: 'Mất kết nối máy chủ.' };
    }
    const res = await emitAck('room:subscribe', { roomId: room.id, password: password || undefined });
    if (!res || !res.ok) {
      return { ok: false, code: res && res.code, error: (res && res.error) || 'Không thể vào bàn.' };
    }
    state.currentRoom = res.state;
    state.currentRoomPassword = password || null;
    // Vào bàn mới: xóa cache lịch sử để lần sau mở tab "Lịch sử ván" ở sảnh sẽ tải lại dữ liệu mới
    state.history = [];
    state.historyLoaded = false;
    $('table-view').classList.remove('side-open');
    setView('table');
    PokerTable.open(res.state, res.chat);
    unsubscribeLobbyRealtime();
    subscribeRoomRealtime(res.state.id);
    loadHandHistory();
    track('join_room', {
      room_id: room.id,
      is_private: Boolean(room.isPrivate),
      max_seats: room.maxSeats,
      big_blind: room.bigBlind,
    });
    return { ok: true };
  }

  function joinRoom(roomId) {
    const room = state.rooms.find((r) => Number(r.id) === Number(roomId));
    if (!room) {
      UI.toast('Bàn chơi không còn tồn tại. Danh sách vừa được làm mới.', 'warning');
      refreshRooms(true);
      return;
    }
    if (room.isPrivate) {
      showJoinPassword(room);
    } else {
      enterRoom(room, null).then((res) => {
        if (!res.ok) UI.toast(res.error, 'error');
      });
    }
  }

  function showJoinPassword(room) {
    const overlay = UI.openModal(`
      <div class="modal-head">
        <div class="modal-icon">${icon('lock', 22)}</div>
        <h3>Bàn có mật khẩu</h3>
        <p>Nhập mật khẩu để vào bàn “${esc(room.name)}”.</p>
      </div>
      <form class="modal-form" id="join-pass-form" novalidate>
        <label class="field">
          <span>Mật khẩu phòng</span>
          <div class="input-wrap">
            <span class="input-icon">${icon('lock', 16)}</span>
            <input id="join-pass-input" type="password" maxlength="32" autocomplete="off" placeholder="Mật khẩu do chủ bàn đặt" data-autofocus>
          </div>
        </label>
        <div class="form-error hidden" id="join-pass-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="join-pass-submit">Vào bàn</button>
        </div>
      </form>
    `);

    const form = overlay.querySelector('#join-pass-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('join-pass-error');
      const input = overlay.querySelector('#join-pass-input');
      const password = input.value;
      if (!password) {
        showFormError('join-pass-error', 'Vui lòng nhập mật khẩu phòng.');
        return;
      }
      const btn = overlay.querySelector('#join-pass-submit');
      UI.setButtonLoading(btn, true, 'Đang vào bàn...');
      const res = await enterRoom(room, password);
      if (res.ok) {
        UI.closeModal();
      } else {
        UI.setButtonLoading(btn, false);
        showFormError('join-pass-error', res.error || 'Mật khẩu phòng không đúng.');
      }
    });
  }

  async function leaveTable() {
    const s = state.currentRoom;
    if (!s) {
      unsubscribeRoomRealtime();
      setView('lobby');
      renderHeader();
      renderLobby();
      subscribeLobbyRealtime();
      return;
    }
    const seat = PokerTable.mySeat();
    if (seat) {
      const inActiveHand = Boolean(s.hand && seat.inHand && !seat.folded && !seat.leaveAfterHand);
      const ok = await UI.confirm({
        title: 'Rời bàn chơi?',
        message: inActiveHand
          ? 'Bạn đang trong một ván bài. Hệ thống sẽ tự động úp bài NGAY và rời bàn khi ván kết thúc; chip còn lại sẽ được hoàn về số dư.'
          : 'Bạn sẽ đứng dậy khỏi ghế. Toàn bộ chip còn lại trên bàn sẽ được hoàn về số dư tài khoản.',
        confirmText: 'Rời bàn',
        cancelText: 'Ở lại',
        danger: true,
      });
      if (!ok) return;
    }

    const res = await emitAck('room:leave', {});
    PokerTable.close();
    unsubscribeRoomRealtime();
    state.currentRoom = null;
    state.currentRoomPassword = null;
    // Rời bàn: buộc tab "Lịch sử ván" ở sảnh tải lại (tránh hiển thị rỗng do cache cũ)
    state.history = [];
    state.historyLoaded = false;
    $('table-view').classList.remove('side-open');
    setView('lobby');
    renderHeader();
    renderLobby();
    subscribeLobbyRealtime();
    refreshRooms(true);
    refreshMe();
    if (res && res.ok && res.pending) {
      UI.toast('Bạn sẽ rời bàn sau khi ván hiện tại kết thúc. Chip sẽ được hoàn về số dư.', 'info');
      setTimeout(refreshMe, 4000);
    } else if (res && res.ok) {
      UI.toast('Đã rời bàn.', 'success');
    } else if (res && !res.ok) {
      UI.toast(res.error || 'Không thể rời bàn.', 'error');
    }
  }

  async function standUp() {
    const s = state.currentRoom;
    if (!s) return;
    const seat = PokerTable.mySeat();
    if (seat && s.hand && seat.inHand && !seat.folded && !seat.leaveAfterHand) {
      const ok = await UI.confirm({
        title: 'Đứng dậy giữa ván?',
        message: 'Bạn sẽ tự động úp bài ngay và rời bàn sau khi ván hiện tại kết thúc. Chip còn lại được hoàn về số dư.',
        confirmText: 'Đứng dậy',
        cancelText: 'Ở lại',
        danger: true,
      });
      if (!ok) return;
    }
    const res = await emitAck('room:stand', { roomId: s.id });
    if (res && res.ok) {
      UI.toast(res.pending ? 'Bạn sẽ rời bàn sau khi ván hiện tại kết thúc.' : 'Đã đứng dậy và hoàn chip về số dư.', 'success');
    } else {
      UI.toast((res && res.error) || 'Không thể đứng dậy.', 'error');
    }
  }

  function showBuyIn(seatIndex) {
    const s = state.currentRoom;
    if (!s || !state.user) return;
    const balance = Number(state.user.balance);
    const freeSeats = s.seats.map((p, i) => (p ? -1 : i)).filter((i) => i >= 0);
    if (!freeSeats.length) {
      UI.toast('Bàn đã đầy ghế. Hãy chờ hoặc chọn bàn khác.', 'warning');
      return;
    }
    if (seatIndex !== null && (seatIndex < 0 || seatIndex >= s.maxSeats || s.seats[seatIndex])) {
      UI.toast('Ghế này không còn trống.', 'warning');
      return;
    }
    // Bỏ giới hạn buy-in tối thiểu/tối đa: chỉ cần số nguyên dương và ≤ số dư hiện có
    if (!Number.isFinite(balance) || balance <= 0) {
      UI.toast('Bạn không còn chip khả dụng để buy-in. Hãy đứng dậy ở bàn khác hoặc liên hệ quản trị viên để thêm chip.', 'error');
      return;
    }
    const bbPreset = Math.min(balance, Math.max(1, Number(s.bigBlind || 20) * 100));
    const half = Math.max(1, Math.floor(balance / 2));
    const initial = bbPreset;

    const overlay = UI.openModal(`
      <div class="modal-head">
        <div class="modal-icon">${icon('chip', 22)}</div>
        <h3>Ngồi vào bàn</h3>
        <p>${seatIndex !== null ? `Ghế #${seatIndex + 1} · ` : ''}Tự chọn mức buy-in từ 1 đến toàn bộ số dư hiện có. Chip buy-in được chuyển từ số dư lên bàn.</p>
      </div>
      <form class="modal-form" id="buyin-form" novalidate>
        <div class="buyin-preview"><span>Số dư khả dụng</span><strong>${fmt(balance)} chip</strong></div>
        <label class="field">
          <span>Mức buy-in (chip)</span>
          <input id="buyin-input" type="number" inputmode="numeric" min="1" max="${balance}" step="1" value="${initial}" data-autofocus>
        </label>
        <div class="preset-row" id="buyin-presets">
          <button type="button" class="preset-chip" data-buyin="half">½ số dư · ${fmt(half)}</button>
          <button type="button" class="preset-chip" data-buyin="bb">100 BB · ${fmt(bbPreset)}</button>
          <button type="button" class="preset-chip" data-buyin="all">Toàn bộ số dư · ${fmt(balance)}</button>
        </div>
        <div class="buyin-preview"><span>Còn lại sau buy-in</span><strong id="buyin-remain">${fmt(balance - initial)} chip</strong></div>
        <div class="form-error hidden" id="buyin-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="buyin-submit">${icon('play', 15)} Ngồi chơi</button>
        </div>
      </form>
    `);

    const input = overlay.querySelector('#buyin-input');
    const remain = overlay.querySelector('#buyin-remain');
    const submit = overlay.querySelector('#buyin-submit');

    const readValue = () => {
      const raw = input.value.trim();
      if (!/^\d+$/.test(raw)) return null;
      const v = Number(raw);
      return Number.isSafeInteger(v) ? v : null;
    };
    const update = () => {
      const v = readValue();
      // Chỉ yêu cầu > 0 và không vượt quá số dư hiện có
      const valid = v !== null && v >= 1 && v <= balance;
      remain.textContent = valid ? `${fmt(balance - v)} chip` : '—';
      submit.disabled = !valid;
      if (!valid) hideFormError('buyin-error');
    };
    input.addEventListener('input', update);
    overlay.querySelector('#buyin-presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-buyin]');
      if (!btn) return;
      const kind = btn.dataset.buyin;
      input.value = String(kind === 'all' ? balance : kind === 'bb' ? bbPreset : half);
      update();
    });
    update();

    overlay.querySelector('#buyin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('buyin-error');
      const buyIn = readValue();
      if (buyIn === null || buyIn < 1 || buyIn > balance) {
        showFormError('buyin-error', `Mức buy-in phải là số nguyên từ 1 đến ${fmt(balance)} chip (số dư hiện có).`);
        return;
      }
      UI.setButtonLoading(submit, true, 'Đang ngồi vào bàn...');
      const res = await emitAck('room:sit', { roomId: s.id, buyIn, seatIndex });
      if (res && res.ok) {
        UI.closeModal();
        track('sit_down', { room_id: s.id, buy_in: buyIn, seat_index: res.seatIndex });
        UI.toast(`Đã ngồi vào ghế #${res.seatIndex + 1} với ${fmt(buyIn)} chip. Ván chơi sẽ bắt đầu khi đủ người.`, 'success');
      } else {
        UI.setButtonLoading(submit, false);
        showFormError('buyin-error', (res && res.error) || 'Không thể ngồi vào bàn.');
      }
    });
  }

  async function loadHandHistory() {
    const s = state.currentRoom;
    if (!s) return;
    const roomId = s.id;
    if (!state.historyReqId) state.historyReqId = 0;
    const reqId = ++state.historyReqId;
    PokerTable.setHistory(undefined, true);
    try {
      const data = await API.get(`/api/history?roomId=${roomId}&limit=30`);
      if (reqId !== state.historyReqId) return;
      if (!state.currentRoom || state.currentRoom.id !== roomId) return;
      PokerTable.setHistory(Array.isArray(data.hands) ? data.hands : [], false);
    } catch (_) {
      if (reqId !== state.historyReqId) return;
      PokerTable.setHistory([], false);
    }
  }

  async function copyRoomId() {
    const s = state.currentRoom;
    if (!s) return;
    const ok = await UI.copyText(`Poker Arena — ${s.name} (mã phòng #${s.id}). Vào web, chọn "Vào bàn" theo mã #${s.id}.`);
    UI.toast(ok ? `Đã sao chép thông tin phòng #${s.id}.` : `Mã phòng: #${s.id}`, ok ? 'success' : 'info');
  }

  // ===========================================================================
  // Modal tạo bàn
  // ===========================================================================

  function showCreateRoom() {
    if (!state.user) return;
    const defaultName = `Bàn của ${state.user.displayName}`.slice(0, 40);

    // Form tối giản: chỉ còn tên bàn, số ghế và mật khẩu (tùy chọn).
    // Mức cược (SB/BB) dùng mặc định cố định phía server: SB 10 / BB 20.
    // Buy-in không còn giới hạn tối thiểu/tối đa — người chơi tự chọn theo số dư khi ngồi ghế.
    const overlay = UI.openModal(`
      <div class="modal-head">
        <div class="modal-icon">${icon('plus', 22)}</div>
        <h3>Tạo bàn chơi mới</h3>
        <p>Chỉ cần đặt tên bàn và số ghế. Mật khẩu riêng là tùy chọn nếu bạn chỉ muốn mời bạn bè.</p>
      </div>
      <form class="modal-form" id="create-room-form" novalidate>
        <label class="field">
          <span>Tên bàn</span>
          <input id="cr-name" type="text" maxlength="40" value="${esc(defaultName)}" placeholder="VD: Bàn tối thứ Sáu" data-autofocus>
        </label>
        <div class="field-row">
          <label class="field">
            <span>Số ghế (2–9)</span>
            <select id="cr-seats">
              ${[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<option value="${n}" ${n === 6 ? 'selected' : ''}>${n} ghế</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span>Mật khẩu phòng (tùy chọn)</span>
            <input id="cr-password" type="text" maxlength="32" autocomplete="off" placeholder="4–32 ký tự">
          </label>
        </div>
        <div class="room-defaults-note">
          <span>${icon('chip', 14)} Mức cược mặc định: SB ${fmt(10)} / BB ${fmt(20)} · Buy-in tự chọn theo số dư khi ngồi ghế</span>
        </div>
        <div class="form-error hidden" id="cr-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="cr-submit">${icon('plus', 16)} Tạo &amp; vào bàn</button>
        </div>
      </form>
    `);

    overlay.querySelector('#create-room-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('cr-error');
      const name = overlay.querySelector('#cr-name').value.trim();
      const maxSeats = parseInt(overlay.querySelector('#cr-seats').value, 10);
      const password = overlay.querySelector('#cr-password').value.trim();

      let error = '';
      if (name.length < 2) error = 'Tên bàn phải có ít nhất 2 ký tự.';
      else if (!Number.isInteger(maxSeats) || maxSeats < 2 || maxSeats > 9) error = 'Số ghế phải từ 2 đến 9.';
      else if (password && (password.length < 4 || password.length > 32)) error = 'Mật khẩu phòng phải từ 4 đến 32 ký tự (hoặc để trống).';

      if (error) {
        showFormError('cr-error', error);
        return;
      }

      const btn = overlay.querySelector('#cr-submit');
      UI.setButtonLoading(btn, true, 'Đang tạo bàn...');
      try {
        // Không gửi smallBlind/bigBlind/minBuyIn/maxBuyIn → server dùng mặc định cố định
        const payload = {
          name,
          maxSeats,
          password: password || undefined,
        };
        const data = await API.post('/api/rooms', payload);
        track('create_room', {
          max_seats: maxSeats,
          big_blind: data.room.bigBlind,
          is_private: Boolean(password),
        });
        UI.closeModal();
        UI.toast(`Đã tạo bàn “${data.room.name}”.`, 'success');
        refreshRooms(true);
        const res = await enterRoom(data.room, password || null);
        if (!res.ok) UI.toast(res.error || 'Không thể vào bàn vừa tạo.', 'error');
      } catch (err) {
        UI.setButtonLoading(btn, false);
        showFormError('cr-error', err.message || 'Không thể tạo bàn.');
      }
    });
  }

  // ===========================================================================
  // Hồ sơ & đổi mật khẩu
  // ===========================================================================

  function showProfile() {
    const u = state.user;
    if (!u) return;
    let selectedAvatar = u.avatar || '♠';
    const initialIsEmoji = AVATARS.includes(selectedAvatar);
    const overlay = UI.openModal(`
      <div class="modal-head">
        <h3>Hồ sơ cá nhân</h3>
        <p>Tùy chỉnh tên hiển thị và avatar xuất hiện trên bàn chơi, chat, hồ sơ và bảng xếp hạng.</p>
      </div>
      <form class="modal-form" id="profile-form" novalidate>
        <div class="profile-head">
          <span class="avatar avatar-lg avatar-preview" id="profile-avatar-preview">${UI.avatarHtml(selectedAvatar)}</span>
          <div>
            <h3>${esc(u.displayName)}</h3>
            <p>@${esc(u.username)} · ${u.role === 'admin' ? 'Quản trị viên' : 'Người chơi'}</p>
          </div>
        </div>
        <div class="field">
          <span>Avatar có sẵn</span>
          <div class="avatar-picker" id="avatar-picker">
            ${AVATARS.map(
              (a) => `<button type="button" class="avatar-option ${a === selectedAvatar ? 'selected' : ''}" data-avatar="${a}" aria-label="Chọn avatar ${a}">${a}</button>`
            ).join('')}
          </div>
        </div>
        <div class="field">
          <span>Ảnh đại diện từ máy / điện thoại</span>
          <div class="avatar-upload-row">
            <label class="btn btn-ghost btn-sm avatar-upload-btn">
              ${icon('plus', 14)} Tải ảnh lên
              <input id="avatar-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>
            </label>
            <input id="avatar-url" type="url" class="avatar-url-input" maxlength="${AVATAR_URL_MAX_LENGTH}" placeholder="Hoặc dán URL ảnh https://..." aria-label="URL ảnh đại diện">
            <button type="button" class="btn btn-ghost btn-sm" id="avatar-url-apply">Dùng URL</button>
          </div>
          <div class="avatar-hint">Chỉ nhận JPG, PNG, WebP (tối đa 8MB). Ảnh được tự động cắt vuông giữa 1:1, thu nhỏ ≤ 256×256 và nén trước khi lưu.</div>
        </div>
        <label class="field">
          <span>Tên hiển thị</span>
          <input id="profile-display-name" type="text" maxlength="24" value="${esc(u.displayName)}" required>
        </label>
        <div class="form-error hidden" id="profile-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="profile-save">Lưu thay đổi</button>
        </div>
      </form>
    `);

    const previewEl = overlay.querySelector('#profile-avatar-preview');
    const urlInput = overlay.querySelector('#avatar-url');
    if (!initialIsEmoji && UI.isImageAvatar(selectedAvatar) && /^https?:/i.test(selectedAvatar)) urlInput.value = selectedAvatar;

    // Cập nhật khung xem trước 1:1 (emoji hoặc ảnh crop giữa bằng object-fit: cover)
    const renderPreview = () => {
      previewEl.innerHTML = UI.avatarHtml(selectedAvatar);
      const img = previewEl.querySelector('img');
      if (img) {
        img.addEventListener('error', () => {
          showFormError('profile-error', 'Không tải được ảnh từ URL này. Hãy kiểm tra lại liên kết ảnh.');
        }, { once: true });
      }
    };
    const clearEmojiSelection = () => {
      overlay.querySelectorAll('.avatar-option').forEach((b) => b.classList.remove('selected'));
    };

    overlay.querySelector('#avatar-picker').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-avatar]');
      if (!btn) return;
      selectedAvatar = btn.dataset.avatar;
      urlInput.value = '';
      overlay.querySelectorAll('.avatar-option').forEach((b) => b.classList.toggle('selected', b.dataset.avatar === selectedAvatar));
      renderPreview();
    });

    // Tải ảnh từ máy/điện thoại → crop giữa 1:1 + resize ≤ 256×256 + nén ≤ 150KB
    const fileInput = overlay.querySelector('#avatar-file');
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      hideFormError('profile-error');
      try {
        const dataUrl = await fileToSquareAvatar(file);
        selectedAvatar = dataUrl;
        urlInput.value = '';
        clearEmojiSelection();
        renderPreview();
      } catch (err) {
        showFormError('profile-error', err.message || 'Không thể xử lý ảnh đại diện.');
      }
    });

    // Dán URL ảnh hợp lệ (http/https, ≤ 500 ký tự)
    overlay.querySelector('#avatar-url-apply').addEventListener('click', () => {
      hideFormError('profile-error');
      const raw = urlInput.value.trim();
      if (!raw) {
        showFormError('profile-error', 'Vui lòng dán URL ảnh (bắt đầu bằng http:// hoặc https://).');
        return;
      }
      if (!isValidAvatarUrl(raw)) {
        showFormError('profile-error', 'URL ảnh không hợp lệ. Chỉ nhận liên kết http(s) tối đa 500 ký tự.');
        return;
      }
      selectedAvatar = raw;
      clearEmojiSelection();
      renderPreview();
    });
    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        overlay.querySelector('#avatar-url-apply').click();
      }
    });

    overlay.querySelector('#profile-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('profile-error');
      const displayName = overlay.querySelector('#profile-display-name').value.trim();
      if (displayName.length < 2) {
        showFormError('profile-error', 'Tên hiển thị phải có ít nhất 2 ký tự.');
        return;
      }
      const btn = overlay.querySelector('#profile-save');
      UI.setButtonLoading(btn, true, 'Đang lưu...');
      try {
        const data = await API.patch('/api/auth/me', { displayName, avatar: selectedAvatar });
        setUser(data.user);
        UI.closeModal();
        UI.toast('Đã cập nhật hồ sơ cá nhân.', 'success');
        if (state.view === 'lobby') {
          renderHeader();
          renderHero();
        }
      } catch (err) {
        UI.setButtonLoading(btn, false);
        showFormError('profile-error', err.message || 'Không thể cập nhật hồ sơ.');
      }
    });
  }

  function showChangePassword() {
    const overlay = UI.openModal(`
      <div class="modal-head">
        <div class="modal-icon">${icon('key', 22)}</div>
        <h3>Đổi mật khẩu</h3>
        <p>Sau khi đổi, các phiên đăng nhập khác sẽ bị đăng xuất. Phiên hiện tại được giữ lại.</p>
      </div>
      <form class="modal-form" id="pw-form" novalidate>
        <label class="field">
          <span>Mật khẩu hiện tại</span>
          <input id="pw-current" type="password" autocomplete="current-password" placeholder="Nhập mật khẩu hiện tại" data-autofocus>
        </label>
        <label class="field">
          <span>Mật khẩu mới</span>
          <input id="pw-new" type="password" autocomplete="new-password" placeholder="Ít nhất 6 ký tự">
        </label>
        <label class="field">
          <span>Nhập lại mật khẩu mới</span>
          <input id="pw-confirm" type="password" autocomplete="new-password" placeholder="Nhập lại mật khẩu mới">
        </label>
        <div class="form-error hidden" id="pw-error" role="alert"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-modal-close>Hủy</button>
          <button type="submit" class="btn btn-gold" id="pw-save">Đổi mật khẩu</button>
        </div>
      </form>
    `);

    overlay.querySelector('#pw-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideFormError('pw-error');
      const currentPassword = overlay.querySelector('#pw-current').value;
      const newPassword = overlay.querySelector('#pw-new').value;
      const confirm = overlay.querySelector('#pw-confirm').value;
      if (!currentPassword) {
        showFormError('pw-error', 'Vui lòng nhập mật khẩu hiện tại.');
        return;
      }
      if (newPassword.length < 6) {
        showFormError('pw-error', 'Mật khẩu mới phải có ít nhất 6 ký tự.');
        return;
      }
      if (newPassword !== confirm) {
        showFormError('pw-error', 'Mật khẩu mới nhập lại không khớp.');
        return;
      }
      const btn = overlay.querySelector('#pw-save');
      UI.setButtonLoading(btn, true, 'Đang đổi mật khẩu...');
      try {
        const data = await API.post('/api/auth/me/password', { currentPassword, newPassword });
        API.setToken(data.token);
        UI.closeModal();
        UI.toast('Đã đổi mật khẩu thành công.', 'success');
        // Kết nối lại socket với token mới
        disconnectSocket();
        if (state.view === 'table' && state.currentRoom) connectSocket();
        else connectSocket();
      } catch (err) {
        UI.setButtonLoading(btn, false);
        showFormError('pw-error', err.message || 'Không thể đổi mật khẩu.');
      }
    });
  }

  // ===========================================================================
  // Gắn sự kiện
  // ===========================================================================

  function bindEvents() {
    // Auth: tab & hiện/ẩn mật khẩu
    $('auth-view').addEventListener('click', (e) => {
      const tab = e.target.closest('[data-auth-tab]');
      if (tab) {
        switchAuthTab(tab.dataset.authTab);
        return;
      }
      const toggle = e.target.closest('[data-toggle-password]');
      if (toggle) {
        const input = document.querySelector(toggle.dataset.togglePassword);
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        toggle.textContent = show ? 'Ẩn' : 'Hiện';
        toggle.setAttribute('aria-label', show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
      }
    });

    $('login-form').addEventListener('submit', handleLogin);
    $('register-form').addEventListener('submit', handleRegister);

    // Sảnh chờ: click / input / change (uỷ quyền sự kiện)
    const lobbyView = $('lobby-view');
    lobbyView.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;
      switch (action) {
        case 'lobby-tab':
          setLobbyTab(target.dataset.tab);
          break;
        case 'create-room':
          showCreateRoom();
          break;
        case 'refresh-lobby':
          refreshRooms();
          refreshMe();
          if (state.lobbyTab === 'history') loadHistory();
          if (state.lobbyTab === 'leaderboard') loadLeaderboard();
          UI.toast('Đã làm mới sảnh chờ.', 'success');
          break;
        case 'join-room':
          joinRoom(Number(target.dataset.roomId));
          break;
        case 'refresh-history':
          loadHistory();
          break;
        case 'refresh-leaderboard':
          loadLeaderboard();
          break;
        case 'toggle-user-menu':
          toggleUserMenu();
          break;
        case 'menu-profile':
          toggleUserMenu(false);
          showProfile();
          break;
        case 'menu-password':
          toggleUserMenu(false);
          showChangePassword();
          break;
        case 'menu-logout':
          toggleUserMenu(false);
          logout();
          break;
        default:
          break;
      }
    });

    lobbyView.addEventListener('input', (e) => {
      const el = e.target;
      if (el.id === 'room-search') {
        state.filters.search = el.value;
        renderRoomGrid();
      }
    });

    lobbyView.addEventListener('change', (e) => {
      const el = e.target;
      if (el.id === 'filter-blinds') {
        state.filters.blinds = el.value;
        renderRoomGrid();
      } else if (el.id === 'filter-open') {
        state.filters.onlyOpen = el.checked;
        renderRoomGrid();
      } else if (el.id === 'filter-public') {
        state.filters.onlyPublic = el.checked;
        renderRoomGrid();
      }
    });

    // Đóng menu người dùng khi click ra ngoài
    document.addEventListener('click', (e) => {
      const menu = $('user-menu');
      if (!menu || menu.classList.contains('hidden')) return;
      if (e.target.closest('#user-menu') || e.target.closest('[data-action="toggle-user-menu"]')) return;
      toggleUserMenu(false);
    });

    // Phiên hết hạn / token bị vô hiệu hóa
    window.addEventListener('api:unauthorized', () => {
      forceLogout('Phiên đăng nhập đã hết hạn hoặc không còn hiệu lực. Vui lòng đăng nhập lại.');
    });

    // Đóng tab / rời trang: cố gắng rời phòng ngay để không để lại ghost player.
    // (Nếu sự kiện không kịp gửi, máy chủ vẫn tự ép úp + thu hồi ghế sau ~12 giây mất kết nối.)
    const leaveOnUnload = () => {
      if (state.view !== 'table' || !state.currentRoom || !state.socket || !state.socket.connected) return;
      try {
        state.socket.emit('room:leave', { roomId: state.currentRoom.id });
      } catch (_) {
        // bỏ qua
      }
    };
    window.addEventListener('pagehide', leaveOnUnload);
    window.addEventListener('beforeunload', leaveOnUnload);

    // Khi tab quay lại foreground: đồng bộ lại trạng thái phòng
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (state.view === 'table' && state.currentRoom && state.socket && state.socket.connected) {
        state.socket.emit('room:sync', { roomId: state.currentRoom.id });
      } else if (state.view === 'lobby' && state.socket && state.socket.connected) {
        refreshRooms(true);
      }
    });

    // Phím tắt bàn chơi: F = úp, C = xem/theo (bỏ qua khi đang gõ trong ô nhập)
    document.addEventListener('keydown', (e) => {
      if (state.view !== 'table' || !state.currentRoom) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const legal = state.currentRoom.me && state.currentRoom.me.legalActions;
      if (!legal || !state.currentRoom.me.isTurn) return;
      const key = e.key.toLowerCase();
      if (key === 'f') {
        e.preventDefault();
        const btn = document.querySelector('#action-bar [data-action="fold"]');
        if (btn) btn.click();
      } else if (key === 'c') {
        e.preventDefault();
        const btn = document.querySelector('#action-bar [data-action="checkcall"]');
        if (btn) btn.click();
      }
    });
  }

  function init() {
    applyFourColor();
    // Gắn icon SVG cho các ô nhập trong form đăng nhập / đăng ký (CSP không cho inline script)
    document.querySelectorAll('[data-icon]').forEach((el) => {
      el.innerHTML = UI.icon(el.dataset.icon, 16);
    });
    PokerTable.init();
    bindEvents();
    showDeployNotice();
    initRealtime();
    restoreSession();
  }

  // API nội bộ dùng chung với PokerTable
  window.App = {
    emitAck,
    loadHandHistory,
    leaveTable,
    standUp,
    showBuyIn,
    copyRoomId,
    toggleFourColor,
    refreshRtdbPill: updateRtdbPills,
    getState: () => state,
    toast: UI.toast,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
