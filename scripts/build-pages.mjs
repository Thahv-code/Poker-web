#!/usr/bin/env node
/**
 * Đóng gói frontend tĩnh cho GitHub Pages vào thư mục `dist/`.
 *
 * Cách dùng:
 *   node scripts/build-pages.mjs                         # không có backend (chỉ giao diện)
 *   node scripts/build-pages.mjs https://api.example.com # trỏ tới backend riêng
 *   BACKEND_URL=https://api.example.com node scripts/build-pages.mjs
 *
 * Việc script làm:
 *   1. Copy toàn bộ `public/` → `dist/` (đường dẫn trong HTML đều là tương đối nên
 *      chạy được ở cả gốc domain lẫn thư mục con `/Poker-web/`).
 *   2. Sinh `dist/config.js` với `window.POKER_CONFIG = { apiBase, socketUrl }`.
 *   3. Chèn `<meta http-equiv="Content-Security-Policy">` (GitHub Pages không cho đặt
 *      HTTP header tuỳ ý) — thay thế cho CSP header của server Express.
 *   4. Thêm `.nojekyll`.
 *
 * Không cần cài `npm install` để chạy script này (chỉ dùng module có sẵn của Node ≥ 18).
 */
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');

/** Các domain Firebase / Google Analytics cần mở trong connect-src (giống CSP của server). */
const FIREBASE_CONNECT = [
  'https://*.googleapis.com',
  'https://*.google-analytics.com',
  'https://*.analytics.google.com',
  'https://*.googletagmanager.com',
  'https://firebaselogging-pa.googleapis.com',
  'https://*.firebaseio.com',
  'wss://*.firebaseio.com',
  'https://*.firebasedatabase.app',
  'wss://*.firebasedatabase.app',
  'https://*.firebaseapp.com',
];

function normalizeBackendUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) {
    throw new Error(`BACKEND_URL không hợp lệ: "${raw}" (phải bắt đầu bằng http:// hoặc https://).`);
  }
  const parsed = new URL(value);
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(
      `BACKEND_URL phải là origin của backend, ví dụ https://poker-arena-api.onrender.com (không kèm đường dẫn "${parsed.pathname}").`
    );
  }
  return parsed.origin;
}

function buildCspMeta(backendUrl) {
  const connect = ["'self'"];
  if (backendUrl) {
    connect.push(backendUrl);
    // Socket.IO dùng websocket tới cùng host backend (http → ws, https → wss)
    connect.push(backendUrl.replace(/^http/i, 'ws'));
  }
  connect.push(...FIREBASE_CONNECT);

  const csp = [
    "default-src 'self'",
    // googletagmanager.com = script gtag mà Firebase Analytics tự chèn; firebasedatabase/firebaseio = fallback JSONP của RTDB
    "script-src 'self' https://www.googletagmanager.com https://*.firebasedatabase.app https://*.firebaseio.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    // https:/http: = avatar dán URL ảnh; data: = avatar ảnh crop 1:1 lưu dạng data URL
    "img-src 'self' data: https: http: https://*.google-analytics.com https://*.googletagmanager.com",
    `connect-src ${connect.join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');

  return `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
}

async function main() {
  const rawBackend = process.argv[2] || process.env.BACKEND_URL || '';
  const backendUrl = normalizeBackendUrl(rawBackend);

  await rm(DIST_DIR, { recursive: true, force: true });
  await cp(PUBLIC_DIR, DIST_DIR, { recursive: true });

  // 1) config.js runtime
  const runtime = { apiBase: backendUrl, socketUrl: backendUrl };
  const configJs = [
    '/* Sinh tự động bởi scripts/build-pages.mjs khi deploy GitHub Pages — KHÔNG sửa trực tiếp. */',
    `window.POKER_CONFIG = ${JSON.stringify(runtime, null, 2)};`,
    '',
  ].join('\n');
  await writeFile(path.join(DIST_DIR, 'config.js'), configJs, 'utf8');

  // 2) CSP meta trong HTML
  const cspMeta = buildCspMeta(backendUrl);
  for (const file of ['index.html', 'admin.html']) {
    const filePath = path.join(DIST_DIR, file);
    const html = await readFile(filePath, 'utf8');
    if (!html.includes('<!-- CSP_META -->')) {
      throw new Error(`Không tìm thấy placeholder <!-- CSP_META --> trong ${file}.`);
    }
    await writeFile(filePath, html.replace('<!-- CSP_META -->', cspMeta), 'utf8');
  }

  // 3) .nojekyll để GitHub Pages phục vụ mọi thư mục/tệp bắt đầu bằng dấu gạch dưới (nếu có)
  await writeFile(path.join(DIST_DIR, '.nojekyll'), '', 'utf8');

  console.log('✅ Đã build GitHub Pages vào thư mục dist/');
  console.log(`   Backend : ${backendUrl || '(chưa cấu hình — chỉ có giao diện tĩnh, API/socket sẽ không hoạt động)'}`);
  console.log('   Gồm     : index.html, admin.html, config.js, css/, js/, vendor/');
}

main().catch((err) => {
  console.error('❌ Build GitHub Pages thất bại:', err.message || err);
  process.exit(1);
});
