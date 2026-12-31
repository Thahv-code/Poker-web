'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PokerEngine, GameError } = require('../src/game/engine');
const { createDeck } = require('../src/game/cards');

/**
 * Tạo bộ bài 52 lá sao cho thứ tự pop() lần lượt là các lá trong `popOrder`.
 */
function deckWithPopOrder(popOrder) {
  assert.equal(new Set(popOrder).size, popOrder.length, 'Các lá bài điều khiển phải duy nhất');
  const remaining = createDeck().filter((c) => !popOrder.includes(c));
  return [...remaining, ...popOrder.slice().reverse()];
}

function makeEngine({ stacks = [1000, 1000, 1000], blinds = [10, 20] } = {}) {
  const engine = new PokerEngine({
    smallBlind: blinds[0],
    bigBlind: blinds[1],
    maxSeats: Math.max(stacks.length, 6),
    turnTimeMs: 30000,
  });
  stacks.forEach((stack, i) => {
    engine.addPlayer({ userId: i + 1, username: `p${i + 1}`, displayName: `P${i + 1}`, avatar: '♠', stack, seatIndex: i });
  });
  return engine;
}

test('heads-up: Dealer = SB, đi trước preflop; BB đi trước postflop', () => {
  const engine = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  const res = engine.startHand();
  assert.equal(res.started, true);
  assert.equal(engine.hand.dealerSeat, 0);
  assert.equal(engine.hand.sbSeat, 0);
  assert.equal(engine.hand.bbSeat, 1);
  assert.equal(engine.hand.currentTurnSeat, 0);
  assert.equal(engine.seats[0].bet, 10);
  assert.equal(engine.seats[1].bet, 20);
  assert.equal(engine.seats[0].holeCards.length, 2);
  assert.equal(engine.seats[1].holeCards.length, 2);

  // SB call, BB check → sang flop, BB (seat 1) đi trước
  assert.equal(engine.act(0, 'call').handEnded, false);
  const afterCheck = engine.act(1, 'check');
  assert.equal(afterCheck.handEnded, false);
  assert.equal(afterCheck.street, 'flop');
  assert.equal(engine.hand.street, 'flop');
  assert.equal(engine.hand.currentTurnSeat, 1);
  assert.equal(engine.hand.board.length, 3);
  assert.equal(engine.totalPot(), 40);
});

test('heads-up: Dealer xoay vòng sang seat 1 ở ván kế tiếp', () => {
  const engine = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  engine.startHand();
  engine.act(0, 'fold');
  assert.equal(engine.hand, null);
  engine.startHand();
  assert.equal(engine.hand.dealerSeat, 1);
  assert.equal(engine.hand.sbSeat, 1);
  assert.equal(engine.hand.bbSeat, 0);
  assert.equal(engine.hand.currentTurnSeat, 1);
});

test('fold: người duy nhất còn lại thắng toàn bộ pot, không lật bài', () => {
  const engine = makeEngine({ stacks: [1000, 1000, 1000] });
  engine.startHand();
  // Dealer seat0 (BTN), SB seat1, BB seat2; hành động đầu: seat0
  assert.equal(engine.hand.currentTurnSeat, 0);
  engine.act(0, 'raise', 60);
  engine.act(1, 'fold');
  const res = engine.act(2, 'fold');
  assert.equal(res.handEnded, true);
  const result = res.result;
  assert.equal(result.street, 'fold');
  assert.equal(result.totalPot, 90); // 60 + 10 + 20
  assert.equal(result.winners.length, 1);
  assert.equal(result.winners[0].seat, 0);
  assert.equal(result.winners[0].revealed, false);
  assert.equal(engine.seats[0].stack, 1030); // 1000 - 60 + 90
  assert.equal(engine.seats[1].stack, 990);
  assert.equal(engine.seats[2].stack, 980);
  assert.equal(engine.seats[0].net, 30);
});

