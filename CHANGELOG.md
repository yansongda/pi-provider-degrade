# Changelog

## 0.6.0 - 2026-12-28

扩展入口迁到 `extensions/provider-degrade/index.ts`，Pi `[Extensions]` 列表里的显示名不再带 `.ts` 后缀；同步清理文档中的作者本机路径与模型 id 示例。

### 变更

- BREAKING: 扩展入口 `extensions/provider-degrade.ts` → `extensions/provider-degrade/index.ts`，`package.json` 的 `pi.extensions` 同步更新；直接引用入口文件路径的配置（如本地开发写进 `subagentOnlyExtensions` 的绝对路径）需改为新路径，写包名 `npm:@yansongda/pi-provider-degrade` 的配置不受影响（`package.json`、`extensions/provider-degrade/index.ts`）
- Pi 启动时 `[Extensions]` 列表按入口在包内的相对路径推导显示名（文件名为 `index.ts` 时折叠为目录名）：入口改名后显示由 `@yansongda/pi-provider-degrade:provider-degrade.ts` 变为 `@yansongda/pi-provider-degrade:provider-degrade`（`package.json`、`extensions/provider-degrade/index.ts`）

### 工程

- 入口文件相对导入 `../src/*` → `../../src/*`（无逻辑变化）；`tests/entry.test.ts` 同步动态 import 路径（`extensions/provider-degrade/index.ts`、`tests/entry.test.ts`）
- 文档同步：`README.md` / `README.zh-CN.md`（入口路径、安装示例改通用占位路径、模型 id 示例改 `yansongda/<id>`）、`AGENTS.md`（入口路径 + 去掉机器相关描述）、`docs/architecture.md`、`examples/README.md`、`.agents/skills/release/SKILL.md`

## 0.5.0 - 2026-12-23

链路项不可用也会降级：当前档位模型不存在或未配置凭证时逐档推进并逐档提示；转录条目契约收紧为按事件种类判别，notify 与条目由同一份数据渲染。

### 功能

- `route()` 新增探活路径：当前档位模型不可用（目录查不到 / 未配置凭证）时逐档推进到下一个可用档位，每跳一档写状态（`reason: "unavailable"`，窗口用 `defaultDegradeMs`）+ 一条 notify + 一条转录条目；一次请求可连推多档，状态窗口内不重复提示，窗口过期后重新探活；链路里一个可用模型都没有时不写状态，交回兜底 / 回落主用（`src/router.ts`）
- 不可用原因分两种并分别提示：目录查不到 →「模型不存在，检查拼写/大小写」，目录里有但无凭证 →「未配置凭证」（`src/constants.ts`、`src/router.ts`、`src/ui.ts`）
- 新增不可用文案模板 `unavailableNotice`：`⚠ <provider/id> 不可用（<原因>）→ <徽标> <目标> · <时间> 恢复`，notify 与转录条目同句（`src/constants.ts`、`src/ui.ts`）
- 不可用条目展开后给出「不可用项: …」清单与修复提示「修好配置后可 /provider-degrade reset 立即回到主用」（`src/ui.ts`、`src/constants.ts`）

### 变更

- BREAKING: 转录条目 `RouteEntryData` 改为五元判别联合（`degrade` / `manual` / `unavailable` / `recover` / `error`），每种只带自己需要的字段且均必填；历史会话文件里的旧 `manual` / `unavailable` 条目不再按新类型渲染，配置无需迁移（`src/transcript.ts`、`src/constants.ts`）
- BREAKING: `degrade` 条目的 `trigger` 收窄为 `retry` / `settle`（删除 `DEGRADE_TRIGGER.MANUAL`）；手动降级改由 `kind: "manual"` 条目表达，删除占位文案 `MANUAL_DEGRADE_NOTE`（`src/constants.ts`、`src/router.ts`）
- `/provider-degrade status` 里 `reason: "unavailable"` 展示为「模型不可用」（`src/ui.ts`、`src/constants.ts`）
- 手动降级的转录条目不再提示展开、也不再有可展开详情（`src/ui.ts`）

### 修复

