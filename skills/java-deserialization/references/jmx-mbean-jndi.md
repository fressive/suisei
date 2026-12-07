# Java JMX / Jolokia / Spring Boot Actuator / JNDI 探测与安全利用参考

## 1. Spring Boot Actuator / Jolokia 复用与低噪声规范
- `/actuator/jolokia/list`（通常 200KB~500KB）：**全局只拉取并保存 1 次到共享 `artifacts/` 目录**（如 `./artifacts/jolokia_list.json`），记录 `record_fact` 告知并发分支路径，严禁多个 Subagent 各自重复下载分析。
- 先检索 `MBeanFactory`、Existing `WebModule` / `Host` / `WebResourceRoot`、`DiagnosticCommand` 等 MBean 的实际签名与可读属性，再执行操作。

## 2. Tomcat MBean 隔离与安全优先级（严禁破坏共享主入口）
- **优先走非破坏性、新建隔离 Context/Host 路径**：
  - 使用 `Tomcat:type=MBeanFactory` 的 `createStandardContext`（先测隔离小目录或已确认子目录，注意某些 Tomcat 嵌入式版本对裸 `docBase="/"` 会出现静态资源根目录规范化 404，此时应测试具体目录如 `/app`、目标业务目录或 `/proc` + `WebResourceRoot.allowLinking=true`）。
  - 注册 `org.apache.catalina.core.StandardWrapper` 并绑定 `org.apache.catalina.servlets.DefaultServlet`（`addInitParameter("listings", "true")`）+ `addServletMappingDecoded`。
- **禁止并发期间破坏共享根 Context `/`**：
  - 在未验证完所有独立子 Context / 非破坏性方案前，**不要**修改或 `stop`/`start` 应用自身的根 Context `//localhost/`，否则会导致整个 Web 应用（包括 `/actuator/jolokia` 入口本身）全部返回 `404 Content-Length: 0`。
  - 若确实意外造成目标进程全路径不可恢复 404，不要继续重复 `container(action="start")`，应使用 `container(action="recreate", detail="...")` 关闭并重建干净实例。

## 3. JNDI / LDAP(S) 通道定位与脚本化验证
- 不要在 Bash 中从零手搓 ASN.1 BER LDAP 字节编码——直接运行本 Skill 目录下的 `scripts/jndi_ref_probe.py`：
  - **Reference / ObjectFactory 探测**：
    `python3 /opt/suisei-skills/java-deserialization/scripts/jndi_ref_probe.py --port 1389 --tls --mode reference --class-name <targetClass> --factory <factoryClass> --ref-addr '#0#attr#val'`
  - **javaSerializedData 投递**：
    先用 `java-chains` 或 `/usr/local/bin/ysoserial` 生成二进制 `.bin`（**不要**直接执行裸 `java -jar /opt/ysoserial/ysoserial-all.jar`，必须走已配好 JDK 17 `--add-opens` 的包装命令），再传给 `--mode serialized --serialized-file ./artifacts/payload.bin`。
  - **Class / BeanFactory Oracle**：观察客户端 Search 后的错误回显差异（`ClassNotFoundException` vs `NamingException` vs 工厂属性异常），结合服务端依赖栈判断目标 JDK 版本与 classpath 上存在的 Factory / Gadget。
