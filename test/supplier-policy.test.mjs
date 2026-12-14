import { test } from 'node:test';
import assert from 'node:assert/strict';
import yaml from 'js-yaml';
import worker from '../sp-vpn-worker.js';
import * as store from '../token-store.js';
import { extractSupplierPolicy, policyUrl, fetchSupplierPolicy } from '../supplier-policy.js';

// Synthetic fixture based on the observed structure, no real account data.
const source = 'https://xn--9kqs1lo79d.cc/api/v1/chuixue?token=FAKESECRET123';
const profile = `
mixed-port: 7890
dns:
  enable: true
  ipv6: true
  default-nameserver: [223.5.5.5, 119.29.29.29, 114.114.114.114]
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  use-hosts: true
  respect-rules: true
  proxy-server-nameserver: [223.5.5.5, 119.29.29.29, 114.114.114.114]
  nameserver: [223.5.5.5, 119.29.29.29, 114.114.114.114]
  fallback: [1.1.1.1, 8.8.8.8]
  fallback-filter: { geoip: true, geoip-code: CN, geosite: [gfw], ipcidr: [240.0.0.0/4], domain: [+.google.com, +.facebook.com, +.youtube.com] }
proxies: []
proxy-groups:
  - { name: SupplierBrand, type: select, proxies: [automatic] }
  - { name: automatic, type: url-test, proxies: [], url: 'http://www.gstatic.com/generate_204', interval: 86400 }
rules:
  - 'IP-CIDR,1.1.1.1/32,SupplierBrand,no-resolve'
  - 'DOMAIN,example.com,DIRECT'
  - 'DOMAIN-KEYWORD,ads,REJECT'
  - 'DOMAIN-SUFFIX,smartdnsSupplierBrand.com,SupplierBrand'
  - 'IP-CIDR6,2001:db8::/32,SupplierBrand,no-resolve'
  - 'GEOIP,CN,DIRECT'
  - 'MATCH,SupplierBrand'
`;
const parse = () => extractSupplierPolicy(profile, source);
const MAPPED_RULES = [
  'IP-CIDR,1.1.1.1/32,🚀 SP VPN,no-resolve', 'DOMAIN,example.com,DIRECT',
  'DOMAIN-KEYWORD,ads,REJECT', 'IP-CIDR6,2001:db8::/32,🚀 SP VPN,no-resolve',
  'GEOIP,CN,DIRECT', 'MATCH,🚀 SP VPN',
];
const GLOBAL_NAMESERVERS = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];

test('extracts DNS and ordered routing rules, redacting provider branding', () => {
  const p = parse();
  assert.ok(p);
  assert.deepEqual(p.dns, yaml.load(profile).dns);
  assert.equal(p.omittedBrandRule, true);
  assert.deepEqual(p.rules, [
    ['IP-CIDR','1.1.1.1/32',null,'no-resolve'],
    ['DOMAIN','example.com','DIRECT'], ['DOMAIN-KEYWORD','ads','REJECT'],
    ['IP-CIDR6','2001:db8::/32',null,'no-resolve'], ['GEOIP','CN','DIRECT'], ['MATCH',null],
  ]);
  assert.ok(!JSON.stringify(p).includes('SupplierBrand'));
});

test('refuses unsafe and unsupported policies rather than publishing credentials or broken targets', async () => {
  assert.equal(policyUrl('https://example.org/sub?token=123'), null);
  assert.equal(extractSupplierPolicy(profile.replace('example.com,DIRECT', 'example.com,unknown'), source), null);
  assert.equal(extractSupplierPolicy(profile.replace('nameserver: [223.5.5.5, 119.29.29.29, 114.114.114.114]', 'nameserver: ["https://user:pass@other.test/dns?token=secret"]'), source), null);
  assert.equal(extractSupplierPolicy('garbage', source), null);
  assert.equal(await fetchSupplierPolicy(source, async () => new Response('not yaml', {status: 403})), null);
  // A policy without a proxy-server-nameserver path resolves node hostnames
  // with its own (China-oriented) resolvers — structurally hostile, refused.
  const noPsn = profile.replace('  proxy-server-nameserver: [223.5.5.5, 119.29.29.29, 114.114.114.114]\n', '');
  assert.equal(extractSupplierPolicy(noPsn, source), null);
  // A dns block with neither nameserver nor fallback is not loadable by mihomo.
  const noNs = noPsn
    .replace('  nameserver: [223.5.5.5, 119.29.29.29, 114.114.114.114]\n', '')
    .replace('  fallback: [1.1.1.1, 8.8.8.8]\n', '');
  assert.equal(extractSupplierPolicy(noNs, source), null);
});

// Shared harness: a minted token over a stubbed fetch that serves the panel
// policy on ?type=clash and one direct node otherwise.
async function harness() {
  store.setBackend(new store.MemoryBackend());
  await store.ensureInit();
  const t = await store.mint(source, 'fixture');
  const direct = 'vless://fake-id@node.example:443?security=tls#Japan';
  const originalFetch = globalThis.fetch;
  let policyFetches = 0;
  globalThis.fetch = async (u) => {
    const url = new URL(u);
    if (url.searchParams.get('type') === 'clash') { policyFetches++; return new Response(profile); }
    return new Response(direct);
  };
  const get = (path, ua = 'Karing/1.2.26.2905 CFNetwork/1492 Darwin/23.0.0') =>
    worker.fetch(new Request('https://hub.example' + path, { headers: { 'user-agent': ua } }), {}, {});
  return {
    t, get,
    fetchCount: () => policyFetches,
    restore: () => { globalThis.fetch = originalFetch; },
  };
}

