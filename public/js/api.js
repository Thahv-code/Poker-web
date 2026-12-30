/**
 * Wrapper gọi REST API: tự gắn Bearer token, xử lý lỗi thống nhất.
 */
(function () {
  'use strict';

  const TOKEN_KEY = 'poker_token';
  const USER_KEY = 'poker_user';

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

    let res;
    try {
      res = await fetch(path, {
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
