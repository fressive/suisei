---
name: suisei-platform-plugin
description: 为 Suisei 编写平台插件（CTF 平台、靶场、渗透测试平台）。涵盖平台 API 连接、任务拉取、资产发现、结果提交、checker 判定实现，以及用注入 fetch 做的平台测试。当需要接入新平台、扩展平台 API、调试平台连接失败、或为已有平台补测试时使用。
license: MIT
metadata:
  author: suisei
  version: "1.0"
---

# 编写 Suisei 平台插件

> **这是给开发者看的文档。**
> Suisei 的运行时 agent 读不到它 —— 它们跑在各自的 Task workspace 里
> （`<data_root>/tasks/<id>/workspace`，在仓库之外），看不到仓库里的任何文件。
> 本文档是写插件时读的手册。

Suisei 的插件只暴露**平台差异**，不侵入核心模型。核心只认识 `TaskSpec`、`Fact`、`SubmitResult` 三样东西。

## 先读这几个文件

写之前先看现有实现，它们是接口的活文档：

| 文件                                              | 看什么                                                         |
| ------------------------------------------------- | -------------------------------------------------------------- |
| `packages/core/src/plugins/types.ts`              | 插件接口定义（`InputPlugin` / `OutputPlugin` / `GoalChecker`） |
| `packages/cli/src/plugins/ctf-platform.ts`        | 完整参考实现，三个角色都有                                     |
| `packages/cli/src/__tests__/ctf-platform.test.ts` | 测试写法（注入 fetch，不打真网络）                             |
| `packages/cli/src/bin.ts`                         | 插件怎么注册进 `app.plugins` 和 `app.checkerRegistry`          |
| `docs/spec.md` §7                                 | 插件边界规范                                                   |

## 直接用模板

本目录自带两个模板，复制过去改 `TODO` 部分即可：

- `templates/platform-plugin.template.ts` → `packages/cli/src/plugins/<平台名>.ts`
- `templates/platform-plugin.test.template.ts` → `packages/cli/src/__tests__/<平台名>.test.ts`

模板文件带 `.template.ts` 后缀，所以 `vp test` 的 `**/*.test.ts` 扫描不会把它们当测试跑起来
（它们引用的是还不存在的 `../plugins/my-platform.ts`）。复制后按目标路径改名即可。

模板里已经处理好了注入 fetch、集中认证、headers 归一化、失败不抛异常这些容易出错的地方。

## 三个角色

一个平台通常实现其中两到三个。**它们互相独立**，不要在一个类里硬塞全部职责 —— 分文件更好读。

### 输入侧：拉任务、解目标

```typescript
interface InputPlugin {
  name: string;
  /** 拉取待办任务 */
  fetchTasks(): Promise<TaskSpec[]>;
  /** 把目标解析成资产和初始事实 */
  discoverAssets?(task: TaskSpec): Promise<{ assets: TaskSpec["assets"]; facts: FactSpec[] }>;
}
```

`TaskSpec` 的关键字段：

```typescript
{
  externalId: string;        // 平台本地 id
  title: string;
  origin: string;            // 任务起点：目标主机 + 附件说明
  goals: Array<{
    description: string;     // Goal 的人类可读描述
    checkerKind: "programmatic" | "llm" | "manual";
    checkerName?: string;    // programmatic: 注册的验证器名
    criteria?: string;       // LLM 评判的判定标准
  }>;
  assets: Array<{ kind: "host" | "domain" | "url" | "service" | "credential"; name: string; meta?: Record<string, unknown> }>;
  attachments?: string[];    // 附件本地路径
}
```

**Goal 的 `checkerKind` 要选对**：

- 平台提交 API 返回对/错 → `programmatic`
- 需要语义判断（"已取得 host-C 的 shell"）→ `llm`，且**必须给 `criteria`**
- 托管环境人工判定 → `manual`

### 输出侧：提交结果

```typescript
interface OutputPlugin {
  name: string;
  /** 提交答案（flag / 成果） */
  submit(task: Task, candidate: string): Promise<SubmitResult>;
  report?(event: ProgressEvent): void;
}
```

`SubmitResult` 是 `{ submitted: boolean; correct?: boolean; message?: string }`。

