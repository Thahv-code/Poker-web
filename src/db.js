'use strict';

/**
 * Lớp truy cập SQLite (dùng module có sẵn `node:sqlite`, không cần cài native addon).
 * Toàn bộ thao tác tiền tệ quan trọng đều chạy trong transaction đồng bộ để tránh race condition.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });

const db = new DatabaseSync(config.DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  email         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  display_name  TEXT    NOT NULL,
  avatar        TEXT    NOT NULL DEFAULT '♠',
  role          TEXT    NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
  balance       INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  total_hands   INTEGER NOT NULL DEFAULT 0,
  hands_won     INTEGER NOT NULL DEFAULT 0,
  is_locked     INTEGER NOT NULL DEFAULT 0,
  token_version INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL,
  last_seen_at  TEXT
);

CREATE TABLE IF NOT EXISTS rooms (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  host_id       INTEGER NOT NULL REFERENCES users(id),
  small_blind   INTEGER NOT NULL,
  big_blind     INTEGER NOT NULL,
  min_buyin     INTEGER NOT NULL,
  max_buyin     INTEGER NOT NULL,
  max_seats     INTEGER NOT NULL CHECK (max_seats BETWEEN 2 AND 9),
  password_hash TEXT,
  is_private    INTEGER NOT NULL DEFAULT 0,
  status        TEXT    NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'active', 'closed')),
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS hands (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Không đặt khóa ngoại tới rooms: phòng rỗng bị xóa khỏi DB nhưng lịch sử ván vẫn được giữ lại
  room_id     INTEGER NOT NULL,
  hand_number INTEGER NOT NULL,
  -- Mã duy nhất của ván (r{roomId}-h{handNumber}-{startedAtMs}) — dùng để chống ghi trùng lịch sử / thống kê
  hand_id     TEXT,
  room_name   TEXT    NOT NULL,
  summary     TEXT    NOT NULL,
  pot         INTEGER NOT NULL DEFAULT 0,
  board       TEXT    NOT NULL DEFAULT '[]',
  started_at  TEXT    NOT NULL,
  ended_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS balance_logs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id         INTEGER NOT NULL REFERENCES users(id),
  target_user_id   INTEGER NOT NULL REFERENCES users(id),
  action           TEXT    NOT NULL CHECK (action IN ('add', 'subtract', 'set')),
  amount           INTEGER NOT NULL,
  balance_before   INTEGER NOT NULL,
  balance_after    INTEGER NOT NULL,
  reason           TEXT    NOT NULL DEFAULT '',
  created_at       TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hands_room ON hands(room_id, id DESC);
-- Unique index cho hand_id: nhiều dòng cũ có hand_id NULL vẫn hợp lệ (SQLite cho phép nhiều NULL trong unique index)
CREATE UNIQUE INDEX IF NOT EXISTS idx_hands_hand_id ON hands(hand_id);
CREATE INDEX IF NOT EXISTS idx_balance_logs_target ON balance_logs(target_user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_balance_logs_created ON balance_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_users_balance ON users(balance DESC);
`;

db.exec(SCHEMA);

// Tự động nâng cấp DB cũ (nếu thiếu cột token_version)
try {
  const userColumns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userColumns.includes('token_version')) {
    db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
  }
} catch (err) {
  console.warn('[db] Không kiểm tra được cột token_version:', err.message);
}

// Nâng cấp DB cũ: bỏ khóa ngoại hands.room_id → rooms(id) ON DELETE CASCADE
// để có thể xóa phòng rỗng khỏi DB mà không mất lịch sử ván đã chơi.
try {
  const handFks = db.prepare('PRAGMA foreign_key_list(hands)').all();
  if (handFks.length > 0) {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ALTER TABLE hands RENAME TO hands_old');
      db.exec(`
        CREATE TABLE hands (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id     INTEGER NOT NULL,
          hand_number INTEGER NOT NULL,
          hand_id     TEXT,
          room_name   TEXT    NOT NULL,
          summary     TEXT    NOT NULL,
          pot         INTEGER NOT NULL DEFAULT 0,
          board       TEXT    NOT NULL DEFAULT '[]',
          started_at  TEXT    NOT NULL,
          ended_at    TEXT    NOT NULL
        )
      `);
      db.exec(`
        INSERT INTO hands (id, room_id, hand_number, room_name, summary, pot, board, started_at, ended_at)
        SELECT id, room_id, hand_number, room_name, summary, pot, board, started_at, ended_at FROM hands_old
      `);
      db.exec('DROP TABLE hands_old');
      db.exec('CREATE INDEX IF NOT EXISTS idx_hands_room ON hands(room_id, id DESC)');
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* bỏ qua */ }
      console.warn('[db] Không nâng cấp được khóa ngoại bảng hands:', err.message);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
} catch (err) {
  console.warn('[db] Không kiểm tra được khóa ngoại bảng hands:', err.message);
}

