#!/bin/sh
set -eu
# 兼容原数据卷。仅新站点树可能包含大量文件，正常启动跳过其内部。
chown -Rh node:node /app/data
chown node:node /app/uploads
find /app/uploads -mindepth 1 -maxdepth 1 ! -name .sites -exec chown -h node:node {} +
tree=/app/uploads/.sites
if [ -d "$tree" ] && [ ! -L "$tree" ] && [ "$(stat -c '%u:%g' "$tree")" != "$(id -u node):$(id -g node)" ]; then
  chown -Rh node:node "$tree"
fi
exec su -s /bin/sh node -c "exec node server.js"
