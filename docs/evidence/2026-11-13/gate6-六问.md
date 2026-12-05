# Gate 6 六问证据（2026-11-13）

> 由 `node tools/gate6.mjs` 生成。被测对象是一个真 hub（临时 dataDir、端口 0），
> 六类故障依次注入，下面的审计原文直接取自 `actions.jsonl`，未经改写。

## 一、六问怎么答（字段 → 本次实测）

| 评审稿的六问 | 靠哪个字段回答 | 本次实测 |
|---|---|---|
| 谁触发的？ | `origin` | brain / shell / admin |
| 执行了什么？ | `id` + `params` | exec.run，params 例：`{"tool":"echo","args":["gate6"]}` |
| 为什么允许或拒绝？ | `decision` + `error` | allowed / denied |
| 是否真的执行？ | `state` 时间线（accepted → executing → 终态） | accepted / executing / unknown / done / confirming / cancelled / failed / denied |
| 是否重试或重放？ | `correlationId` 重复出现的记录 + 拒绝原因 | 见用例 ④：同 cid 不重跑、不同内容拒绝 |
| 最后状态是什么？ | `state` + `error` | accepted / executing / unknown / done / confirming / cancelled / failed / denied |

单条审计的完整字段：

```json
{
  "ts": "2026-11-13T12:47:02.707Z",
  "correlationId": "c501ee39-7def-4618-a212-056f787fcffa",
  "id": "exec.run",
  "target": "exec",
  "danger": false,
  "origin": "brain",
  "params": "{\"tool\":\"echo\",\"args\":[\"gate6\"]}",
  "decision": "allowed",
  "error": null,
  "state": "done",
  "payloadHash": "3560252bc21f019e"
}
```

## 二、六类故障注入逐条

### ① 正常执行：接收 → 执行 → 成功终态

- 结果：✅ 通过
- 实测：state=done，stdout="gate6 gate6"
- 审计原文：

```json
{"ts":"2026-11-13T12:47:02.674Z","correlationId":"c501ee39-7def-4618-a212-056f787fcffa","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"echo\",\"args\":[\"gate6\"]}","decision":"allowed","error":null,"state":"accepted","payloadHash":"3560252bc21f019e"}
{"ts":"2026-11-13T12:47:02.674Z","correlationId":"c501ee39-7def-4618-a212-056f787fcffa","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"echo\",\"args\":[\"gate6\"]}","decision":"allowed","error":null,"state":"executing","payloadHash":"3560252bc21f019e"}
{"ts":"2026-11-13T12:47:02.707Z","correlationId":"c501ee39-7def-4618-a212-056f787fcffa","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"echo\",\"args\":[\"gate6\"]}","decision":"allowed","error":null,"state":"done","payloadHash":"3560252bc21f019e"}
```

### ② 危险动作：未确认前无副作用，取消后 cancelled

- 结果：✅ 通过
- 实测：confirming → cancelled（从未进入 executing）
- 审计原文：

```json
{"ts":"2026-11-13T12:47:02.708Z","correlationId":"d3edbc50-fb6f-43c2-b62d-25c92d64cb4c","id":"exec.run","target":"exec","danger":true,"origin":"brain","params":"{\"tool\":\"danger\",\"args\":[\"目标\"]}","decision":"allowed","error":null,"state":"accepted","payloadHash":"7b53c2830a50a969"}
{"ts":"2026-11-13T12:47:02.708Z","correlationId":"d3edbc50-fb6f-43c2-b62d-25c92d64cb4c","id":"exec.run","target":"exec","danger":true,"origin":"brain","params":"{\"tool\":\"danger\",\"args\":[\"目标\"]}","decision":"allowed","error":null,"state":"confirming","payloadHash":"7b53c2830a50a969"}
{"ts":"2026-11-13T12:47:02.708Z","correlationId":"d3edbc50-fb6f-43c2-b62d-25c92d64cb4c","id":"exec.run","target":"exec","danger":true,"origin":"brain","params":"{\"tool\":\"danger\",\"args\":[\"目标\"]}","decision":"allowed","error":"确认超时，自动取消","state":"cancelled","payloadHash":"7b53c2830a50a969"}
```

