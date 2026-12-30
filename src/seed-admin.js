'use strict';

/**
 * Tạo / cấp quyền tài khoản Admin đầu tiên.
 *
 * Cách dùng:
 *   npm run seed:admin -- --username admin --email admin@poker.local --password "MatKhauManh123!" --name "Quản trị viên"
 *   hoặc đặt ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_DISPLAY_NAME trong .env rồi chạy: npm run seed:admin
 *
 * Nếu không truyền mật khẩu, script sẽ sinh mật khẩu mạnh ngẫu nhiên và in ra một lần.
 * Không có mật khẩu mặc định nào được hardcode trong mã nguồn.
 */
const config = require('./config');
const { db, stmts } = require('./db');
const { hashPassword, generateStrongPassword } = require('./auth');
const { nowIso } = require('./util');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = 'true';
    }
  }
  return out;
}

/**
 * Tạo mới hoặc nâng cấp tài khoản admin.
 * @returns {Promise<{user: object, created: boolean, password: string|null}>}
 */
async function seedAdmin({ username, email, password, displayName, quiet = false } = {}) {
  const uname = String(username || '').trim();
  const mail = String(email || '').trim().toLowerCase();
  const name = String(displayName || config.ADMIN_DISPLAY_NAME || 'Quản trị viên').trim().slice(0, 24);
  let plainPassword = password ? String(password) : '';

  if (!USERNAME_RE.test(uname)) {
    throw new Error('Username phải gồm 3–20 ký tự chữ, số hoặc dấu gạch dưới.');
  }
  if (!EMAIL_RE.test(mail)) throw new Error('Email không hợp lệ.');
  if (!plainPassword) plainPassword = generateStrongPassword(20);
  if (plainPassword.length < 6) throw new Error('Mật khẩu phải có ít nhất 6 ký tự.');
  if (Buffer.byteLength(plainPassword, 'utf8') > 72) throw new Error('Mật khẩu quá dài (tối đa 72 byte).');

  const byUsername = stmts.userByUsername.get(uname);
  const byEmail = stmts.userByEmail.get(mail);
  const now = nowIso();
  const passwordHash = await hashPassword(plainPassword);

  let userId;
  let created = false;

  if (byUsername) {
    if (byEmail && byEmail.id !== byUsername.id) {
      throw new Error('Email đang thuộc về một tài khoản khác.');
    }
    // Nâng cấp / đặt lại mật khẩu admin hiện có, vô hiệu hóa phiên cũ
    db.prepare(
      `UPDATE users
       SET role = 'admin', password_hash = ?, is_locked = 0, token_version = token_version + 1,
           display_name = ?, email = ?
       WHERE id = ?`
    ).run(passwordHash, name, mail, byUsername.id);
    userId = byUsername.id;
  } else {
    if (byEmail) throw new Error('Email đã được dùng bởi tài khoản có username khác.');
    const info = stmts.insertUser.run(
      uname,
      mail,
      passwordHash,
      name,
      '♠',
      'admin',
      config.STARTING_CHIPS,
      now,
      null
    );
    userId = Number(info.lastInsertRowid);
    created = true;
  }

  const user = stmts.userById.get(userId);
  if (!quiet) {
    console.log(created ? '✅ Đã tạo tài khoản Admin:' : '✅ Đã cập nhật / cấp quyền Admin:');
    console.log(`   URL      : http://localhost:${config.PORT}/admin`);
    console.log(`   Username : ${user.username}`);
    console.log(`   Email    : ${user.email}`);
    console.log(`   Password : ${plainPassword}`);
    console.log('   ⚠️  Hãy lưu mật khẩu an toàn và đổi mật khẩu sau lần đăng nhập đầu tiên.');
  }
  return { user, created, password: plainPassword };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const username = args.username || config.ADMIN_USERNAME;
  const email = args.email || config.ADMIN_EMAIL;
  const password = args.password || config.ADMIN_PASSWORD || '';
  const displayName = args.name || config.ADMIN_DISPLAY_NAME;
  await seedAdmin({ username, email, password, displayName });
  db.close();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Lỗi tạo Admin:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { seedAdmin };
