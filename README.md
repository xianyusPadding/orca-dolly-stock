# 多莉看盘 (`dolly-stock`)

Orca 原生 A 股 / ETF 实时盯盘插件（`trusted-worker` + `ui: "html"` 侧边栏面板 + 底部状态栏）。

## 核心功能

1. **LeekFund 安全导入**：自动/手动读取本机 VS Code `settings.json` 中的 `leek-fund.stocks` / `statusBarStock` 等白名单字段（兼容 JSONC 注释与尾逗号），绝不读取 `leek-fund.aiConfig` 或任何密钥。
2. **实时批量行情**：腾讯财经主源（每批 60 只并发 + GBK 解码）+ 新浪财经兜底，交易时段智能轮询，非交易时段自动休眠降频。
3. **高密度侧边栏列表**：支持搜索过滤、多维排序、添加/删除自选、状态栏星标置顶（最多 5 只）。
4. **底部状态栏盯盘**：预声明 5 只行情槽位 + 1 个模式/异动状态槽位，悬停查看完整开高低收与成交额。
5. **3 档摸鱼配色**：`stealth`（默认 `#464646` 低饱和深灰）、`standard`（A 股红涨绿跌）、`minimal`（极简隐蔽）。
6. **题材分组统计**：内置题材与首版智能预分组种子，实时统计组内平均涨跌幅、涨跌家数与领涨龙一，支持自定义增删改。
7. **盘中异动提醒**：全局涨跌幅 / 涨跌停 / 5 分钟急拉急跌 + 单股目标价 / 止损价 / 自定义阈值，带冷却去重与冷启动防误报。
8. **个股分时图**：原生 Canvas 绘制当日 1 分钟分时线、均价线、昨收虚线与成交量柱状图，支持十字光标悬停提示。

## 权限清单

- `storage:own`：保存自选股、题材分组、单股预警规则与当日异动冷却记录
- `settings:own`：读写插件设置（刷新间隔、配色模式、异动阈值等）
- `notifications:show`：盘中触发异动时发送桌面通知

## 本地开发与加载

```sh
# 1. 校验与测试
orca plugin validate /Users/feilong.xie/.orca/bots/bot/plugins/dolly-stock --json
orca plugin test /Users/feilong.xie/.orca/bots/bot/plugins/dolly-stock --json
orca plugin check /Users/feilong.xie/.orca/bots/bot/plugins/dolly-stock --json

# 2. 查看权限清单后由本人审批加载
orca plugin inspect /Users/feilong.xie/.orca/bots/bot/plugins/dolly-stock --json
orca plugin dev load /Users/feilong.xie/.orca/bots/bot/plugins/dolly-stock --json
```
