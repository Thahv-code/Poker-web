'use strict';

/** Định dạng số chip kiểu Việt Nam: 1.500, 2.500.000 */
function formatChips(value) {
  const n = Number(value) || 0;
  return new Intl.NumberFormat('vi-VN').format(n);
}

/** Ép kiểu số nguyên an toàn; trả về null nếu không hợp lệ. */
function parseInteger(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/** Làm sạch chuỗi người dùng nhập: bỏ ký tự điều khiển, cắt độ dài. */
function cleanText(value, maxLength = 200) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = { formatChips, parseInteger, cleanText, nowIso };
