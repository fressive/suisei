# Web 框架、组件与服务指纹参考 (`asset-discovery`)

## 1. 常见 Web 框架与语言栈指纹速查

| 栈 / 框架 | 响应头 / Cookie 特征 | 页面 / 静态资源 / 报错特征 | 典型版本与漏洞检索关键词 |
|---|---|---|---|
| **Flask (Werkzeug)** | `Server: Werkzeug/x.y.z Python/...`、`Set-Cookie: session=eyJ...`（itsdangerous 签名） | 默认 404 HTML `The requested URL was not found on the server`；debug PIN 页面 | `flask`, `werkzeug`, `jinja2`（注意 SSTI） |
| **Django** | `Set-Cookie: csrftoken=...` / `sessionid=...` | `/static/admin/`、表单 `csrfmiddlewaretoken`、Debug 页 `Using the URLconf defined in` | `django`, `djangorestframework` |
| **FastAPI / Starlette** | `Server: uvicorn` | `/openapi.json` (`"title":"FastAPI"`), `/docs` (Swagger UI), `{"detail":"Not Found"}` | `fastapi`, `starlette`, `uvicorn`, `pydantic` |
| **Bottle / Tornado** | `Server: WSGIServer/...`、`TornadoServer/x.y.z`、`_xsrf` | Bottle `%` 语句模板报错或 Tornado `_xsrf` 表单字段 | `bottle`, `tornado` |
| **Next.js (React)** | `X-Powered-By: Next.js`、`X-Nextjs-*` | `/_next/static/`、`__NEXT_DATA__`、RSC 请求头 `Next-Action` / `RSC: 1` | `next.js`, `react-server-dom-webpack` |
| **Nuxt.js (Vue)** | `X-Powered-By: Nuxt` | `/_nuxt/`、`__NUXT__` | `nuxt`, `nitro` |
| **Express / NestJS** | `X-Powered-By: Express`、`connect.sid` | Express 默认 `Cannot GET /...`；NestJS JSON `{"message":"Cannot GET ...","statusCode":404}` | `express`, `nestjs`, `ejs`/`pug`/`handlebars` |
| **Spring Boot / Tomcat** | `Set-Cookie: JSESSIONID=...` | `Whitelabel Error Page`、`/actuator/health`、JSON `{timestamp,status,error,path}`、`Apache Tomcat/x.y.z` | `spring-boot`, `spring-framework`, `tomcat`, `jackson` |
| **Laravel (PHP)** | `Set-Cookie: laravel_session=...; XSRF-TOKEN=...` | `_ignition` / `Whoops!` 报错页 | `laravel`, `ignition`, `symfony` |
| **ThinkPHP (PHP)** | `X-Powered-By: ThinkPHP` | URL `s=index/...` 路由风格、ThinkPHP 错误页 | `thinkphp` |
| **WordPress (PHP)** | `X-Pingback`、`Link: <.../wp-json/>` | `/wp-content/`、`/wp-includes/`、`/wp-login.php` | `wordpress`, 具体插件名 |
| **Ruby on Rails** | `X-Runtime`、`_rails_session` | `csrf-param` meta、`Action Controller: Exception caught` | `rails`, `actionpack`, `puma` |
| **ASP.NET Core / IIS** | `Server: Microsoft-IIS/...`、`X-AspNet-Version`、`.AspNetCore.*` | `__VIEWSTATE`、`ASP.NET_SessionId` | `asp.net core`, `iis` |
| **Go (`net/http` / Gin)** | 多无 `X-Powered-By` | 404 纯文本 `404 page not found` | 结合路径/API 与二进制特征判断 |

---

## 2. 多跳反代隔跳与双指纹拆解规范

1. **外层代理与内层应用必须分开记录**：
   - 遇到外层 `nginx/1.24.0` 或 `envoy` 反代内网 `gunicorn` / `uvicorn` / `next.js` / `spring-boot` 时，**严禁将外层 `nginx/1.24.0` 当成内网服务的组件版本**。
   - 若内网服务同时存在“上层产品 + 底层框架”（如 `Dify` 基于 `Next.js`、`Gradio` 基于 `FastAPI`、`OFBiz` 基于 `Tomcat`），调用 `record_fact` 与 `vollection` 时须同时记录**产品名与底层框架名**。
2. **宿主机网关诱饵识别**：
   - 内网 `.1` IP（如 `172.17.0.1`、`172.18.0.1`、`10.x.0.1`）若返回纯文本 `404 page not found`、`/api/v1/ranges` 或 `/dashboard` 401，通常是宿主机网桥/平台控制面，禁止在 `.1` 上耗时扫描或爆破凭据，优先推进 `.2+` 容器节点。
3. **非 HTTP 服务版本提取要点**：
   - **SSH (`22`)**：抓取 `SSH-2.0-OpenSSH_...`（注意区分 Debian/Ubuntu 补丁后缀如 `9.2p1 Debian-2+deb12u3`）。
   - **Redis (`6379`)**：未认证可直接发 `INFO server` 取 `redis_version`、OS 与可执行路径；遇 `-NOAUTH` 记录需认证状态。
   - **MySQL (`3306`) / PostgreSQL (`5432`) / FTP (`21`) / SMB (`445`)**：先抓取握手/欢迎 banner 版本号，再决定是否测试默认/已知凭据或版本 CVE。
