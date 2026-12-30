/**
 * Wrapper gọi REST API: tự gắn Bearer token, xử lý lỗi thống nhất.
 */
(function () {
  'use strict';

  const TOKEN_KEY = 'poker_token';
  const USER_KEY = 'poker_user';

  // ---------------------------------------------------------------------------
  // Cấu hình backend (hỗ trợ cả same-origin lẫn GitHub Pages trỏ tới backend riêng)
  // ---------------------------------------------------------------------------
  const runtimeConfig = window.POKER_CONFIG || {};
  /** URL backend, ví dụ https://poker-api.onrender.com (rỗng = cùng origin). */
  const API_BASE = String(runtimeConfig.apiBase || '').trim().replace(/\/+$/, '');
  /** Trang đang chạy trên static host (GitHub Pages / Vercel — chỉ phục vụ file tĩnh, không có /api). */
  const IS_STATIC_HOST = /\.(github\.io|vercel\.app)$/i.test(window.location.hostname);

  /** True nếu đang dùng chế độ serverless Firebase RTDB. */
  function isFirebaseMode() {
    return Boolean(window.FirebaseBackend && window.FirebaseBackend.enabled);
  }

  /** false khi đang ở static host mà chưa cấu hình apiBase lẫn Firebase serverless. */
  function isBackendConfigured() {
    return Boolean(API_BASE) || isFirebaseMode() || !IS_STATIC_HOST;
  }

  function resolveUrl(path) {
    if (/^https?:\/\//i.test(path)) return path;
    return API_BASE ? `${API_BASE}${path}` : path;
  }

  function readToken() {
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  let token = readToken();

  function setToken(value) {
    token = value || '';
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (_) {
      // bỏ qua
    }
  }

  function saveUser(user) {
    try {
      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
      else localStorage.removeItem(USER_KEY);
    } catch (_) {
      // bỏ qua
    }
  }

  function readCachedUser() {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  async function request(path, options = {}) {
    const { method = 'GET', body, auth = true, signal } = options;
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && token) headers.Authorization = `Bearer ${token}`;

    if (isFirebaseMode()) {
      try {
        return await window.FirebaseBackend.request(path, options, token);
      } catch (err) {
        if (err && err.status === 401 && auth && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/register')) {
          window.dispatchEvent(new CustomEvent('api:unauthorized', { detail: err }));
        }
        throw err;
      }
    }

    if (!isBackendConfigured()) {
      const cfgErr = new Error(
        'Bản GitHub Pages chưa được cấu hình máy chủ game (BACKEND_URL). Vui lòng làm theo hướng dẫn triển khai trong README.'
      );
      cfgErr.code = 'BACKEND_NOT_CONFIGURED';
      throw cfgErr;
    }

    let res;
    try {
      res = await fetch(resolveUrl(path), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      const netErr = new Error('Không thể kết nối máy chủ. Vui lòng kiểm tra mạng và thử lại.');
      netErr.code = 'NETWORK_ERROR';
      throw netErr;
    }

    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = null;
      }
    }

    if (!res.ok) {
      const error = new Error((data && data.error) || `Yêu cầu thất bại (HTTP ${res.status}).`);
      error.status = res.status;
      error.code = data && data.code;
      error.data = data;
      if (res.status === 401 && auth && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/register')) {
        window.dispatchEvent(new CustomEvent('api:unauthorized', { detail: error }));
      }
      throw error;
    }
    return data;
  }

  window.API = {
    get: (path, options) => request(path, { ...options, method: 'GET' }),
    post: (path, body, options) => request(path, { ...options, method: 'POST', body }),
    patch: (path, body, options) => request(path, { ...options, method: 'PATCH', body }),
    delete: (path, options) => request(path, { ...options, method: 'DELETE' }),
    baseUrl: API_BASE,
    isBackendConfigured,
    resolveUrl,
    setToken,
    getToken: () => token,
    saveUser,
    readCachedUser,
    clearSession() {
      setToken('');
      saveUser(null);
    },
  };
})();
