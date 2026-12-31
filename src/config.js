'use strict';

/**
 * Cấu hình trung tâm của ứng dụng.
 * Mọi giá trị nhạy cảm (JWT secret, mật khẩu admin) đều lấy từ biến môi trường,
 * không hardcode trong mã nguồn phía client.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dotenv = require('dotenv');

const ROOT_DIR = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(ROOT_DIR, '.env'), quiet: true });

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

/** Lấy JWT secret từ env; nếu thiếu thì sinh ngẫu nhiên và lưu cục bộ (chỉ dành cho dev). */
function resolveJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  const secretFile = path.join(DATA_DIR, '.jwt-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, 'utf8').trim();
      if (saved.length >= 32) return saved;
    }
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch (err) {
    console.warn('[config] Không thể lưu JWT secret, dùng secret tạm thời trong bộ nhớ.');
    return crypto.randomBytes(48).toString('hex');
  }
}

function toInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Danh sách origin được phép gọi API/Socket.IO (CORS). Mặc định gồm localhost + GitHub Pages. */
function parseOrigins(raw) {
  const defaults = ['http://localhost:3000', 'http://127.0.0.1:3000', 'https://thahv-code.github.io'];
  const list = String(raw || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return Array.from(new Set([...defaults, ...list]));
}

const config = {
  ROOT_DIR,
  DATA_DIR,
  PUBLIC_DIR: path.join(ROOT_DIR, 'public'),
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: toInt(process.env.PORT, 3000),
  HOST: process.env.HOST || '0.0.0.0',
  DB_PATH: process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(DATA_DIR, 'poker.db'),
  JWT_SECRET: resolveJwtSecret(),
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',
  STARTING_CHIPS: toInt(process.env.STARTING_CHIPS, 100000),
  TURN_TIME_MS: Math.max(5000, toInt(process.env.TURN_TIME_MS, 30000)),
  // Thời gian giữ ghế tối đa khi người chơi mất kết nối / đóng tab (mặc định 12 giây)
  DISCONNECT_GRACE_MS: Math.max(1000, toInt(process.env.DISCONNECT_GRACE_MS, 12000)),
  // Số ván liên tiếp hết giờ không phản hồi → tự động rời ghế (AFK)
  AFK_LEAVE_AFTER: Math.max(2, toInt(process.env.AFK_LEAVE_AFTER, 2)),
  NEXT_HAND_DELAY_MS: Math.max(0, toInt(process.env.NEXT_HAND_DELAY_MS, 5000)),
  // Dùng cho test tự động để rút ngắn thời gian chờ
  START_DELAY_MS: Math.max(0, toInt(process.env.START_DELAY_MS, 2500)),
  BCRYPT_ROUNDS: toInt(process.env.BCRYPT_ROUNDS, 10),
  ADMIN_USERNAME: process.env.ADMIN_USERNAME || 'admin',
  ADMIN_EMAIL: process.env.ADMIN_EMAIL || 'admin@poker.local',
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
  ADMIN_DISPLAY_NAME: process.env.ADMIN_DISPLAY_NAME || 'Quản trị viên',
  // CORS: các origin của frontend tĩnh (GitHub Pages) được phép gọi backend
  CORS_ORIGINS: parseOrigins(process.env.CORS_ORIGINS),
  // Firebase Realtime Database (server ghi bằng Admin SDK, client chỉ đọc)
  FIREBASE_DATABASE_URL: (process.env.FIREBASE_DATABASE_URL || '').trim(),
  // Mức cược mặc định cố định cho mọi phòng mới (form tạo phòng chỉ còn tên, số ghế, mật khẩu)
  ROOM_DEFAULTS: Object.freeze({
    smallBlind: 10,
    bigBlind: 20,
    minBuyIn: 1000,
    maxBuyIn: 4000,
  }),
};

module.exports = config;
