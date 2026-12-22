FROM node:22-slim
WORKDIR /app
COPY package.json server.mjs ./
RUN npm install --omit=dev
# 可选：把编译好的 terracotta-server 放进 /usr/local/bin/terracotta-server 即可自动生成标准 U/XXXX-XXXX-XXXX-XXXX 陶瓦联机码
ENV PORT=8787
EXPOSE 8787
CMD ["node", "server.mjs"]
