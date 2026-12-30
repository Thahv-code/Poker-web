/**
 * Cầu nối Firebase phía trình duyệt (Firebase JS SDK v13, cài bằng npm).
 *
 * File này được đóng gói bằng esbuild thành `public/vendor/firebase.bundle.js`
 * (IIFE, không cần module bundler lúc chạy) để phù hợp với CSP `script-src 'self'`.
 * Sau khi build, toàn bộ API được gắn vào `window.FirebaseClient`:
 *
 *   FirebaseClient.isReady()          → Firebase app đã khởi tạo chưa
 *   FirebaseClient.isAnalyticsReady() → Analytics đã sẵn sàng chưa
 *   FirebaseClient.track(event, params) → gửi sự kiện Analytics (an toàn, không ném lỗi)
 *   FirebaseClient.identify(userId)   → đặt user_id cho Analytics (null để xoá)
 *   FirebaseClient.app / .analytics   → instance gốc của Firebase (nếu cần dùng thêm)
 *
 * Cách tắt thu thập Analytics (không cần build lại):
 *   - Thêm query `?noanalytics` vào URL, hoặc
 *   - Chạy `localStorage.setItem('poker_analytics', 'off')` trong Console trình duyệt.
 */
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAnalytics, isSupported, logEvent, setUserId as setAnalyticsUserId } from 'firebase/analytics';
import { firebaseConfig } from './firebase-config.js';

const state = {
  app: null,
  analytics: null,
  initialized: false,
};

/** Người dùng có cho phép thu thập Analytics không (mặc định: có). */
function analyticsAllowed() {
  try {
    if (new URLSearchParams(window.location.search).has('noanalytics')) return false;
    if (window.localStorage && window.localStorage.getItem('poker_analytics') === 'off') return false;
  } catch (_) {
    // Trình duyệt chặn localStorage / URL → cứ thử bật Analytics, lỗi sẽ được bắt ở init()
  }
  return true;
}

/**
 * Khởi tạo Firebase app + Analytics.
 * Analytics chỉ được bật khi trình duyệt thực sự hỗ trợ (isSupported: có IndexedDB, cookie…).
 */
async function init() {
  if (state.initialized) return api;
  state.initialized = true;

  try {
    state.app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  } catch (err) {
    console.warn('[Firebase] Không khởi tạo được Firebase app:', (err && err.message) || err);
    return api;
  }

  if (!analyticsAllowed()) return api;

  try {
    if (await isSupported()) {
      state.analytics = getAnalytics(state.app);
    }
  } catch (err) {
    console.warn('[Firebase] Analytics không khả dụng trong môi trường này:', (err && err.message) || err);
  }
  return api;
}

/** Gửi một sự kiện Analytics. Không bao giờ ném lỗi để không ảnh hưởng game. */
function track(eventName, params) {
  if (!state.analytics || !eventName) return false;
  try {
    logEvent(state.analytics, String(eventName), params && typeof params === 'object' ? params : {});
    return true;
  } catch (_) {
    return false;
  }
}

/** Gắn ID người chơi (số nguyên, không phải PII) vào Analytics; truyền null để xoá. */
function identify(userId) {
  if (!state.analytics) return;
  try {
    setAnalyticsUserId(state.analytics, userId === null || userId === undefined ? null : String(userId));
  } catch (_) {
    // bỏ qua — Analytics chỉ là thống kê, không ảnh hưởng chức năng game
  }
}

const api = {
  init,
  track,
  identify,
  get app() {
    return state.app;
  },
  get analytics() {
    return state.analytics;
  },
  isReady() {
    return Boolean(state.app);
  },
  isAnalyticsReady() {
    return Boolean(state.analytics);
  },
  config: firebaseConfig,
};

window.FirebaseClient = api;

// Bundle được nạp bằng <script defer> nên DOM đã sẵn sàng; khởi tạo ngay lập tức.
init();