**注意**：`correct` 是平台说的，不是插件猜的。平台没返回就留 `undefined`，别填 `false` —— 两者语义不同，`false` 表示"平台判定为错"，`undefined` 表示"平台没说"。

### Checker：判定具体结果

checker 评判的是**一个具体结果**，不是证据链：

| 场景     | 提交的结果                       |
| -------- | -------------------------------- |
| CTF      | `flag{abc}`                      |
| 渗透     | `RCE on host-A via stored XSS`   |
| 代码审计 | `SQLi in User.lookup (param id)` |

```typescript
interface GoalChecker {
  name: string;
  verify(ctx: CheckContext): Promise<CheckResult>;
}
```

`CheckContext` 里：

- `result` —— **待评判的结果**（checker 的判定对象）
- `detail` —— 复现细节：步骤、目标地址、证据位置
- `facts` —— 任务图里的事实，是**上下文**，不是判定对象
- `candidate` —— `result` 的别名，老代码用

`CheckResult` 是 `{ passed: boolean; reason: string; factContent?: string }`。**`reason` 必填** —— 它会被记为 Fact，判定过程要可审计。

**checker 必须复测，不能做字符串匹配。** 关键词匹配会产生假阳性：结果里写着"未能确认 SSH 服务"也会命中 "SSH"。真 checker 要把 flag 交给平台验，或自己连上去跑一遍。

## 平台连接

### 注入 fetch，不要硬编码 globalThis.fetch

```typescript
export class MyPlatformPlugin implements InputPlugin, OutputPlugin {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: MyPlatformOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
}
```

这是**测试能不能跑**的关键 —— 注入后测试不需要真网络。

### 集中处理认证和错误