test('side pot: chia đúng main pot, side pot và hoàn tiền phần uncalled', () => {
  const engine = makeEngine({ stacks: [1000, 300, 600], blinds: [10, 20] });
  // Thứ tự chia: seat1 (SB), seat2 (BB), seat0 (BTN) mỗi vòng; board 5 lá
  const popOrder = [
    'As', 'Ks', 'Ah', // vòng 1: seat1, seat2, seat0
    'Ac', 'Qs', 'Qh', // vòng 2
    '2c', '3d', '7h', '9s', 'Kd', // board: flop 3 lá, turn, river
  ];
  const res = engine.startHand({ deck: deckWithPopOrder(popOrder) });
  assert.equal(res.started, true);
  assert.deepEqual(engine.seats[0].holeCards, ['Ah', 'Qh']);
  assert.deepEqual(engine.seats[1].holeCards, ['As', 'Ac']);
  assert.deepEqual(engine.seats[2].holeCards, ['Ks', 'Qs']);

  // seat0 all-in 1000, seat1 call all-in 300, seat2 call all-in 600 → tự chạy nốt board
  assert.equal(engine.act(0, 'allin').handEnded, false);
  assert.equal(engine.act(1, 'call').handEnded, false);
  const end = engine.act(2, 'call');
  assert.equal(end.handEnded, true);
  const r = end.result;

  assert.equal(r.street, 'showdown');
  assert.deepEqual(r.board, ['2c', '3d', '7h', '9s', 'Kd']);
  assert.equal(r.totalPot, 1900);
  // Main pot 900 (3×300), side pot 600 (2×300), side pot 400 chỉ seat0 đủ điều kiện
  assert.deepEqual(r.pots.map((p) => p.amount), [900, 600, 400]);
  assert.deepEqual(r.pots[0].eligible, [0, 1, 2]);
  assert.deepEqual(r.pots[1].eligible, [0, 2]);
  assert.deepEqual(r.pots[2].eligible, [0]);

  // seat1 thắng main pot với đôi Át; seat2 thắng side pot với đôi K; seat0 nhận lại 400
  assert.equal(engine.seats[0].stack, 400);
  assert.equal(engine.seats[1].stack, 900);
  assert.equal(engine.seats[2].stack, 600);
  assert.deepEqual(r.winners.map((w) => w.seat).sort(), [1, 2]);
  assert.equal(r.winners.find((w) => w.seat === 1).handName, 'Đôi Át');
  assert.equal(r.winners.find((w) => w.seat === 2).handName, 'Đôi K');
  assert.equal(r.players.find((p) => p.seat === 0).net, -600);
  assert.equal(r.players.find((p) => p.seat === 1).net, 600);
  assert.equal(r.players.find((p) => p.seat === 2).net, 0);
  // Tổng chip bảo toàn
  assert.equal(engine.seats.filter(Boolean).reduce((s, p) => s + p.stack, 0), 1900);
});

test('split pot: chia đều khi hòa bài (Sảnh Rồng trên board)', () => {
  const engine = makeEngine({ stacks: [500, 500], blinds: [10, 20] });
  const popOrder = [
    '2c', '3c', // seat0, seat1
    '4d', '5d',
    'As', 'Ks', 'Qs', 'Js', 'Ts',
  ];
  engine.startHand({ deck: deckWithPopOrder(popOrder) });
  engine.act(0, 'allin'); // 500
  const end = engine.act(1, 'call'); // 500
  assert.equal(end.handEnded, true);
  const r = end.result;
  assert.equal(r.totalPot, 1000);
  assert.equal(r.pots.length, 1);
  assert.equal(r.pots[0].winners.length, 2);
  assert.equal(r.winners.length, 2);
  assert.equal(engine.seats[0].stack, 500);
  assert.equal(engine.seats[1].stack, 500);
  assert.equal(r.winners[0].handName, 'Sảnh Rồng');
  assert.equal(r.winners[1].handName, 'Sảnh Rồng');
});

