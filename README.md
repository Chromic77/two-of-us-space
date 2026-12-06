# 知乎黑客松空间

知乎账号 OAuth Hello World。

本地地址只能预览页面，无法完成知乎登录。请先部署到 Cloudflare、Sealos 等在线平台，再将下面的公网回调地址登记到知乎开放平台：

```text
部署后配置
```

```bash
npm test
npm run check
npm start
```

打开 <http://127.0.0.1:4173/> 预览页面。如果回调地址显示“部署后配置”，请在部署完成后运行 `zhihu-hackathon` Skill 提供的 `configure_callback.mjs`。只有部署后的公网页面可以测试授权，最终确认必须由用户本人完成。

## 安全与清理

- `app_id` 写在 `hackathon.config.json`，属于公开配置；`app_key` 绝不写入项目文件。
- macOS：`app_key` 存项目专用钥匙串条目（`node <skill>/scripts/set_app_key.mjs --project-dir <项目目录>`）。
- Windows：没有系统钥匙串命令，`app_key` 只用环境变量注入，不落盘、不进日志。
- 部署时，`app_key` 和 Access Secret 使用平台的 Secret/环境变量功能配置为 `ZHIHU_OAUTH_APP_KEY` 和 `ZHIHU_ACCESS_SECRET`，不要写进代码包。
- Access Secret 由项目级官方 `.codex/skills/zhihu` 管理。
- OAuth Token 只在服务内存中，重启即清除。
- 测试结束先按 `zhihu-hackathon` Skill 清除 app_key，再按官方 Skill 清除 Access Secret，最后删除整个项目。

## 本机环境适配（Windows x64）

这台机器是 Windows，原模板有两处 macOS 假设，已在项目内改成跨平台实现，接口与行为不变：

- `lib/oauth.mjs` 原来用 `/usr/bin/curl` 发请求，改为 Node 内置 `fetch`；凭证读取保留 macOS 钥匙串分支，Windows/Linux 走环境变量。
- 官方 `zhihu-cli` 已按 Windows 通道（`setup.ps1`）安装到 `%LOCALAPPDATA%\ZhihuCLI\current\zhihu-cli.exe`，版本 0.7.0。
- 项目级 Skill 在 `.codex/skills/zhihu/`；其 `run.ps1` / `setup.ps1` 已补 UTF-8 BOM，否则 Windows PowerShell 5.1 会把中文注释按 ANSI 解码导致解析失败。

本地运行：

```powershell
npm test
npm run check
npm start                      # http://127.0.0.1:4173/
```

需要 app_key 的联调（部署后）：

```powershell
$env:ZHIHU_OAUTH_APP_KEY = "<app_key>"
$env:ZHIHU_ACCESS_SECRET = "<access_secret>"
npm start
```

## 当前状态

- 已完成：项目初始化、官方 CLI 安装、静态检查与测试通过、公网 HTTPS 部署（轻量应用服务器）、真实知乎账号授权验收、**授权后直接进入「黑猫与鲨鱼 · 两个人的空间」应用**。
- 2026-12-06 晚：改成**真正的空房间**（去掉所有预设内容），留言改回信件式并支持回信，相册恢复并改为落盘同步，纪念日支持自定义日子，小猫加了喂食/逗猫互动；已有房间的数据一并重置为空。
- 线上地址：`https://150-109-158-220.sslip.io/`（未登录时是登录闸门，授权后进入应用）
- 授权验收结果（2026-12-06，账号 Chromic）：`state` 校验通过；五项接口 `2 成功 · 3 空数据 · 0 失败`。「我的创作」「我的关注」有数据，收藏夹/收藏内容/近期收藏为空是因为该账号没有收藏夹。
- 注意：知乎用户接口按每秒请求数限流，`runAll` / `feed` 都是串行 + 400ms 间隔 + 被限流时退避重试一次；并发调用会得到 `second limit exceeded`。

## 页面结构

