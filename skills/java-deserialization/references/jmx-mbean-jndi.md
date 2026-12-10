# JMX / MBean / JNDI / Actuator Exploitation Notes

## 安全与状态隔离前置
- 通过 JMX / Jolokia 调用任何写入、注册或重载 MBean 的操作（如创建 Context、注册 Realm/Valve、写入配置并 `reload`）前，务必先确认目标操作不会破坏正在承载当前控制面或主业务入口的默认 Context/Dispatcher，避免触发 `Connection refused` 或全局 500；
- 优先选择只读 MBean 查询（列举环境属性、数据源配置、已注册 Bean 与运行参数），或将测试用 Context/MBean 挂载到隔离的临时上下文路径与独立目录，验证完毕后再决定是否进一步利用。

## 环境与出网自检
- 若使用 `JNDI` / `LDAP` / `RMI` 远端引用或基于环境变量/系统属性的链路，先检查目标与沙盒回调端点之间的网络连通性（注意容器 NAT 与防回环限制，避免对沙盒回连本地地址做无意义阻塞尝试）。
- 多条同类 MBean / JNDI 链之间优先验证前置依赖已确认存在（目标类/属性已在 `list` / `env` / 源码或堆栈中实证出现）的一条，再进入下一条，避免在同一阻塞原语上盲目重复超时。

## 常见原语方向（按目标栈实际暴露能力选择）
- **只读与属性操控**：读取环境密钥、连接串、日志/配置路径或触发显式可控的配置重载；
- **动态注册或属性注入**：利用可写 MBean 属性（如类加载器相关路径、模板/脚本解析器配置、数据源 URL）转向代码执行或可控响应；
- **反序列化与工厂引用**：结合 `ysoserial` / `java-chains` / `jndi_ref_probe.py` 与本地 Java 源码条件选择对应 Gadget，不要盲打未在依赖中出现的第三方库链。

## Spring Boot Actuator 路径

不是字节流反序列化，但同样是把「对象实例化」交给应用替你完成，且常是唯一可行路径。

### 判据

- `/actuator` 未做鉴权或只校验了外层路由；`/actuator/env`、`/actuator/beans`、`/actuator/health` 任一可读。
- Spring Boot 2.x 的 `/actuator/env` 默认脱敏 `*password*`/`*secret*`，但键名仍可读，用于定位数据源、日志路径、SPI 配置项。

### 常见落点

| 端点 | 用途 |
|---|---|
| `/actuator/env` | 读键名与值（脱敏项看键名），确认有哪些可写属性 |
| `/actuator/refresh` | 触发 `@ConfigurationProperties` 重绑定；`POST` 到 env 写入后调用 |
| `/actuator/beans` | 列 Bean 与类名，反推可用 gadget 库（配合 SKILL §2） |
| `/actuator/heapdump` | 下载堆转储，离线翻凭据与类路径 |
| `/actuator/threaddump`、`/actuator/mappings` | 路由与运行态，找隐藏接口 |

### 写入后转向执行

1. **日志路径** — 改 `logging.file.name` 指向 web 可访问目录，再触发日志写入（参考 php/misc 的日志投毒思路，但这里是 Java 侧）。
2. **数据源** — 改 `spring.datasource.url` 指向自己的 JDBC 服务，用 JDBC 反序列化或伪造 MySQL 驱动回包。
3. **SPI / 云配置** — `spring.cloud.*` 属性常能落地到远端拉取与加载。

### 隔离要求

写任何属性或 `reload` 前，先确认不会破坏当前承载控制面或主业务入口的默认 Context/Dispatcher——避免 `Connection refused` 或全局 500。优先只读枚举，写入尽量落在独立键上。
