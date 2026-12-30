# ♠ Poker Arena — Texas Hold'em Multiplayer Real-time

Web game **Poker Texas Hold'em** nhiều người chơi theo thời gian thực, giao diện tiếng Việt hiện đại (flat/vector, không pixel art), lấy cảm hứng từ chế độ Poker của [dautri.com](https://dautri.com/).

- **Người chơi**: đăng ký / đăng nhập (username hoặc email), hồ sơ + avatar + số dư chip + thống kê, sảnh chờ lọc bàn, tạo phòng công khai / riêng tư (mật khẩu), ngồi ghế + buy-in, chơi đủ 4 vòng cược, chat + emoji, lịch sử ván, bảng xếp hạng.
- **Quản trị**: trang `/admin` riêng, xem người chơi đang online + số dư + chip đang ngồi trên bàn, tìm kiếm, cộng / trừ / đặt lại chip kèm lý do, **audit log** đầy đủ (ai làm, cho ai, thay đổi bao nhiêu, trước → sau, lúc nào), khóa / mở khóa tài khoản, đặt lại mật khẩu, xem phòng đang mở.
- **Bảo mật**: server-authoritative hoàn toàn, RBAC kiểm tra ở server, không bao giờ gửi bài tẩy của người khác cho client, mật khẩu băm bcrypt, JWT có `token_version` để thu hồi phiên, CSP chặn script lạ, rate limit đăng nhập và chat.
- **Firebase**: SDK Firebase JS (cài bằng npm, đóng gói tự host tại `/vendor/firebase.bundle.js`) đã khởi tạo sẵn cho **Firebase Analytics** (project `poker-web-fac8b`, measurement ID `G-28FM9R0R6R`) và sẵn sàng mở rộng thêm Auth / Firestore.

> **Ghi chú quan trọng về dautri.com**: tại thời điểm thực hiện, trang `https://dautri.com/` **không có mục Poker** trong danh sách trò chơi (Domino, Elementia, Bowling, Caro, Cờ vua, Cờ tướng, Bi-a lỗ, Ô ăn quan, Ma Sói, Cờ Tỷ Phú, Khai Hoang, Bài bịp, Đảo Chính, Scoundrel, Bắn Tàu, Nối Từ, Lãnh Địa, Gián điệp, Cờ Cá Ngựa, Mèo Nổ, Hồ Sơ Mật, Loạn Triều, Họa Thánh, Bát Trận) và `/poker` trả về trang chủ. Vì vậy phần luật chơi và giao diện được xây theo **luật Texas Hold'em chuẩn** cùng phong cách game bài hiện đại. Nếu bạn có ảnh / mô tả màn hình Poker gốc, các điểm nên bổ sung để giống hệt gồm: mức blind & buy-in mặc định, tốc độ đồng hồ lượt, cách chia pot / rake, bộ avatar & chủ đề màu, âm thanh, và các chế độ đặc biệt (nếu có).

---

## 1. Công nghệ

| Thành phần | Lựa chọn | Ghi chú |
|---|---|---|
| Runtime | Node.js ≥ 22.5 (đã chạy thử với v26.13.0) | Dùng `node:sqlite` có sẵn, **không cần native addon** |
| Web server | Express 5 | REST API + serve tệp tĩnh |
| Real-time | Socket.IO 4 | Acknowledge callback cho mọi hành động |
| Database | SQLite (file `data/poker.db`, WAL) | Đồng bộ, transaction `BEGIN IMMEDIATE` cho giao dịch chip |
| Xác thực | JWT (`jsonwebtoken`) + `bcryptjs` | Token chứa `{ sub, tv }`; `tv` đối chiếu `users.token_version` |
| Frontend | HTML + CSS thuần + Vanilla JS (SPA, không build) | Namespace `window.I18n / UI / API / Cards / PokerTable / App` |
| Firebase | `firebase` 13.x (`firebase/app`, `firebase/analytics`) + `esbuild` (dev) | Bundle IIFE tự host `public/vendor/firebase.bundle.js`; build lại bằng `npm run build:firebase` |
| Test | `node --test` | 26 test: evaluator, engine, REST/Socket API |

Không có bước build frontend bắt buộc (bundle Firebase đã được build sẵn và commit trong `public/vendor/`), chỉ cần `npm install`. Chỉ chạy `npm run build:firebase` khi sửa `src-client/` hoặc nâng cấp Firebase.

---

## 2. Cấu trúc thư mục

