# Poker Arena — backend Node.js (Express + Socket.IO + SQLite node:sqlite)
# Dùng cho Render / Railway / Fly.io / VPS / Docker bất kỳ.
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app

# Cài dependencies production (gồm firebase-admin cho RTDB, firebase cho bundle client đã build sẵn)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Mã nguồn server + frontend tĩnh (đã gồm public/vendor/firebase.bundle.js & socket.io.min.js)
COPY src ./src
COPY public ./public

# Thư mục dữ liệu SQLite — mount persistent disk/volume vào /data khi deploy
RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