test('split pot: chip lẻ (odd chip) ưu tiên người ngồi gần bên trái Dealer nhất', () => {
  const engine = makeEngine({ stacks: [100, 100, 100], blinds: [1, 2] });
  const popOrder = [
    '2c', '3c', '4c', // vòng 1: seat1, seat2, seat0
    '5d', '6d', '7d', // vòng 2
    'As', 'Ks', 'Qs', 'Js', 'Ts', // board Sảnh Rồng → hòa
  ];
  engine.startHand({ deck: deckWithPopOrder(popOrder) });
  // Dealer seat0, SB seat1, BB seat2. seat0 raise 5, seat1 fold (dead 1), seat2 call
  engine.act(0, 'raise', 5);
  engine.act(1, 'fold');
  engine.act(2, 'call');
  // Flop/Turn/River: seat2 đi trước (bên trái dealer), check-check mỗi vòng
  engine.act(2, 'check');
  engine.act(0, 'check');
  engine.act(2, 'check');
  engine.act(0, 'check');
  engine.act(2, 'check');
  const end = engine.act(0, 'check');
  assert.equal(end.handEnded, true);
  const r = end.result;
  assert.equal(r.totalPot, 11); // 5 + 5 + 1 dead
  // Pot chia thành 2 tầng: 3 (cả 3 người góp 1, seat1 đã fold) và 8 (seat0 + seat2 góp thêm 4)
  assert.deepEqual(r.pots.map((p) => p.amount), [3, 8]);
  assert.deepEqual(r.pots[0].eligible, [0, 2]);
  // Tầng 3 chia 2+1, tầng 8 chia 4+4 → seat2 (gần trái dealer hơn) nhận 6, seat0 nhận 5
  const w2 = r.winners.find((w) => w.seat === 2);
  const w0 = r.winners.find((w) => w.seat === 0);
  assert.equal(w2.amount, 6);
  assert.equal(w0.amount, 5);
  assert.equal(engine.seats[2].stack, 101);
  assert.equal(engine.seats[0].stack, 100);
  assert.equal(engine.seats[1].stack, 99);
});

test('short all-in không mở lại quyền tố cho người đã hành động', () => {
  const engine = makeEngine({ stacks: [1000, 1000, 170], blinds: [10, 20] });
  engine.startHand();
  // Preflop: seat0 call 20, seat1 call 20, seat2 (BB) check
  engine.act(0, 'call');
  engine.act(1, 'call');
  engine.act(2, 'check');
  assert.equal(engine.hand.street, 'flop');

  // Flop: seat1 (SB, bên trái dealer) bet 100; seat2 all-in 150 (raise ngắn +50 < 100)
  engine.act(1, 'raise', 100);
  engine.act(2, 'allin');
  assert.equal(engine.hand.currentBet, 150);
  assert.equal(engine.seats[2].allIn, true);

  // seat0 chưa hành động ở flop → được phép tố
  const legal0 = engine.getLegalActions(0);
  assert.equal(legal0.canCall, true);
  assert.equal(legal0.callAmount, 150);
  assert.equal(legal0.canRaise, true);
  engine.act(0, 'call');

  // seat1 đã bet 100 → phải theo thêm 50 nhưng KHÔNG được tố lại
  const legal1 = engine.getLegalActions(1);
  assert.equal(legal1.canCall, true);
  assert.equal(legal1.callAmount, 50);
  assert.equal(legal1.canRaise, false);
  assert.throws(() => engine.act(1, 'raise', 400), (err) => err instanceof GameError && err.code === 'RAISE_NOT_REOPENED');
  engine.act(1, 'call');
  assert.equal(engine.hand.street, 'turn');
  assert.equal(engine.totalPot(), 510); // 3 × (20 + 150)
});