| 路径 | 内容 |
| --- | --- |
| `/` | 应用本体：`public/index.html`（单文件，内联脚本 + 内联样式）。服务端按当前会话注入 `window.__ZHIHU__`，未授权时前端显示登录闸门，授权后直接渲染空间 |
| `/hello.html` | 原来的 OAuth Hello World 验证页，保留作排障用 |
| `/api/oauth/status` | 会话状态 + 可选接口清单 |
| `/api/oauth/start` `/auth/callback` | 授权跳转与回调 |
| `/api/oauth/profile` | 昵称/头像，授权时没取到的可再要一次 |
| `/api/zhihu/feed` | 「知乎」页用的多条创作/关注/收藏（内部串行避免限流） |
| `/api/oauth/run-all` | 五项接口逐条探针，用于验收 |
| `/api/space/state` | `GET` 拉房间（带 `?since=rev` 时未变化返 `changed:false`）；`PUT` 写回，带 `baseRev` 做乐观锁 |
| `/api/space/join` | `POST {code}` 用六位房间码加入对方房间（满两人拒绝） |
| `/api/space/photo` | `POST {dataUrl}` 把照片压好后传到房间磁盘，返回 `url`；state 里只存这个地址 |
| `/api/space/media/<room>/<file>` | `GET` 读图，只有同房间成员能取（不是公开静态目录） |
| `/api/space/photo/remove` | `POST {url}` 删照片时把文件一起删掉 |
| `/api/space/reset` | `POST` 清空房间内容、保留房间码与成员（「重新开始」） |

**身份与数据**：房间归属来自知乎账号（`profile.url` 的 url_token），不信任前端传来的身份。第一个进房间的人是 `me`，第二个是 `ta`；称呼、留言署名都按服务端给的身份渲染，所以两边看到的是「Chromic 和 TA」而不是各自视角的名字。

**空房间**：新账号进来是一间**真正的空房间**——没有预设留言、相片、小事或纪念日，猫粮从 0 开始，纪念日也要自己填。前端 `seed()` 只给运行必需字段（`seed` 里 `startDate` 为 `null`、`points` 为 0）。

**存储**：一份 `state` 存 SQLite 单行，`lib/store.mjs` 负责建房间、加成员、乐观锁写入。**相片落在磁盘**（`data/photos/<roomId>/`），`state.photos` 只存 `{id, src, note, date, by}` 这样的元数据，URL 形如 `/api/space/media/<room>/<file>`；这样整份 state 一直很小，轮询不会被 base64 撑爆。留言（含 `replyTo`）、小事、申请（附图同样走 media URL）、小猫、纪念日、经期、共读清单全部共享。

**功能对应**：

| 页面 | 这一版做了什么 |
| --- | --- |
| 留言 | 信件式：一封一张纸卡，编号「第 N 封」，点开是信纸弹窗；「回这一封」写入 `replyTo`，列表里会露出被回的那句 |
| 相册 | 选图/拖拽 → 压到 1200px → 传房间磁盘 → 两边共享；可写一句说明，删照片同时删文件 |
| 纪念日 | 在一起的天数 + 周年；另有自定义日子（生日、接猫回家…），可按年 / 按月 / 只一次，显示还有几天和第几次 |
| 小屋 | 点猫、摸摸（不花猫粮）、喂一口（-10 猫粮 +6 好感）、逗猫棒（30 秒冷却 +3 好感），好感 0–100 两边共享，并影响猫的心情 |

**同步方式**：本地保存先写 `localStorage`（离线可用），再防抖 400ms 推服务器；每 2.2 秒轮询一次 `?since=`，只在 `rev` 变化时才下载并重渲染，正在输入或开着弹窗时跳过渲染，避免打断打字。`rev` 冲突时以服务器版本为准（两个人几乎不会同一毫秒操作，先保证不串数据）。

**CSP**：应用页需要内联脚本与内联样式，所以服务端为每个请求生成 nonce，`script-src 'self' 'nonce-…'`，`style-src 'self' 'unsafe-inline'`；其他静态文件仍是严格策略。