```text
c0-baC-cham-com/
├── package.json
├── .env.example              # Mẫu biến môi trường (copy thành .env)
├── .gitignore                # Bỏ qua node_modules, data/, .env
├── README.md
├── data/                     # Sinh ra khi chạy (không commit)
│   ├── poker.db              # SQLite
│   └── .jwt-secret           # Chỉ sinh khi .env thiếu JWT_SECRET (dev)
├── src-client/               # Mã nguồn phía client cần đóng gói (Firebase SDK)
│   ├── firebase-config.js    # firebaseConfig (apiKey, authDomain, projectId, appId, measurementId…)
│   └── firebase-client.js    # Khởi tạo Firebase app + Analytics, track()/identify() → window.FirebaseClient
├── src/
│   ├── server.js             # Điểm khởi động: tự seed admin từ .env (nếu chưa có), listen
│   ├── app.js                # Khởi tạo Express + Socket.IO + CSP/security headers + routes
│   ├── config.js             # Đọc .env → object cấu hình
│   ├── db.js                 # Schema SQLite, prepared statements, transaction()
│   ├── auth.js               # bcrypt, JWT, requireAuth, requireAdmin, socketAuth, sanitizeUser
│   ├── rateLimit.js          # Rate limiter trong bộ nhớ (auth, chat)
│   ├── errors.js             # AppError
│   ├── util.js               # nowIso, parseInteger, cleanText, formatChips
│   ├── rooms.js              # RoomManager + Room: vòng đời phòng, ghế, buy-in, đồng hồ lượt, chat, mất kết nối
│   ├── sockets.js            # Đăng ký toàn bộ Socket.IO events
│   ├── seed-admin.js         # Script tạo / cấp quyền admin (npm run seed:admin)
│   ├── game/
│   │   ├── cards.js          # Bộ bài 52 lá, xáo trộn Fisher–Yates (crypto.randomInt)
│   │   ├── evaluator.js      # So bài 7 lá → chọn 5 lá tốt nhất, đủ 9 hạng + tie-breaker
│   │   ├── pots.js           # Tách main pot / side pot, hoàn tiền phần uncalled
│   │   └── engine.js         # PokerEngine: Dealer/SB/BB, 4 vòng cược, raise rule, showdown, split pot
│   └── routes/
│       ├── auth.js           # /api/auth/*
│       ├── player.js         # /api/rooms, /api/leaderboard, /api/history
│       └── admin.js          # /api/admin/* (toàn bộ đi qua requireAuth + requireAdmin)
├── public/
│   ├── index.html            # SPA chính (auth, lobby, bàn chơi)
│   ├── admin.html            # Trang quản trị riêng
│   ├── vendor/
│   │   └── firebase.bundle.js # Firebase SDK đã bundle (sinh bởi `npm run build:firebase`)
│   ├── css/
│   │   ├── base.css          # Biến màu, reset, nút, input, modal, toast, bài tây
│   │   ├── auth-lobby.css    # Màn đăng nhập + sảnh chờ
│   │   ├── table.css         # Bàn oval, ghế, action bar, side panel chat/lịch sử
│   │   ├── responsive.css    # Tablet, mobile, mobile landscape
│   │   └── admin.css         # Giao diện Admin Panel
│   └── js/
│       ├── i18n.js           # Từ điển tiếng Việt (dễ thêm ngôn ngữ)
│       ├── ui.js             # DOM helper, icon SVG, modal, confirm, toast
│       ├── api.js            # fetch wrapper + JWT + sự kiện api:unauthorized
│       ├── cards.js          # Render lá bài từ mã như "As", "Td" (hỗ trợ 4-color deck)
│       ├── table.js          # PokerTable: render bàn, ghế, bài, action bar, chat, lịch sử
│       ├── app.js            # App: auth, lobby, socket, modal buy-in, hồ sơ, phím tắt
│       └── admin.js          # Logic Admin Panel
└── tests/
    ├── evaluator.test.js     # So bài, tie-breaker, pots
    ├── engine.test.js        # Luật chơi: blind, vòng cược, all-in, side pot, split pot, timeout
    └── api.test.js           # REST + Socket end-to-end (auth, RBAC, admin, phòng, ván bài)
```

---

## 3. Kiến trúc & luồng hoạt động

```text
Trình duyệt (SPA)                    Node.js server
┌────────────────────┐   REST/JWT   ┌──────────────────────────────────────────┐
│ index.html / App   │◄────────────►│ Express: /api/auth /api/admin /api/...    │
│ admin.html / admin │              │   ├─ requireAuth → requireAdmin           │
│ table.js           │              │   └─ SQLite (users, rooms, hands, logs)   │
│                    │  Socket.IO   │ Socket.IO (socketAuth bằng JWT)           │
│                    │◄────────────►│   └─ RoomManager ── Room ── PokerEngine   │
└────────────────────┘              │         │  ├─ turnTimer / nextHandTimer   │
                                    │         │  ├─ graceTimers (mất kết nối)    │
                                    │         │  └─ serializeFor(viewer)         │
                                    └──────────────────────────────────────────┘
```

**Nguyên tắc cốt lõi**

1. **Server-authoritative**: client chỉ gửi ý định (`fold`, `check`, `call`, `raise`, `allin`, `amount`). Mọi kiểm tra lượt, số chip, mức tố tối thiểu, quyền hành động đều nằm trong `PokerEngine`; client không thể tự sửa pot / stack / bài.
2. **Trạng thái cá nhân hóa**: mỗi lần thay đổi, `room.serializeFor(userId)` được gọi riêng cho từng socket. Người chơi chỉ nhận:
   - bài tẩy của chính mình (`me.holeCards`),
   - bài tẩy của người khác **chỉ khi** họ lật ở Showdown (`revealed: true`, kèm `bestCards` 5 lá thắng để highlight).
   - `seats[i].holeCards` của người khác luôn là mảng rỗng (chỉ có `hasCards: true/false`).
