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
- **状态栏快捷悬浮窗**：底部状态栏提供 5 个行情槽位 + 1 个状态入口，点击即可打开悬浮操作窗，支持一键开关状态栏、拖拽排序、单槽位秒换标的及快速切换配色模式。
- **题材分组强弱统计**：内置常见行业龙头与热门标的题材映射，实时聚合组内平均涨跌幅、涨跌家数与领涨龙一，支持自定义增删改题材分组。
- **盘中异动静默记录**：支持全局涨跌幅、涨跌停、5 分钟急拉/急跌以及单股目标价/止损价预警，具备冷却去重与冷启动防误报机制；所有记录静默收纳于面板「异动」Tab，不弹系统桌面通知打扰工作。
- **原生 Canvas 分时图**：无外部图表库依赖，绘制当日 1 分钟分时线、均价线、昨收虚线与成交量柱状图，支持十字光标悬停查看逐分钟详情。
- **双源高可用行情**：腾讯财经主源（批量并发 + GBK 解码）搭配新浪财经兜底；开启「仅交易时段自动轮询」后，非交易时段自动降频休眠，节省资源。

## 透明权限说明

本插件遵循最小权限原则，仅申请以下 2 项受控能力：

| 权限 | 用途说明 |
| --- | --- |
| `storage:own` | 持久化保存插件自选股列表、题材分组、单股预警规则与当日异动冷却记录 |
| `settings:own` | 读写插件自身设置项（状态栏开关、刷新间隔、配色模式、异动阈值等） |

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
