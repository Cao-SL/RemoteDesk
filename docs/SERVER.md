# 服务器配置

全部通过环境变量设置。直接运行：`node dist/server/server.mjs`（只需 Node 22.18+，不需要 `node_modules`）。

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `BIND` | `8443` / 全部地址 | 网页和信令监听 |
| `PUBLIC_HOST` | 客户端访问时用的主机名 | 下发给客户端的 STUN/TURN 主机名 |
| `EXTERNAL_IP` | 自动检测网卡 | 中转使用的公网 IPv4。云服务器网卡通常只有内网 IP，**必须手动设置** |
| `PUBLIC_URL` | 按 `PUBLIC_HOST` 推断 | 用户访问网页的完整地址，只用来打印管理员设置链接 |
| `TLS_CERT` / `TLS_KEY` | 自签名 | 证书和私钥路径，更新后一小时内自动重载 |
| `TLS` | 开 | `off` 表示由前置反向代理负责 HTTPS，不要直接暴露到公网 |
| `TRUST_PROXY` | 关 | 从 `X-Forwarded-For` 取客户端 IP，仅在反向代理后面开启 |
| `DATA_DIR` | `./data` | 账号、设备码表、TURN 密钥、自签名证书。**请备份**，丢失后账号要重建，设备码会变 |
| `BACKUP_DIR` | `DATA_DIR/backups` | 每日备份的位置，最好放到另一块盘 |
| `UPDATE_DIR` | `DATA_DIR/updates` | 桌面端更新包，见下面的“推送更新” |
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

## 账号

```bash
node dist/server/server.mjs --setup-link   # 使用与服务相同的 DATA_DIR；服务可以保持运行
```

打印管理员的设置链接，24 小时内有效，只能用一次。第一次使用时创建名为 `admin` 的管理员，以后使用则是重设管理员密码。能执行这条命令的人等于能管理所有账号。

- 其他账号都由管理员在网页的“账号管理”里创建，没有自助注册。邀请和重设密码的链接 7 天内有效，只能用一次。
- 电脑数只计桌面端。浏览器登录 60 天不用自动失效，桌面端 400 天。
- 中转流量记在被控电脑所属的账号上，按服务器所在时区的自然月统计。每个字节只记一次，服务器网卡的实际流量（进加出）约为两倍。用完后不再提供中转，直连不受影响。
- 改用外部 coturn 时，中转流量不经过本程序，无法统计和限额。
- 从 1.0 升级：`ACCESS_KEY` 已取消，旧版客户端会提示版本不一致，需要安装新版。设备码保持不变。

## 备份与恢复

账号、设备码和密钥每天自动备份一份，保留 30 份。管理员也可以在网页的“账号管理”里下载，需要再次输入密码。备份里有密码的摘要和两步验证密钥，请妥善保管。

恢复时先停止服务，再执行：

```bash
node dist/server/server.mjs --restore latest      # 或写某个备份文件的路径
```

## 推送更新

把 `release/update` 里的 `win.json` 和安装包放进 `UPDATE_DIR`，先放安装包，后放 `win.json`。不用重启。已登录的桌面端每 6 小时检查一次，在电脑空闲且没有远程连接时安装。撤回就删掉 `win.json`。

服务器只负责存放：更新包由发布者的私钥签名，被人替换了也装不上。每台电脑每次更新下载约 100 MB，流量计入服务器。

## 其他

用 Docker 部署时 TLS 由 Caddy 处理，内置 TURNS 不启用；若用户所在网络只放行 443，请改用带证书的 `TLS_CERT` 方式，或使用外部 coturn。

内置中转是单进程 Node 实现，适合个人和小团队；大规模使用请接外部 coturn。