## 两个人怎么进来

1. 你先打开 <https://150-109-158-220.sslip.io/>，用知乎账号登录，服务端自动给你开一间房，六位房间码显示在侧栏（手机上是首页那张卡）。
2. 点「复制邀请链接」，把 `https://150-109-158-220.sslip.io/?join=XXXXXX` 发给 TA。
3. TA 用**自己的知乎账号**登录后打开这个链接，就进到同一间房；TA 的身份是 `ta`，称呼、留言署名都按真实身份显示。
4. 任何一边写信、回信、传照片、加纪念日、喂猫，另一边 2 秒左右看到。

细节：

- 一间房最多两个人；码错了提示「没有找到这个房间码」，满了提示「已经住满两个人」。
- 想换房：桌面侧栏「换房间」，手机首页卡片「换房间」，或直接打开别人的邀请链接。
- 每次重启 `zhihu-oauth` 会清空内存里的 OAuth 会话，需要重新授权一次；房间数据在 SQLite 里，不丢。
- 相片存在服务器 `data/photos/<roomId>/`，只有同一个房间的成员能取；单个文件上限 8 MB，前端会先压到 1200px。
- 「纪念日 → 设置」底部有「清空」：清空内容但保留房间码，对方不用重新加入。
- 两个人几乎不会同一毫秒写，真的撞上了以服务器版本为准（乐观锁 `rev`），不会出现半截数据。

## 本地验证（不需要知乎账号）

`tests/preview.mjs` 是一个只在本机跑的预览服务，用两个假账号验证房间同步：

```bash
node tests/preview.mjs      # http://127.0.0.1:4180/
```

`/?as=alice` 和 `/?as=bob` 切换身份，第二个身份打开 `/?join=<房间码>` 就能测双人。

## 部署（线上：腾讯云轻量应用服务器 lhins-1z74lkuj）

服务器：中国香港，Ubuntu 24.04，2C2G，公网 `150.109.158.220`。同一台机器另有 Lumen 项目占用 Caddy 的 80/443。

**运行形态**：Node 22.23.5（`/usr/local`），应用在 `127.0.0.1:8090`，由 Caddy 终止 TLS 后反代。

| 项 | 值 |
| --- | --- |
| 代码目录 | `/srv/zhihu`（运行用户 `zhihuapp`） |
| 数据目录 | `/srv/zhihu/data/space.db`（SQLite，首次启动自动建库；备份就是拷这一个文件） |
| 环境变量 | `/etc/zhihu-oauth.env`（600，含 app_key） |
| 服务单元 | `zhihu-oauth.service`（`Restart=always`） |
| 站点 | Caddyfile 追加 `https://150-109-158-220.sslip.io` → `127.0.0.1:8090` |
| 证书 | Caddy 自动签发 Let's Encrypt（存 `/var/lib/caddy`） |

常用运维：

```bash
systemctl status zhihu-oauth
journalctl -u zhihu-oauth -n 50 --no-pager
systemctl restart zhihu-oauth     # 改完代码或配置后
```

**注意：Caddy 配置被 Lumen 的观察守卫锁定**。该守卫对 `/etc/caddy/Caddyfile` 做两处哈希校验（基线 + 注入 demo 路由后的有效配置），任何改动都必须同步更新 `/usr/local/libexec/lumen-observation-switch` 里的两个哈希常量，否则 `systemctl reload caddy` 会以 `ConfigurationConflict` 失败（fail-closed，不会破坏运行中的站点）。

**备用通道（CloudBase）**：代码里保留了容器与 HTTP 云函数两种打包方式，但原云开发环境 `puzzled-butterfly-d3dad722655f46` 处于欠费隔离状态，未实际启用。

```bash
npm run build:httpfn          # 需要 ZHIHU_OAUTH_APP_KEY 环境变量
cd build/httpfn && tcb fn deploy zhihuOAuth --httpFn --dir .
```


