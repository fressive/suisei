# `ffuf` Web 路径探测全场景命令模板

运行所有命令前建议统一剥离代理环境变量（`env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY`），防止私网目标误走代理；若需通过容器/跳板端口转发访问内网目标，则指向本地转发端口。

## 1. 先单发两次请求获取基线（用于验证 `-ac` 或手动 `-fs`）

```bash
curl -sS --noproxy '*' -i --max-time 8 "http://TARGET:PORT/__not_exist_probe_9a1b__" | wc -c
curl -sS --noproxy '*' -i --max-time 8 "http://TARGET:PORT/api/__not_exist_probe_9a1b__" | wc -c
```

## 2. 第一梯队：`onelistforallmicro.txt` + `ctf-micro/paths.txt`（GET + POST 双轮校验）

```bash
# GET 扫描（保留 401/403/405/500，启用 -ac 自动校准）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 \
  -w /usr/share/wordlists/onelistforallmicro.txt \
  -u 'http://TARGET:PORT/FUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_micro_get.json

# CTF 高频路径字典（paths.txt 自带前导 `/`，因此用 PORTFUZZ 拼接避免双斜杠）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 \
  -w /usr/share/wordlists/ctf-micro/paths.txt \
  -u 'http://TARGET:PORTFUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_ctf_paths_get.json

# 对只注册 POST 的路由或遇到大量 404/405 的 API 服务补测 POST
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 -X POST -d '{}' -H 'Content-Type: application/json' \
  -w /usr/share/wordlists/onelistforallmicro.txt \
  -u 'http://TARGET:PORT/FUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_micro_post.json
```

## 3. 已知前缀或 `onelistforallmicro.txt` 拼特定目标后缀（如 `/<word>/flag`）

当 `/<word>` 一级路径返回 404（仅二级路由有效）时，跳过目录递归限制直接拼后缀：

```bash
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 90 \
  -w /usr/share/wordlists/onelistforallmicro.txt \
  -u 'http://TARGET:PORT/FUZZ/flag' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_word_flag.json
```

## 4. 第二梯队：`onelistforallshort.txt` + 递归 + 敏感扩展名

```bash
# 扩大到 onelistforallshort.txt（带递归 2 层；仅当 micro 无命中且未触发网关封锁时使用）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 90 \
  -w /usr/share/wordlists/onelistforallshort.txt \
  -u 'http://TARGET:PORT/FUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -recursion -recursion-depth 2 \
  -of json -o ./artifacts/ffuf_short.json

# 传统 Web 备份/源码/配置后缀探测
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 \
  -w /usr/share/wordlists/onelistforallmicro.txt \
  -e .php,.bak,.old,.json,.conf,.env,.txt,.zip \
  -u 'http://TARGET:PORT/FUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_ext.json
```

## 5. 带认证头重扫与结果汇总

拿到有效 Cookie / Token 后直接附带 `-H "<Header>: <Value>"` 或 `-b "<Cookie>"` 重扫，再用 `jq` 提取精简摘要：

```bash
jq -r '.results[] | "\(.status) len=\(.length) words=\(.words) \(.url)"' ./artifacts/ffuf_*.json | sort -u | head -n 60
```
