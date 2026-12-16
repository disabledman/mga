import { BlockList, isIPv4, isIPv6 } from 'node:net';

/**
 * Which immediate peers are trusted reverse proxies (MGA_TRUST_PROXY).
 * Only for those are X-Forwarded-For and geo headers (CF-IPCountry, ...) believed;
 * a client connecting directly cannot spoof its IP or country by sending these headers.
 *
 * Spec: comma-separated presets, IPs or CIDRs, e.g. "loopback", "loopback,10.0.0.0/8",
 * "203.0.113.7". "none" trusts nothing; "all" trusts every peer (only when the service is
 * unreachable except through the proxy).
 */

const PRESETS: Record<string, string[]> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

export const DEFAULT_TRUST_PROXY = 'loopback';

/** Strip zone id and IPv4-mapped prefix so ::ffff:127.0.0.1 matches 127.0.0.0/8. */
export function normalizePeerAddress(address: string | undefined): string {
  if (!address) return '';
  const a = address.trim().replace(/%.*$/, '');
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return mapped ? mapped[1] : a;
}

export interface TrustProxy {
  trust(address: string | undefined): boolean;
  description: string;
}

export function createTrustProxy(spec: string | undefined = DEFAULT_TRUST_PROXY): TrustProxy {
  const raw = (spec ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'none' || raw === 'false') {
    return { trust: () => false, description: 'none (X-Forwarded-For ignored)' };
  }
  if (raw === 'all' || raw === 'true') {
    return { trust: () => true, description: 'all peers (only safe if the proxy is the sole entry point)' };
  }

  const list = new BlockList();
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const item of items) {
    for (const entry of PRESETS[item] ?? [item]) {
      const [addr, prefixRaw] = entry.split('/');
      const type = isIPv4(addr) ? 'ipv4' : isIPv6(addr) ? 'ipv6' : null;
      if (!type) throw new Error(`MGA_TRUST_PROXY: invalid entry "${item}"`);
      if (prefixRaw === undefined) {
        list.addAddress(addr, type);
      } else {
        const prefix = Number(prefixRaw);
        const max = type === 'ipv4' ? 32 : 128;
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
          throw new Error(`MGA_TRUST_PROXY: invalid prefix in "${item}"`);
        }
        list.addSubnet(addr, prefix, type);
      }
    }
  }

  return {
    trust(address) {
      const a = normalizePeerAddress(address);
      if (isIPv4(a)) return list.check(a, 'ipv4');
      if (isIPv6(a)) return list.check(a, 'ipv6');
      return false;
    },
    description: items.join(', '),
  };
}