- 页脚与 `/provider-degrade status` 在状态档位本身不可用（如手动降到 ① 而 ① 未配置凭证）时展示 `decideRoute` 的实际兜底档位（status 追加 `实际:` 行），状态文件保持原档位不改写（`src/router.ts`、`src/route-policy.ts`、`src/ui.ts`）
- `message_end`：仅当选中本扩展虚拟模型且响应 provider 等于该模型 `stateKey` 时才做恢复判定（读状态 / 写墓碑）；后备档位的成功响应只刷新页脚，不再读状态文件（`extensions/provider-degrade.ts`）
- 决策档位与 `resolve` 结果不一致时不再静默丢模型：留一条 `error` 转录条目并回落主用（`src/router.ts`、`src/constants.ts`）
- `/provider-degrade status` 带多余参数时按未识别子命令提示（`src/command.ts`）
- 边界加固：`clampLevel` 对空链路不再产出负档位（`src/route-policy.ts`）；`findFailingAssistant` 要求 `errorMessage` 为非空字符串（`src/transcript.ts`）
- `decideRoute` 同一次决策内每个 `ref` 只探活一次（`src/route-policy.ts`）

### 工程

- 降级判定改为单次扫描：加载时把所有 `degradePatterns` 合并成一个带命名捕获组的正则（`LoadedConfig.patternMatcher`），按配置顺序命中首个 pattern（`src/degrade.ts`、`src/config.ts`、`src/router.ts`）
- 配置加载拆出纯函数 `buildLoadedConfig(raw, env)`（`expandPath` 增 `home` 入参）；装配层与 router 共用唯一查找实现 `modelOf(cfg, id)`；类型重命名 `RoutingModelConfig` → `ProviderDegradeModelConfig`、`RawRoutingConfig` → `RawProviderDegradeConfig`（`src/config.ts`）
- 新增 `refAtLevel(chain, level)` 作为档位取引用的唯一入口（`src/route-policy.ts`）
- 转录条目构造下沉为 `degradeEntry(provider, event, outcome)`，`router.applyDegrade` 入参改判别联合 `DegradeEvent`；A 段与 A2 共用 `commit` / `withEntry` 与同一份状态快照，`catalogOnce` 统一 catalog 探针缓存（`src/transcript.ts`、`src/router.ts`）
- `ui.degradeLine` → `degradeNotice(data, writeFailed?)`：notify 与转录条目由同一份条目数据渲染；`entryRenderPlan` 降级分支收敛为一段；状态渲染入参抽为 `StatusModelsInput`（`src/ui.ts`）
- `manualDegrade` 返回 `{ text?: string; kind }`，无回显时不再弹空提示（`src/router.ts`、`extensions/provider-degrade.ts`）
- 测试：163 → 192 用例，新增 `tests/docs-sync.test.ts`（校验 README 双语与 `examples/README.md` 字段表集合 / 顺序 / 默认值一致）与 A2 各分支、`degradeNotice` / `degradeEntry`、`refAtLevel` 等用例（`tests/`）
- 文档同步：`README.md` / `README.zh-CN.md`（特性、路由流程图、页脚与五种转录条目）、`examples/README.md`（`contextWindow` / `maxTokens` 拆行、`chain[]` 不可用语义）、`docs/architecture.md`（A2 段、三条触发路径、不变量 7 / 8、`reason` 取值）、`AGENTS.md`

## 0.4.1 - 2026-12-16

无代码变更：首个经 GitHub Actions（tag → `release.yml`、OIDC Trusted Publishing、`--provenance`）发布的版本，功能与 0.4.0 完全一致。

### 工程

- 版本号 0.4.0 → 0.4.1：用于验证 `tag → release.yml` 的 OIDC 发布链路（ 0.4.0 为首次发布特例、由本机手动 `npm publish`，无 provenance）；`src/`、`extensions/` 与 0.4.0 无差异

## 0.4.0 - 2026-12-16

分发更名迁移到 `@yansongda/pi-provider-degrade` 并适配 pi 1.10：命令、配置文件/状态文件、扩展入口与转录条目同步更名；补齐虚拟模型指向校验、reload 空闲守卫与虚拟模型卸载，默认额度错误清单对齐宿主 1.10。

### 变更