3. **Tiền tệ tập trung ở `users.balance`**: khi ngồi vào bàn, tiền buy-in bị trừ khỏi `balance` và nằm trên `stack` của ghế. Khi đứng dậy / bị thu hồi ghế / rời bàn, toàn bộ `stack` được hoàn lại `balance`. Admin chỉ chỉnh `users.balance` (không chỉnh trực tiếp stack), nên không thể "đẻ" chip ảo vào giữa ván.
4. **Vòng đời một ván** (`src/game/engine.js`):
   - Đủ ≥ 2 người chơi hợp lệ (`stack > 0`, không `sittingOut`) → sau `START_DELAY_MS` (mặc định 2.5 giây) ván bắt đầu.
   - Dealer / SB / BB xoay vòng qua các ghế đang ngồi; heads-up (2 người) Dealer là SB và đi trước pre-flop, sau flop BB đi trước.
   - Pre-Flop → Flop → Turn → River → Showdown; mỗi vòng có `turnTimer` (`TURN_TIME_MS`, mặc định 30 giây), hết giờ tự động **Check nếu được phép, ngược lại Fold**.
   - Raise phải ≥ mức raise tối thiểu của vòng; all-in ngắn hơn không mở lại quyền tố cho người đã hành động.
   - Kết thúc ván: tính main pot + side pot (`computePots`), chia đều khi hòa (split pot, chip lẻ ưu tiên người gần bên trái Dealer), hoàn phần cược thừa (uncalled).
   - Ghi `hands` (summary JSON gồm board, players, winners, bestCards, handName…), cộng `total_hands` / `hands_won`, gửi tin nhắn hệ thống, hẹn ván kế sau `NEXT_HAND_DELAY_MS` (mặc định 5 giây).
5. **Mất kết nối**: socket disconnect → người chơi được giữ ghế tạm trong `DISCONNECT_GRACE_MS` (mặc định 60 giây); nếu đang trong ván sẽ **tự động fold** khi tới lượt; hết thời gian ân hạn mà chưa kết nối lại → tự đứng dậy, hoàn stack về `balance`.
6. **Rời bàn giữa ván**: bấm "Rời bàn" khi đang trong ván → đánh dấu `leaveAfterHand`, tự fold và rời ngay khi ván kết thúc (stack hoàn về `balance`).

---

## 4. Cơ sở dữ liệu (SQLite)

File: `data/poker.db` (đổi bằng `DB_PATH`). Bật `WAL`, `foreign_keys = ON`, `busy_timeout = 5000`.

### `users`

| Cột | Kiểu | Ghi chú |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | |
| `username` | TEXT UNIQUE COLLATE NOCASE | 3–20 ký tự `[a-zA-Z0-9_]` |
| `email` | TEXT UNIQUE COLLATE NOCASE | |
| `password_hash` | TEXT | bcrypt, không bao giờ trả ra client |
| `display_name` | TEXT | 2–24 ký tự |
| `avatar` | TEXT | 1 trong 16 avatar (`♠ ♥ ♦ ♣ 🦊 … ⚡`) |
| `role` | TEXT CHECK `('player','admin')` | Tách biệt quyền admin / người chơi |
| `balance` | INTEGER CHECK `>= 0` | Số dư chip khả dụng |
| `total_hands` | INTEGER | Tổng số ván đã tham gia |
| `hands_won` | INTEGER | Số ván thắng (dùng tính `winRate`) |
| `is_locked` | INTEGER 0/1 | Tài khoản bị khóa |
| `token_version` | INTEGER | Tăng mỗi lần đổi / reset mật khẩu, khóa tài khoản → thu hồi JWT cũ |
| `created_at`, `last_seen_at` | TEXT ISO | |

### `rooms`

| Cột | Kiểu | Ghi chú |
|---|---|---|
| `id` | INTEGER PK | Mã phòng |
| `name` | TEXT | 2–40 ký tự |
| `host_id` | INTEGER FK → `users.id` | Chủ bàn |
| `small_blind`, `big_blind` | INTEGER | `big_blind = 2 × small_blind`, tối đa 200.000 |
| `min_buyin`, `max_buyin` | INTEGER | `min_buyin ≥ big_blind`, `max_buyin ≤ 1e9` |
| `max_seats` | INTEGER CHECK 2–9 | |
| `password_hash` | TEXT NULL | bcrypt nếu là phòng riêng (4–32 ký tự) |
| `is_private` | INTEGER | 1 nếu có mật khẩu |
| `status` | TEXT CHECK `('waiting','active','closed')` | |
| `created_at`, `updated_at` | TEXT | |

> Phòng chơi (ghế, stack, pot, bài) được giữ **trong bộ nhớ** bởi `RoomManager`; bảng `rooms` lưu thông tin bền vững của phòng. Ván bài lưu ở `hands`; xem "Hạn chế đã biết".

### `hands`

| Cột | Kiểu | Ghi chú |
|---|---|---|
| `id` | INTEGER PK | |
| `room_id` | INTEGER FK → `rooms.id` ON DELETE CASCADE | |
| `hand_number` | INTEGER | Số ván trong phòng |
| `room_name` | TEXT | Lưu kèm để lịch sử không phụ thuộc phòng còn tồn tại |
| `summary` | TEXT (JSON) | `{ board, players:[{ userId, seat, displayName, holeCards, revealed, folded, committed, won, net, handName, bestCards }], winners:[…] }` |
| `pot` | INTEGER | Tổng pot |
| `board` | TEXT (JSON) | 5 lá bài chung |
| `started_at`, `ended_at` | TEXT ISO | |

### `balance_logs` (Audit Log)

