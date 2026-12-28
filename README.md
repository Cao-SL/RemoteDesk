# 随控 SuiDesk

自建的远程桌面，类似 ToDesk / UU 远程。被控电脑不会锁屏或注销，两边的人能同时看、同时操作。优先 UDP 打洞直连，打不通时走你自己的服务器中转。

| 端 | 被控 | 主控 | 状态 |
|---|---|---|---|
| Windows 桌面端 | 支持 | 支持 | 本机功能已实测；连接已在云端 Windows 上实测 |
| 手机、平板、任意电脑的浏览器 | 不支持 | 支持（可添加到主屏幕） | 桌面 Chrome/Edge 连接已在云端实测；手机界面与手势用模拟会话实测，**手机真机未实测** |
| macOS / Linux(X11) 桌面端 | 代码已写 | 代码已写 | Linux 被控端已在云端实测（未打包）；**macOS 完全未实测**，需在对应系统上打包 |

> 网络部分由 GitHub Actions 自动测试（见 `.github/workflows/test.yml`）：信令、STUN/TURN、直连、UDP 打洞、打洞失败走中转、UDP 被封走 TCP 中转、断网恢复、文件传输、Docker 部署。路由器是模拟的，真实运营商网络和操作手感仍需用真机确认，见下面的“验证”。

## 部署服务器

需要一台有公网 IPv4 的 Linux 服务器、一个解析到它的域名，以及 Docker。

```bash
cd deploy
cp .env.example .env    # 填 DOMAIN、EXTERNAL_IP，建议同时设置 ACCESS_KEY
docker compose up -d --build
```

防火墙和云安全组放行：

| 端口 | 协议 | 用途 |
|---|---|---|
| 80, 443 | TCP | 网页、信令、自动申请证书 |
| 3478 | UDP + TCP | STUN 打洞、TURN 中转 |
| 49160-49659 | UDP | 中转数据 |

**只在局域网用、没有域名：** 先 `npm ci && npm run build`，再 `npm run server`，地址是 `https://<服务器内网 IP>:8443`。此时使用自签名证书，桌面端首次连接会显示证书指纹，请和服务器启动日志里的核对后再信任。

## 使用

1. 运行 `release/SuiDesk-Setup-1.0.0.exe`（或免安装的 Portable 版）。安装包没有代码签名，Windows 会提示“未知发布者”。
2. 在“设置”里填服务器地址，若服务器设了 `ACCESS_KEY` 也一并填入。首页会出现 9 位设备码和临时密码。
3. 在另一台电脑上打开随控，或用手机扫首页的二维码，或直接用浏览器打开服务器地址，输入设备码和密码。

手机手势（触控板模式）：滑动移动光标；轻点左键；双指轻点或长按为右键；轻点后按住滑动为拖拽；双指滑动滚动；双指捏合缩放；三指轻点开关键盘。工具栏可切换为“直接点按画面”。

## 验证（请在允许测试网络的机器上做）

```bash
npm ci
SUIDESK_NET_TEST=1 npm run test:net   # 信令、STUN/TURN
bash test/net/nat.sh cone           # 仅 Linux，需先设置 SUIDESK_NET_TEST=1：模拟双路由器，可选 cone / sym / noudp
SUIDESK_NET_TEST=1 npm run test:e2e   # 服务器 + 真实桌面端 + 浏览器，直连与强制中转各一遍（需要图形界面和 Edge/Chrome）
```

PowerShell 里先执行 `$env:SUIDESK_NET_TEST='1'`。不设这个变量，两条命令都会拒绝运行。

自动测试覆盖不到、需要两台真机确认的：

1. **打洞**：电脑接宽带、手机关 Wi-Fi 用流量。连上后点工具栏左侧的名称，“线路”应为“P2P 直连”。
2. **中转**：两端都打开“始终通过服务器中转”，线路应变为“服务器中转”。
3. **断线恢复**：连接中把手机从 Wi-Fi 切到流量，应在数秒内自动恢复，不用重新输密码。
4. **同时操作**：对方移动鼠标时，控制端应提示“对方正在操作”，约 0.6 秒后恢复。
5. **文件**：双向各传一个 1 GB 以上的文件，比对校验值；传输时鼠标应仍然跟手。
6. **剪贴板、声音、多显示器**切换。

## 已知限制

- **UAC 弹窗和锁屏界面看不到、点不了。** Windows 把它们放在安全桌面，只有以 SYSTEM 身份运行的系统服务才能访问，本版没有做这个服务。远程锁定电脑后也无法远程解锁。
- 操作管理员窗口（如任务管理器）需要在“设置”里以管理员身份重启随控。
- 画面里带着对方的真实光标（Electron 采集接口去不掉）。延迟超过 25 ms 时，本地会多显示一个跟手的小圆点。
- 不支持控制手机。Linux 的 Wayland 会话不支持输入注入。
- 剪贴板只同步文字。

## 开发

```bash
npm run typecheck    # 类型检查
npm test             # 不联网的单元测试（加密认证）
npm run test:local   # Windows 本机实测：输入注入、采集、界面。会接管鼠标约 1 分钟，不联网
npm run desktop      # 运行桌面端
npm run dist:win     # 打包，macOS / Linux 用 dist:mac / dist:linux
```

| 目录 | 内容 |
|---|---|
| `src/shared` | 协议、PAKE 认证、端到端加密 |
| `src/server` | 信令、STUN/TURN、网页服务 |
| `src/client/core` | 被控引擎、控制会话、手势、文件传输 |
| `src/client/ui` | 桌面、网页、手机共用的界面 |
| `src/desktop` | Electron 主进程、系统输入注入、文件访问 |

服务器的全部环境变量见 [docs/SERVER.md](docs/SERVER.md)，安全设计见 [docs/SECURITY.md](docs/SECURITY.md)。
