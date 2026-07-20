# rc-bridge 使用指南 / Usage Guide

本指南解决的是「怎么用 rc-bridge」——从零把这套第三方 Remote Control bridge 跑通、把一个真 `claude remote-control` attach 到自建控制面、以及出问题时怎么定位。它是 how-to,不是逆向记录。

## 与 reports 的关系

[`reports/`](../../reports/) 回答的是「**怎么逆出来的**」——对 Claude Code 2.1.191/2.1.214 二进制的静态逆向 + 实证,带 `[C]/[I]` 证据标注与行号,是决策记录与权威事实源。本 guide 回答的是「**怎么用**」——命令、runbook、排错。两者互链:guide 里每个结论都尽量指回对应 report 章节,不重复其长文。

顶层 [`README`](../../README.md) 是三层架构(engine/api/broker)的一句话概览 + 运行验证清单;本 guide 是它的展开。

## 阅读顺序

先读 [Getting started](getting-started.md) 把自检与 spawn 契约跑绿,建立「控制面 + broker + 数据面」的手感;再按需要跳到对应篇。控制面 MITM(把真 `claude` attach 上来)是本 guide 的重头戏,单独成篇。

## 篇目

- [Getting started](getting-started.md) —— 最快跑通路径:自检 → spawn 契约 → 独立控制面 + broker + operator → 真 CLI 连接($0)→ billed 真回合。命令逐条可跑。
- [Architecture](architecture.md) —— 两平面(control/data)、`CCR ⊂ RC`、engine/api/broker 三层、session 生命周期。深链 [reports/01](../../reports/01-architecture.md),不重复长文。
- [Control-plane attach](control-plane-attach.md) —— **重头戏**:把一个真 `claude remote-control` attach 到自建控制面(Route B)。完整转述 [`exp/rc-control-plane-mitm`](../../../exp/rc-control-plane-mitm/README.md) 的实证 runbook:namespace 隔离、自签 `api.anthropic.com` 证书、RC 本地资格门完整地图、最小 dummy 凭据配方、挂真 rc-bridge 引擎、数据面 worker 连接。
- [Data plane](data-plane.md) —— worker 真正连入的数据面(ccr-ingress):两条 `/worker/*` 路径、`worker/register`→`worker_epoch`、SSE 入站 + POST 出站、三种心跳。深链 [reports/03](../../reports/03-transport.md)。
- [Troubleshooting](troubleshooting.md) —— 常见错误 → 定位:RC 本地门各条报错缺哪个 claim、feature-flag 门、TLS 不受信、`invalid worker_epoch`、workspace not trusted、approved-host 解析。

## 约定

- **跑在 Bun 上**。所有 `bun …` 命令的工作目录默认是 [`rc-bridge/`](../../);`./probe-*.sh`、`./run-ns.sh` 的工作目录是 [`exp/rc-control-plane-mitm/`](../../../exp/rc-control-plane-mitm/)。
- **两条计费边界**要分清:自检 / spawn 契约 / cli-validate / 控制面 MITM 全是 **$0**(不注入真回合就不打真推理);只有 `scenarios/e2e-joint.mjs` 会跑一次 billed 真回合(~$0.34,走你自管的 model channel)。
- **dummy 凭据只过通信/框架层,不做真推理**。model channel 是用户自管的独立关注点,详见 [reports/02](../../reports/02-registration-and-credentials.md) 的 scope line。