| Cột | Kiểu | Ghi chú |
|---|---|---|
| `id` | INTEGER PK | |
| `admin_id` | INTEGER FK → `users.id` | Người thực hiện |
| `target_user_id` | INTEGER FK → `users.id` | Người nhận |
| `action` | TEXT CHECK `('add','subtract','set')` | |
| `amount` | INTEGER | **Delta thực tế** (sau − trước; luôn lưu delta, kể cả với `set`) |
| `balance_before`, `balance_after` | INTEGER | Số dư trước / sau |
| `reason` | TEXT | Bắt buộc ≥ 2 ký tự |
| `created_at` | TEXT ISO | |

Index: `hands(room_id, id DESC)`, `balance_logs(target_user_id, id DESC)`, `balance_logs(created_at DESC)`, `users(balance DESC)`.

---

## 5. REST API

Tất cả route (trừ `/api/auth/register`, `/api/auth/login`, `/api/health`) yêu cầu header `Authorization: Bearer <token>`. Lỗi trả về dạng `{ error: "Thông báo tiếng Việt", code?: "MA_LỖI" }`.

### Công khai / Xác thực

| Method | Đường dẫn | Body | Mô tả |
|---|---|---|---|
| GET | `/api/health` | – | Kiểm tra sống |
| POST | `/api/auth/register` | `{ username, email, password, displayName?, avatar? }` | Tạo tài khoản `player`, nhận `STARTING_CHIPS`; trả `{ token, user }` |
| POST | `/api/auth/login` | `{ identifier, password }` | `identifier` là username **hoặc** email; trả `{ token, user }` |
| GET | `/api/auth/me` | – | Hồ sơ hiện tại |
| PATCH | `/api/auth/me` | `{ displayName?, avatar? }` | Cập nhật hồ sơ |
| POST | `/api/auth/me/password` | `{ currentPassword, newPassword }` | Đổi mật khẩu, tăng `token_version`, trả token mới |

Rate limit auth: 40 request / 5 phút / IP.

### Người chơi (đã đăng nhập)

| Method | Đường dẫn | Mô tả |
|---|---|---|
| GET | `/api/rooms` | Danh sách phòng đang mở (không gồm mật khẩu / hash) |
| POST | `/api/rooms` | Tạo phòng: `{ name, smallBlind, bigBlind, maxSeats, minBuyIn, maxBuyIn, password? }` |
| GET | `/api/leaderboard?limit=` | Xếp hạng người chơi theo `balance` (kèm `totalHands`, `handsWon`, `winRate`) |
| GET | `/api/history?roomId=&limit=` | Lịch sử ván **của chính mình**; bài tẩy đối thủ bị ẩn nếu không được lật |

### Quản trị (bắt buộc `role = 'admin'`)

| Method | Đường dẫn | Body | Mô tả |
|---|---|---|---|
| GET | `/api/admin/stats` | – | `{ totalUsers, totalPlayers, lockedPlayers, onlinePlayers, totalChips, totalHands, totalVolume, activeRooms }` |
| GET | `/api/admin/users?search=` | – | Tìm theo username / email / tên hiển thị / ID; kèm `online`, `seatedStack` |
| POST | `/api/admin/users/:id/balance` | `{ action: 'add'\|'subtract'\|'set', amount, reason }` | Chỉnh số dư trong transaction, ghi `balance_logs`, phát `account:update` cho người chơi |
| GET | `/api/admin/logs?search=&limit=` | – | Audit log (join tên admin + người nhận), mới nhất trước |
| PATCH | `/api/admin/users/:id/lock` | `{ locked: boolean }` | Khóa / mở khóa; khóa → ngắt mọi socket, tăng `token_version`; không thể tự khóa mình |
| POST | `/api/admin/users/:id/reset-password` | `{ newPassword }` | Đặt lại mật khẩu, tăng `token_version`, ngắt phiên cũ |
| GET | `/api/admin/rooms` | – | Danh sách phòng đang mở: ghế, stack, pot, lượt hiện tại, số ván… |

Giới hạn điều chỉnh chip: `amount` nguyên không âm ≤ 1.000.000.000; số dư sau điều chỉnh ≤ 1.000.000.000.000; `add`/`subtract` phải > 0; không cho số dư âm; không ghi log nếu số dư không đổi (`NO_CHANGE`).

---

## 6. Socket.IO

Xác thực trong handshake: `io(url, { auth: { token } })`. Token sai / hết hạn / bị thu hồi → `connect_error` (`UNAUTHORIZED`); tài khoản bị khóa → `LOCKED`. Mọi sự kiện client gửi lên đều có callback ack `{ ok: true, ... }` hoặc `{ ok: false, error, code }`.

### Client → Server

| Event | Payload | Ack / Mô tả |
|---|---|---|
| `room:subscribe` | `{ roomId, password? }` | `{ ok, state, chat }` — vào phòng (kiểm tra mật khẩu phòng riêng) |
| `room:leave` | `{ roomId }` | Rời phòng; nếu đang trong ván → hẹn rời sau ván |
| `room:sit` | `{ roomId, buyIn, seatIndex? }` | Ngồi ghế trống (chỉ định hoặc tự chọn), trừ `balance` → `stack` |
| `room:stand` | `{ roomId }` | Đứng dậy, hoàn stack về `balance` (trong ván → sau khi ván kết thúc) |
| `game:action` | `{ roomId, action: 'fold'\|'check'\|'call'\|'raise'\|'allin', amount? }` | Thực hiện hành động; `amount` là **tổng mức cược muốn nâng tới** (raise-to) với `raise` |
| `chat:send` | `{ roomId, text }` | Chat trong phòng (tối đa 240 ký tự, cooldown 450 ms) |
| `room:sync` | `{ roomId }` | Gửi lại `room:state` (dùng khi tab quay lại foreground) |

