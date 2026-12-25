# MiSub Linux 部署（3G 存储可用）

Cloudflare 版照常可用；Linux 版是同一套 `functions/` 业务代码，前面加一层
Node 适配：`server/index.js` 把 Node 请求翻译成 Workers 的 `context`，
`server/sqlite-bindings.js` 用一个 SQLite 文件同时模拟 KV 与 D1 绑定。
订阅链接格式、token 语义、备份格式与 Cloudflare 版完全一致。

## 存储预算（实测，2026-12-17）

| 项目 | 体积 |
| --- | --- |
| Node.js 运行时（官方 tarball 解压后，约） | 90–120 MB |
| 仓库代码（functions 2.4M + server + src 3.3M） | < 10 MB |
| 前端构建产物 dist | 3.0 MB |
| 运行时依赖（js-yaml + qrcode + argparse） | 约 18 MB（含传递依赖） |
| SQLite 数据文件（几百到几千节点量级） | 几 MB – 几十 MB |
| **合计** | **约 150 MB，3G 存储绰绰有余** |

注意：不要把开发机上的 `node_modules`（660M，含 vite/playwright 等开发依赖）
整包拷过去。服务器上只装生产依赖，或直接用下面 Docker 的多阶段构建。

## 方式一：裸机 Node（推荐）

要求 Node.js >= 22.5（用内置 `node:sqlite`，无原生模块编译）。

```bash
# 1. 拿到代码与构建好的 dist（dist 可在开发机 npm run build 后拷过来，
#    服务器上不必装 vite）
git clone <仓库地址> misub && cd misub

# 2. 只装生产依赖（js-yaml、qrcode 等，约 18M）
npm ci --omit=dev

# 3. 启动（首次启动自动建 data/misub.db）
ADMIN_PASSWORD='改成你的强密码' PORT=8787 node server/index.js
# 或 npm run start:linux
```

首次登录：没设 `ADMIN_PASSWORD` 时默认密码 `admin`，登录后立刻改，
或启动前就用环境变量设好。数据文件默认 `./data/misub.db`（WAL 模式，
同目录还有 `-wal`/`-shm`，备份时一起处理，见下）。

### systemd unit 示例

```ini
# /etc/systemd/system/misub.service
[Unit]
Description=MiSub
After=network.target

[Service]
Type=simple
User=misub
WorkingDirectory=/opt/misub
Environment=PORT=8787
Environment=HOST=127.0.0.1
Environment=TRUST_PROXY=1
EnvironmentFile=/opt/misub/.env
ExecStart=/usr/bin/node server/index.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`.env` 里放 `ADMIN_PASSWORD=...` 等变量，权限 `chmod 600`，不要进 git。

### 反向代理（Caddy 示例，自动 HTTPS）

```caddyfile
misub.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Nginx 等价写法：`proxy_pass http://127.0.0.1:8787;` 并透传
`Host`、`X-Forwarded-Proto`、`X-Forwarded-For`。反代后面务必设
`TRUST_PROXY=1`，否则登录 cookie 的 Secure 判断、OAuth 回调地址、
访客 IP 都会按内网地址算。

## 方式二：Docker（可选）

仓库根目录 `Dockerfile` 是多阶段 slim 构建：构建阶段装全部依赖跑
`vite build`，运行阶段只带 dist + functions + server + 生产依赖，
基础镜像 `node:22-alpine`。镜像体积估算约 180–220 MB。

```bash
docker build -t misub .
docker run -d --name misub -p 8787:8787 \
  -v misub-data:/app/data \
  -e ADMIN_PASSWORD='改成你的强密码' \
  misub
```

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` / `HOST` | 监听端口/地址，默认 `8787` / `0.0.0.0` |
| `MISUB_DATA_DIR` | 数据目录，默认 `./data` |
| `MISUB_DB_PATH` | SQLite 文件路径，默认 `$MISUB_DATA_DIR/misub.db` |
| `MISUB_DIST_DIR` | 前端构建产物目录，默认 `./dist` |
| `TRUST_PROXY=1` | 在反代后面时开启 |
| `MISUB_MAX_BODY_BYTES` | 请求体上限，默认 64MB |
| `ADMIN_PASSWORD` | 管理员密码（与 Cloudflare 版同名同义） |
| `COOKIE_SECRET` | 会话签名密钥（可选，不设则自动生成存库） |
| `CORS_ORIGINS` | CORS 白名单，逗号分隔 |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth 登录（可选） |
| `TELEGRAM_BOT_TOKEN` 等 `TELEGRAM_*` | TG 管理机器人（与 Cloudflare 版同名） |
| `AI_OPS_*` | TG 机器人 AI 运维（可选） |
| `PUBLIC_VISIT_SALT` | 公开页访客计数加盐（可选） |

TG webhook 地址把域名换成你的 Linux 域名即可，路径不变：
`https://<域名>/api/telegram/webhook`，在后台 TG 设置里一键设置或手动
`setWebhook` 都行。

## 从 Cloudflare 迁移

1. Cloudflare 站后台导出备份（设置 → 备份/恢复 → 导出）。
2. Linux 版启动后登录后台，同一位置导入该备份文件。格式完全兼容，
   订阅、订阅组、规则、设置都会进来，token 不变，已分发链接继续有效。
3. 密码：备份不含密码哈希时，用 `ADMIN_PASSWORD` 或默认 `admin`
   登录后在后台改密。GitHub OAuth 需在 GitHub OAuth App 里把回调地址
   改/加为 `https://<新域名>/api/auth/github/callback`。
4. 域名切到 Linux 后，客户端订阅链接只要域名相同就无感；域名不同则
   需要把新链接重新分发（token 本身不变）。

## 备份

- 最简单：停服务或用 SQLite 在线备份
  `sqlite3 data/misub.db ".backup backup.db"`（WAL 模式下不要只拷
  `.db` 主文件漏掉 `-wal`）。
- 或继续用站内备份导出/WebDAV 备份，格式与 Cloudflare 版一致。

## 与 Cloudflare 版的差异（已知限制）

- 没有 D1/KV 每日写入额度，橘子队列这类批量写入不再被额度拦。
- `fetch` 的 `cf.insecureSkipVerify` 在 Node 下无效：自签名证书的
  订阅源在 Linux 版拉取会失败（Cloudflare 版可跳过校验）。其余
  `cf` 选项（缓存、超时）被忽略，不影响功能。
- `request.cf` 地理信息只有反代头能给的国家/城市，访问日志里的
  城市/ASN 可能为空；订阅规则源的国内/国外判断退回
  `CF-IPCountry` 头，没有则按国内处理（与本地开发兜底一致）。
- 节点检测的 Workers TCP（`cloudflare:sockets`）在 Node 下不可用，
  相关检测项会降级跳过；HTTP 类检测照常。
- 定时任务：按已砍自动流程的口径，Linux 版不内置任何自动定时；
  `/cron` 手动触发路由保留（需 `cronSecret`），想定时跑就用系统
  crontab 调它。不要指望它自己跑。
- 进程是单实例 SQLite：不要多进程/多机同时写同一个库文件。
