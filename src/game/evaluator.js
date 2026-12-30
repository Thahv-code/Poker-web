'use strict';

/**
 * Bộ chấm điểm tay bài Texas Hold'em.
 *
 * Thứ hạng (category) từ thấp đến cao:
 *   0 Mậu thầu (High Card)
 *   1 Đôi (One Pair)
 *   2 Hai đôi (Two Pair)
 *   3 Bộ ba / Sám (Three of a Kind)
 *   4 Sảnh (Straight)
 *   5 Thùng (Flush)
 *   6 Cù lũ (Full House)
 *   7 Tứ quý (Four of a Kind)
 *   8 Thùng phá sảnh / Sảnh Rồng (Straight Flush / Royal Flush)
 *
 * Mỗi tay bài được biểu diễn bởi { category, tiebreak }.
 * So sánh: category trước, sau đó so từng phần tử tiebreak theo thứ tự từ điển.
 * Cách này xử lý chính xác mọi tie-breaker (kicker, đôi phụ, sảnh A-2-3-4-5...).
 */
const { RANK_VALUE, VALUE_RANK, rankOf, suitOf } = require('./cards');

const CATEGORY_NAMES = [
  'Mậu thầu',
  'Đôi',
  'Hai đôi',
  'Bộ ba',
  'Sảnh',
  'Thùng',
  'Cù lũ',
  'Tứ quý',
  'Thùng phá sảnh',
];

/** Tên tiếng Việt của một giá trị bài (dùng cho gợi ý tay bài). */
function rankName(value) {
  if (value === 14) return 'Át';
  return VALUE_RANK[value] || String(value);
}

/** Sinh tên tay bài dễ đọc từ category + tiebreak. */
function buildHandName(category, tiebreak) {
  const [a, b] = tiebreak;
  switch (category) {
    case 0:
      return `Mậu thầu (${rankName(a)}${b ? ' ' + rankName(b) : ''} cao)`;
    case 1:
      return `Đôi ${rankName(a)}`;
    case 2:
      return `Hai đôi ${rankName(a)} và ${rankName(b)}`;
    case 3:
      return `Bộ ba ${rankName(a)}`;
    case 4:
      return a === 5 ? 'Sảnh (5 cao)' : `Sảnh (${rankName(a)} cao)`;
    case 5:
      return `Thùng (${rankName(a)} cao)`;
    case 6:
      return `Cù lũ ${rankName(a)} đầy ${rankName(b)}`;
    case 7:
      return `Tứ quý ${rankName(a)}`;
    case 8:
      return a === 14 ? 'Sảnh Rồng' : `Thùng phá sảnh (${rankName(a)} cao)`;
    default:
      return 'Không xác định';
  }
}

