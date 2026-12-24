# 多莉看盘 (`dolly-stock`)

Orca 原生 A 股 / ETF 实时盯盘插件，基于 `trusted-worker` + HTML 侧边栏面板 + 底部状态栏构建，开箱即用，支持低调摸鱼配色、状态栏快捷悬浮窗、题材分组强弱统计、盘中异动静默记录与原生 Canvas 分时图。

![多莉看盘封面](assets/cover.png)

## 安装方式

### 方式一：Orca CLI 一键安装

```sh
orca plugin install xianyusPadding/orca-dolly-stock
```

### 方式二：Orca 插件商店安装

1. 打开 Orca，进入 **Settings → Plugins**；
2. 在社区目录中搜索 **「多莉看盘」** 直接安装，或点击通过 GitHub 仓库地址安装并填入：
   ```
   https://github.com/xianyusPadding/orca-dolly-stock
   ```

## 功能预览

| 侧边栏实时看盘与原生分时图 | 底部状态栏盯盘与快捷悬浮窗 |
| :---: | :---: |
| ![侧边栏实时看盘、题材分组强弱统计与原生分时图](assets/screenshot-panel.png) | ![底部状态栏实时盯盘与快捷操作悬浮窗](assets/screenshot-statusbar.png) |

## 核心功能亮点

- **开箱即用（零配置看盘）**：首次启动内置 10 只核心宽基指数与热门行业 ETF，无需安装或配置 VS Code LeekFund 即可直接查看实时行情。
- **VS Code LeekFund 白名单安全导入**：支持自动或手动读取本机 VS Code `settings.json` 中的 `leek-fund.stocks` / `statusBarStock` 等白名单字段（兼容 JSONC 注释与尾逗号），严格跳过 `leek-fund.aiConfig` 及任何敏感密钥。
- **3 档摸鱼配色**：
  - `stealth`（摸鱼深灰，默认 `#464646` 低饱和配色，贴合顶部与状态栏视觉风格）
  - `standard`（A 股标准红涨绿跌）
  - `minimal`（极简隐蔽模式）
- **名称 / 代码 / 拼音模糊搜索加自选**：支持按股票名称、代码或拼音首字母实时模糊检索并一键加入自选，兼容中文输入法（IME）组字体验。
- **顶部显示设置浮窗与状态栏快捷悬浮窗**：侧边栏顶部工具栏右侧提供齿轮「显示设置」浮窗，集中控制底部状态栏与异动板块开关；底部状态栏提供 5 个行情槽位 + 1 个状态入口，点击即可打开悬浮操作窗，支持一键开关状态栏、拖拽排序、单槽位秒换标的及快速切换配色模式。
- **题材分组强弱统计**：内置常见行业龙头与热门标的题材映射，实时聚合组内平均涨跌幅、涨跌家数与领涨龙一，支持自定义增删改题材分组。
- **盘中异动静默记录与一键开关**：支持全局涨跌幅、涨跌停、5 分钟急拉/急跌以及单股目标价/止损价预警，具备冷却去重与冷启动防误报机制；所有记录静默收纳于面板「异动」Tab，不弹系统桌面通知打扰工作，并支持随时关闭异动显示并暂停后台评估（保留已有规则与记录，重新开启即恢复）。
- **原生 Canvas 分时图**：无外部图表库依赖，绘制当日 1 分钟分时线、均价线、昨收虚线与成交量柱状图，支持十字光标悬停查看逐分钟详情。
- **双源高可用行情**：腾讯财经主源（批量并发 + GBK 解码）搭配新浪财经兜底；开启「仅交易时段自动轮询」后，非交易时段自动降频休眠，节省资源。
- **内置 MCP Server 与本地 JSON 快照**：通过 `contributes.mcpServers` 注册零依赖 stdio MCP Server（`dolly-stock`），支持 AI Agent 实时查询持仓/行情/题材强弱并增删自选、管理题材分组、调整状态栏持仓顺序；同时自动原子同步状态至 `~/.orca/dolly-stock/snapshot.json`，即使插件未运行也可只读回退查询。

## 内置 MCP Server 与本地快照

### 1. 内置读写 MCP Server（`dolly-stock`）

插件在 `orca-plugin.json` 中通过 `contributes.mcpServers` 声明了零第三方依赖的 stdio MCP Server（`node ./src/mcp-server.mjs`），在 Orca 启用插件后可在 **Settings → MCP servers（From plugins）** 中查看并向 Agent 暴露以下工具：

- **只读与刷新**：`get_snapshot`（支持 `includeQuotes` / `onlyStatusBar` 精简返回；插件未运行时自动回退读取本地 `snapshot.json`）、`refresh_quotes`、`search_stock`
- **自选与状态栏管理**：`add_stock`、`remove_stock`、`toggle_status_bar`、`reorder_status_bar`
- **题材分组管理**：`save_theme`、`delete_theme`、`assign_theme`（支持 `themeIds` 或中文 `themeNames`，并支持 `replace` / `add` / `remove` 模式）

运行中的插件 Worker 会在本地回环地址 `127.0.0.1` 监听随机空闲端口，并通过 32 字节随机 Bearer Token 鉴权（连接信息以 `0600` 权限写入 `~/.orca/dolly-stock/bridge.json`，Worker 退出时自动清理）。

### 2. 本地 JSON 快照（只读零依赖回退）

插件初始化完成、任何自选/状态栏/题材/设置变更以及行情刷新后，都会以 `0600` 权限原子写入 `~/.orca/dolly-stock/snapshot.json`（支持通过环境变量 `DOLLY_STOCK_BRIDGE_DIR` 覆盖数据目录），包含 `statusBarCodes`、`watchlist`、`themes`、`themeStats`、`stockThemes`、`quotes`、`settings` 等完整字段，方便外部脚本或在插件未运行时进行只读回退访问。

## 透明权限说明

本插件遵循最小权限原则，仅申请以下 2 项受控能力：

| 权限 | 用途说明 |
| --- | --- |
| `storage:own` | 持久化保存插件自选股列表、题材分组、单股预警规则与当日异动冷却记录 |
| `settings:own` | 读写插件自身设置项（状态栏与异动开关、刷新间隔、配色模式、异动阈值等） |

## 本地开发与校验

在插件仓库根目录执行以下命令进行校验、测试与本地热加载：

```sh
# 1. 运行单元测试、Manifest 校验与静态检查
orca plugin test . --json
orca plugin validate . --json
orca plugin check . --json

# 2. 审查权限清单并加载本地开发版
orca plugin inspect . --json
orca plugin dev load . --json
```

## License

[MIT](LICENSE)
