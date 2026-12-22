# Sunrise Terracotta Bridge（陶瓦互通桥接服务）

将浏览器内运行的 **Quartz Sunrise 26.3 Web** 单人世界通过 WebSocket 反向隧道暴露给 **Terracotta（陶瓦联机 / EasyTier + Scaffolding）**，生成标准 `U/XXXX-XXXX-XXXX-XXXX` 联机码，让 **HMCL / PCL / 陶瓦桌面端** 好友直接加入你在浏览器里开的世界。

## 快速启动

```bash
cd tools/terracotta-bridge
npm install
# 可选：将 terracotta-server 放到 PATH 或通过 TERRACOTTA_BIN 指定路径
# TERRACOTTA_BIN=/path/to/terracotta-server BRIDGE_TOKEN=mysecret npm start
npm start
```

配合 Caddy / Nginx / Cloudflare Tunnel 挂上 HTTPS (`wss://your-domain/ws`) 后，在 Quartz Sunrise Web 的 **「陶瓦联机」** 页面填入该地址即可。

## 环境变量
- `PORT`: 监听端口（默认 `8787`）
- `BRIDGE_TOKEN`: 可选访问令牌（前端填入相同令牌后通过 `?token=...` 鉴权）
- `TERRACOTTA_BIN`: `terracotta-server` 或 `terracotta` 可执行文件路径（留空则自动探测 PATH，未安装时自动回退直连 TCP 隧道）
- `PUBLIC_HOST`: 可选公网域名/IP，用于回退直连模式显示连接地址
