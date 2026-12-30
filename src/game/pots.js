'use strict';

/**
 * Tính Main Pot và Side Pot từ tổng số chip mỗi người đã bỏ vào pot (committed).
 *
 * Nguyên tắc:
 *   - Chia pot thành các "tầng" theo mức committed tăng dần.
 *   - Ở tầng thứ i (từ mức trước đó đến mức hiện tại), mọi người đã bỏ ít nhất mức hiện tại
 *     đều góp phần chênh lệch; chỉ những người CHƯA FOLD và committed >= mức đó mới đủ điều kiện thắng tầng này.
 *   - Tiền của người đã fold vẫn nằm trong pot (dead money) nhưng họ không đủ điều kiện thắng.
 *
 * @param {Array<{seat:number, committed:number, folded:boolean}>} players
 * @returns {Array<{amount:number, eligible:number[]}>}
 */
function computePots(players) {
  const contributors = players.filter((p) => p.committed > 0);
  if (contributors.length === 0) return [];

  const levels = Array.from(new Set(contributors.map((p) => p.committed))).sort((a, b) => a - b);
  const pots = [];
  let previous = 0;

  for (const level of levels) {
    let amount = 0;
    for (const p of contributors) {
      amount += Math.max(0, Math.min(p.committed, level) - previous);
    }
    const eligible = players
      .filter((p) => !p.folded && p.committed >= level)
      .map((p) => p.seat)
      .sort((a, b) => a - b);

    if (amount > 0) {
      if (eligible.length === 0 && pots.length > 0) {
        // Trường hợp hiếm: tiền thừa của người đã fold ở tầng cao nhất không ai đủ điều kiện.
        // Cộng dồn vào pot liền trước để không thất lạc chip.
        pots[pots.length - 1].amount += amount;
      } else {
        pots.push({ amount, eligible });
      }
    }
    previous = level;
  }

  return pots;
}

module.exports = { computePots };
