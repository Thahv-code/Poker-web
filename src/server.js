'use strict';

const config = require('./config');
const { createApplication } = require('./app');
const { db, stmts } = require('./db');
const { seedAdmin } = require('./seed-admin');

/**
 * Nếu .env có ADMIN_PASSWORD và chưa có admin nào, tự tạo admin đầu tiên.
 * Nếu đã có admin, không tự động ghi đè mật khẩu.
 */
async function ensureAdminFromEnv() {
  if (!config.ADMIN_PASSWORD) return;
  const anyAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (anyAdmin) return;

  const existing = stmts.userByUsername.get(config.ADMIN_USERNAME) || stmts.userByEmail.get(config.ADMIN_EMAIL);
  if (existing) {
    console.warn(
      `[seed] Đã có tài khoản "${existing.username}" nhưng chưa phải admin. ` +
        'Chạy "npm run seed:admin" để cấp quyền admin một cách tường minh.'
    );
    return;
  }
  try {
    await seedAdmin({
      username: config.ADMIN_USERNAME,
      email: config.ADMIN_EMAIL,
      password: config.ADMIN_PASSWORD,
      displayName: config.ADMIN_DISPLAY_NAME,
      quiet: false,
    });
  } catch (err) {
    console.error('[seed] Không thể tự tạo admin từ .env:', err.message);
  }
}

async function main() {
  await ensureAdminFromEnv();

  const { server, roomManager, io, realtime } = createApplication();

  server.listen(config.PORT, config.HOST, () => {
    console.log('♠ Poker Arena đã khởi động');
    console.log(`   Local   : http://localhost:${config.PORT}`);
    console.log(`   Admin   : http://localhost:${config.PORT}/admin`);
    console.log(`   DB      : ${config.DB_PATH}`);
    console.log(`   RTDB    : ${realtime.enabled ? realtime.databaseUrl + ' (server ghi, client đọc)' : 'chưa cấu hình (bỏ qua)'}`);
    console.log(`   CORS    : ${config.CORS_ORIGINS.join(', ')}`);
    if (config.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
      console.warn('   ⚠️  Production nên đặt JWT_SECRET cố định trong biến môi trường.');
    }
  });

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] Nhận ${signal}, đang tắt...`);
    roomManager.destroy();
    io.close(() => {
      server.close(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 3000).unref();
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Không thể khởi động server:', err);
  process.exit(1);
});
