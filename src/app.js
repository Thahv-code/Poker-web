'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const config = require('./config');
const { AppError } = require('./errors');
const { createRealtimeSync } = require('./realtime');
const { RoomManager } = require('./rooms');
const { registerSocketHandlers } = require('./sockets');
const authRoutes = require('./routes/auth');
const { createPlayerRouter } = require('./routes/player');
const { createAdminRouter } = require('./routes/admin');

/**
 * Khởi tạo toàn bộ ứng dụng (Express + Socket.IO) để dùng cho cả server lẫn test.
 */
function createApplication() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // CORS: cho phép frontend tĩnh (GitHub Pages) gọi REST API từ origin khác.
  // Token gửi qua header Authorization (không dùng cookie) nên không cần credentials.
  const corsOrigin = (origin, callback) => {
    if (!origin || config.CORS_ORIGINS.includes(origin)) return callback(null, true);
    return callback(null, false);
  };
  app.use(
    cors({
      origin: corsOrigin,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86400,
    })
  );

  // Header bảo mật cơ bản + CSP (không cho phép script lạ)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        // 'self' = bundle Firebase tự host (/vendor/firebase.bundle.js);
        // googletagmanager.com = script gtag mà Firebase Analytics tự chèn
        "script-src 'self' https://www.googletagmanager.com",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        // https:/http: = avatar người dùng dán URL ảnh; data: = avatar ảnh crop 1:1 lưu dạng data URL
        "img-src 'self' data: https: http: https://*.google-analytics.com https://*.googletagmanager.com",
        // Firebase Analytics / Installations / Realtime Database (đọc) / (dự phòng) Firestore
        "connect-src 'self' ws: wss: https://*.googleapis.com https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://firebaselogging-pa.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebasedatabase.app wss://*.firebasedatabase.app https://*.firebaseapp.com",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
      ].join('; ')
    );
    next();
  });

  // Giới hạn đủ cho payload cập nhật hồ sơ kèm avatar data URL (ảnh ≤ 150KB → base64 ~200KB)
  app.use(express.json({ limit: '350kb' }));

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
    pingInterval: 20000,
    pingTimeout: 25000,
    maxHttpBufferSize: 1e5,
  });

  // Đồng bộ công khai lên Firebase Realtime Database (no-op nếu chưa cấu hình)
  const realtime = createRealtimeSync();
  const roomManager = new RoomManager(io, { realtime });
  // Cho phép route auth (PATCH /api/auth/me) đồng bộ avatar/tên mới lên ghế đang ngồi
  app.locals.roomManager = roomManager;
  registerSocketHandlers(io, roomManager);
  if (realtime.enabled) realtime.syncAll(roomManager);

  // API công khai
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, name: 'Poker Arena', time: new Date().toISOString() });
  });

  // Cấu hình công khai cho frontend (không chứa bí mật)
  app.get('/api/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      name: 'Poker Arena',
      rtdbEnabled: realtime.enabled,
      rtdbUrl: realtime.enabled ? realtime.databaseUrl : null,
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/admin', createAdminRouter({ roomManager, io }));
  app.use('/api', createPlayerRouter({ roomManager }));

  // Trang quản trị riêng
  app.get(['/admin', '/admin/'], (req, res) => {
    res.sendFile(path.join(config.PUBLIC_DIR, 'admin.html'));
  });

  // Tệp tĩnh (CSS, JS, HTML)
  app.use(
    express.static(config.PUBLIC_DIR, {
      index: 'index.html',
      extensions: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );

  // API không tồn tại
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API không tồn tại.' });
  });

  // Mọi đường dẫn khác trả về trang chính (ứng dụng single-page)
  app.get(/^(?!\/socket\.io).*/, (req, res) => {
    res.sendFile(path.join(config.PUBLIC_DIR, 'index.html'));
  });

  // Xử lý lỗi tập trung
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Dữ liệu gửi lên không phải JSON hợp lệ.' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Dữ liệu gửi lên quá lớn.' });
    }
    console.error('[http] Lỗi không mong đợi:', err);
    return res.status(500).json({ error: 'Đã xảy ra lỗi máy chủ. Vui lòng thử lại.' });
  });

  return { app, server, io, roomManager, realtime };
}

module.exports = { createApplication };