- BREAKING: 分发名 `@yansongda/pi-provider-chain` → `@yansongda/pi-provider-degrade`（新 npm 包，旧名不保留不兼容）；安装/升级改为 `pi install npm:@yansongda/pi-provider-degrade`，pi-subagents 的 `defaultSubagentOnlyExtensions` 同步改包名（`package.json` / `README.md` / `README.zh-CN.md`）
- BREAKING: 命令 `/chain` → `/provider-degrade`（子命令 `status` / `degrade [时长]` / `reset` / `reload` 与 `primary` / `clear` 别名不变）；扩展入口 `extensions/provider-chain.ts` → `extensions/provider-degrade.ts`（`package.json` / `src/constants.ts` / `extensions/provider-degrade.ts`）
- BREAKING: 配置文件与状态文件更名：`provider-chain.json` → `provider-degrade.json`、`provider-chain-state.json` → `provider-degrade-state.json`（需手动迁移）；转录条目前缀与条目类型统一为 `[pi-provider-degrade]`（旧条目不再由本扩展渲染）（`src/constants.ts`）
- BREAKING: 状态条目字段收紧：缺 `reason`（或空串）与 `at` 的条目按非法忽略，不再回落 `quota` / 当前时间（`src/state.ts`）
- BREAKING: 转录条目 `RouteEntryData` 的 `from` / `provider` / `trigger` 收紧为必填，删除旧条目缺省兼容（`src/transcript.ts` / `src/ui.ts`）
- 默认 `degradePatterns` 14 → 24：新增 10 项对齐宿主 pi 1.10 的不可重试额度/订阅限制清单（`GoUsageLimitError`、`Monthly usage limit reached`、`reached today's` 等），由 `agent_before_settle` 兜底命中（`src/constants.ts`）
- `models[].chain[]` 不得指向本扩展注册的虚拟模型：`chain[0]` 指向时整体报错，`chain[1..]` 静默忽略（`src/config.ts`）
- 宿主依赖对齐 pi `^1.10.0`，`engines.node` ≥ 22.19.0（`package.json`）

### 功能

- `/provider-degrade reload`：先判 `ctx.isIdle()`，流式/压缩中提示稍后重载；`ctx.reload()` 抛错时提示失败原因（`extensions/provider-degrade.ts` / `src/constants.ts`）
- `/reload` 时撤销本扩展注册的虚拟模型（`session_shutdown` 且 `reason === "reload"`），避免配置删改后旧虚拟模型残留（`extensions/provider-degrade.ts`）
- 转录条目折叠提示改用宿主注入的 `options.keyHint?.("app.tools.expand", …)`，用户自定义键绑定也能正确显示（`extensions/provider-degrade.ts` / `src/constants.ts`）

### 修复

- 手动 `/provider-degrade degrade` 的转录条目不再提示展开、展开后不再回显占位文案（`src/ui.ts`）
- 路由解析过滤虚拟模型（`api === "pi-virtual"`），不再把虚拟模型当作物理目标派发（`extensions/provider-degrade.ts` / `src/constants.ts`）
- 状态合并：同档位并发写入保留更晚的恢复时间，不再把降级窗口改短（`src/state.ts`）
- 状态写入：合并结果与盘上完全一致（含 `at`）且无可剪枝条目时跳过写盘，避免幂等操作重写文件（`src/state.ts`）
- 状态读取：`degraded` 为数组时按空状态处理（`src/state.ts`）

### 工程

- 装配层拆分为 `createRuntime` / `portsFor` / `registerEntryRenderer` / `registerCommand` / `registerVirtualModels` / `registerEvents`，入口 `default` 只做编排（`extensions/provider-degrade.ts`）
- 命令补全下沉为纯函数 `completeCommandArgs`（`src/command.ts`）；转录条目渲染拆出纯函数行计划 `entryRenderPlan`（`src/ui.ts`），装配层只做着色与装箱
- 删除未使用的 `DEGRADE_REASON.QUOTA`（`src/constants.ts`）
- 测试：8 个测试文件 +392/−49，新增 reload 守卫与失败提示、reload 卸载虚拟模型、条目渲染计划、逐词补全、虚拟模型指向校验、pi 1.10 默认 pattern、跳过写盘与 `at` 落盘、`degraded` 数组等用例（共 163 用例）
- 文档/示例同步更名与 pi 1.10 事实：`README.md` / `README.zh-CN.md` / `examples/provider-degrade.json` / `examples/README.md` / `docs/architecture.md` / `AGENTS.md` / `.agents/skills/release/SKILL.md`
- `CHANGELOG.md` 按真实 diff 补正已发布的 0.3.0 段落（更正记录）

## 0.3.1 - 2026-11-11