### ③ 适配器异常：失败进终态，原因落在审计里

- 结果：✅ 通过
- 实测：state=failed，error="退出码 3"
- 审计原文：

```json
{"ts":"2026-11-13T12:47:02.709Z","correlationId":"f3bf9e96-bace-48b3-a27c-04897eaabd0f","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"boom\",\"args\":[]}","decision":"allowed","error":null,"state":"accepted","payloadHash":"f20ab79abd6a0d1e"}
{"ts":"2026-11-13T12:47:02.709Z","correlationId":"f3bf9e96-bace-48b3-a27c-04897eaabd0f","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"boom\",\"args\":[]}","decision":"allowed","error":null,"state":"executing","payloadHash":"f20ab79abd6a0d1e"}
{"ts":"2026-11-13T12:47:02.741Z","correlationId":"f3bf9e96-bace-48b3-a27c-04897eaabd0f","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"boom\",\"args\":[]}","decision":"denied","error":"退出码 3","state":"failed","payloadHash":"f20ab79abd6a0d1e"}
```

### ④ 重复请求：同 cid 不重跑，不同内容被拒

- 结果：✅ 通过
- 实测：同内容 → correlationId dup-1 已经结束（done），不重放；不同内容 → correlationId dup-1 已用过且内容不同，拒绝
- 审计原文：

```json
{"ts":"2026-11-13T12:47:02.742Z","correlationId":"dup-1","id":"exec.run","target":"exec","danger":false,"origin":"shell","params":"{\"tool\":\"echo\",\"args\":[\"一次\"]}","decision":"allowed","error":null,"state":"accepted","payloadHash":"941281399c812bbb"}
{"ts":"2026-11-13T12:47:02.742Z","correlationId":"dup-1","id":"exec.run","target":"exec","danger":false,"origin":"shell","params":"{\"tool\":\"echo\",\"args\":[\"一次\"]}","decision":"allowed","error":null,"state":"executing","payloadHash":"941281399c812bbb"}
{"ts":"2026-11-13T12:47:02.773Z","correlationId":"dup-1","id":"exec.run","target":"exec","danger":false,"origin":"shell","params":"{\"tool\":\"echo\",\"args\":[\"一次\"]}","decision":"allowed","error":null,"state":"done","payloadHash":"941281399c812bbb"}
```

### ⑤ 执行中崩溃：重启后标 unknown，不自动重试

- 结果：✅ 通过
- 实测：crash-1 记录：accepted → executing → unknown
- 审计原文：

```json
{"ts":"2026-11-13T12:47:02.649Z","correlationId":"crash-1","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"echo\",\"args\":[\"慢动作\"]}","decision":"allowed","error":null,"state":"accepted","payloadHash":"seedhash1"}
{"ts":"2026-11-13T12:47:02.649Z","correlationId":"crash-1","id":"exec.run","target":"exec","danger":false,"origin":"brain","params":"{\"tool\":\"echo\",\"args\":[\"慢动作\"]}","decision":"allowed","error":null,"state":"executing","payloadHash":"seedhash1"}
{"ts":"2026-11-13T12:47:02.653Z","correlationId":"crash-1","id":"exec.run","target":"exec","danger":false,"origin":"brain","state":"unknown","payloadHash":"seedhash1"}
```

### ⑥ 权限拒绝：伪造来源、白名单外、参数越权都被拒且无副作用

- 结果：✅ 通过
- 实测：origin=admin → 非法 origin：admin；nope → 没有这个工具：nope；digits(../etc/passwd) → failed
- 审计原文：

```json
{"ts":"2026-11-13T12:47:02.776Z","correlationId":"evil-1","id":"exec.run","origin":"admin","state":"denied","decision":"denied","error":"非法 origin","params":null,"payloadHash":null}
```

## 三、合计

6/6 通过。

复现方式：`node tools/gate6.mjs`（不依赖桌面壳，起的是临时 hub，跑完自动清目录）。
