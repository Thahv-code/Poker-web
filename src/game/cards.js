'use strict';

/**
 * Biểu diễn lá bài:
 *   - Giá trị (rank): 2..9, T(10), J, Q, K, A
 *   - Chất (suit): s = bích (♠), h = cơ (♥), d = rô (♦), c = tép (♣)
 * Ví dụ: 'As' = Át bích, 'Td' = 10 rô, '2c' = 2 tép.
 */
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
const SUITS = ['s', 'h', 'd', 'c'];
const RANK_VALUE = Object.freeze(
  RANKS.reduce((acc, rank, index) => {
    acc[rank] = index + 2;
    return acc;
  }, {})
);
const VALUE_RANK = Object.freeze(
  RANKS.reduce((acc, rank, index) => {
    acc[index + 2] = rank;
    return acc;
  }, {})
);

const crypto = require('node:crypto');

/** Tạo bộ bài 52 lá theo thứ tự chuẩn. */
function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push(rank + suit);
    }
  }
  return deck;
}

/** Xáo trộn Fisher–Yates với nguồn ngẫu nhiên mật mã (crypto.randomInt). */
function shuffle(deck) {
  const result = deck.slice();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Xác thực chuỗi lá bài (dùng khi test hoặc nạp deck cố định). */
function isValidCard(card) {
  return typeof card === 'string' && card.length === 2 && RANK_VALUE[card[0]] !== undefined && SUITS.includes(card[1]);
}

function rankOf(card) {
  return card[0];
}

function suitOf(card) {
  return card[1];
}

function rankValue(card) {
  return RANK_VALUE[card[0]];
}

module.exports = {
  RANKS,
  SUITS,
  RANK_VALUE,
  VALUE_RANK,
  createDeck,
  shuffle,
  isValidCard,
  rankOf,
  suitOf,
  rankValue,
};