文档收束：移除日期化设计记录与 docs 索引，架构文档按当前实现校正；扩展代码与运行时行为不变。

### 工程

- 删除 `docs/README.md` 索引与 4 份日期化设计记录（`docs/2026-10-16-footer-recovery-and-icons.md`、`docs/2026-11-09-unified-messages.md`、`docs/2026-11-10-runtime-hardening.md`、`docs/2026-11-11-npm-scope-migration.md`）：`docs/` 仅保留 `architecture.md`，历史内容可从 git 历史取回
- `docs/architecture.md` 按当前实现校正：补 scoped 包名与 `publishConfig.access`、按真实 `files` 白名单列出发布物；分层图补 `src/command.ts` 与装配层直用的模块；发布段落重写为 `release.yml` 的实际步骤与 OIDC Trusted Publishing 前置条件（包需已存在、workflow 不创建 GitHub Release、旧包弃用迁移）
- `AGENTS.md` 与 `README.md` / `README.zh-CN.md`：仓库结构块去掉已删除的 `docs/README.md` / `docs/YYYY-MM-DD-*.md`，文档分工改为直接指向 `docs/architecture.md`

## 0.3.0 - 2026-11-11

分发名迁移到 scoped 包 `@yansongda/pi-provider-chain`；同一窗口内一并发布此前已在 main 积累的用户文案统一（档位徽标 `⓪①`）与运行时硬化。

> 本段于发布后按真实 diff（`v0.2.1..286627c`）补正：原段落只记迁移，漏记同窗口的文案统一与运行时硬化，且「代码与运行时行为不变」「前缀保持 `[pi-provider-chain]`」与 diff 不符。

### 变更

- `package.json`：`name` → `@yansongda/pi-provider-chain`，新增 `publishConfig.access: "public"`（scoped 包默认 restricted）；旧的非 scoped 包 `pi-provider-chain` 停更
- 安装/升级命令改为 `pi install npm:@yansongda/pi-provider-chain`；`README.md` / `README.zh-CN.md` 标题与安装小节、`examples/README.md`、`AGENTS.md` 与 pi-subagents 片段同步
- 用户文案统一为档位徽标：页脚与 `/chain status` 用 `⓪①②…` 表达档位（不再出现 `level=N`，也不再用 `→` / `↓` 当档位前缀）；时间统一 `YYYY-MM-DD HH:mm`（`formatClock` 单参数、不依赖 locale）
- 转录条目与「未启用」提示前缀统一为 `[pi-provider-chain]`（此前为 `[chain]` / `[provider-chain]`）；降级与恢复的 notify 和转录条目各共用同一句
- 页脚降级文案改为 `① <目标> · <恢复方> <时间> 恢复`；过期提示只在模型状态行出现一次（删除 `staleHint`），手动降级未改变状态时不再重复回显，改为回显盘上实际生效的更深档位
- 时长一律钳制到 `[1min, maxDegradeMs]`：`maxDegradeMs` 低于 1min 时按 1min 处理；`defaultDegradeMs`、手动 `/chain degrade <时长>` 与错误文本解析出的恢复时间共用同一规则
- `stateFile` 相对路径按 `agentDir` 解析（不再按进程 cwd），父子进程/不同 cwd 共享同一份状态；`/chain status` 直接展示实际加载的配置路径

### 工程

- 状态文件读取只认 `version: 1`：缺失 `version` 或未来版本一律视为空状态；`clearEntry` 在 key 不存在时也执行剪枝
- 读盘次数收敛：一次操作（写、合并、剪枝、提示、页脚）复用同一份状态快照与同一时钟；`activeEntry(path)` 改为纯函数 `activeEntryOf(state)`
- `/chain status` 渲染下沉到 `src/ui.ts`（`renderStatusLines`），router 只读状态并转发；`reviewFailure` → `applyFailure`
- 装配层：`message_end` 用 `stateKeys` Set 判定所属链路、命令补全改为逐词前缀、通知级别由命令结果决定（手动降级成功仍由降级通知承担）
- 测试：六份测试文件 +292/−107 行，新增圈码徽标边界、`version` 校验、1min 下限、相对 `stateFile`、剪枝、`renderStatusLines` 渲染与更深档位保留等用例
- 文档：新增日期化设计记录（文案统一、运行时硬化、npm scope 迁移）；`.agents/skills/release/SKILL.md` 同步包名事实表、发布核验命令与首发特例；`docs/architecture.md`、`AGENTS.md` 同步 `npm:` 包源示例

