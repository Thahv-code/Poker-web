/**
 * Cấu hình runtime của frontend (KHÔNG chứa bí mật).
 *
 * - Chạy cùng server Node (local hoặc backend): để trống `apiBase` / `socketUrl`
 *   → frontend gọi API và Socket.IO cùng origin.
 * - Chạy tĩnh trên GitHub Pages: `npm run build:pages` (hoặc GitHub Actions) sinh lại
 *   file này trong thư mục `dist/` với URL backend thật, ví dụ:
 *
 *     window.POKER_CONFIG = {
 *       apiBase: 'https://poker-arena-api.onrender.com',
 *       socketUrl: 'https://poker-arena-api.onrender.com',
 *     };
 */
window.POKER_CONFIG = window.POKER_CONFIG || {
  apiBase: '',
  socketUrl: '',
};
