'use strict';

/**
 * Đồng bộ trạng thái CÔNG KHAI của phòng chơi lên Firebase Realtime Database.
 *
 * - Chỉ SERVER ghi RTDB (bằng Firebase Admin SDK + Service Account). Client chỉ đọc
 *   qua Firebase JS SDK (không cần Firebase Auth) nhờ Security Rules cho phép read.
 * - Socket.IO vẫn là kênh điều khiển chính (hành động, chat, buy-in…). RTDB là bản
 *   sao (mirror) read-only giúp sảnh/bàn cập nhật tức thời và có thể dùng cho màn
 *   hình quan sát sau này.
 * - TUYỆT ĐỐI không ghi dữ liệu riêng tư lên RTDB: không bài tẩy chưa lật, không
 *   email/số dư/mật khẩu, không chat userId.
 *
 * Cấu hình (biến môi trường):
 *   FIREBASE_DATABASE_URL          URL RTDB, ví dụ https://poker-web-fac8b-default-rtdb.firebaseio.com
 *   FIREBASE_SERVICE_ACCOUNT       đường dẫn tới file Service Account JSON (khuyến nghị)
 *   FIREBASE_SERVICE_ACCOUNT_JSON  hoặc nội dung JSON của Service Account (dùng khi không có file)
 *
 * Nếu thiếu cấu hình, module trở thành no-op — game vẫn chạy bình thường với Socket.IO.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { nowIso } = require('./util');

const MIN_WRITE_INTERVAL_MS = 250;
const MAX_CHAT_IN_RTDB = 20;
const APP_NAME = 'poker-arena-rtdb-sync';

function readServiceAccount() {
  const inline = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const file = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  let text = '';
  if (inline) {
    text = inline;
  } else if (file) {
    const resolved = path.isAbsolute(file) ? file : path.join(config.ROOT_DIR, file);
    text = fs.readFileSync(resolved, 'utf8');
  }
  if (!text) return null;
  const parsed = JSON.parse(text);
  if (parsed.private_key && parsed.private_key.includes('\\n')) {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

/** Chuyển object thành dữ liệu thuần JSON (bỏ undefined, giữ null để RTDB xoá khoá). */
function toFirebaseValue(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

function publicSeat(p) {
  return {
    seatIndex: p.seatIndex,
    displayName: p.displayName || '',
    avatar: p.avatar || '♠',
    isBot: Boolean(p.isBot),
    stack: Number(p.stack) || 0,
    bet: Number(p.bet) || 0,
    committed: Number(p.committed) || 0,
    inHand: Boolean(p.inHand),
    folded: Boolean(p.folded),
    allIn: Boolean(p.allIn),
    sittingOut: Boolean(p.sittingOut),
    disconnected: Boolean(p.disconnected),
    afk: Boolean(p.afk),
    leaveAfterHand: Boolean(p.leaveAfterHand),
    lastAction: p.lastAction || null,
    revealed: Boolean(p.revealed),
    handName: p.handName || null,
    // Chỉ công khai bài tẩy khi người chơi đã lật bài ở showdown
    holeCards: p.revealed && Array.isArray(p.holeCards) ? p.holeCards.slice() : [],
  };
}

function publicResult(result) {
  if (!result) return null;
  return {
    handNumber: result.handNumber,
    board: Array.isArray(result.board) ? result.board.slice() : [],
    street: result.street || null,
    totalPot: Number(result.totalPot) || 0,
    pots: Array.isArray(result.pots) ? result.pots : [],
    startedAt: result.startedAt || null,
    endedAt: result.endedAt || null,
    winners: (result.winners || []).map((w) => ({
      seat: w.seat,
      displayName: w.displayName || '',
      avatar: w.avatar || '♠',
      amount: Number(w.amount) || 0,
      handName: w.handName || null,
      bestCards: Array.isArray(w.bestCards) ? w.bestCards.slice() : [],
      revealed: Boolean(w.revealed),
      holeCards: w.revealed && Array.isArray(w.holeCards) ? w.holeCards.slice() : [],
    })),
    players: (result.players || []).map((p) => ({
      seat: p.seat,
      displayName: p.displayName || '',
      avatar: p.avatar || '♠',
      folded: Boolean(p.folded),
      allIn: Boolean(p.allIn),
      committed: Number(p.committed) || 0,
      won: Number(p.won) || 0,
      net: Number(p.net) || 0,
      handName: p.handName || null,
      bestCards: Array.isArray(p.bestCards) ? p.bestCards.slice() : [],
      revealed: Boolean(p.revealed),
      holeCards: p.revealed && Array.isArray(p.holeCards) ? p.holeCards.slice() : [],
    })),
  };
}

/**
 * Snapshot công khai của một phòng để ghi lên `poker_rooms/{roomId}`.
 * Hàm thuần (không phụ thuộc Firebase) để dễ kiểm thử.
 */
function buildPublicRoomSnapshot(room, updatedAt = nowIso()) {
  const engine = room.engine || {};
  const hand = engine.hand || null;
  const seats = Array.isArray(engine.seats) ? engine.seats.map((p) => (p ? publicSeat(p) : null)) : [];
  const chat = (Array.isArray(room.chat) ? room.chat.slice(-MAX_CHAT_IN_RTDB) : []).map((m) => ({
    type: m.type || 'user',
    displayName: m.displayName || null,
    avatar: m.avatar || null,
    text: m.text,
    at: m.at || null,
  }));

  return toFirebaseValue({
    id: room.id,
    name: room.name,
    hostName: room.hostName || '',
    smallBlind: room.smallBlind,
    bigBlind: room.bigBlind,
    minBuyIn: room.minBuyIn,
    maxBuyIn: room.maxBuyIn,
    maxSeats: room.maxSeats,
    isPrivate: Boolean(room.isPrivate),
    status: hand ? 'playing' : room.status || 'waiting',
    handNumber: Number(engine.handNumber) || 0,
    createdAt: room.createdAt || null,
    hand: hand
      ? {
          handNumber: hand.number,
          street: hand.street,
          board: Array.isArray(hand.board) ? hand.board.slice() : [],
          pot: typeof engine.totalPot === 'function' ? engine.totalPot() : 0,
          currentBet: hand.currentBet,
          minRaise: hand.minRaise,
          dealerSeat: hand.dealerSeat,
          sbSeat: hand.sbSeat,
          bbSeat: hand.bbSeat,
          currentTurnSeat: hand.currentTurnSeat,
          turnDeadline: hand.turnDeadline,
          startedAt: hand.startedAt,
        }
      : null,
    seats,
    lastResult: publicResult(engine.lastResult),
    chat,
    updatedAt,
    serverTime: Date.now(),
  });
}

/** Snapshot sảnh chờ để ghi lên `lobby`: { rooms: { [id]: lobbyInfo }, updatedAt }. */
function buildLobbySnapshot(rooms, updatedAt = nowIso()) {
  const map = {};
  for (const info of rooms) map[String(info.id)] = { ...info, updatedAt };
  return toFirebaseValue({ rooms: map, updatedAt, serverTime: Date.now() });
}

function createDisabled(databaseUrl) {
  return {
    enabled: false,
    databaseUrl: databaseUrl || null,
    syncRoom() {},
    removeRoom() {},
    syncLobby() {},
    syncAll() {},
    async shutdown() {},
  };
}

function createRealtimeSync() {
  const databaseUrl = (config.FIREBASE_DATABASE_URL || '').trim();
  const hasCredentials = Boolean(
    (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() || (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim()
  );
  if (!databaseUrl || !hasCredentials) {
    if (databaseUrl || hasCredentials) {
      console.warn(
        '[rtdb] Thiếu FIREBASE_DATABASE_URL hoặc Service Account — tắt đồng bộ Realtime Database (game vẫn chạy bình thường).'
      );
    }
    return createDisabled(databaseUrl);
  }

  let adminApp;
  let db;
  try {
    const { initializeApp, cert, deleteApp } = require('firebase-admin/app');
    const { getDatabase } = require('firebase-admin/database');
    const serviceAccount = readServiceAccount();
    adminApp = initializeApp(
      { credential: cert(serviceAccount), databaseURL: databaseUrl },
      APP_NAME
    );
    db = getDatabase(adminApp);
    adminApp.__deleteApp = deleteApp;
  } catch (err) {
    console.warn('[rtdb] Không khởi tạo được Firebase Admin SDK:', (err && err.message) || err);
    return createDisabled(databaseUrl);
  }

  console.log(`[rtdb] Đồng bộ server → Firebase Realtime Database: ${databaseUrl}`);

  /** @type {Map<string, { timer: NodeJS.Timeout | null, latest: any, hasPending: boolean, lastAt: number }>} */
  const writers = new Map();
  let lastErrorAt = 0;

  function reportError(err) {
    const now = Date.now();
    if (now - lastErrorAt < 30000) return;
    lastErrorAt = now;
    console.warn('[rtdb] Ghi Realtime Database thất bại:', (err && err.message) || err);
  }

  async function writeNow(pathKey, value) {
    try {
      await db.ref(pathKey).set(value);
    } catch (err) {
      reportError(err);
    }
  }

  function flushWriter(pathKey) {
    const w = writers.get(pathKey);
    if (!w) return Promise.resolve();
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = null;
    }
    if (!w.hasPending) return Promise.resolve();
    const value = w.latest;
    w.latest = null;
    w.hasPending = false;
    w.lastAt = Date.now();
    // value = null → xoá node trên RTDB (dùng khi phòng rỗng bị xóa)
    return writeNow(pathKey, value);
  }

  function scheduleWrite(pathKey, value) {
    let w = writers.get(pathKey);
    if (!w) {
      w = { timer: null, latest: null, hasPending: false, lastAt: 0 };
      writers.set(pathKey, w);
    }
    w.latest = value;
    w.hasPending = true;
    if (w.timer) return;
    const delay = Math.max(0, MIN_WRITE_INTERVAL_MS - (Date.now() - w.lastAt));
    w.timer = setTimeout(() => {
      w.timer = null;
      flushWriter(pathKey);
    }, delay);
    if (typeof w.timer.unref === 'function') w.timer.unref();
  }

  return {
    enabled: true,
    databaseUrl,

    /** Ghi trạng thái công khai của một phòng (được throttle ~4 lần/giây/phòng). */
    syncRoom(room) {
      if (!room || room.id === undefined || room.id === null) return;
      scheduleWrite(`poker_rooms/${room.id}`, buildPublicRoomSnapshot(room));
    },

    /** Xoá bản sao công khai của phòng khi phòng rỗng bị xoá khỏi hệ thống. */
    removeRoom(roomId) {
      if (roomId === undefined || roomId === null) return;
      scheduleWrite(`poker_rooms/${roomId}`, null);
    },

    /** Ghi danh sách phòng cho sảnh chờ (thay thế toàn bộ node `lobby`). */
    syncLobby(rooms) {
      scheduleWrite('lobby', buildLobbySnapshot(rooms || []));
    },

    /** Đẩy toàn bộ phòng hiện có lên RTDB (gọi lúc khởi động server). */
    syncAll(roomManager) {
      if (!roomManager) return;
      this.syncLobby(roomManager.listRooms());
      for (const room of roomManager.rooms.values()) this.syncRoom(room);
    },

    /** Ghi nốt dữ liệu đang chờ rồi đóng kết nối Admin SDK. */
    async shutdown() {
      const pending = Array.from(writers.keys()).map((key) => flushWriter(key));
      await Promise.allSettled(pending);
      try {
        await adminApp.__deleteApp(adminApp);
      } catch (_) {
        // bỏ qua
      }
    },
  };
}

module.exports = {
  createRealtimeSync,
  buildPublicRoomSnapshot,
  buildLobbySnapshot,
  publicSeat,
  publicResult,
};
