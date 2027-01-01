/* v2signer.js — 组装 APK Signature Scheme v2 并重打包输出 */
(function (global) {
  'use strict';
  const Z = global.ApkZip;
  const C = global.ApkCrypto;
  const A = global.ApkAxml;
  const { u32, w16, w32, w64, concat, enc } = Z;

  const SIG_ALG_ID = 0x0103; // RSASSA-PKCS1-v1_5 with SHA2-256
  const V2_BLOCK_ID = 0x7109871a;
  const PADDING_BLOCK_ID = 0x42726577;
  const PAGE_ALIGN = 4096;
  const CHUNK_SIZE = 1024 * 1024;
  const OLD_SIG_RE = /^META-INF\/(MANIFEST\.MF|.*\.(SF|RSA|DSA|EC))$/i;

  function lp(bytes) {
    const out = new Uint8Array(4 + bytes.length);
    w32(out, 0, bytes.length);
    out.set(bytes, 4);
    return out;
  }
  function seq(elements) {
    return concat(elements.map(lp));
  }
  function pairs(list) {
    return concat(list.map(([id, bytes]) => {
      const out = new Uint8Array(12 + bytes.length);
      w32(out, 0, 8 + bytes.length);
      w32(out, 4, id);
      w32(out, 8, bytes.length);
      out.set(bytes, 12);
      return out;
    }));
  }

  function chunkDigest(chunk) {
    const buf = new Uint8Array(5 + chunk.length);
    buf[0] = 0xa5;
    w32(buf, 1, chunk.length);
    buf.set(chunk, 5);
    return C.sha256(buf);
  }

  async function sectionChunkDigests(parts) {
    const digests = [];
    let carry = new Uint8Array(0);
    for (const part of parts) {
      let off = 0;
      while (off < part.length) {
        if (carry.length > 0) {
          const take = Math.min(CHUNK_SIZE - carry.length, part.length - off);
          const buf = new Uint8Array(carry.length + take);
          buf.set(carry);
          buf.set(part.subarray(off, off + take), carry.length);
          off += take;
          if (buf.length === CHUNK_SIZE) { digests.push(await chunkDigest(buf)); carry = new Uint8Array(0); }
          else carry = buf;
        } else {
          const take = Math.min(CHUNK_SIZE, part.length - off);
          digests.push(await chunkDigest(part.subarray(off, off + take)));
          off += take;
        }
      }
    }
    if (carry.length > 0) digests.push(await chunkDigest(carry));
    return digests;
  }

  async function computeContentDigest(sections) {
    const all = [];
    for (const parts of sections) {
      const d = await sectionChunkDigests(parts);
      for (const x of d) all.push(x);
    }
    const buf = new Uint8Array(5 + all.length * 32);
    buf[0] = 0x5a;
    w32(buf, 1, all.length);
    all.forEach((d, i) => buf.set(d, 5 + i * 32));
    return C.sha256(buf);
  }

  function buildSignedData(digest, certDer) {
    return concat([
      lp(pairs([[SIG_ALG_ID, digest]])),
      lp(seq([certDer])),
      lp(new Uint8Array(0)),
      lp(new Uint8Array(0))
    ]);
  }

  function buildV2Block(signedData, signature, spki) {
    const signer = concat([lp(signedData), lp(pairs([[SIG_ALG_ID, signature]])), lp(spki)]);
    return lp(seq([signer]));
  }

  function buildSigningBlock(v2Block) {
    const pairLen = 8 + 4 + v2Block.length;
    let total = 8 + pairLen + 8 + 16;
    let paddingPair = null;
    if (total % PAGE_ALIGN !== 0) {
      let padding = PAGE_ALIGN - (total % PAGE_ALIGN);
      if (padding < 12) padding += PAGE_ALIGN;
      paddingPair = new Uint8Array(padding);
      w64(paddingPair, 0, padding - 8);
      w32(paddingPair, 8, PADDING_BLOCK_ID);
      total += padding;
    }
    const out = new Uint8Array(total);
    const sizeField = total - 8;
    w64(out, 0, sizeField);
    w64(out, 8, pairLen - 8);
    w32(out, 16, V2_BLOCK_ID);
    out.set(v2Block, 20);
    let p = 20 + v2Block.length;
    if (paddingPair) { out.set(paddingPair, p); p += paddingPair.length; }
    w64(out, p, sizeField);
    out.set(Z.MAGIC_SIGNING_BLOCK, p + 8);
    return out;
  }

  async function repackAndSign(apkBytes, {
    newPackageName = '', manifestFields = null, overrides = null,
    days = 1, stripOldSig = true, onProgress = () => {}
  } = {}) {
    onProgress('解析 APK 结构…');
    const zip = Z.parse(apkBytes);
    const entries = stripOldSig ? zip.entries.filter(e => !OLD_SIG_RE.test(e.name)) : zip.entries.slice();
    const removedSignatures = zip.entries.length - entries.length;
    const manifestEntry = entries.find(e => e.name === 'AndroidManifest.xml');
    if (!manifestEntry) throw new Error('APK 中找不到 AndroidManifest.xml');

    onProgress('解析二进制清单…');
    let manifestBytes = await Z.entryData(manifestEntry);
    let info = A.parse(manifestBytes).info;
    const fields = Object.assign({}, manifestFields || {});
    if (newPackageName) fields.packageName = newPackageName;
    let change = null;
    if (Object.keys(fields).length || (overrides && overrides.has('AndroidManifest.xml'))) {
      onProgress('回写清单与修改项…');
      if (overrides && overrides.has('AndroidManifest.xml')) {
        manifestBytes = overrides.get('AndroidManifest.xml');
      } else {
        manifestBytes = A.replaceManifestFields(manifestBytes, fields).bytes;
      }
      const deflated = await Z.deflateRaw(manifestBytes);
      manifestEntry.method = deflated ? 8 : 0;
      manifestEntry.compressed = deflated || manifestBytes;
      manifestEntry.uncompSize = manifestBytes.length;
      manifestEntry.compSize = manifestEntry.compressed.length;
      manifestEntry.crc = Z.crc32(manifestBytes);
      if (fields.packageName) change = { from: info.packageName, to: fields.packageName };
      info = A.parse(manifestBytes).info;
    }
    // 写入其他被编辑的条目
    if (overrides) {
      for (const e of entries) {
        if (e === manifestEntry || !overrides.has(e.name)) continue;
        const raw = overrides.get(e.name);
        const deflated = await Z.deflateRaw(raw);
        e.method = deflated ? 8 : 0;
        e.compressed = deflated || raw;
        e.uncompSize = raw.length;
        e.compSize = e.compressed.length;
        e.crc = Z.crc32(raw);
      }
    }

    onProgress('生成随机 1 日签名证书…');
    const cert = await C.generateOneDayCert({ days });

    onProgress('重建 ZIP 并做 4 字节对齐…');
    const eocdComment = zip.eocdBytes.length > 22 ? zip.eocdBytes.slice(22) : new Uint8Array(0);
    const base = Z.build(entries, { align: 4, eocdComment });

    onProgress('计算 v2 分块摘要与签名…');
    // base.eocd 的 cdOffset 字段正好等于 base.prefix.length，即签名块起始偏移，
    // 符合 v2 规范对 EOCD 摘要的特殊要求。
    const digest = await computeContentDigest([[base.prefix], [base.centralDir], [base.eocd]]);
    const signedData = buildSignedData(digest, cert.certDer);
    const signature = new Uint8Array(await C.sign(cert, signedData));
    const v2Block = buildV2Block(signedData, signature, cert.spki);
    const signingBlock = buildSigningBlock(v2Block);
    const finalEocd = Z.patchEocdCdOffset(base.eocd, base.prefix.length + signingBlock.length);
    const output = concat([base.prefix, signingBlock, base.centralDir, finalEocd]);

    return {
      output,
      info: {
        packageName: info.packageName, versionCode: info.versionCode,
        versionName: info.versionName, minSdk: info.minSdk, targetSdk: info.targetSdk,
        entryCount: entries.length, removedSignatures,
        hadV2Block: zip.signingBlockOffset !== null,
        originalSize: apkBytes.length, outputSize: output.length
      },
      change,
      cert: {
        cn: cert.cn, serialHex: cert.serialHex,
        notBefore: cert.notBefore, notAfter: cert.notAfter,
        fingerprintHex: cert.fingerprintHex
      }
    };
  }

  global.ApkV2Signer = { repackAndSign, computeContentDigest, buildSigningBlock, buildV2Block };
})(typeof window !== 'undefined' ? window : globalThis);
