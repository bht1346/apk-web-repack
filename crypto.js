/* crypto.js — DER 编码、随机一日有效期自签名 X.509 证书、WebCrypto 签名 */
(function (global) {
  'use strict';
  const { concat, enc } = global.ApkZip;

  const OID_CN = Uint8Array.from([0x55, 0x04, 0x03]);
  const OID_SHA256_RSA = Uint8Array.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]);
  const SIG_ALG = (() => {
    const seq = concat([der(0x06, OID_SHA256_RSA), der(0x05, new Uint8Array(0))]);
    return der(0x30, seq);
  })();

  function derLen(n) {
    if (n < 128) return Uint8Array.of(n);
    const bytes = [];
    let v = n;
    while (v > 0) { bytes.unshift(v & 0xff); v = Math.floor(v / 256); }
    return concat([Uint8Array.of(0x80 | bytes.length), Uint8Array.from(bytes)]);
  }
  function der(tag, content) { return concat([Uint8Array.of(tag), derLen(content.length), content]); }
  function derSeq(...items) { return der(0x30, concat(items)); }
  function derSet(...items) { return der(0x31, concat(items)); }
  function derInt(bytes) {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let b = bytes.slice(i);
    if (b[0] & 0x80) b = concat([Uint8Array.of(0), b]);
    return der(0x02, b);
  }
  function derUtcTime(date) {
    const p = n => String(n).padStart(2, '0');
    const s = `${String(date.getUTCFullYear()).slice(-2)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
    return der(0x17, enc.encode(s));
  }
  function hex(bytes) {
    let s = '';
    for (const b of bytes) s += b.toString(16).padStart(2, '0');
    return s;
  }
  function x509Name(cn) {
    return derSeq(derSet(derSeq(der(0x06, OID_CN), der(0x0c, enc.encode(cn)))));
  }

  async function sha256(data) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  }

  async function generateOneDayCert({ days = 1 } = {}) {
    if (!global.crypto || !global.crypto.subtle) {
      throw new Error('当前环境不支持 WebCrypto，请通过 HTTPS 或 localhost 打开本页面');
    }
    const keyPair = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true, ['sign', 'verify']
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
    const serialBytes = new Uint8Array(16);
    crypto.getRandomValues(serialBytes);
    serialBytes[0] &= 0x7f;
    if (serialBytes[0] === 0) serialBytes[0] = 1;
    const serialHex = hex(serialBytes);
    const rand = new Uint8Array(6);
    crypto.getRandomValues(rand);
    const cn = 'APK-Web-' + hex(rand).toUpperCase();
    const now = Date.now();
    const notBefore = new Date(now - 60 * 1000);
    const notAfter = new Date(now + days * 86400 * 1000);

    const tbs = derSeq(
      der(0xa0, der(0x02, Uint8Array.of(2))), // version v3
      derInt(serialBytes),
      SIG_ALG,
      x509Name(cn),                            // issuer
      derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
      x509Name(cn),                            // subject
      spki
    );
    const tbsSig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, tbs));
    const certDer = derSeq(tbs, SIG_ALG, der(0x03, concat([Uint8Array.of(0), tbsSig])));
    const fingerprint = await sha256(certDer);

    return {
      certDer, spki, privateKey: keyPair.privateKey,
      cn, serialHex, notBefore, notAfter, fingerprint, fingerprintHex: hex(fingerprint)
    };
  }

  function sign(cert, data) {
    return crypto.subtle.sign('RSASSA-PKCS1-v1_5', cert.privateKey, data);
  }

  global.ApkCrypto = { generateOneDayCert, sha256, sign, hex, der, derSeq, derLen };
})(typeof window !== 'undefined' ? window : globalThis);