test('raise tối thiểu, kiểm tra lượt và all-in call hợp lệ', () => {
  const engine = makeEngine({ stacks: [1000, 1000, 1000], blinds: [10, 20] });
  engine.startHand();
  assert.throws(() => engine.act(1, 'call'), (err) => err.code === 'NOT_YOUR_TURN');
  assert.throws(() => engine.act(0, 'check'), (err) => err.code === 'CANNOT_CHECK');
  // Mức tố nhỏ hơn BB + minRaise = 40 → lỗi
  assert.throws(() => engine.act(0, 'raise', 30), (err) => err.code === 'RAISE_TOO_SMALL');
  engine.act(0, 'raise', 40);
  assert.equal(engine.hand.currentBet, 40);
  assert.equal(engine.hand.minRaise, 20);
  // seat1 raise lên 100 → increment 60, minRaise mới = 60
  engine.act(1, 'raise', 100);
  assert.equal(engine.hand.minRaise, 60);
  assert.equal(engine.hand.currentBet, 100);
  // seat2 phải call 80; raise tối thiểu tiếp theo là 160
  const legal2 = engine.getLegalActions(2);
  assert.equal(legal2.callAmount, 80);
  assert.equal(legal2.minRaiseTo, 160);
  assert.equal(legal2.maxRaiseTo, 1000);
});

test('autoAct: check khi không có cược, fold khi đang phải theo', () => {
  const engine = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  engine.startHand();
  // SB đang phải theo 10 → autoAct sẽ fold
  engine.autoAct(0);
  assert.equal(engine.hand, null);
  assert.equal(engine.seats[0].folded, true);

  engine.startHand();
  engine.act(1, 'call'); // seat1 (dealer mới) call 20
  // BB seat0 không phải theo → autoAct check, sang flop
  engine.autoAct(0);
  assert.equal(engine.hand.street, 'flop');
});

test('chỉ người chơi đủ điều kiện (stack > 0, không sittingOut) mới được chia bài', () => {
  const engine = makeEngine({ stacks: [1000, 1000, 1000] });
  engine.seats[2].sittingOut = true;
  engine.startHand();
  assert.equal(engine.seats[2].inHand, false);
  assert.equal(engine.seats[2].holeCards.length, 0);
  assert.equal(engine.seats[0].inHand, true);
  assert.equal(engine.seats[1].inHand, true);
  // Với 2 người đủ điều kiện, luật heads-up được áp dụng
  assert.equal(engine.hand.dealerSeat, 0);
  assert.equal(engine.hand.sbSeat, 0);
  assert.equal(engine.hand.bbSeat, 1);
});

test('getLegalActions: đủ trường cho nút tăng cược nhanh (minRaiseTo/maxRaiseTo/canAllIn/allInIsCall)', () => {
  const engine = makeEngine({ stacks: [1000, 500], blinds: [10, 20] });
  engine.startHand();
  const legal = engine.getLegalActions(0);
  assert.equal(legal.canCheck, false);
  assert.equal(legal.canCall, true);
  assert.equal(legal.callAmount, 10);
  assert.equal(legal.currentBet, 20);
  assert.equal(legal.minRaiseTo, 40); // currentBet 20 + minRaise 20
  assert.equal(legal.maxRaiseTo, 1000); // bet 10 + stack 990
  assert.equal(legal.canAllIn, true);
  assert.equal(legal.allInIsCall, false);
  assert.equal(legal.stack, 990);
  // Không phải lượt của người chơi khác → null
  assert.equal(engine.getLegalActions(1), null);
});