```typescript
private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.token}`,
      ...normalizeHeaders(init.headers),
    },
  });
  if (!response.ok) {
    throw new Error(`platform API ${response.status}: ${await response.text().catch(() => "")}`);
  }
  return (await response.json()) as T;
}
```

`normalizeHeaders` 把 `HeadersInit`（可能是数组或 `Headers` 实例）转成普通对象。**直接展开数组会得到索引键而不是 header 名**：

```typescript
function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) return Object.fromEntries(headers) as Record<string, string>;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}
```

**凭据从环境变量读，不要从参数硬编码**：

```typescript
const token = process.env["MY_PLATFORM_TOKEN"];
if (!token) throw new Error("缺少 MY_PLATFORM_TOKEN");
```

### 提交失败不要抛，要返回结果

平台挂了不等于 flag 错了。抛异常会让整个 task 崩掉：

```typescript
async submitFlag(candidate: string): Promise<SubmitResult> {
  try {
    const result = await this.request<{ correct: boolean; message?: string }>("/submit", {
      method: "POST",
      body: JSON.stringify({ flag: candidate }),
    });
    return { submitted: true, correct: result.correct, message: result.message };
  } catch (error) {
    return {
      submitted: false,
      correct: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
```

## 平台测试

**用注入的 fetch 测，不打真网络。** 一个手写的 fetch 替身足够覆盖绝大多数情况。

### 基础替身

```typescript
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
```

### 测映射：平台的响应 → TaskSpec

```typescript
it("把平台题目映射成 TaskSpec", async () => {
  const plugin = makePlugin(async () =>
    Promise.resolve(
      jsonResponse([{ id: 7, name: "pwn-easy", category: "pwn", target: "10.0.0.5", port: 1337 }]),
    ),
  );

  const specs = await plugin.fetchTasks();
  expect(specs).toHaveLength(1);
  expect(specs[0]?.externalId).toBe("7");
  expect(specs[0]?.assets[0]).toMatchObject({ kind: "host", name: "10.0.0.5" });
  // Goal 指向一个可解析的 checker
  expect(specs[0]?.goals[0]?.checkerKind).toBe("programmatic");
  expect(specs[0]?.goals[0]?.checkerName).toBe("my-submit");
});
```

### 测提交：平台的对/错原样透传

```typescript
it("把平台判定原样返回", async () => {
  const plugin = makePlugin(async () =>
    Promise.resolve(jsonResponse({ correct: true, message: "accepted" })),
  );
  const result = await plugin.submitFlag("flag{ok}");
  expect(result.submitted).toBe(true);
  expect(result.correct).toBe(true);
});
```

### 测失败：不抛异常

```typescript
it("平台 500 时不抛异常", async () => {
  const plugin = makePlugin(async () => Promise.resolve(new Response("boom", { status: 500 })));
  const result = await plugin.submitFlag("flag{bad}");
  expect(result.submitted).toBe(false);
  expect(result.message).toContain("500");
});
```

### 测 checker：复用 submit 就是 checker

平台提交 API 本身就是对/错的裁判 —— **不要写两遍**（spec §7.3）：

```typescript
it("submit API 直接复用为 checker", async () => {
  const plugin = makePlugin(async () => Promise.resolve(jsonResponse({ correct: true })));
  const checker = plugin.asChecker();
  expect(checker.name).toBe("my-submit");

  const result = await checker.verify({
    task: { id: "t", projectId: "p", title: "t", status: "active", createdAt: "" },
    goal: {
      id: "g",
      taskId: "t",
      description: "拿到 flag",
      checkerKind: "programmatic",
      checkerName: "my-submit",
      criteria: "",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByFactId: null,
      createdAt: "",
    },
    facts: [],
    assets: [],
    result: "flag{ok}",
    detail: null,
    candidate: "flag{ok}",
  });
  expect(result.passed).toBe(true);
  expect(result.reason).toBeTruthy();
});
```

**`reason` 必须有值** —— 测试要断言它，否则线上会出现没理由的判定。

### 测边界

```typescript
it("拒绝空结果", async () => {
  /* ... */
});
it("平台返回 correct: false 时不通过", async () => {
  /* ... */
});
it("平台没返回 correct 时 correct 是 undefined 而不是 false", async () => {
  /* ... */
});
```

最后一条容易写错：`correct: undefined` 和 `correct: false` 语义不同。

## 注册

```typescript
export function registerMyPlatform(
  registry: PluginRegistry,
  options: MyPlatformOptions,
): MyPlatformPlugin {
  const plugin = new MyPlatformPlugin(options);
  registry.inputs.set(plugin.name, plugin);
  registry.outputs.set(plugin.name, plugin);
  registry.checkers.set("my-submit", plugin.asChecker());
  return plugin;
}
```

在 `packages/cli/src/bin.ts` 里挂上：

```typescript
const plugin = registerMyPlatform(app.plugins, { baseUrl, token });
app.checkerRegistry.register(plugin.asChecker());
```

注意 `app.plugins` 和 `app.checkerRegistry` 是**两张表**：前者给核心用（输入/输出侧），后者给 checker 用（判定时按名字查）。两处都要注册。

## 提交前自查

- [ ] 凭据从环境变量读，没有硬编码 token
- [ ] `fetch` 可注入，测试不打真网络
- [ ] `request` 集中处理认证和 HTTP 错误
- [ ] 提交失败返回 `SubmitResult`，不抛异常
- [ ] `correct` 用平台原值，没返回就 `undefined`
- [ ] checker 的 `reason` 非空
- [ ] checker **复测**结果，不做关键词匹配
- [ ] Goal 的 `checkerKind` 选对，`llm` 的话给了 `criteria`
- [ ] `normalizeHeaders` 处理了数组形式的 headers
- [ ] 测试覆盖：映射、提交、失败、checker、边界
- [ ] `vp -C packages/cli check` 和 `vitest run` 都过

## 常见坑

**Goal 描述和 criteria 不是一回事。** description 是"要达成什么"，criteria 是"怎么算达成"。LLM 评判没有 criteria 只会附和。

**资产名要能推断出 kind。** `10.0.0.5` → host，`example.com` → domain，`https://...` → url。Suisei 有 `inferAssetKind` 做这件事。

**别把平台细节漏进核心模型。** 如果 core 里出现了 `if (platform === "xxx")`，说明边界破了。

**插件不负责写图。** 插件产出 `TaskSpec` / `FactSpec` / `SubmitResult`，由核心的 GraphService 落图。插件直接写库就破坏了"主 Agent 是唯一写入者"。