### Server → Client

| Event | Gửi cho | Nội dung |
|---|---|---|
| `room:state` | Từng socket trong phòng | Trạng thái phòng **cá nhân hóa** theo viewer: `room`, `seats`, `hand` (street, pot, board, currentBet, turnDeadline, dealer/sb/bb), `me` (seat, holeCards, handHint, isTurn, legalActions), `lastResult`, `serverTime`… |
| `room:chat` | Cả phòng | `{ type: 'user'\|'system', userId?, displayName?, avatar?, text, ts }` |
| `lobby:update` | Tất cả client đang online | Danh sách phòng mới nhất (cập nhật sảnh chờ) |
| `account:update` | `user:<id>` | Hồ sơ / số dư mới (admin chỉnh chip, mở khóa, hoàn tiền…) |
| `account:locked` | `user:<id>` | Tài khoản bị khóa hoặc mật khẩu bị reset → client buộc đăng nhập lại |

### `me.legalActions` (khi tới lượt)

`{ canFold, canCheck, canCall, callAmount, toCall, canRaise, minRaise, minRaiseTo, maxRaiseTo, canAllIn, allInIsCall, pot, currentBet, stack }` — frontend dùng đúng các cờ này để bật/tắt nút và giới hạn slider tố.

---

## 7. Bảo mật — Security Rules & Middleware

### Xác thực & phân quyền

| Lớp | Cơ chế | Tệp |
|---|---|---|
| Mật khẩu | băm bcrypt (10 rounds), không lưu plaintext; so sánh với hash giả khi user không tồn tại để giảm lộ thông tin qua thời gian phản hồi | `src/auth.js`, `src/routes/auth.js` |
| JWT | `{ sub: userId, tv: token_version }`, hạn `JWT_EXPIRES_IN` (mặc định 7d); **mỗi request / mỗi handshake socket đều đọc lại user từ DB** | `src/auth.js` |
| Thu hồi phiên | Đổi mật khẩu, admin reset mật khẩu, khóa / mở khóa → `token_version + 1` ⇒ mọi token cũ bị từ chối; reset / khóa còn chủ động ngắt socket | `src/routes/auth.js`, `src/routes/admin.js` |
| `requireAuth` | Bắt buộc `Authorization: Bearer`, token hợp lệ, `tv` khớp, tài khoản không bị khóa; gắn `req.user` (row DB) | `src/auth.js` |
| `requireAdmin` | `req.user.role === 'admin'`; áp dụng cho **toàn bộ** `/api/admin` qua `router.use(requireAuth, requireAdmin)` | `src/routes/admin.js` |
| `socketAuth` | Middleware `io.use` — kiểm tra token, `tv`, `is_locked` trước khi kết nối | `src/auth.js`, `src/sockets.js` |
| Kiểm tra phòng | Mọi sự kiện game (`room:sit`, `game:action`, `chat:send`…) đều qua `requireCurrentRoom` — socket chỉ thao tác được phòng mình đã subscribe | `src/sockets.js` |
| Quyền hành động | `PokerEngine` kiểm tra đúng lượt, đúng ghế, action hợp lệ, đủ chip, mức raise tối thiểu | `src/game/engine.js` |
| Client admin | `admin.html`/`admin.js` chỉ là UI; nếu token không phải admin thì xóa phiên + báo lỗi; quyền thực sự do server quyết định | `public/js/admin.js` |

### Không lộ bài tẩy

- `Room.serializeFor(userId)` là **nơi duy nhất** tạo payload trạng thái bàn. Với ghế của người khác: `holeCards: []` (chỉ `hasCards`), trừ khi `revealed === true` lúc Showdown.
- `GET /api/history` ẩn `holeCards` của người khác nếu họ không lật bài.
- `lastResult` chỉ chứa bài đã lật; người thắng do đối thủ fold không bị lộ bài.
- Khi ván đang diễn ra, `room:state` gửi cho người đã fold cũng không chứa bài tẩy của người còn lại.

### Tiền tệ & toàn vẹn dữ liệu

- Mọi thay đổi số dư (buy-in, cash-out, admin chỉnh chip) chạy trong `transaction()` (`BEGIN IMMEDIATE` … `COMMIT` / `ROLLBACK`).
- Admin chỉnh chip: kiểm tra `amount` nguyên, giới hạn trên, `reason ≥ 2 ký tự`, không âm, `NO_CHANGE`; ghi `balance_logs` **cùng transaction** với cập nhật `users.balance`.
- Không thể tự khóa chính mình; seed admin không có mật khẩu mặc định hardcode.
- Client không bao giờ nhận `password_hash`, `password_hash` phòng, `token_version`.

### HTTP headers & CSP (`src/app.js`)

