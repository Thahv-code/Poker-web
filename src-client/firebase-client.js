/**
 * Cầu nối Firebase phía trình duyệt (Firebase JS SDK v13, cài bằng npm).
 *
 * File này được đóng gói bằng esbuild thành `public/vendor/firebase.bundle.js`
 * (IIFE, không cần module bundler lúc chạy) để phù hợp với CSP `script-src 'self'`.
 * Sau khi build, toàn bộ API được gắn vào `window.FirebaseClient`:
 *
 *   FirebaseClient.isReady()            → Firebase app đã khởi tạo chưa
 *   FirebaseClient.isAnalyticsReady()   → Analytics đã sẵn sàng chưa
 *   FirebaseClient.track(event, params) → gửi sự kiện Analytics (an toàn, không ném lỗi)
 *   FirebaseClient.identify(userId)     → đặt user_id cho Analytics (null để xoá)
 *   FirebaseClient.initRealtime(url)    → mở kết nối ĐỌC Realtime Database (client chỉ đọc)
 *   FirebaseClient.subscribeRoom(id, cb, onError) → theo dõi `poker_rooms/{id}` (read-only)
 *   FirebaseClient.subscribeLobby(cb, onError)    → theo dõi `lobby` (read-only)
 *   FirebaseClient.isRealtimeReady() / .rtdbUrl   → trạng thái RTDB
 *   FirebaseClient.app / .analytics               → instance gốc của Firebase (nếu cần dùng thêm)
 *
 * Realtime Database: server ghi bằng Firebase Admin SDK (Service Account), trình duyệt
 * chỉ ĐỌC dữ liệu công khai theo Security Rules — không cần Firebase Auth.
 *
 * Cách tắt thu thập Analytics (không cần build lại):
 *   - Thêm query `?noanalytics` vào URL, hoặc
 *   - Chạy `localStorage.setItem('poker_analytics', 'off')` trong Console trình duyệt.
 */
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAnalytics, isSupported, logEvent, setUserId as setAnalyticsUserId } from 'firebase/analytics';
import { getDatabase, ref, onValue, get, set, update, push, remove, runTransaction } from 'firebase/database';
import { firebaseConfig } from './firebase-config.js';

const state = {
  app: null,
  analytics: null,
  db: null,
  rtdbUrl: null,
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

// ---------------------------------------------------------------------------
// Realtime Database (chỉ ĐỌC — dữ liệu do server ghi bằng Admin SDK)
// ---------------------------------------------------------------------------

/**
 * Mở kết nối đọc RTDB tới `databaseUrl` (do backend trả về qua /api/config).
 * Trả về true nếu sẵn sàng; an toàn khi gọi nhiều lần.
 */
function initRealtime(databaseUrl) {
  const url = databaseUrl ? String(databaseUrl).trim() : '';
  if (!url) return false;
  if (state.db) return true;
  if (!state.app) return false;
  try {
    state.db = getDatabase(state.app, url);
    state.rtdbUrl = url;
    return true;
  } catch (err) {
    console.warn('[Firebase] Không khởi tạo được Realtime Database:', (err && err.message) || err);
    return false;
  }
}

/**
 * Lắng nghe một đường dẫn RTDB. Trả về hàm huỷ đăng ký (unsubscribe).
 * Mọi lỗi (permission_denied, mất mạng…) được chuyển cho onError, không ném ra ngoài.
 */
function watch(path, onData, onError) {
  const noop = function () {};
  if (!state.db || typeof onData !== 'function') return noop;
  try {
    const target = ref(state.db, path);
    const unsubscribe = onValue(
      target,
      (snapshot) => {
        try {
          onData(snapshot.val());
        } catch (err) {
          console.warn('[Firebase] Lỗi xử lý dữ liệu RTDB:', (err && err.message) || err);
        }
      },
      (err) => {
        if (typeof onError === 'function') {
          try {
            onError(err);
          } catch (_) {
            // bỏ qua
          }
        }
      }
    );
    return typeof unsubscribe === 'function' ? unsubscribe : noop;
  } catch (err) {
    console.warn('[Firebase] Không theo dõi được RTDB:', (err && err.message) || err);
    if (typeof onError === 'function') {
      try {
        onError(err);
      } catch (_) {
        // bỏ qua
      }
    }
    return noop;
  }
}

/** Theo dõi bản sao công khai của một phòng: `poker_rooms/{roomId}`. */
function subscribeRoom(roomId, onData, onError) {
  if (roomId === null || roomId === undefined) return function () {};
  return watch('poker_rooms/' + String(roomId), onData, onError);
}

/** Theo dõi danh sách phòng ở sảnh chờ: `lobby`. */
function subscribeLobby(onData, onError) {
  return watch('lobby', onData, onError);
}

/** Đảm bảo RTDB đã được khởi tạo (ưu tiên URL truyền vào, mặc định lấy từ firebaseConfig.databaseURL). */
function ensureDb(databaseUrl) {
  if (state.db) return state.db;
  const url = databaseUrl || firebaseConfig.databaseURL || '';
  if (!url) return null;
  initRealtime(url);
  return state.db;
}

async function dbGet(path) {
  const db = ensureDb();
  if (!db) throw new Error('Chưa kết nối Firebase Realtime Database.');
  const snap = await get(ref(db, path));
  return snap.exists() ? snap.val() : null;
}

async function dbSet(path, value) {
  const db = ensureDb();
  if (!db) throw new Error('Chưa kết nối Firebase Realtime Database.');
  await set(ref(db, path), value);
}

async function dbUpdate(path, patch) {
  const db = ensureDb();
  if (!db) throw new Error('Chưa kết nối Firebase Realtime Database.');
  await update(ref(db, path), patch);
}

async function dbPush(path, value) {
  const db = ensureDb();
  if (!db) throw new Error('Chưa kết nối Firebase Realtime Database.');
  const child = push(ref(db, path));
  await set(child, value);
  return child.key;
}

async function dbRemove(path) {
  const db = ensureDb();
  if (!db) throw new Error('Chưa kết nối Firebase Realtime Database.');
  await remove(ref(db, path));
}

async function dbTransaction(path, updater) {
  const db = ensureDb();
  if (!db) throw new Error('Chưa kết nối Firebase Realtime Database.');
  const res = await runTransaction(ref(db, path), updater);
  return res;
}

const api = {
  init,
  track,
  identify,
  initRealtime,
  subscribeRoom,
  subscribeLobby,
  watch,
  dbGet,
  dbSet,
  dbUpdate,
  dbPush,
  dbRemove,
  dbTransaction,
  get app() {
    return state.app;
  },
  get analytics() {
    return state.analytics;
  },
  get rtdbUrl() {
    return state.rtdbUrl;
  },
  isReady() {
    return Boolean(state.app);
  },
  isAnalyticsReady() {
    return Boolean(state.analytics);
  },
  isRealtimeReady() {
    return Boolean(state.db);
  },
  config: firebaseConfig,
};

window.FirebaseClient = api;

// Bundle được nạp bằng <script defer> nên DOM đã sẵn sàng; khởi tạo ngay lập tức.
init();
