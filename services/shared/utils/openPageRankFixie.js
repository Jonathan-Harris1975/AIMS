import { createHash } from "node:crypto";
import { BlockList, isIPv4 } from "node:net";
import { HttpsProxyAgent } from "https-proxy-agent";

export const OPEN_PAGE_RANK_BASE = "https://openpagerank.keywordseverywhere.com";
const reserved = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) reserved.addSubnet(ip, bits);

export function resolveOpenPageRankFixie(env = process.env) {
  const url = env.OPENPAGERANK_FIXIE_HTTPS_URL;
  const outbound = env.OPENPAGERANK_FIXIE_IPV4;
  const connectAddress = env.OPENPAGERANK_FIXIE_PINNED_TLS_IPV4;
  const credential = env.OPENPAGERANK_FIXIE_API_KEY;
  if (url == null && outbound == null && connectAddress == null && credential == null) return { state: "not_configured" };
  try {
    if (typeof url !== "string" || !/^[\x21-\x7e]{20,720}$/.test(url) ||
        !isIPv4(outbound) || reserved.check(outbound) || !isIPv4(connectAddress) || reserved.check(connectAddress) || !/^opr_live_[A-Za-z0-9_-]{12,128}$/.test(credential ?? "")) {
      return { state: "invalid" };
    }
    const proxy = new URL(url);
    if (proxy.protocol !== "https:" || (proxy.port && proxy.port !== "443") ||
        !/^[a-z0-9-]+\.usefixie\.com$/.test(proxy.hostname) ||
        proxy.pathname !== "/" || proxy.search || proxy.hash ||
        decodeURIComponent(proxy.username) !== "fixie" || !/^[\x21-\x7e]{8,160}$/.test(decodeURIComponent(proxy.password))) {
      return { state: "invalid" };
    }
    const account = decodeURIComponent(proxy.username);
    const pass = decodeURIComponent(proxy.password);
    const proxyCredential = "Basic " + Buffer.from(account + ":" + pass).toString("base64");
    const fingerprint = createHash("sha256").update(JSON.stringify(["openpagerank-fixie-egress/v1", proxy.hostname, outbound, connectAddress, pass])).digest("hex");
    proxy.username = "";
    proxy.password = "";
    const hostname = proxy.hostname;
    return {
      state: "ready", credential, fingerprint,
      makeAgent() {
        // Preserve Fixie's hostname for certificate verification while pinning the TCP hop
        // to the ingress confirmed by Fixie to use the registered outbound IPv4.
        return new HttpsProxyAgent(proxy, {
          keepAlive: false, rejectUnauthorized: true, servername: hostname, signal: AbortSignal.timeout(8500),
          headers: () => ({ "Proxy-Authorization": proxyCredential }),
          lookup(host, options, cb) {
            if (host !== hostname) return cb(new Error("Unexpected OpenPageRank proxy host"));
            return options?.all ? cb(null, [{ address: connectAddress, family: 4 }]) : cb(null, connectAddress, 4);
          },
        });
      },
    };
  } catch { return { state: "invalid" }; }
}
