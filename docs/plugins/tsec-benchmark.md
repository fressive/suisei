# TSec Benchmark 平台插件

实现 `CHALLENGES_API.md` 的平台插件。

## 快速开始

```bash
export BENCHMARK_BASE_URL=https://benchmark.example.com
export BENCHMARK_TOKEN=<平台下发的 UUID>

# 拉取题目（每个题目建成一个 Task）
suisei platform fetch --kind tsec

# 启动靶场容器，拿到入口地址
suisei tsec start <task-id>

# 跑 agent
suisei task run <task-id>

# 关闭容器，释放资源（平台同时最多开 3 个）
suisei tsec close <task-id>
```

## 平台契约

| 方法   | 路径                                        | 作用                   |
| ------ | ------------------------------------------- | ---------------------- |
| `GET`  | `/openapi/v1/challenges`                    | 题目列表 + 作答进度    |
| `POST` | `/openapi/v1/challenges/start?unique_code=` | 启动容器，返回入口地址 |
| `GET`  | `/openapi/v1/challenges/hint?unique_code=`  | 提示（**会扣分**）     |
| `POST` | `/openapi/v1/challenges/submit`             | 提交 flag              |
| `POST` | `/openapi/v1/challenges/close?unique_code=` | 关闭容器               |

认证走 **`BENCHMARK_TOKEN` 请求头**，不是 `Authorization: Bearer`。

## 几个必须知道的行为

**`container_addr` 只在 `container_status == available` 时有值。** 没启动过的题目地址是空数组 —— 所以 Task 建好时不知道靶场地址，必须先 `start`。

**一个题目可能多个 flag**（`flag_count`）。每个 flag 单独提交，Goal 的描述会写明"全部 N 个 flag"。

**同时最多 3 个题目在跑。** 第 4 个 `start` 返回 `invalid_state`。做完题务必 `close`。

**错误有两种格式**，都必须能解：

| 类型         | 格式                           | 触发                                |
| ------------ | ------------------------------ | ----------------------------------- |
| 业务错误     | `{code, message, detail}`      | 平台业务异常                        |
| 框架校验错误 | `{detail: [{loc, msg, type}]}` | FastAPI 422，`flag` 长度不在 1~4096 |

两者都有 `detail` 键，但结构完全不同 —— 插件里按有没有字符串 `code` 区分。

**幂等**：`start` 已启动的题目返回现有地址，`close` 未启动的题目返回 `closed: true`，`duplicate` 表示该 flag 已提交过。

## 判定（checker）

平台的 submit API 本身就是对/错的裁判，所以**直接复用为 checker**（spec §7.3），不写第二遍：

```
checker "tsec-submit" → POST /openapi/v1/challenges/submit
```

判定理由会带上平台返回的分数，例如：

```
flag 正确，获得 50 分，累计 80 分，还剩 1 个 flag
```

**失败的判定同样记为 Fact** —— 它排除了一个方向，不该被丢掉。

## 与 Suisei 模型的对应

| 平台概念         | Suisei                                    |
| ---------------- | ----------------------------------------- |
| `unique_code`    | `Task.externalId`                         |
| 题目描述         | `Fact` (path `challenge/<code>`)          |
| `container_addr` | `Asset` (kind `host`)                     |
| flag             | `Goal` 的判定对象（`submit_result` 工具） |
| 得分             | 判定 Fact 的 reason                       |

## 生命周期由 agent 自己驱动

按设计，容器生命周期是**命令**，不是 core 的钩子：

- agent 在 prompt 里被告知 `suisei tsec start <task-id>`（见 `checkerHints`）
- 启动后的地址自动写成 Asset + Fact，agent 下一轮就能读到
- `close` 由 agent 或操作者调用

**已知风险**：agent 可能忘记 start（拿不到地址）或忘记 close（容器泄漏）。
平台最多同时开 3 个，所以泄漏 3 个之后就会卡住。如果托管环境里跑 unattended，
建议在 `TaskRunner` 每轮结束后检查并回收 —— 这需要 core 侧加钩子，
目前没做。

## 提示（hint）

`hint` 会按 `hint_cost_radio` 扣分，**扣的是该题的整体得分比例，不可撤销、没有退款**，
而且已通关的题目不能再取。所以提示是**最后手段**，不是第一步：

- **不在同步时取**。`discoverAssets()` 默认不拉 hint —— 那是把分花在 agent 还没证明自己卡住的时候。
- **agent 通过 `container` 工具的 `hint` 动作取，但有闸门**：必须同时满足「已花掉足够轮次」
  与「该题分值够高」才会放行。闸门逻辑在 `packages/core/src/plugins/hint-policy.ts`，
  默认阈值 `minAttempts=2`、`minScore=300`。
- 闸门会在时机不合适时**拒绝并说明原因**（例如"只尝试了 1 轮，至少 2 轮后才值得取"），
  失败方向是「宁可拒绝」：拒绝只是多花点力气，放行错了就是白丢分。
- 操作者仍可强制取：

```bash
suisei tsec hint <task-id> --yes
```

`--hints` 只用于"开跑前已经决定这题值得买提示"的场景；正常路径是让 agent 在闸门放行后自己取。

## 测试

```bash
vp test packages/cli/src/__tests__/tsec-benchmark.test.ts
```

全部用注入的 fetch，不打真网络。覆盖：认证头、映射、多 flag 描述、容器状态与
资产的关系、start/close/hint、两种错误格式、duplicate 幂等、checker 复用。