```text
Content-Security-Policy: default-src 'self';
  script-src 'self' https://www.googletagmanager.com;
  style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
  font-src 'self' https://fonts.gstatic.com data:;
  img-src 'self' data: https://*.google-analytics.com https://*.googletagmanager.com;
  connect-src 'self' ws: wss: https://*.googleapis.com https://*.google-analytics.com
               https://*.analytics.google.com https://*.googletagmanager.com
               https://firebaselogging-pa.googleapis.com https://*.firebaseio.com
               wss://*.firebaseio.com https://*.firebaseapp.com;
  object-src 'none'; base-uri 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: same-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

- `script-src` chỉ cho phép script cùng origin (kể cả `/vendor/firebase.bundle.js`) và `https://www.googletagmanager.com` (script `gtag/js` mà Firebase Analytics tự chèn). **Không có inline script, không `onclick`**; mọi handler gắn bằng `addEventListener`/event delegation. Mọi chuỗi người dùng (tên, chat, lý do, tên phòng) được escape HTML trước khi chèn vào DOM (`UI.esc`).
- `connect-src` mở đúng các domain Firebase / Google Analytics cần thiết (cấu hình động, Installations, thu thập sự kiện GA4). Nếu bổ sung Firebase Auth (đăng nhập Google popup) cần thêm `frame-src https://*.firebaseapp.com https://accounts.google.com`; nếu dùng Firestore/Realtime Database thì các domain `*.googleapis.com`, `*.firebaseio.com` đã được mở sẵn.
- `X-Powered-By` bị tắt; JSON body giới hạn 100 KB; Socket.IO `maxHttpBufferSize = 100 KB`; CORS Socket.IO tắt (`origin: false`).
- Rate limit: auth 40 req / 5 phút / IP; chat cooldown 450 ms / người; độ dài chat ≤ 240 ký tự; tên phòng ≤ 40, lý do ≤ 200, tìm kiếm ≤ 80 ký tự.

### Checklist kiểm thử bảo mật thủ công

- [x] Người chơi thường gọi `/api/admin/*` → `403`.
- [x] Chưa đăng nhập gọi API người chơi → `401`.
- [x] Khóa tài khoản → token cũ bị từ chối, socket bị ngắt, không đăng nhập lại được.
- [x] Reset mật khẩu → phiên cũ bị ngắt, mật khẩu cũ không dùng được, mật khẩu mới dùng được.
- [x] Chỉnh chip âm / vượt số dư / thiếu lý do / không đổi → bị từ chối, không ghi log rác.
- [x] Người chơi B không nhận được `holeCards` của người chơi A trong `room:state` hay `/api/history`.
- [x] Hết giờ lượt → tự check nếu được phép, ngược lại fold.
- [x] Mất kết nối quá thời gian ân hạn → tự rời ghế, hoàn tiền.

---

## 8. Cài đặt & chạy

### Yêu cầu

- Node.js **≥ 22.5** (khuyến nghị 24/26) vì dùng `node:sqlite`.
- npm ≥ 10.

### Các bước

```bash
# 1. Cài dependency
npm install

# 2. Tạo file cấu hình
copy .env.example .env        # Windows (PowerShell: Copy-Item .env.example .env)

# 3. Mở .env, đặt JWT_SECRET dài ≥ 32 ký tự và ADMIN_PASSWORD mạnh
#    (xem bảng biến môi trường bên dưới)

# 4. Tạo tài khoản admin đầu tiên (một trong hai cách)
npm run seed:admin
# hoặc: server tự tạo admin từ .env nếu chưa có admin nào khi khởi động lần đầu

# 5. Chạy
npm start          # production / chạy thường
npm run dev        # tự khởi động lại khi sửa file (node --watch)
```

Mở trình duyệt:

- Người chơi: <http://localhost:3000>
- Quản trị: <http://localhost:3000/admin>

### Biến môi trường (`.env`)

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `PORT` | `3000` | Cổng HTTP |
| `HOST` | `0.0.0.0` | Địa chỉ bind (dùng `0.0.0.0` để chơi trong LAN) |
| `NODE_ENV` | `development` | |
| `JWT_SECRET` | tự sinh → `data/.jwt-secret` | **Bắt buộc đặt cố định khi production** |
| `JWT_EXPIRES_IN` | `7d` | Hạn token |
| `DB_PATH` | `data/poker.db` | Đường dẫn SQLite |
| `DATA_DIR` | `data/` | Thư mục dữ liệu |
| `STARTING_CHIPS` | `100000` | Chip tặng khi đăng ký |
| `TURN_TIME_MS` | `30000` | Thời gian mỗi lượt (tối thiểu 5000) |
| `DISCONNECT_GRACE_MS` | `60000` | Giữ ghế tạm khi mất kết nối |
| `NEXT_HAND_DELAY_MS` | `5000` | Nghỉ giữa hai ván |
| `START_DELAY_MS` | `2500` | Chờ trước khi bắt đầu ván khi đủ người |
| `BCRYPT_ROUNDS` | `10` | Độ mạnh băm mật khẩu |
| `ADMIN_USERNAME` / `ADMIN_EMAIL` / `ADMIN_DISPLAY_NAME` | `admin` / `admin@poker.local` / `Quản trị viên` | Dùng cho seed |
| `ADMIN_PASSWORD` | (trống) | Mật khẩu admin cho seed / tự seed lần đầu; **không commit** |

### Tạo / đặt lại Admin

```bash
# Dùng giá trị trong .env (nếu ADMIN_PASSWORD trống sẽ tự sinh mật khẩu mạnh và in ra 1 lần)
npm run seed:admin

# Hoặc truyền tham số trực tiếp (không cần lưu mật khẩu vào .env)
npm run seed:admin -- --username admin --email admin@poker.local --password "MatKhauRatManh!2026" --name "Quản trị viên"
```