test('forceFoldSeat: ép úp bất kể lượt, chuyển lượt khi còn nhiều người và kết thúc ván khi còn 1 người', () => {
  // A) Bàn 4 người: Dealer seat0, SB seat1, BB seat2, seat3 (UTG) đi trước preflop
  const e1 = makeEngine({ stacks: [1000, 1000, 1000, 1000] });
  e1.startHand();
  assert.equal(e1.hand.currentTurnSeat, 3);
  // Ép úp người ĐANG đến lượt (seat 3) → chuyển lượt sang seat 0, ván tiếp tục
  const r1 = e1.forceFoldSeat(3);
  assert.equal(r1.handEnded, false);
  assert.equal(e1.seats[3].folded, true);
  assert.equal(e1.seats[3].lastAction, 'fold');
  assert.equal(e1.hand.currentTurnSeat, 0);
  // Ép úp người CHƯA đến lượt (seat 1 - SB) → vẫn đến lượt seat 0, ván tiếp tục
  const r2 = e1.forceFoldSeat(1);
  assert.equal(r2.handEnded, false);
  assert.equal(e1.seats[1].folded, true);
  assert.equal(e1.hand.currentTurnSeat, 0);
  // seat 0 call, seat 2 check → sang flop, lượt đi tiếp mà không kẹt ở người đã úp
  e1.act(0, 'call');
  assert.equal(e1.hand.currentTurnSeat, 2);
  e1.act(2, 'check');
  assert.equal(e1.hand.street, 'flop');
  assert.ok([0, 2].includes(e1.hand.currentTurnSeat));
  // Ép úp seat 0 khi không đến lượt → chỉ còn seat 2 → kết thúc ván ngay
  const r3 = e1.forceFoldSeat(0);
  assert.equal(r3.handEnded, true);
  assert.equal(e1.hand, null);
  assert.equal(r3.result.winners[0].seat, 2);

  // B) Heads-up: ép úp người đang đến lượt → chỉ còn 1 người → kết thúc ván, trao pot
  const e2 = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  e2.startHand();
  const end = e2.forceFoldSeat(0);
  assert.equal(end.handEnded, true);
  assert.equal(e2.hand, null);
  assert.equal(end.result.street, 'fold');
  assert.equal(end.result.winners.length, 1);
  assert.equal(end.result.winners[0].seat, 1);
  assert.equal(e2.seats[1].stack, 1010); // 1000 - 20 + 30
  assert.equal(end.result.winners[0].revealed, false);

  // C) Ghế trống / đã fold / không còn ván → không làm gì, trả handEnded: false
  const e3 = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  e3.startHand();
  assert.equal(e3.forceFoldSeat(5).handEnded, false);
  const done = e3.act(0, 'fold'); // hết ván
  assert.equal(done.handEnded, true);
  assert.equal(e3.forceFoldSeat(0).handEnded, false);
  assert.equal(e3.forceFoldSeat(1).handEnded, false);
});

test('ván mới reset timedOutThisHand nhưng giữ chuỗi afkStrikes và nhãn afk', () => {
  const engine = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  engine.seats[0].afkStrikes = 1;
  engine.seats[0].afk = true;
  engine.seats[0].timedOutThisHand = true;
  engine.startHand();
  assert.equal(engine.seats[0].timedOutThisHand, false);
  assert.equal(engine.seats[0].afkStrikes, 1);
  assert.equal(engine.seats[0].afk, true);
  assert.equal(engine.seats[1].timedOutThisHand, false);
});

test('all-in ngắn hơn blind vẫn được xử lý và side pot chính xác', () => {
  const engine = makeEngine({ stacks: [200, 8, 200], blinds: [10, 20] });
  engine.startHand();
  // Dealer seat0, SB seat1 (chỉ còn 8 < SB 10 → all-in 8), BB seat2 20
  assert.equal(engine.seats[1].allIn, true);
  assert.equal(engine.seats[1].committed, 8);
  // seat0 call 20, seat2 check
  engine.act(0, 'call');
  engine.act(2, 'check');
  // Flop: seat2 (bên trái dealer) check, seat0 check
  engine.act(2, 'check');
  engine.act(0, 'check');
  engine.act(2, 'check');
  engine.act(0, 'check');
  engine.act(2, 'check');
  const end = engine.act(0, 'check');
  assert.equal(end.handEnded, true);
  const r = end.result;
  // seat1 chỉ góp 8 → main pot 24 (3 × 8); side pot 24 (seat0 + seat2 × 12)
  assert.deepEqual(r.pots.map((p) => p.amount), [24, 24]);
  assert.deepEqual(r.pots[0].eligible, [0, 1, 2]);
  assert.deepEqual(r.pots[1].eligible, [0, 2]);
  assert.equal(engine.seats.filter(Boolean).reduce((s, p) => s + p.stack, 0), 408);
});