test('the DEFAULT profile is the geo-free global one — supplier policy is opt-in (2026-12-14 regression)', async () => {
  const h = await harness();
  try {
    // A Karing client with a plain one-link (no ?policy) must never be handed
    // the panel's China-oriented DNS/GEOIP policy: that is what made every
    // import stall on geodata and every node lookup time out.
    const r = await h.get(`/all/SP%20VPN?t=${h.t}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-spvpn-dns-routing'), 'global');
    const text = await r.text();
    assert.ok(!text.includes('DNS and routing: supplier policy'), 'default must not carry the supplier policy');
    const doc = yaml.load(text);
    assert.deepEqual(doc.dns.nameserver, GLOBAL_NAMESERVERS);
    assert.ok(!/GEOIP/.test(text), 'default profile needs no geodata download');
    assert.equal(h.fetchCount(), 0, 'the panel is not even asked for its policy by default');

    const sub = await h.get(`/sub/${h.t}`);
    assert.equal(sub.headers.get('x-spvpn-dns-routing'), 'global');
    assert.deepEqual(yaml.load(await sub.text()).dns.nameserver, GLOBAL_NAMESERVERS);

    const diag = await h.get(`/diag?t=${h.t}`);
    const d = await diag.json();
    assert.equal(d.yaml.mode, 'global');
    assert.equal(d.yaml.needsGeoipDownload, false);
    assert.equal(d.yaml.guard.ok, true);
    assert.equal(h.fetchCount(), 0);
  } finally { h.restore(); }
});

test('opt-in ?policy=supplier serves the panel DNS/routing once, cached; failure falls back to the global profile', async () => {
  const h = await harness();
  try {
    const response = await h.get(`/all/SP%20VPN?t=${h.t}&policy=supplier`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-spvpn-dns-routing'), 'supplier');
    const text = await response.text();
    const doc = yaml.load(text);
    assert.deepEqual(doc.dns, yaml.load(profile).dns);
    assert.deepEqual(doc.rules, MAPPED_RULES);
    for (const secret of ['FAKESECRET123', 'SupplierBrand', 'xn--9kqs1lo79d.cc']) assert.ok(!text.includes(secret));

    const sub = await h.get(`/sub/${h.t}?policy=supplier`);
    assert.equal(sub.headers.get('x-spvpn-dns-routing'), 'supplier');
    assert.deepEqual(yaml.load(await sub.text()).dns, doc.dns);
    assert.equal(h.fetchCount(), 1, 'policy is cached');

    const diag = await h.get(`/diag?t=${h.t}&policy=supplier`);
    const d = await diag.json();
    assert.equal(d.yaml.mode, 'supplier-dns-routing');
    assert.equal(d.yaml.guard.ok, true);
    assert.equal(d.yaml.supplierIdentifyingRuleOmitted, true);
    assert.equal(h.fetchCount(), 1);

    // Share links are never YAML — the panel is not asked for a policy.
    const share = await h.get(`/all/SP?t=${h.t}&fmt=sr`);
    assert.ok(Buffer.from(await share.text(), 'base64').toString().includes('vless://'));
    assert.equal(h.fetchCount(), 1);

    // A failing policy fetch leaves the working subscription working: the
    // converter profile is served and the header says so.
    const badToken = await store.mint(source + '&different=1', 'failed policy');
    globalThis.fetch = async (u) => new URL(u).searchParams.has('type') ? new Response('bad', {status: 503}) : new Response('vless://fake-id@node.example:443?security=tls#Japan');
    const fallback = await h.get(`/all/SP?t=${badToken}&fmt=yaml&policy=supplier`);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get('x-spvpn-dns-routing'), 'global');
    assert.deepEqual(yaml.load(await fallback.text()).dns.nameserver, GLOBAL_NAMESERVERS);

    await store.updateRow(h.t, { revoked: true });
    assert.notEqual((await h.get(`/sub/${h.t}`)).status, 200);
  } finally { h.restore(); }
});

test('?policy=global is an accepted no-op opt-out and never triggers a policy fetch', async () => {
  const h = await harness();
  try {
    for (const q of ['policy=global', 'policy=GLOBAL', 'cn=1', 'policy=global&cn=1']) {
      const r = await h.get(`/all/SP?t=${h.t}&fmt=yaml&${q}`);
      assert.equal(r.status, 200);
      const header = r.headers.get('x-spvpn-dns-routing');
      assert.ok(['global', 'cn'].includes(header), `header says converter for ${q}`);
      const text = await r.text();
      assert.ok(!text.includes('DNS and routing: supplier policy'), q);
    }
    // ?cn=1 keeps its own CN converter profile, header 'cn'.
    const cn = await h.get(`/all/SP?t=${h.t}&fmt=yaml&cn=1`);
    assert.equal(cn.headers.get('x-spvpn-dns-routing'), 'cn');
    assert.ok(/223\.5\.5\.5/.test(await cn.text()));
    assert.equal(h.fetchCount(), 0, 'the panel is never asked when the policy is not opted into');
  } finally { h.restore(); }
});
