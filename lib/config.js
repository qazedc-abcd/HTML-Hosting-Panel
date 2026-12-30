const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function domain(value, key) {
  if (!value) return "";
  const normalized = value.toLowerCase();
  if (normalized.length > 253 || !normalized.split(".").every(part => label.test(part))) {
    throw new Error(key + " 必须为不带协议、端口和通配符的域名");
  }
  return normalized;
}

function configure({ ORIGIN, RP_ID, SITES_DOMAIN }) {
  const sitesDomain = domain(SITES_DOMAIN, "SITES_DOMAIN");
  const rp = domain(RP_ID, "RP_ID");
  const url = ORIGIN && new URL(ORIGIN);
  if (url && (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash)) {
    throw new Error("ORIGIN 只能包含协议、域名和可选端口");
  }
  const admin = url ? domain(url.hostname, "ORIGIN") : rp;
  if (rp && admin !== rp && !admin.endsWith("." + rp)) throw new Error("RP_ID 与 ORIGIN 不匹配");
  if (sitesDomain) {
    if (!url || !rp) throw new Error("启用 SITES_DOMAIN 时必须设置 ORIGIN 和 RP_ID");
    if (url.protocol !== "https:" && admin !== "localhost") throw new Error("管理域必须启用 HTTPS");
    if (admin.endsWith("." + sitesDomain)) {
      throw new Error("管理域不能落在站点后缀之下");
    }
  }

  function classify(host) {
    // 只信任反代保留的 Host，绝不使用 X-Forwarded-Host 做分流。
    const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec((host || "").toLowerCase());
    if (!match || Number(match[2]) > 65535) return null;
    const [, hostname, port] = match;
    if (hostname.length > 253 || !hostname.split(".").every(part => label.test(part))) return null;
    if (!admin || hostname === admin) {
      if (url && (port || "") !== url.port && !(port === (url.protocol === "https:" ? "443" : "80") && !url.port)) return null;
      return { hostname };
    }
    if (sitesDomain && hostname.endsWith("." + sitesDomain)) {
      const slug = hostname.slice(0, -sitesDomain.length - 1);
      if (label.test(slug)) return { slug };
    }
    return null;
  }
  return { sitesDomain, rp, fixedOrigin: url?.origin, classify };
}
module.exports = { configure };
