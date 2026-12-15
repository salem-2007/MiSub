import { describe, expect, it } from 'vitest';
import {
    extractNodeEndpoint,
    fingerprintNode,
    fingerprintNodes,
    normalizeIpv6,
    normalizeNodeIdentity,
} from '../../functions/modules/inspection/node-identity.js';

const SECRET = 'test-identity-secret';
const VLESS =
    'vless://11111111-2222-3333-4444-555555555555@example.com:443?security=reality&pbk=PUBKEY&sid=01&sni=www.microsoft.com&type=tcp&flow=xtls-rprx-vision';

describe('节点稳定身份指纹', () => {
    it('改名/备注/参数顺序/域名大小写/默认端口不改变指纹（改名不能绕过黑名单）', async () => {
        const a = await fingerprintNode(`${VLESS}#香港01`, SECRET);
        const b = await fingerprintNode(
            'vless://11111111-2222-3333-4444-555555555555@EXAMPLE.com.?flow=xtls-rprx-vision&type=tcp&sni=WWW.Microsoft.com&sid=01&pbk=PUBKEY&security=reality&remarks=备注#日本-改名',
            SECRET
        );
        expect(b.fingerprint).toBe(a.fingerprint);
        expect(a.confidence).toBe('high');
        expect(a.hmac).toBe(true);
    });

    it('同一服务器不同账号（UUID/密码）指纹不同', async () => {
        const a = await fingerprintNode(`${VLESS}#HK`, SECRET);
        const b = await fingerprintNode(VLESS.replace('11111111', '99999999') + '#HK', SECRET);
        expect(b.fingerprint).not.toBe(a.fingerprint);

        const trojanA = await fingerprintNode('trojan://pass-a@example.com:443#HK', SECRET);
        const trojanB = await fingerprintNode('trojan://pass-b@example.com:443#HK', SECRET);
        expect(trojanB.fingerprint).not.toBe(trojanA.fingerprint);
    });

    it('Reality/TLS 关键参数变化改变指纹，udp 等非身份参数不改变', async () => {
        const a = await fingerprintNode(`${VLESS}#HK`, SECRET);
        const diffPbk = await fingerprintNode(`${VLESS.replace('PUBKEY', 'OTHER')}#HK`, SECRET);
        const withUdp = await fingerprintNode(`${VLESS}&udp=1&tfo=1#HK`, SECRET);
        expect(diffPbk.fingerprint).not.toBe(a.fingerprint);
        expect(withUdp.fingerprint).toBe(a.fingerprint);
    });

    it('IPv6 写法规范化后同身份', async () => {
        expect(normalizeIpv6('2001:0DB8:0000:0000:0000:ff00:0042:8329')).toBe(
            '2001:db8::ff00:42:8329'
        );
        const a = await fingerprintNode(
            'trojan://pw@[2001:0db8:0000:0000:0000:ff00:0042:8329]:443#HK',
            SECRET
        );
        const b = await fingerprintNode('trojan://pw@[2001:db8::ff00:42:8329]:443#JP', SECRET);
        expect(b.fingerprint).toBe(a.fingerprint);
        expect(a.server).toBe('2001:db8::ff00:42:8329');
    });

    it('SS 两种编码写法同身份，cipher 不同则不同', async () => {
        const sip002 = `ss://${btoa('aes-256-gcm:secret')}@example.com:8388#HK`;
        const legacy = `ss://${btoa('aes-256-gcm:secret@example.com:8388')}#改名`;
        const otherCipher = `ss://${btoa('chacha20-ietf-poly1305:secret')}@example.com:8388#HK`;
        const [a, b, c] = await fingerprintNodes([sip002, legacy, otherCipher], SECRET);
        expect(b.fingerprint).toBe(a.fingerprint);
        expect(c.fingerprint).not.toBe(a.fingerprint);
    });

    it('VMess 改 ps 名称不改变指纹，改 id 改变', async () => {
        const make = (ps, id) =>
            'vmess://' +
            Buffer.from(
                JSON.stringify({
                    v: '2',
                    ps,
                    add: 'example.com',
                    port: '443',
                    id,
                    aid: '0',
                    scy: 'auto',
                    net: 'ws',
                    type: 'none',
                    host: 'cdn.example.com',
                    path: '/ws',
                    tls: 'tls',
                    sni: 'example.com',
                }),
                'utf-8'
            ).toString('base64');
        const a = await fingerprintNode(
            make('香港01', '11111111-2222-3333-4444-555555555555'),
            SECRET
        );
        const b = await fingerprintNode(
            make('日本改名', '11111111-2222-3333-4444-555555555555'),
            SECRET
        );
        const c = await fingerprintNode(
            make('香港01', '99999999-2222-3333-4444-555555555555'),
            SECRET
        );
        expect(b.fingerprint).toBe(a.fingerprint);
        expect(c.fingerprint).not.toBe(a.fingerprint);
        expect(a.name).toBe('香港01');
    });

    it('Clash proxy 对象与等价 URL 同身份', async () => {
        const fromUrl = await fingerprintNode('trojan://pw@example.com:443?sni=a.com#HK', SECRET);
        const fromClash = await fingerprintNode(
            {
                name: '改名',
                type: 'trojan',
                server: 'Example.COM',
                port: 443,
                password: 'pw',
                sni: 'a.com',
            },
            SECRET
        );
        expect(fromClash.fingerprint).toBe(fromUrl.fingerprint);
    });

    it('无凭据节点身份可信度 medium，无法解析为 low 并降级', async () => {
        const noCred = normalizeNodeIdentity('socks://example.com:1080#HK');
        expect(noCred.confidence).toBe('medium');
        const broken = normalizeNodeIdentity('not-a-node-url');
        expect(broken.confidence).toBe('low');
        const degraded = await fingerprintNode('trojan://pw@example.com:443#HK');
        expect(degraded.hmac).toBe(false);
        expect(degraded.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    });

    it('extractNodeEndpoint 不含凭据', () => {
        const endpoint = extractNodeEndpoint('trojan://super-secret@example.com:443#香港01');
        expect(endpoint).toEqual({
            protocol: 'trojan',
            name: '香港01',
            server: 'example.com',
            port: 443,
            confidence: 'high',
            credentialPresent: true,
        });
        expect(JSON.stringify(endpoint)).not.toContain('super-secret');
    });
});
