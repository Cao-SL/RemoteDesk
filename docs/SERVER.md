# 服务器配置

全部通过环境变量设置。直接运行：`node dist/server/server.mjs`（只需 Node 22.18+，不需要 `node_modules`）。

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `BIND` | `8443` / 全部地址 | 网页和信令监听 |
| `PUBLIC_HOST` | 客户端访问时用的主机名 | 下发给客户端的 STUN/TURN 主机名 |
| `EXTERNAL_IP` | 自动检测网卡 | 中转使用的公网 IPv4。云服务器网卡通常只有内网 IP，**必须手动设置** |
| `ACCESS_KEY` | 无 | 客户端必须提供的访问密钥，防止他人盗用中转 |
| `TLS_CERT` / `TLS_KEY` | 自签名 | 证书和私钥路径，更新后一小时内自动重载 |
| `TLS` | 开 | `off` 表示由前置反向代理负责 HTTPS，不要直接暴露到公网 |
| `TRUST_PROXY` | 关 | 从 `X-Forwarded-For` 取客户端 IP，仅在反向代理后面开启 |
| `DATA_DIR` | `./data` | 设备码表、TURN 密钥、自签名证书。**请备份**，丢失后所有设备码会变 |
| `RELAY` | 开 | `off` 关闭内置 STUN/TURN |
| `TURN_PORT` / `TURNS_PORT` | `3478` / `5349` | TURNS 仅在设置了 `TLS_CERT` 时启用 |
| `RELAY_MIN_PORT` / `RELAY_MAX_PORT` | `49160` / `49659` | 中转 UDP 端口范围 |
| `RELAY_MAX_MBPS` | `50` | 每条中转每个方向的带宽上限 |
| `RELAY_MAX_ALLOCATIONS` | `400` | 中转分配总数上限 |
| `RELAY_ALLOW_PRIVATE` | 关 | 允许中转到内网地址。公网服务器不要打开 |
| `EXTRA_STUN` | 无 | 额外 STUN，逗号分隔 |
| `EXTERNAL_TURN_URLS` + `TURN_SECRET` | 无 | 改用外部 coturn（`use-auth-secret` 模式），此时内置中转关闭 |
| `MAX_CONN_PER_IP` | `60` | 单 IP 最大信令连接数 |
| `ALLOWED_ORIGINS` | 无 | 额外允许的网页来源 |

用 Docker 部署时 TLS 由 Caddy 处理，内置 TURNS 不启用；若用户所在网络只放行 443，请改用带证书的 `TLS_CERT` 方式，或使用外部 coturn。

内置中转是单进程 Node 实现，适合个人和小团队；大规模使用请接外部 coturn。
