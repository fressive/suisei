---
name: network-services
description: "Network Services — 201 references: NDMP (10000/TCP) Field Playbook; Pentesting IEC 61850 MMS; Pentesting rusersd (ONC RPC 100002); SOCKS Proxy Pentest Field Playbook; Java RMI / RMI-IIOP Field Playbook. Steps and commands."
---

# Network Services

Distilled playbook. Read the reference that matches your surface before improvising.

## References

| Reference | Topic |
|---|---|
| `references/10000-network-data-management-protocol-ndmp.md` | NDMP (10000/TCP) Field Playbook |
| `references/102-pentesting-iec-61850-mms.md` | Pentesting IEC 61850 MMS |
| `references/1026-pentesting-rusersd.md` | Pentesting rusersd (ONC RPC 100002) |
| `references/1080-pentesting-socks.md` | SOCKS Proxy Pentest Field Playbook |
| `references/1099-pentesting-java-rmi.md` | Java RMI / RMI-IIOP Field Playbook |
| `references/11211-memcache.md` | Memcache (11211) Field Playbook |
| `references/memcache-commands.md` | Memcache Text-Protocol Field Playbook |
| `references/113-pentesting-ident.md` | Ident (TCP/113) Field Playbook |
| `references/12346-udp-pentesting-cisco-sd-wan-control-plane.md` | Field Playbook: Cisco Catalyst SD-WAN Control Plane (UDP/12346) and Manager API |
| `references/135-pentesting-msrpc.md` | MSRPC Field Playbook |
| `references/137-138-139-pentesting-netbios.md` | NetBIOS Services (137/138/139) Field Playbook |
| `references/1414-pentesting-ibmmq.md` | IBM MQ Operational Field Playbook |
| `references/1521-1522-1529-pentesting-oracle-listener.md` | Oracle TNS Listener Field Playbook (Ports 1521 / 1522–1529) |
| `references/15672-pentesting-rabbitmq-management.md` | Field Playbook — Pentesting RabbitMQ Management (TCP/15672) |
| `references/1723-pentesting-pptp.md` | PPTP (TCP/1723) Operational Field Playbook |
| `references/1883-pentesting-mqtt-mosquitto.md` | MQTT / Mosquitto Field Playbook (TCP/1883, 8883, WebSocket) |
| `references/1900-udp-ssdp-upnp-spoofing.md` | SSDP / UPnP Service Discovery Reconnaissance |
| `references/20000-pentesting-dnp3.md` | DNP3 (IEEE 1815) Field Pentest Playbook |
| `references/2375-pentesting-docker.md` | Docker Engine API Pentest Playbook (2375 / 2376) |
| `references/24007-24008-24009-49152-pentesting-glusterfs.md` | GlusterFS Pentest Field Playbook: Ports 24007–24009 / 49152 |
| `references/2404-pentesting-iec-60870-5-104.md` | IEC 60870-5-104 (IEC-104) Field Playbook |
| `references/27017-27018-mongodb.md` | MongoDB (27017/27018/27019) Pentest Field Playbook |
| `references/3128-pentesting-squid.md` | Squid (3128/tcp) Pentest Field Playbook |
| `references/32100-udp-pentesting-pppp-cs2-p2p-cameras.md` | PPPP (CS2) P2P Camera Field Playbook — UDP/32100 |
| `references/3260-pentesting-iscsi.md` | iSCSI (TCP/3260) Pentest Field Playbook |
| `references/3299-pentesting-saprouter.md` | Service fingerprint and version detection |
| `references/3478-pentesting-turn.md` | WebRTC TURN Server Relay to Internal Networks |
| `references/3632-pentesting-distcc.md` | Distcc (3632/TCP) Field Playbook |
| `references/3690-pentesting-subversion-svn-server.md` | SVN Server Assessment Playbook |
| `references/3702-udp-pentesting-ws-discovery.md` | WS-Discovery (WSD) on UDP/3702 |
| `references/4000-10080-pentesting-tidb.md` | TiDB / PD / TiKV Field Playbook — Ports 4000, 10080, 2379, 2380, 20160, 20180, 9090 |
| `references/4222-pentesting-nats.md` | NATS / JetStream Operational Field Playbook |
| `references/43-pentesting-whois.md` | WHOIS Pentesting Field Playbook |
| `references/4369-pentesting-erlang-port-mapper-daemon-epmd.md` | epmd (Erlang Port Mapper Daemon) Field Playbook |
| `references/44134-pentesting-tiller-helm.md` | Tiller / Helm 2 In-Cluster API — Field Playbook |
| `references/44818-ethernetip.md` | EtherNet/IP (CIP) Field Playbook |
| `references/47808-udp-bacnet.md` | BACnet/IP (UDP 47808) Field Playbook |
| `references/4786-cisco-smart-install.md` | Cisco Smart Install (TCP/4786) Field Playbook |
| `references/4840-pentesting-opc-ua.md` | OPC UA Pentest Field Playbook (IEC 62541) |
| `references/49-pentesting-tacacs-2b.md` | TACACS+ Field Playbook |
| `references/5000-pentesting-docker-registry.md` | Registry Fingerprinting |
| `references/50030-50060-50070-50075-50090-pentesting-hadoop.md` | Hadoop (50030/50060/50070/50075/50090) Operational Field Playbook |
| `references/512-pentesting-rexec.md` | Pentesting Rexec (TCP/512) |
| `references/515-pentesting-line-printer-daemon-lpd.md` | Line Printer Daemon (LPD) Assessment |
| `references/5353-udp-multicast-dns-mdns.md` | 5353/UDP mDNS and DNS-SD Field Playbook |
| `references/5439-pentesting-redshift.md` | Redshift (5439) Field Playbook |
| `references/554-8554-pentesting-rtsp.md` | RTSP Field Playbook — Ports 554/TCP, 8554/TCP |
| `references/5555-android-debug-bridge.md` | Field Playbook: Android Debug Bridge (ADB) Exploitation & Assessment |
| `references/55555-pentesting-solarwinds-arm.md` | Pentesting SolarWinds Access Rights Manager gRPC (TCP 55555) |
| `references/5601-pentesting-kibana.md` | Kibana Service Fingerprint and Version Discovery (5601/tcp) |
| `references/5671-5672-pentesting-amqp.md` | AMQP (RabbitMQ) Port 5672/5671 Field Playbook |
| `references/584-pentesting-afp.md` | AFP (Apple Filing Protocol) Field Playbook |
| `references/5984-pentesting-couchdb.md` | CouchDB Pentest Field Playbook (5984 / 6984) |
| `references/5985-5986-pentesting-omi.md` | WS-Management listener discovery |
| `references/5985-5986-pentesting-winrm.md` | WinRM Field Playbook — Ports 5985/5986 |
| `references/6000-pentesting-x11.md` | X11 (Display :6000) Pentest Field Playbook |
| `references/623-udp-ipmi.md` | IPMI Pentest Field Playbook (623/UDP/TCP) |
| `references/6379-pentesting-redis.md` | Redis (6379) Pentest Field Playbook |
| `references/69-udp-tftp.md` | Field Playbook: UDP TFTP (Port 69) |
| `references/7-tcp-udp-pentesting-echo.md` | Field Playbook: TCP/UDP Echo Service (Port 7) |
| `references/700-pentesting-epp.md` | EPP (RFC 5730) Field Playbook |
| `references/8009-pentesting-apache-jserv-protocol-ajp.md` | AJP (Apache JServ Protocol, TCP/8009) Field Playbook |
| `references/8086-pentesting-influxdb.md` | InfluxDB (TCP/8086) Field Playbook |
| `references/8089-splunkd.md` | Splunk (8000 / 8089) Pentest Field Playbook |
| `references/8333-18333-38333-18444-pentesting-bitcoin.md` | Bitcoin P2P Port Pentesting Field Playbook (8333 / 18333 / 38333 / 48333 / 18444) |
| `references/873-pentesting-rsync.md` | Rsync service triage |
| `references/9000-pentesting-fastcgi.md` | FastCGI / PHP-FPM service fingerprinting |
| `references/9001-pentesting-hsqldb.md` | HSQLDB (Port 9001) Pentest Field Playbook |
| `references/9100-pjl.md` | 9100/tcp — PJL (Printer Job Language) |
| `references/9200-pentesting-elasticsearch.md` | Elasticsearch (9200/tcp) Field Playbook |
| `references/cassandra.md` | Apache Cassandra Pentest Field Playbook |
| `references/cisco-sd-wan-manager-local-privilege-escalation.md` | Cisco SD-WAN Manager (vManage) — Local Privilege Escalation Field Playbook |
| `references/ipsec-ike-vpn-pentesting.md` | IKE/IPsec VPN Field Playbook |
| `references/nfs-service-pentesting.md` | NFS Service Pentesting Field Playbook |
| `references/pentesting-264-check-point-firewall-1.md` | Check Point Firewall-1 / Gaia / SmartConsole — Pentest Field Playbook |
| `references/pentesting-631-internet-printing-protocol-ipp.md` | IPP Attack Surface and Preconditions |
| `references/pentesting-compaq-hp-insight-manager.md` | Field Playbook — HP Compaq Insight Manager / System Management Homepage (SMH) |
| `references/pentesting-dns.md` | DNS Penetration Testing Field Playbook |
| `references/pentesting-finger.md` | Pentesting Finger (TCP/79) |
| `references/pentesting-ftp.md` | FTP Pentest Field Playbook |
| `references/ftp-bounce-attack.md` | ftp-bounce-attack |
| `references/ftp-bounce-protocol-relay.md` | FTP Bounce Field Playbook — Cross-Protocol Relay & FTP File Retrieval |
| `references/pentesting-imap.md` | IMAP Pentest Field Playbook |
| `references/pentesting-irc.md` | Pentesting IRC |
| `references/pentesting-iso-8583-payment-sockets.md` | ISO 8583 Payment Socket Field Playbook |
| `references/pentesting-jdwp-java-debug-wire-protocol.md` | JDWP Pentest Field Playbook |
| `references/pentesting-kerberos-88.md` | Kerberos (88/tcp/udp) Field Playbook |
| `references/harvesting-tickets-from-linux.md` | Harvesting Kerberos Tickets from Linux |
| `references/harvesting-tickets-from-windows.md` | Harvesting Kerberos Tickets from Windows |
| `references/pentesting-ldap.md` | LDAP Field Playbook (389 / 636 / 3268 / 3269) |
| `references/pentesting-modbus.md` | Field Playbook: Modbus/TCP (502/tcp) Assessment |
| `references/pentesting-mssql-microsoft-sql-server.md` | MSSQL Pentest Field Playbook |
| `references/types-of-mssql-users.md` | MSSQL Principal & Role Enumeration — Field Playbook |
| `references/pentesting-mysql.md` | MySQL (TCP/3306) Field Playbook |
| `references/pentesting-ntp.md` | NTP (UDP/123) Field Playbook |
| `references/pentesting-pop.md` | POP3 Field Playbook |
| `references/pentesting-postgresql.md` | PostgreSQL (5432) Field Playbook |
| `references/pentesting-profinet.md` | PROFINET Field Playbook: DCP / RT / CM-RPC |
| `references/pentesting-rdp.md` | RDP (TCP/3389) Field Playbook |
| `references/pentesting-remote-gdbserver.md` | Remote gdbserver Field Playbook |
| `references/pentesting-rlogin.md` | 513/514 — Rlogin & Rsh Field Playbook |
| `references/pentesting-rpcbind.md` | Portmapper / RPCBind (111/TCP, 111/UDP) Field Playbook |
| `references/pentesting-sap.md` | SAP architecture and target modeling |
| `references/pentesting-smb.md` | SMB Pentesting Field Playbook |
| `references/ksmbd-attack-surface-and-fuzzing-syzkaller.md` | ksmbd Attack Surface & SMB2/SMB3 Protocol Fuzzing (syzkaller) |
| `references/rpcclient-enumeration.md` | rpcclient Enumeration Field Playbook |
| `references/pentesting-smtp.md` | SMTP Pentesting Field Playbook |
| `references/smtp-commands.md` | SMTP Pentest Field Playbook |
| `references/smtp-smuggling.md` | smtp-smuggling |
| `references/pentesting-snmp.md` | SNMP Pentest Field Playbook |
| `references/cisco-snmp.md` | Cisco SNMP Pentest Field Playbook |
| `references/snmp-rce.md` | SNMP RCE via NET-SNMP-EXTEND-MIB |
| `references/pentesting-ssh.md` | SSH/SFTP Pentest Field Playbook |
| `references/pentesting-telnet.md` | Telnet Pentest Field Playbook |
| `references/pentesting-veeam-backup-and-replication.md` | Veeam Backup & Replication — Field Playbook |
| `references/pentesting-vnc.md` | VNC (RFB) Field Playbook — Ports 5800/5801/5900/5901 |
| `references/pentesting-voip.md` | SIP Protocol Reference |
| `references/basic-voip-protocols.md` | Basic VoIP Protocols — Field Playbook |
| `references/sip-session-initiation-protocol.md` | SIP (Session Initiation Protocol) — Field Playbook |
| `references/pentesting-web.md` | 80/443 Web Pentest Field Playbook |
| `references/adobe-coldfusion.md` | Adobe ColdFusion Field Playbook |
| `references/aem-adobe-experience-cloud.md` | AEM (Adobe Experience Manager) Field Playbook |
| `references/angular.md` | Angular Pentest Field Playbook |
| `references/apache-tapestry.md` | Apache Tapestry — Direct Service Component Field Playbook |
| `references/apache.md` | Apache HTTP Server — Field Playbook |
| `references/artifactory-hacking-guide.md` | Artifactory Pentest Field Playbook |
| `references/beyondtrust-remote-support-mrs-origin-spoofing.md` | BeyondTrust Remote Support — MRS Origin Spoofing Field Playbook |
| `references/bolt-cms.md` | Bolt CMS Field Playbook |
| `references/cgi.md` | CGI Pentesting — Field Playbook |
| `references/citrix-netscaler.md` | Citrix NetScaler ADC / Gateway — Field Playbook |
| `references/code-review-tools.md` | Source Code Review / SAST Field Playbook |
| `references/custom-protocols.md` | Custom UDP RPC Enumeration & File-Transfer Abuse |
| `references/debug-and-admin-endpoints.md` | Exposed Debug, Metrics and Admin Endpoints — Field Playbook |
| `references/django.md` | Django Pentest Field Playbook |
| `references/dotnetnuke-dnn.md` | Version & Environment Enumeration |
| `references/drupal.md` | Drupal Field Playbook |
| `references/drupal-rce.md` | Drupal RCE Field Playbook |
| `references/flask.md` | Flask Session Cookie Triage |
| `references/fortinet-fortiweb.md` | Fortinet FortiWeb Field Playbook |
| `references/geonetwork.md` | GeoNetwork Field Playbook |
| `references/git.md` | Git Exposure & Git-Backed Attack Surface — Field Playbook |
| `references/grafana.md` | Grafana Field Playbook |
| `references/h2-java-sql-database.md` | H2 Database Pentest Field Playbook |
| `references/iis-internet-information-services.md` | IIS Penetration Testing Field Playbook |
| `references/imagemagick-security.md` | ImageMagick Pentest Field Playbook |
| `references/ispconfig.md` | ISPConfig — Pentest Field Playbook |
| `references/java-servlet-filter-memory-shells.md` | Java Servlet-Filter Memory Shells — Field Playbook |
| `references/jboss.md` | JBoss Pentest Field Playbook |
| `references/jira.md` | Jira & Confluence Field Playbook |
| `references/joomla.md` | Joomla Pentest Playbook |
| `references/laravel.md` | Laravel Field Playbook |
| `references/meshcentral.md` | MeshCentral Field Playbook |
| `references/microsoft-sharepoint.md` | Microsoft SharePoint Field Playbook |
| `references/moodle.md` | Moodle Pentest Field Playbook |
| `references/nextjs.md` | Next.js Field Playbook |
| `references/nginx.md` | Nginx Pentest Field Playbook |
| `references/nodejs-express.md` | Node.js Express Field Playbook |
| `references/perl-tricks.md` | Perl Command-Execution Sinks |
| `references/php-tricks-esp.md` | PHP Tricks — Field Playbook |
| `references/php-rce-abusing-object-creation-new-usd-get-a-usd-get-b.md` | PHP — RCE via Arbitrary Object Creation (`new $_GET["a"]`) |
| `references/php-ssrf.md` | URL-aware PHP functions as SSRF sinks |
| `references/php-useful-functions-disable-functions-open-basedir-bypass.md` | PHP Field Playbook — Command Execution Under `disable_functions` and `open_basedir` |
| `references/disable-functions-bypass-dl-function.md` | Disable Functions Bypass — `dl()` Extension Loading |
| `references/disable-functions-bypass-imagick-less-than-3-3-0-php-greater-than-5-4-exploit.md` | ImageTragick / Imagick `disable_functions` Bypass — Field Playbook |
| `references/disable-functions-bypass-php-5-2-3-win32std-ext-protections-bypass.md` | PHP 5.2.3 — Win32std Extension `disable_functions` Bypass (Windows, legacy) |
| `references/disable-functions-bypass-php-5-2-4-and-5-2-5-php-curl.md` | PHP 5.2.4/5.2.5 cURL safe_mode / open_basedir Bypass (CVE-2007-4850) |
| `references/disable-functions-bypass-php-7-0-7-4-nix-only.md` | Field Playbook: PHP `disable_functions` Bypass via UAF (7.0–7.4, *nix) |
| `references/disable-functions-bypass-php-fpm-fastcgi.md` | disable_functions Bypass via PHP-FPM/FastCGI |
| `references/disable-functions-bypass-php-perl-extension-safe-mode-bypass-exploit.md` | PHP Perl Extension — Field Playbook |
| `references/disable-functions-bypass-via-mem.md` | PHP `disable_functions` Bypass — Operational Field Playbook |
| `references/disable-functions-php-5-2-4-ioncube-extension-exploit.md` | ionCube Extension File-Read Bypass (disable_functions evasion) |
| `references/disable-functions-php-5-x-shellshock-exploit.md` | PHP 5.x Shellshock Command Execution (mail() / putenv path) |
| `references/legacy-php-safe-mode-bypasses.md` | Legacy PHP `safe_mode` Bypass Playbook |
| `references/prestashop.md` | PrestaShop Field Playbook |
| `references/proxmox-ve.md` | Proxmox VE Management Plane Pentest Playbook |
| `references/put-method-webdav.md` | WebDAV Pentest Field Playbook |
| `references/react.md` | React XSS Field Playbook |
| `references/rocket-chat.md` | Rocket.Chat Integration Script Sandbox Escape (Historical) |
| `references/roundcube.md` | Roundcube Webmail Field Playbook |
| `references/ruby-tricks.md` | Ruby/Rails Field Playbook |
| `references/salesforce.md` | Salesforce Experience Cloud Field Playbook |
| `references/servicenow.md` | ServiceNow unauthenticated session bootstrap |
| `references/sitecore.md` | Sitecore Experience Platform — Field Playbook |
| `references/spring-actuators.md` | Spring Boot Actuator — Field Playbook |
| `references/spring-data-binding-classloader-manipulation.md` | Spring Data Binding ClassLoader Manipulation |
| `references/ssr-meta-frameworks.md` | SSR Meta-Frameworks Field Playbook (Nuxt, SvelteKit, Remix / React Router, Vite) |
| `references/supabase-postgrest.md` | Supabase & PostgREST — Operational Field Playbook |
| `references/symphony.md` | Symfony Pentest Field Playbook |
| `references/telerik-ui-aspnet-ajax-unsafe-reflection-webresource-axd.md` | Telerik UI for ASP.NET AJAX — Unsafe Reflection via `WebResource.axd` (`type=iec`) |
| `references/tomcat.md` | Apache Tomcat Field Playbook |
| `references/traefik.md` | Traefik Field Playbook |
| `references/uncovering-cloudflare.md` | Uncovering Cloudflare Origins |
| `references/veeam-service-provider-console.md` | Veeam Service Provider Console (VSPC) — Field Playbook |
| `references/vmware-esx-vcenter.md` | VMware ESX / vCenter Pentesting Field Playbook |
| `references/vuejs.md` | Vue.js Pentest Field Playbook |
| `references/werkzeug.md` | Werkzeug / Flask Debug Console — Field Playbook |
| `references/wordpress.md` | WordPress Pentest Field Playbook |
| `references/wsgi.md` | uWSGI / WSGI Post-Exploitation Field Playbook |
| `references/zabbix.md` | Zabbix Field Playbook |
| `references/zoneminder-motioneye-motion.md` | CCTV / NVR Web Stack Field Playbook |
| `references/webrtc-media-server-dtls-race-dos.md` | WebRTC Media-Server DTLS/ICE Race DoS — Field Playbook |