- Nếu username đã tồn tại: nâng cấp thành `admin`, cập nhật mật khẩu, mở khóa, tăng `token_version` (đá mọi phiên cũ).
- Không có mật khẩu admin mặc định nào trong mã nguồn.
- Cấu hình local hiện tại trong `.env` (không commit): đăng nhập `/admin` bằng **`admin` / `Adm-k1VIthnjFhd1!9`** — hãy đổi bằng `npm run seed:admin -- --password "..."` hoặc đổi trong trang hồ sơ trước khi dùng thật.

### Chơi thử nhanh (1 máy)

1. Đăng ký tài khoản A → sảnh → **Tạo bàn mới** (ví dụ blind 25/50, 6 ghế) → vào bàn → bấm ghế trống → xác nhận buy-in.
2. Mở cửa sổ ẩn danh / trình duyệt khác, đăng ký tài khoản B → **Vào bàn** theo mã phòng → ngồi ghế → chờ 2.5 giây, ván bắt đầu.
3. Có thể dùng 2 cửa sổ cạnh nhau để thấy đồng bộ thời gian thực (lượt, pot, chat, showdown highlight 5 lá thắng).

### Phím tắt bàn chơi

- `F`: Fold (khi tới lượt)
- `C`: Check / Call (khi tới lượt)
- `Esc`: đóng modal

### Tùy chọn hiển thị

- **4-color deck**: bật/tắt trong menu người dùng (lưu `localStorage.poker_fourcolor`).
- **Chat nhanh**: các nút emoji sẵn trong tab Chat của bảng bên phải.

---

## 9. Firebase (SDK + Analytics)

Dự án dùng **Firebase JS SDK cài bằng npm** (`firebase` 13.x), không dùng `<script>` CDN của gstatic — SDK được `esbuild` đóng gói thành một file IIFE tự host để tuân thủ CSP `script-src 'self'`.

| Thành phần | Vai trò |
|---|---|
| `src-client/firebase-config.js` | `firebaseConfig` của project `poker-web-fac8b` (các khoá web là công khai theo thiết kế của Firebase) |
| `src-client/firebase-client.js` | Khởi tạo `initializeApp(firebaseConfig)`, bật Analytics qua `getAnalytics(app)` (có kiểm tra `isSupported()`), gắn `window.FirebaseClient` |
| `public/vendor/firebase.bundle.js` | Bundle đã build sẵn (~56 KB, minified), được nạp bằng `<script src="/vendor/firebase.bundle.js" defer>` trong cả `index.html` và `admin.html` |

### Build lại bundle

```bash
npm run build:firebase
# tương đương: esbuild src-client/firebase-client.js --bundle --minify --format=iife
#              --target=es2020 --legal-comments=eof --outfile=public/vendor/firebase.bundle.js
```

Chỉ cần chạy lại lệnh này khi sửa `src-client/` hoặc nâng cấp `firebase`; khi triển khai production chỉ cần file bundle đã build (không cần `esbuild`).

### API trong trang (`window.FirebaseClient`)

| Hàm / thuộc tính | Mô tả |
|---|---|
| `isReady()` / `isAnalyticsReady()` | Firebase app / Analytics đã khởi tạo xong chưa |
| `track(event, params)` | Gửi sự kiện Analytics (an toàn, không ném lỗi, không chặn game) |
| `identify(userId)` | Gắn `user_id` (ID số, không phải PII) vào Analytics; `identify(null)` khi đăng xuất |
| `app`, `analytics`, `config` | Instance gốc của Firebase để dùng thêm sản phẩm khác |

### Sự kiện đang được gửi

| Sự kiện | Nơi phát | Tham số |
|---|---|---|
| `screen_view` | `App.setView` (auth / lobby / table) | `screen_name` |
| `login`, `sign_up`, `logout` | Đăng nhập / đăng ký / đăng xuất | `method` |
| `join_room` | Vào bàn thành công | `room_id`, `is_private`, `max_seats`, `big_blind` |
| `create_room` | Tạo bàn thành công | `max_seats`, `big_blind`, `is_private` |
| `sit_down` | Ngồi ghế + buy-in thành công | `room_id`, `buy_in`, `seat_index` |
| `admin_login`, `admin_adjust_balance` | Admin Panel | `method` / `action`, `amount` |

### Tắt thu thập Analytics

- Thêm `?noanalytics` vào URL (ví dụ `http://localhost:3000/?noanalytics`), hoặc
- Chạy `localStorage.setItem('poker_analytics', 'off')` rồi tải lại trang (xoá bằng `localStorage.removeItem('poker_analytics')`).

### Kiểm chứng đã thực hiện

- Trên `index` và `/admin`: `FirebaseClient.isReady() === true`, `isAnalyticsReady() === true`, script `gtag/js?id=G-28FM9R0R6R` được tải, không có lỗi CSP / console.
- Request mạng thực tế: `GET firebase.googleapis.com/.../webConfig` → 200, `POST firebaseinstallations.googleapis.com/.../installations` → 200, `POST www.google-analytics.com/g/collect` → 204 (kèm `tid=G-28FM9R0R6R` và sự kiện thử `en=smoke_test`).

### Thêm sản phẩm Firebase khác (Auth, Firestore…)

