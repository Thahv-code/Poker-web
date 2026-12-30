/**
 * Render lá bài bằng HTML/CSS phẳng (không dùng hình ảnh, không pixel art).
 * Hỗ trợ chế độ 4-color deck qua class `four-color` trên <body>.
 */
(function () {
  'use strict';

  const SUIT_SYMBOLS = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const RANK_LABELS = { T: '10', J: 'J', Q: 'Q', K: 'K', A: 'A' };

  function parse(card) {
    if (typeof card !== 'string' || card.length !== 2) return null;
    const rank = card[0];
    const suit = card[1];
    if (!SUIT_SYMBOLS[suit] || !'23456789TJQKA'.includes(rank)) return null;
    return {
      code: card,
      rank,
      label: RANK_LABELS[rank] || rank,
      suit,
      symbol: SUIT_SYMBOLS[suit],
    };
  }

  /**
   * @param {string} card mã bài, VD 'As'
   * @param {object} opts { size: 'mini'|'sm'|'md'|'lg', highlight, dim, extraClass, faceDown }
   */
  function cardHtml(card, opts = {}) {
    const { size = 'md', highlight = false, dim = false, extraClass = '', faceDown = false } = opts;
    const classes = ['playing-card', `card-${size}`];
    if (highlight) classes.push('winning-card');
    if (dim) classes.push('card-dim');
    if (extraClass) classes.push(extraClass);

    if (faceDown) {
      classes.push('card-back');
      return `<div class="${classes.join(' ')}" aria-label="Lá bài úp"><span class="card-back-pattern">♠</span></div>`;
    }

    const parsed = parse(card);
    if (!parsed) {
      classes.push('card-empty');
      return `<div class="${classes.join(' ')}" aria-hidden="true"><span class="card-empty-mark">♠</span></div>`;
    }

    classes.push(`suit-${parsed.suit}`);
    return `<div class="${classes.join(' ')}" data-card="${parsed.code}" aria-label="${parsed.label}${parsed.symbol}">
      <div class="card-corner top"><span class="card-rank">${parsed.label}</span><span class="card-suit">${parsed.symbol}</span></div>
      <div class="card-center">${parsed.symbol}</div>
      <div class="card-corner bottom"><span class="card-rank">${parsed.label}</span><span class="card-suit">${parsed.symbol}</span></div>
    </div>`;
  }

  /** 5 ô bài cộng đồng; ô trống có viền mờ. */
  function boardHtml(board = [], winningSet = new Set()) {
    const slots = [];
    for (let i = 0; i < 5; i += 1) {
      const card = board[i];
      if (card) {
        slots.push(cardHtml(card, { size: 'board', highlight: winningSet.has(card), extraClass: 'board-card deal-in' }));
      } else {
        slots.push('<div class="playing-card card-board card-empty" aria-hidden="true"></div>');
      }
    }
    return slots.join('');
  }

  function suitSymbol(suit) {
    return SUIT_SYMBOLS[suit] || '';
  }

  window.Cards = { parse, cardHtml, boardHtml, suitSymbol };
})();