/** So sánh hai tay bài: trả về >0 nếu a mạnh hơn b, <0 nếu yếu hơn, 0 nếu hòa. */
function compareEvaluated(a, b) {
  if (a.category !== b.category) return a.category - b.category;
  const len = Math.max(a.tiebreak.length, b.tiebreak.length);
  for (let i = 0; i < len; i += 1) {
    const av = a.tiebreak[i] || 0;
    const bv = b.tiebreak[i] || 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/**
 * Chấm điểm đúng 5 lá bài.
 * @param {string[]} cards mảng 5 mã bài
 */
function evaluate5(cards) {
  if (!Array.isArray(cards) || cards.length !== 5) {
    throw new Error('evaluate5 cần đúng 5 lá bài');
  }

  const values = cards.map((c) => RANK_VALUE[rankOf(c)]);
  const suits = cards.map((c) => suitOf(c));

  // Đếm số lần xuất hiện của từng rank
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);

  // Sắp xếp các nhóm theo (số lượng giảm dần, giá trị giảm dần)
  const groups = Array.from(counts.entries()).sort((x, y) => y[1] - x[1] || y[0] - x[0]);
  const uniqueDesc = Array.from(counts.keys()).sort((x, y) => y - x);

  const isFlush = suits.every((s) => s === suits[0]);

  // Kiểm tra sảnh: 5 giá trị liên tiếp, hoặc sảnh thấp A-2-3-4-5 (wheel)
  let straightHigh = 0;
  if (uniqueDesc.length === 5) {
    if (uniqueDesc[0] - uniqueDesc[4] === 4) {
      straightHigh = uniqueDesc[0];
    } else if (uniqueDesc[0] === 14 && uniqueDesc[1] === 5 && uniqueDesc[4] === 2) {
      straightHigh = 5;
    }
  }

  let category;
  let tiebreak;

  if (straightHigh && isFlush) {
    category = 8;
    tiebreak = [straightHigh];
  } else if (groups[0][1] === 4) {
    category = 7;
    tiebreak = [groups[0][0], groups[1][0]];
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    category = 6;
    tiebreak = [groups[0][0], groups[1][0]];
  } else if (isFlush) {
    category = 5;
    tiebreak = uniqueDesc.slice(0, 5);
  } else if (straightHigh) {
    category = 4;
    tiebreak = [straightHigh];
  } else if (groups[0][1] === 3) {
    category = 3;
    tiebreak = [groups[0][0], ...groups.slice(1).map((g) => g[0]).sort((x, y) => y - x)];
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    category = 2;
    const pairRanks = [groups[0][0], groups[1][0]].sort((x, y) => y - x);
    tiebreak = [pairRanks[0], pairRanks[1], groups[2][0]];
  } else if (groups[0][1] === 2) {
    category = 1;
    tiebreak = [groups[0][0], ...groups.slice(1).map((g) => g[0]).sort((x, y) => y - x)];
  } else {
    category = 0;
    tiebreak = uniqueDesc.slice(0, 5);
  }

  return { category, tiebreak };
}

/** Sinh mọi tổ hợp chập k của mảng. */
function combinations(arr, k) {
  const result = [];
  const current = [];
  function backtrack(start) {
    if (current.length === k) {
      result.push(current.slice());
      return;
    }
    for (let i = start; i <= arr.length - (k - current.length); i += 1) {
      current.push(arr[i]);
      backtrack(i + 1);
      current.pop();
    }
  }
  backtrack(0);
  return result;
}

/**
 * Chấm điểm tay bài tốt nhất từ 5–7 lá (hole cards + community cards).
 * Trả về:
 *   { category, categoryName, tiebreak, name, cards: [5 lá tạo tay bài tốt nhất] }
 */
function evaluateBest(cards) {
  if (!Array.isArray(cards) || cards.length < 5) {
    throw new Error('evaluateBest cần ít nhất 5 lá bài');
  }
  const combos = cards.length === 5 ? [cards.slice()] : combinations(cards, 5);
  let best = null;
  let bestCards = null;

  for (const combo of combos) {
    const evaluated = evaluate5(combo);
    if (!best || compareEvaluated(evaluated, best) > 0) {
      best = evaluated;
      bestCards = combo;
    }
  }

  return {
    ...best,
    categoryName: CATEGORY_NAMES[best.category],
    name: buildHandName(best.category, best.tiebreak),
    cards: bestCards,
  };
}

/**
 * Gợi ý tên tay bài hiện tại cho người chơi.
 * - Trước flop (chỉ có 2 lá): mô tả bài tẩy (đôi, đồng chất, lá cao).
 * - Từ flop trở đi (5–7 lá): chấm điểm tay bài tốt nhất có thể tạo được.
 */
function describeHand(holeCards, board = []) {
  if (!Array.isArray(holeCards) || holeCards.length < 2) return '';
  const all = [...holeCards, ...board];
  if (all.length >= 5) {
    return evaluateBest(all).name;
  }
  const [a, b] = holeCards.map((c) => RANK_VALUE[rankOf(c)]);
  const high = Math.max(a, b);
  const low = Math.min(a, b);
  if (a === b) return `Đôi ${rankName(a)}`;
  const suited = suitOf(holeCards[0]) === suitOf(holeCards[1]);
  return `${rankName(high)} ${rankName(low)}${suited ? ' đồng chất' : ' lệch chất'}`;
}

module.exports = {
  CATEGORY_NAMES,
  rankName,
  buildHandName,
  compareEvaluated,
  evaluate5,
  evaluateBest,
  describeHand,
};
