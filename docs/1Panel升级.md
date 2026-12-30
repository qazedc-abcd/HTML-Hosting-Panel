# 1Panel 原地升级、验收与回退

以下用 `html.example.com` 举例表示**原管理域**，`*.sites.example.com` 表示新增站点域。命令中的项目名、服务名、路径、容器名、镜像标签要换成自己的值。建议先完成备份，再分两次上线。先保留原域验证登录与旧链接，再开启站点域，方便定位问题。

## 1. 找出真正使用的编排和数据

在 1Panel「容器 → 编排」打开原项目，记录项目名、服务名、配置文件路径、构建上下文、端口映射、网络、环境变量和卷。若没有对应编排，到「容器」核对原容器创建参数与来源，不要直接新建同名实例。可参考 [1Panel 编排说明](https://1panel-dev.github.io/docs/v2/user_manual/containers/compose/)。

在服务器终端核对运行中容器，以下变量在同一终端使用。

```sh
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'
C='替换为原容器名'
docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' "$C"
docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}} {{index .Config.Labels "com.docker.compose.project.config_files"}}' "$C"
docker inspect -f '{{range .Mounts}}{{println .Type .Name .Source "->" .Destination}}{{end}}' "$C"
docker inspect -f '{{.Config.Image}} {{.Image}}' "$C"
```

- 记录映射到 `/app/data` 和 `/app/uploads` 的**实际来源**。若自定义过 `DATA_DIR`、`UPLOAD_DIR`，以实际容器内路径为准。绑定挂载用原绝对路径，命名卷保留原卷名和项目名。不要把相对路径复制到另一目录运行。
- 检查凭证文件存在且大小正常，记下几条原分享链接和当前密钥数量。别在聊天或日志中公开凭证、注册口令或完整环境变量。
- 找到旧 `RP_ID` 和 `ORIGIN`，保留原值。若此前自动探测，使用注册时实际打开的管理域名与 HTTPS 来源，通常 RP_ID 就是管理主机名。非标准端口只写在 ORIGIN 中。已有父域 RP_ID 要保留。
- 如果只看到 `image:`，更新宿主机源码不会改变正在运行的镜像。若为 `build:`，查清 `context`、`dockerfile`，以及是否存在挂载覆盖容器中的应用代码。

## 2. 备份并保留旧镜像

在维护窗口暂停写入，先在 1Panel 备份原编排、环境文件、源码、网站反代及证书设置。备份目录放在构建上下文、站点根目录和挂载目录之外，限制访问。记录原镜像 ID，使用唯一标签保留镜像。下例按容器内默认路径操作，可用于绑定挂载和命名卷。

```sh
umask 077
STAMP=$(date +%Y%m%d-%H%M%S)
B="$HOME/html-host-backup-$STAMP"
mkdir -m 700 "$B"
OLD="html-host-local:before-$STAMP"
docker image tag "$(docker inspect -f '{{.Image}}' "$C")" "$OLD"
docker image save -o "$B/image.tar" "$OLD"
docker stop "$C"
docker cp -a "$C:/app/data" "$B/data"
docker cp -a "$C:/app/uploads" "$B/uploads"
ls -la "$B/data" "$B/uploads"
docker image inspect "$OLD" --format '{{.Id}}'
```

逐条确认成功，有错误先停下排查。核对备份里的 `credentials.json`、旧页面、已有的隐藏 `.sites` 及可用磁盘空间。保留一份异机备份。若数据没有持久挂载，先把备份恢复到持久目录并设置正确映射，再重建。不要执行 `down -v` 或清理卷、镜像。若需要等证书或继续准备，可先启动旧容器，正式切换时再次暂停并备份最新数据。

## 3. 准备程序和编排

使用程序更新 ZIP 时，先解压到临时目录，检查包含 `Dockerfile`、`.dockerignore`、`docker-entrypoint.sh`、`server.js`、`lib/`、`ui/`、`package.json`、`package-lock.json` 和 `LICENSE`。源码用户也可从对应版本取这些文件。将它们放在构建上下文根目录，避免多套一层文件夹。检查隐藏的 `.dockerignore` 已复制。不要覆盖原编排、环境文件、上传目录或密钥。更新包只提供程序，**需要另改原编排并重新构建**。

在原服务的环境变量中合并下列设置。保持原 YAML 格式，列表式使用 `- RP_ID=html.example.com` 等写法。保留原 `SETUP_TOKEN` 或替换掉弱口令，保留端口、网络和两处挂载。

```yaml
environment:
  RP_ID: html.example.com
  ORIGIN: https://html.example.com
  # 旧链接验收通过且反代和证书就绪后，取消下一行注释
  # SITES_DOMAIN: sites.example.com
  MAX_UPLOAD_MB: "512"
  MAX_EXTRACTED_MB: "2048"
  MAX_SITE_FILES: "10000"
```

若原编排使用 `${变量}`，更新实际注入的环境文件或面板变量。单独改 .env 只会影响已被编排引用的变量。未开启站点时，先只代理管理域。已有新版站点的实例应保留原站点域，改后缀会改变所有站点链接。

## 4. 重新构建与重建

进入原工作目录。下例适用于单个编排文件，多个文件需按原顺序逐个添加 `-f`，保留原 `--env-file` 等选项。编排由面板管理时，先同步面板中的配置，以免下次保存又恢复旧值。

```sh
cd /原工作目录
P='原项目名'
F='/原路径/docker-compose.yml'
S='原服务名'
docker compose -p "$P" -f "$F" config --services
```

**原来使用 build**。确认 `build.context` 指向更新后的源码。在 1Panel 执行构建并重建服务，查看日志确认运行过新 Dockerfile 的 `npm ci` 和复制 lib、ui 的步骤，允许使用匹配的缓存。若按钮只重启或拉取镜像，使用终端完成。

```sh
docker compose -p "$P" -f "$F" up -d --build --force-recreate --no-deps "$S"
```

**原来仅使用 image**。在服务器用更新后的源码构建唯一标签的新镜像。也可使用已核验来源与版本的预构建镜像。修改原编排服务的 `image:` 为对应标签，本地构建时移除强制拉取策略并保留本地镜像。

```sh
docker build -t html-host-local:sites-v1 /新源码目录
# 在原编排中设置 image: html-host-local:sites-v1 并保存
docker compose -p "$P" -f "$F" up -d --no-build --pull never --force-recreate --no-deps "$S"
```

独立容器没有 Compose 标签时，在 1Panel 用备份的配置重建原容器，改用新镜像并补齐环境变量，检查挂载来源完全一致。不要同时运行两个写入同一数据卷的实例。

容器入口会修正数据目录和顶层旧文件属主，随后以 node 运行。已有 `.sites` 根目录的属主和组正确时会跳过内部递归处理，减少重启开销。若从备份恢复，需核对内部文件及目录也对 node 用户可读写。

```sh
docker inspect -f '{{.Image}} {{.State.Status}}' "$C"
docker logs --tail 50 "$C"
```

再用第 1 节的命令核对挂载。若原来有密钥而日志显示零个，立即暂停外部访问并停止容器，排查目录、项目名和挂载。不要重新注册或删除文件。若日志提示凭证不可读，核对权限及备份。登录后检查旧链接，确认无误再开放新入口。

## 反向代理

1. DNS 保留管理域。新增 `*.sites.example.com` 的 A 记录或 CNAME 指向反代入口，确认 IPv6 入口可用后再加 AAAA。推荐站点后缀与管理域平级，条件允许可用独立注册域。若复用 `*.html.example.com`，后缀写 `html.example.com`，精确管理域仍单独代理。管理主机名不能落在分配给站点的通配范围内。
2. 在 1Panel「网站 → 证书」为站点申请或导入 `*.sites.example.com` 通配证书。申请通配证书可用 DNS 验证并安排续期。`*.example.com` 不覆盖 `a.sites.example.com`。管理域继续使用其原证书。[证书管理](https://1panel-dev.github.io/docs/v2/user_manual/websites/certificate/)
3. 保留原管理网站，增加通配域反代网站，均开启 HTTPS，HTTP 跳转 HTTPS。两个网站转发到**同一个应用端口**。若 OpenResty 在容器内，核实现有网络后使用可达的地址，例如同网络的 `http://html-host:3000`。只在代理与后端共享宿主机网络时使用下例的回环地址。限制后端端口仅可信代理可达。[网站反向代理与 HTTPS 配置](https://1panel-dev.github.io/docs/v2/user_manual/websites/website_config_basic/)
4. 结合原配置修改已有 location，避免重复定义。保留 Host 和外部协议，覆盖客户端传入的转发头。下例适用于单跳 HTTPS 终止。管理域放宽上传请求体并设置超时。检查 CDN、WAF、上游代理和临时磁盘限制。多层代理需保证最外层协议与可信客户端地址正确传递。

```nginx
location / {
    client_max_body_size 560m;
    client_body_timeout 600s;
    proxy_send_timeout 600s;
    proxy_read_timeout 600s;
    proxy_request_buffering off;
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Host "";
}
```

应用接收完整请求的总时限为 30 分钟。按 512 MiB 上传量计算，平均上行速度需超过约 2.4 Mbit/s，建议预留余量。上例代理超时按读写空闲间隔设置，其他网关仍可能有更短的总时限。

不要把通配域的 Host 固定为管理域，也不要为站点的 `/api`、`/login` 加指向管理域的特殊规则。禁止反代缓存管理页面及 API。站点路径原样转发，避免代理层自行拦截 CSS、JS 或重写为管理首页。保存并检查反代配置后重载。将 `SITES_DOMAIN` 写入原编排并按第 4 节重建。仅更改环境变量时可复用已构建的新镜像。

## 5. 验收

- 用原通行密钥重新登录，确认设备列表数量。无痕访问原 `/f/` 链接，检查中文文件名、HTML、SVG 和响应头中的 `Content-Security-Policy: sandbox`。旧文件只应能打开、复制和删除，勿拿真实数据试删。
- 上传一次性 HTML，再用含相对路径 CSS、JS、图片的 ZIP 和文件夹测试。用无痕窗口打开生成的 HTTPS 链接，检查证书、资源和页面交互。用同一站点更新内容、回退上一版，核对链接保持不变。
- 将以下主机替换成真实地址。管理域状态接口返回 JSON，未登录的文件列表返回 401。测试站点没有对应静态文件时，状态接口和登录路径应为 404，不能出现面板登录页、凭证信息或会话 Cookie。

```sh
curl -i https://html.example.com/api/auth/status
curl -i https://html.example.com/api/files
curl -i https://demo-2a3e56fabb0981ef.sites.example.com/api/auth/status
curl -i https://demo-2a3e56fabb0981ef.sites.example.com/login
```

- 再次重启，验证数据仍在，随后删除测试站点。收到 421 时核对 Host、端口和 ORIGIN，403 时检查协议和写请求 Origin，413 时检查应用及每层代理限制，502 时检查容器状态、端口和网络。检查磁盘余量，上传和更新期间需要同时容纳旧版本、临时上传和解压内容。

## 6. 回退应用版本

站点的「回退上一版」只切换单个站点内容。程序升级失败时按以下步骤退回原应用。

1. **先停用新增的通配域反代**，让它明确返回错误，防止旧服务通过站点域暴露面板。检查默认虚拟主机不会将这些请求转发给旧管理端。暂停写入，另存升级后的两处数据，包括 `.sites`，保留升级后新增的文件及密钥。
2. 恢复原编排、环境、反代和必要的源码。确认旧镜像标签仍在，若丢失，用 `docker image load -i "$B/image.tar"` 载入。临时把原服务 `image:` 指向第 2 节记录的完整旧标签。即便原来有 build，也用下面的命令跳过构建和拉取。
3. 正常回退继续使用原挂载。若数据损坏，保持停止状态，先把备份恢复到单独目录或新卷，核对后再调整挂载。恢复历史凭证会丢失之后新增的设备，也可能恢复已移除的设备，请核对密钥清单。不要直接覆盖现有唯一副本。

```sh
docker compose -p "$P" -f "$F" up -d --no-build --pull never --force-recreate --no-deps "$S"
docker logs --tail 50 "$C"
```

4. 核对旧镜像 ID、挂载和原域 HTTPS，再用原密钥登录并抽查旧链接。旧版本不能服务新增站点，保留隐藏目录以供重新升级。恢复原构建流程前先确保源码也已经退回对应版本。
