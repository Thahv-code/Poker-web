'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate5, evaluateBest, compareEvaluated, describeHand } = require('../src/game/evaluator');
const { createDeck, shuffle } = require('../src/game/cards');
const { computePots } = require('../src/game/pots');

test('bộ bài có đủ 52 lá duy nhất và xáo trộn giữ nguyên tập lá', () => {
  const deck = createDeck();
  assert.equal(deck.length, 52);
  assert.equal(new Set(deck).size, 52);
  const shuffled = shuffle(deck);
  assert.equal(shuffled.length, 52);
  assert.deepEqual([...shuffled].sort(), [...deck].sort());
});

test('nhận diện đủ 9 hạng tay bài', () => {
  const cases = [
    ['As Kd 9h 5c 2s', 0, 'Mậu thầu (Át K cao)'],
    ['As Ad 9h 5c 2s', 1, 'Đôi Át'],
    ['As Ad Kh Kc 2s', 2, 'Hai đôi Át và K'],
    ['As Ad Ah 5c 2s', 3, 'Bộ ba Át'],
    ['9s 8d 7h 6c 5s', 4, 'Sảnh (9 cao)'],
    ['As Js 9s 5s 2s', 5, 'Thùng (Át cao)'],
    ['As Ad Ah Kc Ks', 6, 'Cù lũ Át đầy K'],
    ['As Ad Ah Ac Ks', 7, 'Tứ quý Át'],
    ['9s 8s 7s 6s 5s', 8, 'Thùng phá sảnh (9 cao)'],
    ['As Ks Qs Js Ts', 8, 'Sảnh Rồng'],
  ];
  for (const [str, cat, name] of cases) {
    const cards = str.split(' ');
    const ev = evaluate5(cards);
    assert.equal(ev.category, cat, str);
    const best = evaluateBest(cards);
    assert.equal(best.name, name, str);
  }
});

test('sảnh A-2-3-4-5 (wheel) thấp hơn sảnh 6 cao và tie-breaker đúng', () => {
  const wheel = evaluate5('As 2d 3h 4c 5s'.split(' '));
  const sixHigh = evaluate5('2s 3d 4h 5c 6s'.split(' '));
  assert.equal(wheel.category, 4);
  assert.deepEqual(wheel.tiebreak, [5]);
  assert.ok(compareEvaluated(sixHigh, wheel) > 0);

  // Sảnh Rồng thắng Thùng phá sảnh K cao
  const royal = evaluate5('As Ks Qs Js Ts'.split(' '));
  const kingHigh = evaluate5('Ks Qs Js Ts 9s'.split(' '));
  assert.ok(compareEvaluated(royal, kingHigh) > 0);
});

test('kicker và đôi phụ so sánh chính xác', () => {
  const pairA = evaluate5('As Ad Kh 9c 2s'.split(' '));
  const pairAK = evaluate5('As Ad Kd 9c 2s'.split(' '));
  const pairA9 = evaluate5('As Ad 9h 9c 2s'.split(' ')); // hai đôi A và 9
  assert.equal(compareEvaluated(pairA, pairAK), 0); // cùng đôi A, cùng K,9,2
  assert.ok(compareEvaluated(pairA9, pairA) > 0);

  const twoPairLowKicker = evaluate5('As Ad Kh Kc 3s'.split(' '));
  const twoPairHighKicker = evaluate5('As Ad Kh Kc 4s'.split(' '));
  assert.ok(compareEvaluated(twoPairHighKicker, twoPairLowKicker) > 0);

  const fullHouseA = evaluate5('As Ad Ah Kc Ks'.split(' '));
  const fullHouseK = evaluate5('Ks Kd Kh Ac As'.split(' '));
  assert.ok(compareEvaluated(fullHouseA, fullHouseK) > 0);
});

test('evaluateBest chọn đúng 5 lá tốt nhất trong 7 lá và trả về danh sách lá thắng', () => {
  const seven = 'As Ks Qs Js Ts 2d 3c'.split(' ');
  const best = evaluateBest(seven);
  assert.equal(best.name, 'Sảnh Rồng');
  assert.equal(best.cards.length, 5);
  assert.deepEqual(best.cards.slice().sort(), 'As Ks Qs Js Ts'.split(' ').sort());

  // Chọn thùng tốt nhất trong 6 lá cùng chất
  const flush7 = 'As Ks 9s 5s 2s 3s 4h'.split(' ');
  const bestFlush = evaluateBest(flush7);
  assert.equal(bestFlush.category, 5);
  assert.deepEqual(bestFlush.tiebreak, [14, 13, 9, 5, 3]);
});

test('mô tả tay bài trước flop và sau flop', () => {
  assert.equal(describeHand(['As', 'Ad'], []), 'Đôi Át');
  assert.equal(describeHand(['As', 'Ks'], []), 'Át K đồng chất');
  assert.equal(describeHand(['As', 'Kd'], []), 'Át K lệch chất');
  assert.equal(describeHand(['As', 'Ks'], ['Qs', 'Js', 'Ts']), 'Sảnh Rồng');
});

test('computePots tách main pot và side pot, tiền người fold vẫn nằm trong pot', () => {
  const pots = computePots([
    { seat: 0, committed: 1000, folded: false },
    { seat: 1, committed: 300, folded: false },
    { seat: 2, committed: 600, folded: false },
    { seat: 3, committed: 200, folded: true },
  ]);
  assert.equal(pots.length, 4);
  // Tầng 1: 200 × 4 = 800, đủ điều kiện: 0,1,2 (seat3 đã fold)
  assert.deepEqual(pots[0], { amount: 800, eligible: [0, 1, 2] });
  // Tầng 2: (300-200)×3 = 300, đủ điều kiện: 0,1,2
  assert.deepEqual(pots[1], { amount: 300, eligible: [0, 1, 2] });
  // Tầng 3: (600-300)×2 = 600, đủ điều kiện: 0,2
  assert.deepEqual(pots[2], { amount: 600, eligible: [0, 2] });
  // Tầng 4: (1000-600)×1 = 400, chỉ seat0 đủ điều kiện (phần uncalled)
  assert.deepEqual(pots[3], { amount: 400, eligible: [0] });
  assert.equal(pots.reduce((s, p) => s + p.amount, 0), 2100);
});