// Nâng cấp DB cũ: thêm cột hand_id + unique index (chống ghi trùng lịch sử/thống kê theo ván)
try {
  const handColumns = db.prepare('PRAGMA table_info(hands)').all().map((c) => c.name);
  if (!handColumns.includes('hand_id')) {
    db.exec('ALTER TABLE hands ADD COLUMN hand_id TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_hands_hand_id ON hands(hand_id)');
} catch (err) {
  console.warn('[db] Không kiểm tra được cột hand_id:', err.message);
}

/** Chạy một hàm trong transaction. Nếu hàm ném lỗi, mọi thay đổi được rollback. */
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (_) {
      // bỏ qua lỗi rollback thứ cấp
    }
    throw err;
  }
}

const stmts = {
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userByUsername: db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE'),
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE'),
  userByLogin: db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE'),
  insertUser: db.prepare(`
    INSERT INTO users (username, email, password_hash, display_name, avatar, role, balance, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  touchUser: db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?'),
  updateBalance: db.prepare('UPDATE users SET balance = ? WHERE id = ?'),
  insertBalanceLog: db.prepare(`
    INSERT INTO balance_logs (admin_id, target_user_id, action, amount, balance_before, balance_after, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  insertRoom: db.prepare(`
    INSERT INTO rooms (name, host_id, small_blind, big_blind, min_buyin, max_buyin, max_seats, password_hash, is_private, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)
  `),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  activeRooms: db.prepare("SELECT * FROM rooms WHERE status != 'closed' ORDER BY created_at DESC"),
  updateRoomStatus: db.prepare('UPDATE rooms SET status = ?, updated_at = ? WHERE id = ?'),
  deleteRoom: db.prepare('DELETE FROM rooms WHERE id = ?'),
  // INSERT OR IGNORE + unique index(hand_id): nếu ván đã được ghi (hand_id trùng) thì changes = 0
  // → caller bỏ qua cộng thống kê, tránh cộng trùng khi _handleHandEnded bị gọi lặp.
  insertHand: db.prepare(`
    INSERT OR IGNORE INTO hands (hand_id, room_id, hand_number, room_name, summary, pot, board, started_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  addHandStats: db.prepare('UPDATE users SET total_hands = total_hands + 1, hands_won = hands_won + ? WHERE id = ?'),
  handsByUser: db.prepare(`
    SELECT h.* FROM hands h
    WHERE EXISTS (
      SELECT 1 FROM json_each(h.summary, '$.players') p
      WHERE json_extract(p.value, '$.userId') = ?
    )
    ORDER BY h.id DESC LIMIT ?
  `),
  handsByUserAndRoom: db.prepare(`
    SELECT h.* FROM hands h
    WHERE h.room_id = ? AND EXISTS (
      SELECT 1 FROM json_each(h.summary, '$.players') p
      WHERE json_extract(p.value, '$.userId') = ?
    )
    ORDER BY h.id DESC LIMIT ?
  `),
};

module.exports = { db, transaction, stmts };
