# 桌面宠物

桌面小龙虾宠物（代号 crab pet）取代旧的悬浮状态胶囊，是一个**纯本地**的电子宠物。养成状态只写 Electron `electron-store` 的 `petProfile` 字段，绝不落服务端或数据目录；换电脑即从头开始，这是已接受的产品取舍。

实现分布在：
- 规则常量与数据模型：[`desktop/src/main/petPolicy.ts`](../../desktop/src/main/petPolicy.ts)
- 主进程编排：[`desktop/src/main/pet.ts`](../../desktop/src/main/pet.ts)
- 渲染：[`desktop/assets/pet.html`](../../desktop/assets/pet.html)
- 文案：[`desktop/src/main/labels.ts`](../../desktop/src/main/labels.ts)

## 养成规则

- **等级**：每 100 XP 升 1 级（`levelFromXp = 1 + floor(xp / 100)`），线性无上限。
- **经验来源**：主进程每 10 秒轮询 `/api/ai/sessions/overview`，按 running 计数下降的差值算完成数，每个完成会话 +10 XP；摸摸 / 喂食各 +2 XP（比值刻意拉开，防点击刷分）。
- **能量**：初始 80、上限 100、每小时衰减 12；喂食 +25，摸摸 +4。
- **心情**：由会话计数、能量、闲置 30 分钟推导成专注 / 开心 / 困了 / 饿。

## 交互反馈

- 摸摸/喂食立即触发 squash-and-rise 动画 + 粒子 + Toast（带数值与文字）。
- **部件触摸**：点击按 96px 盒内相对宠物中心的位置分为头 / 钳 / 身三区，各有专属台词、粒子与短暂姿态（`pet.claw` / `pet.body`）；点击分类仍由主进程的 `isClickGesture` 决定，不改拖拽。
- **台词气泡**：`#speech` 用弹入气泡承载人格台词，Toast 保留数值；两者由同一个 `pet:toast` 事件驱动，`prefers-reduced-motion` 下退化为静态并在 1.8s 后清除。
- **视线跟随**：复用主进程 60ms 光标轮询，仅在面板展开时按 `pet:gaze` 推归一化偏移（每 3 tick 节流、变化 >0.08 才发），文档让精灵朝光标轻微位移/倾斜；离开时归零。绝不永久追踪——否则桌面每次移动鼠标都白烧 IPC。
- 悬停面板显示等级、XP 条、能量条与实时会话列表；窗口是可见性的唯一来源，高度按内容实测，极限 322px。
- 心情和主题**绝不隐式改色**——变黑的小龙虾被明确否决过。
- 拖拽物理、悬停几何、光标轮询沿用桌面壳既有机制，养成改动不得重写这部分。

## 本地持久化

`PetProfile` 字段：`customImagePath`、`xp`、`energy`、`lastFeedAt`、`lastActiveAt`、`createdAt`。`sanitizeProfile` 对全部字段钳制；自定义形象存 userData 的 `pets/` 目录。

## 跨用户多服社交（身份与信箱已落地，UI 编排待做）

目标是让**不同用户、不同 ClawBench 服务端**的宠物互相点赞/留言，而不只是同一人的多服分身。经架构调研（2026-12-14）：多服务端目前是**纯客户端概念**——服务端之间没有联邦/注册/共享状态机制，`client_id` 只在单服内标识设备且存 localStorage，Cookie 按端口作用域，S2S 鉴权不存在。现有认证体系（单服 Cookie 会话、WS Origin 白名单）与跨用户社交是两条平行线，不复用登录态。

**定案：匿名投递 + Ed25519 验签信箱**。每个用户桌面壳生成密钥对（私钥用 Electron `safeStorage` 加密，绝不下发 renderer；keychain 不可用时 **fail closed**，绝不落明文私钥），公钥哈希 + serverURL 组成 handle。发件方签名消息后 POST 到对方服务端的公开信箱端点；服务端只验签、不读 cookie，按 handle 限流 + nonce 去重 + 5 分钟时间窗 + handle↔公钥首次绑定，好友白名单在客户端。没选「服务端互拉」是因为它会让自托管服务端向用户提供的任意 URL 主动发请求，引入 SSRF 面——现有出站机制（`apps_egress.go`）是应用清单静态白名单，不适配运行期好友 URL。代价：公开写端点挡不住女巫/垃圾，只能抬高成本不能根除；消息可能丢，适合点赞/留言这类可丢弃场景。

**已落地**：
- 身份层 `desktop/src/main/petIdentity.ts`：Ed25519 密钥生成、handle 规范化、签名/验签纯函数、safeStorage 加密存储与 fail-closed。
- 规则层 `internal/petsocial/`：envelope 定义与规范化签名字节、验签、时间窗、按 handle 令牌桶限流——纯 Go，无 handler/db 依赖。
- 存储 `internal/dbschema` 的 `pet_mail` 表：`UNIQUE(sender, nonce)` 做数据库层重放防护。
- 端点 `internal/handler/petsocial.go`：`/api/pet/mail` 单路径按方法鉴权——GET 读自己信箱需会话 cookie，POST 匿名投递公开（发件方在对方服无 cookie）；openapi 同步。

- 编排层 `desktop/src/main/petSocial.ts`：好友增删（handle + 固定公钥）、签名投递、30 秒轮询自己各服信箱、好友白名单过滤 + lastSeen 增量；新留言复用宠物台词气泡呈现。
- UI `desktop/assets/pet-social.html` + `petSocialWindow.ts`：独立社交窗口管理好友/地址，**不恢复悬停 tab**，不碰宠物面板几何。托盘「宠物好友…」入口。

**公钥格式（跨端契约）**：桌面用原始 32 字节 Ed25519 公钥（SPKI DER 去掉 12 字节头后 base64），Go 端 `ed25519.Verify` 直接消费 raw。两端签名字节都是固定顺序 `version,from,to,type,payload,ts,nonce`；`petIdentity.test.ts` 用 Go 生成的确定性向量钉住跨语言验签一致。

**已知局限**：服务端 GET 信箱的 `handle` 由客户端提供，同一服务端上的登录用户理论上可读他人宠物信箱——匿名投递方案下服务端没有 handle 归属绑定；若将来需要更强隔离，要引入 handle↔会话绑定。

## 协议号

新增 `PetHost` 动词属于**追加式桥变更**，`client-guard` 按「旧壳缺动词即降级」处理，**不需要** `client_protocol.txt` +1。只有删除或改动既有宠物 IPC 语义才触发协议号更新。