test('kết quả ván có winners đầy đủ username/amountWon và mã ván handKey', () => {
  const engine = makeEngine({ stacks: [1000, 1000], blinds: [10, 20] });
  engine.startHand();
  const res = engine.act(0, 'fold');
  assert.equal(res.handEnded, true);
  const r = res.result;
  assert.ok(r.handKey, 'phải có mã ván duy nhất');
  assert.equal(r.winners.length, 1);
  const w = r.winners[0];
  assert.equal(w.seat, 1);
  assert.equal(w.username, 'p2');
  assert.equal(w.displayName, 'P2');
  assert.equal(w.amount, 30);
  assert.equal(w.amountWon, 30);
  assert.equal(typeof w.handName === 'string' || w.handName === null, true);
});

test('ván mới reset toàn bộ cờ all-in/fold/cược/nhãn của mọi người chơi (không kẹt ALL-IN)', () => {
  // 3 người: seat0/seat1 còn chip sau ván, seat2 all-in thua → ván 2 vẫn bắt đầu
  const engine = makeEngine({ stacks: [1000, 1000, 100], blinds: [10, 20] });
  const popOrder = [
    'As', 'Ks', 'Ah', // hole: seat1, seat2, seat0 (thứ tự chia từ SB)
    'Ac', 'Qs', 'Qh',
    '2c', '3d', '7h', '9s', 'Kd',
  ];
  engine.startHand({ deck: deckWithPopOrder(popOrder) });
  // seat0 raise 100, seat1 call, seat2 all-in (chỉ còn 80) → sang flop, A/B check hết board
  engine.act(0, 'raise', 100);
  engine.act(1, 'call');
  const allin = engine.act(2, 'allin');
  assert.equal(allin.handEnded, false);
  assert.equal(engine.hand.street, 'flop');
  assert.equal(engine.seats[2].allIn, true);
  let end = null;
  for (const seat of [1, 0, 1, 0, 1, 0]) end = engine.act(seat, 'check');
  assert.equal(end.handEnded, true);
  // Ngay sau khi kết thúc, cờ allIn/bet/committed/inHand đã được dọn
  for (const p of engine.seats.filter(Boolean)) {
    assert.equal(p.allIn, false);
    assert.equal(p.inHand, false);
    assert.equal(p.bet, 0);
    assert.equal(p.committed, 0);
  }

  // Ván 2: mọi cờ của ván trước phải được reset (folded/lastAction/allIn/bet/committed)
  const start2 = engine.startHand();
  assert.equal(start2.started, true);
  for (const p of engine.seats.filter(Boolean)) {
    assert.equal(p.allIn, false);
    assert.equal(p.folded, false);
    // lastAction chỉ được là nhãn blind mới (SB/BB), không sót 'allin'/'raise'/'call'/'fold' cũ
    assert.ok(p.lastAction === null || p.lastAction === 'SB' || p.lastAction === 'BB', `lastAction=${p.lastAction}`);
    assert.equal(p.inHand, p.stack > 0);
  }
  assert.equal(engine.seats[2].inHand, false, 'người hết chip không được chia bài');
  // Chỉ SB/BB đã đặt cược đầu ván, không sót cược cũ
  assert.equal(engine.totalPot(), 30);
  assert.ok(engine.hand.currentTurnSeat !== null);
  assert.equal(engine.getLegalActions(engine.hand.currentTurnSeat) !== null, true);
});
