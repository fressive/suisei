import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCRIPT_PATH = join(REPO_ROOT, "skills/pivot-http-proxy/scripts/pivot_proxy.py");

describe("pivot-http-proxy skill", () => {
  it("documents /dev/tcp, SSRF, SOCKS5, and cmd proxy wrapping without installing tools on target", () => {
    const skillMd = readFileSync(join(REPO_ROOT, "skills/pivot-http-proxy/SKILL.md"), "utf8");
    const refsMd = readFileSync(
      join(REPO_ROOT, "skills/pivot-http-proxy/references/relay-backends.md"),
      "utf8",
    );
    const tmplMd = readFileSync(
      join(REPO_ROOT, "skills/pivot-http-proxy/references/custom-templates.md"),
      "utf8",
    );
    expect(skillMd).toContain("name: pivot-http-proxy");
    expect(skillMd).toContain("/dev/tcp");
    expect(skillMd).toContain("pivot_proxy.py");
    expect(skillMd).toContain("custom-templates.md");
    expect(skillMd).toContain("ffuf");
    expect(refsMd).toContain("--mode ssrf");
    expect(refsMd).toContain("--mode rce-http");
    expect(refsMd).toContain("--mode socks5");
    expect(refsMd).toContain("--mode cmd");
    expect(tmplMd).toContain("def forward_request(");
    expect(tmplMd).toContain("def forward(");

    const blocks = [...tmplMd.matchAll(/```python\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    expect(blocks).toHaveLength(2);
    execFileSync(
      "python3",
      [
        "-c",
        `import ast, sys\nfor src in ${JSON.stringify(blocks)}:\n    ast.parse(src)\nprint("OK")`,
      ],
      { encoding: "utf-8", timeout: 10_000 },
    );
  });

  it("executes rce-http (bash /dev/tcp), ssrf, socks5, and cmd backends cleanly as a local HTTP proxy", () => {
    const py = `
import base64
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

script = ${JSON.stringify(SCRIPT_PATH)}

# 1. Mock internal HTTP service behind the jump host
class InternalHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        body = json.dumps({"ok": True, "path": self.path, "x_test": self.headers.get("X-Test", "")}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        ln = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(ln)
        body = json.dumps({"echo": raw.decode("utf-8", "replace")}).encode()
        self.send_response(201)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

internal_srv = ThreadingHTTPServer(("127.0.0.1", 0), InternalHandler)
internal_port = internal_srv.server_address[1]
threading.Thread(target=internal_srv.serve_forever, daemon=True).start()

# 2. Mock RCE + SSRF endpoints on jump host
class JumpHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        ln = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(ln).decode()
        if self.path == "/rce":
            params = urllib.parse.parse_qs(raw)
            cmd = params["cmd"][0]
            proc = subprocess.run(cmd, shell=True, capture_output=True, timeout=10)
            out = json.dumps({"out": proc.stdout.decode("utf-8", "replace")}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        if self.path == "/ssrf":
            obj = json.loads(raw)
            with urllib.request.urlopen(obj["target"], timeout=5) as r:
                out = json.dumps({"status": r.status, "body": r.read().decode()}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        self.send_response(404)
        self.end_headers()

jump_srv = ThreadingHTTPServer(("127.0.0.1", 0), JumpHandler)
jump_port = jump_srv.server_address[1]
threading.Thread(target=jump_srv.serve_forever, daemon=True).start()

# 3. Mock minimal SOCKS5 server (no-auth CONNECT)
socks_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
socks_sock.bind(("127.0.0.1", 0))
socks_sock.listen(16)
socks_port = socks_sock.getsockname()[1]

def handle_socks_client(cli):
    try:
        ver, nmethods = cli.recv(2)
        cli.recv(nmethods)
        cli.sendall(b"\\x05\\x00")
        hdr = cli.recv(4)
        atyp = hdr[3]
        if atyp == 1:
            dst_host = socket.inet_ntoa(cli.recv(4))
        elif atyp == 3:
            ln = cli.recv(1)[0]
            dst_host = cli.recv(ln).decode()
        else:
            cli.close()
            return
        dst_port = int.from_bytes(cli.recv(2), "big")
        up = socket.create_connection((dst_host, dst_port), timeout=5)
        cli.sendall(b"\\x05\\x00\\x00\\x01\\x00\\x00\\x00\\x00\\x00\\x00")
        def pipe(a, b):
            try:
                while True:
                    d = a.recv(4096)
                    if not d: break
                    b.sendall(d)
            except OSError:
                pass
            finally:
                try: b.shutdown(socket.SHUT_WR)
                except OSError: pass
        t1 = threading.Thread(target=pipe, args=(cli, up), daemon=True)
        t2 = threading.Thread(target=pipe, args=(up, cli), daemon=True)
        t1.start(); t2.start()
        t1.join(5); t2.join(5)
        up.close()
    except Exception:
        pass
    finally:
        cli.close()

def socks_loop():
    while True:
        try:
            c, _ = socks_sock.accept()
            threading.Thread(target=handle_socks_client, args=(c,), daemon=True).start()
        except OSError:
            break

threading.Thread(target=socks_loop, daemon=True).start()

def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p

def start_proxy(extra_args):
    port = free_port()
    proc = subprocess.Popen(
        [sys.executable, script, "--listen", f"127.0.0.1:{port}", *extra_args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 5
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return proc, port
        except OSError:
            time.sleep(0.05)
    raise RuntimeError(f"Proxy failed to start: {proc.stderr.read()}")

def proxy_request(proxy_port, url, method="GET", body=None, headers=None):
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": f"http://127.0.0.1:{proxy_port}"})
    )
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    with opener.open(req, timeout=8) as r:
        return r.status, r.read().decode()

procs = []
try:
    # A. rce-http (bash /dev/tcp)
    p_rce, port_rce = start_proxy([
        "--mode", "rce-http",
        "--rce-url", f"http://127.0.0.1:{jump_port}/rce",
        "--rce-method", "POST",
        "--rce-param", "cmd",
        "--target-engine", "bash",
        "--extract-json-key", "out",
    ])
    procs.append(p_rce)
    st, txt = proxy_request(port_rce, f"http://127.0.0.1:{internal_port}/from-bash", headers={"X-Test": "rce1"})
    assert st == 200 and json.loads(txt) == {"ok": True, "path": "/from-bash", "x_test": "rce1"}, (st, txt)
    st, txt = proxy_request(port_rce, f"http://127.0.0.1:{internal_port}/post", method="POST", body=b"hello-dev-tcp")
    assert st == 201 and json.loads(txt) == {"echo": "hello-dev-tcp"}, (st, txt)

    # B. ssrf
    p_ssrf, port_ssrf = start_proxy([
        "--mode", "ssrf",
        "--ssrf-url", f"http://127.0.0.1:{jump_port}/ssrf",
        "--ssrf-method", "POST",
        "--ssrf-json", '{"target":"{URL}"}',
        "--extract-json-key", "body",
    ])
    procs.append(p_ssrf)
    st, txt = proxy_request(port_ssrf, f"http://127.0.0.1:{internal_port}/from-ssrf")
    assert st == 200 and json.loads(txt)["path"] == "/from-ssrf", (st, txt)

    # C. socks5
    p_s5, port_s5 = start_proxy(["--mode", "socks5", "--upstream", f"127.0.0.1:{socks_port}"])
    procs.append(p_s5)
    st, txt = proxy_request(port_s5, f"http://127.0.0.1:{internal_port}/from-socks5", headers={"X-Test": "s5"})
    assert st == 200 and json.loads(txt) == {"ok": True, "path": "/from-socks5", "x_test": "s5"}, (st, txt)

    # D. cmd bridge
    bridge = """python3 -c 'import sys,json,base64; d=json.load(sys.stdin); print(json.dumps({"status":200,"headers":{"Content-Type":"application/json"},"body_b64":base64.b64encode(json.dumps({"bridged":d["path"]}).encode()).decode()}))'"""
    p_cmd, port_cmd = start_proxy(["--mode", "cmd", "--bridge-cmd", bridge])
    procs.append(p_cmd)
    st, txt = proxy_request(port_cmd, f"http://127.0.0.1:{internal_port}/from-cmd")
    assert st == 200 and json.loads(txt) == {"bridged": "/from-cmd"}, (st, txt)

    print("ALL_PROXY_MODES_OK")
finally:
    for p in procs:
        p.terminate()
        p.wait(timeout=3)
    socks_sock.close()
    jump_srv.shutdown()
    internal_srv.shutdown()
`;
    const out = execFileSync("python3", ["-c", py], {
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(out.trim()).toBe("ALL_PROXY_MODES_OK");
  });
});