1. Cài thêm gói (đã có sẵn trong `firebase`): `import { getAuth } from 'firebase/auth'` hoặc `import { getFirestore } from 'firebase/firestore'` trong `src-client/firebase-client.js`.
2. Khởi tạo, gắn vào `window.FirebaseClient` rồi chạy `npm run build:firebase`.
3. Mở CSP tương ứng trong `src/app.js` (xem mục 7) và bật sản phẩm + viết **Security Rules** trong Firebase Console trước khi dùng thật.
4. Lưu ý: game hiện xác thực bằng JWT + SQLite tự host; Firebase đang được dùng cho Analytics. Nếu muốn chuyển hẳn Auth / dữ liệu sang Firebase, cần thiết kế thêm phần đồng bộ user, chip và luật chơi phía server.

---

## 10. Kiểm thử

```bash
npm test
```

Kết quả hiện tại: **26/26 pass**.

| Tệp | Nội dung |
|---|---|
| `tests/evaluator.test.js` | Nhận diện 9 hạng tay bài, sảnh A-2-3-4-5, kicker / đôi phụ, chọn 5/7 lá, mô tả tiếng Việt, `computePots` (main/side pot, tiền người fold) |
| `tests/engine.test.js` | Dealer/SB/BB xoay vòng (kể cả heads-up), fold thắng pot, side pot + uncalled, split pot + odd chip, short all-in không mở lại quyền tố, raise tối thiểu, `autoAct` timeout, điều kiện chia bài, xáo trộn 52 lá |
| `tests/api.test.js` | Đăng ký / đăng nhập, RBAC admin, chỉnh chip + audit log + realtime `account:update`, tạo phòng riêng + chat, buy-in + chia bài + ẩn bài đối thủ + fold, stand giữa ván, timeout / disconnect auto-fold, khóa + reset mật khẩu |

---

## 11. Hạn chế đã biết & Roadmap

- **Trạng thái bàn nằm trong bộ nhớ**: nếu server khởi động lại giữa chừng, các phòng đang mở và stack đang đặt trên bàn không được khôi phục (số dư đã trừ khi buy-in sẽ không tự hoàn). Hướng nâng cấp: lưu snapshot stack theo ghế vào DB và hoàn tiền khi khởi động lại.
- **Một tiến trình đơn**: phù hợp 1 server; muốn scale ngang cần Redis adapter cho Socket.IO và chuyển trạng thái phòng ra store dùng chung.
- **Chưa có bot AI**: đã thiết kế trường `isBot` trong ghế nhưng chưa có bot tham gia; có thể bổ sung sau.
- **Chưa có rake / giải đấu / multi-table**: mỗi người chơi ngồi 1 bàn tại một thời điểm (subscribe phòng mới sẽ rời phòng cũ).
- **Quên mật khẩu**: chưa có email reset; admin dùng chức năng "Đặt lại MK" trong Admin Panel.
- **i18n**: hiện có tiếng Việt trong `public/js/i18n.js`; chuỗi trong `table.js`, `app.js`, `admin.js` viết trực tiếp — khi cần đa ngôn ngữ có thể chuyển dần vào `I18n.t()`.
- **Avatar** dùng emoji / ký hiệu bài; có thể thay bằng bộ ảnh vector nếu muốn.
- **HTTPS/WSS**: khi triển khai production nên đặt sau reverse proxy (Nginx/Caddy) có TLS; nhớ đặt `JWT_SECRET` cố định và `NODE_ENV=production`.
- **So bài**: đã hỗ trợ đủ High Card → Royal Flush, tie-breaker, split pot, odd chip; chưa có "rabbit hunt" hay hiển thị equity %.

---

## 12. Đẩy mã nguồn lên GitHub

Repository: <https://github.com/Thahv-code/Poker-web> (nhánh `main`).

```bash
git init
git branch -M main
git remote add origin https://github.com/Thahv-code/Poker-web.git   # nếu chưa có remote
git add -A
git commit -m "Poker Arena: Texas Hold'em multiplayer + Admin Panel + Firebase Analytics"
git push -u origin main
```

- `.gitignore` đã loại trừ `node_modules/`, `data/` (DB + `.jwt-secret`), `.env` (JWT secret, mật khẩu admin) và `*.log` — **không bao giờ commit `.env`**.
- `public/vendor/firebase.bundle.js` được commit để server chạy ngay sau `npm install` mà không cần build lại.
- `firebaseConfig` trong `src-client/firebase-config.js` là khoá công khai của ứng dụng web Firebase; không đặt server key hay mật khẩu vào đó.
- Trước khi đưa bản demo lên Internet: đổi mật khẩu admin (`npm run seed:admin -- --password "..."`), đặt `JWT_SECRET` cố định, `NODE_ENV=production`, chạy sau HTTPS reverse proxy, và giới hạn Firebase Authorized domains trong Firebase Console (thêm domain thật của bạn).

---

## 13. Ghi chú vận hành

- Dữ liệu local: `data/poker.db`.
- Nếu muốn reset sạch: dừng server, xóa `data/poker.db*`, chạy lại `npm start` (server tự tạo admin từ `.env`) hoặc `npm run seed:admin`.
- Log server in ra cổng, URL admin, đường dẫn DB khi khởi động.
- Tắt server: `Ctrl + C` (xử lý `SIGINT`/`SIGTERM`, đóng room manager + Socket.IO + HTTP server).
