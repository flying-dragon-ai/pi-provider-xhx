# Autoresearch — 输出预算（max_tokens）策略

## 目标

在**真实账号、真实网关**上，找出「答案完整 + 配额花费最低」的输出预算策略。

失败形态有两种，都要消除：

1. **空正文**：思考 token 吃光 `max_tokens`，`finish_reason=length`，`content` 为空。
2. **截断**：正文写到一半被 `max_tokens` 截断，`finish_reason=length`。

## 指标

- **主指标**：`success_rate`（越高越好）= 通过判定的 prompt 数 / 总 prompt 数。
- **成本轴**：`output_tokens`（越低越好），以及 `reasoning_tokens`、`wall_ms`。

判定（每个 prompt 独立，客观、不针对实现）：

- 有非空正文，**或**有 tool call；
- `stopReason !== "length"`；
- 没有 error 事件。

## 保留规则（防止用配额换指标）

一个变体只有满足下列之一才 `keep`：

- `success_rate` **严格提升**；或
- `success_rate` 持平且 `output_tokens` **更低**。

`success_rate` 持平但 `output_tokens` 更高 → `discard`。这条是硬约束：不允许用「无脑拉满额度」换成功率。

## 反过拟合 / 反作弊

- prompt 集固定且**多样**（短答、长文、重推理、工具调用），不为某个变体调整。
- 不允许按 prompt 内容、模型名、账号做特判。
- 重试必须计入成本：一次实验的 `output_tokens` 是所有尝试之和，不是最后一次。
- 不允许「失败就重试到成功、只记成功那次」。
- 不允许跳过失败样本；失败样本计入分母。
- 变体之间只允许改预算策略，其他行为（限速、超时、流式）保持一致。

## 变体

| 名称 | 上限 | 下限 | 思考吃光升级 | 400 区间收窄 |
|---|---|---|---|---|
| `baseline` | 全局 16384 | 无 | 无 | 无 |
| `catalog` | 目录 `model.maxTokens` | 无 | 无 | 无 |
| `floor` | 目录 | 2048 | 无 | 无 |
| `escalate` | 目录 | 2048 | 升到 8192 重试一次 | 无 |

`escalate` 若胜出，再单独验证 400 区间收窄（用单元测试，不烧配额）。

## 参考实现（外部仓库，只借鉴原则，不照抄代码）

- `xhx2api/internal/server/bodyfix.go`：下限 2048；不设全局上限；按上游 400 报错原文取 `[lo, hi]` 收窄。
- `xhx2api/internal/upstream/sse.go:ReasoningExhausted`：`length` + 正文空 + 思考非空 → 升到 8192 重试一次，二次命中明确报错。
- `dsh-connect/docs/ADR.md`：上限必须逐模型来自目录，全局常量会静默截断。

## 运行

```
node bench/budget-bench.mjs --variant <name> --json
```

输出 JSON：`{ success_rate, output_tokens, reasoning_tokens, wall_ms, cases: [...] }`。