## 0.2.1 - 2026-10-16

页脚改为 `→` / `↓` 区分档位、恢复时间取链路内最早并点名所属 provider；补齐文档体系（docs 索引、架构文档、AGENTS.md）。

### 变更

- 页脚图标按档位区分：档位 0 用 `→`、降级用 `↓`（此前分别为 `⬇` 与 `⚠`），两者为同族细箭头；页脚不再使用 `⚠`，警示语义保留在 notify 与转录条目（`src/constants.ts`、`src/ui.ts`）
- 页脚降级文案去掉「备用」，改为 `<当前目标> · <MM-DD HH:mm> 恢复 <provider>`，明确该时间属于哪一方（`src/constants.ts`、`src/ui.ts`）
- 页脚恢复时间与 provider 改取「当前选中模型链路内仍活跃的降级条目里 `until` 最小者（并列取链路靠前者）」，不再只看本模型 `stateKey` 条目（`src/router.ts`）
- README 双语（`README.md`、`README.zh-CN.md`）新增「与 pi-subagents 配合」：子会话必须额外加载本扩展、settings 写法与本地开发注意事项；`docs/` 目录说明改为索引指向
- `examples/provider-chain.json` 同步为真实配置（9 个模型，含 `s-*` 子代理模型；`thinkingLevels` 收敛为 `max` / `high`），`examples/README.md` 补一行 pi-subagents 提示

### 工程

- 新增 `docs/README.md`（文档索引与单一权威来源约定）、`docs/architecture.md`（当前状态架构文档：分层与依赖方向、`route()` 决策顺序、降级语义不变量、状态文件/宿主/配置契约）；移除 3 份 `2026-10-15` 日期化设计记录（可从 git 历史取回）；新增 `docs/2026-10-16-footer-recovery-and-icons.md`
- 新增 `AGENTS.md`（面向 AI 编码代理的开发约束：分层铁律、降级语义不变量、状态文件与配置契约、测试与发版规范、变更检查清单），仓库结构块补 `src/command.ts`
- 测试：页脚断言同步新图标与文案，并新增「链路内多条活跃条目取最早恢复（并列取链路靠前者）」用例（`tests/ui.test.ts`、`tests/router.test.ts`、`tests/entry.test.ts`）
- `LICENSE` 版权行补邮箱

## 0.2.0 - 2026-10-16

降级文案收敛为单一出口（notify 与转录条目同句），手动降级反馈去重；README 双语化。

### 功能

- 降级文案统一出口 `degradeLine`：notify 与转录条目共用同一句，转录条目补上受限 provider（`src/ui.ts`、`src/constants.ts`）
- 转录条目新增 `from`（受限方 provider）：档位 ≥ 1 时记录实际受限的 provider，旧条目缺失时回落 `provider`（`src/transcript.ts`、`src/router.ts`、`extensions/provider-chain.ts`）
- 新增手动降级专用文案 `manualDegradeNotice`，`/chain degrade` 不再显示「额度受限（manual）」（`src/constants.ts`）

### 变更

- `/chain degrade` 状态已变化时不再重复回显（结果由 `⚠` 降级通知承担），未变化时回显实际生效档位（`src/router.ts`、`extensions/provider-chain.ts`）
- 「盘上已有更深档位」文案改为「已存在降级档位，保持 level=N（…），至 …」（`src/constants.ts`、`src/ui.ts`）
- README 双语化：`README.md` 改为英文（默认），中文迁入新增 `README.zh-CN.md`，顶部互相链接；安装命令不再带版本号（`README.md`、`README.zh-CN.md`、`examples/README.md`）

### 工程

- 移除 `entryDegradeLine` / `manualDegradeLine` / `degradeNotice`，统一到 `degradeLine`；同步改写测试（`tests/ui.test.ts`、`tests/router.test.ts`、`tests/entry.test.ts`）
- release skill 同步 README 双语与「发版不改 README」口径（`.agents/skills/release/SKILL.md`）

## 0.1.0 - 2026-10-16

首个版本：扩展从 `~/.pi/agent/extensions/provider-fallback.ts`（后改名 `provider-chain.ts`）迁入本仓库并模块化。
