/* zip.js — 最小 ZIP 读写、CRC32、deflate/inflate（纯浏览器本地，无依赖） */
(function (global) {
  'use strict';

  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: false });
  const MAGIC_SIGNING_BLOCK = enc.encode('APK Sig Block 42');

  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) {
    return ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0);
  }
  function u64(b, o) { return u32(b, o) + u32(b, o + 4) * 4294967296; }
  function w16(out, o, v) { out[o] = v & 0xff; out[o + 1] = (v >>> 8) & 0xff; }
  function w32(out, o, v) {
    out[o] = v & 0xff; out[o + 1] = (v >>> 8) & 0xff;
    out[o + 2] = (v >>> 16) & 0xff; out[o + 3] = (v >>> 24) & 0xff;
  }
  function w64(out, o, v) {
    w32(out, o, v % 4294967296);
    w32(out, o + 4, Math.floor(v / 4294967296));
  }
  function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
  function equalAt(bytes, off, magic) {
    if (off < 0 || off + magic.length > bytes.length) return false;
    for (let i = 0; i < magic.length; i++) if (bytes[off + i] !== magic[i]) return false;
    return true;
  }

  // ---- CRC32 ----
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[i] = c >>> 0;
  }
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // ---- inflate (deflate-raw) fallback，支持 stored / fixed / dynamic Huffman ----
  function inflateRawFallback(input) {
    let pos = 0, bitBuf = 0, bitCnt = 0;
    const out = [];
    function bits(n) {
      while (bitCnt < n) {
        if (pos >= input.length) throw new Error('DEFLATE 数据不完整');
        bitBuf |= input[pos++] << bitCnt;
        bitCnt += 8;
      }
      const v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n; bitCnt -= n;
      return v;
    }
    function buildTree(lengths) {
      const maxLen = Math.max(0, ...lengths);
      const blCount = new Int32Array(maxLen + 1);
      for (const l of lengths) if (l) blCount[l]++;
      const nextCode = new Int32Array(maxLen + 1);
      let code = 0;
      for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
      const map = new Map();
      for (let sym = 0; sym < lengths.length; sym++) {
        const l = lengths[sym];
        if (!l) continue;
        map.set((l << 16) | nextCode[l]++, sym);
      }
      return { map, maxLen };
    }
    function decode(tree) {
      let code = 0;
      for (let len = 1; len <= tree.maxLen; len++) {
        code = (code << 1) | bits(1);
        const sym = tree.map.get((len << 16) | code);
        if (sym !== undefined) return sym;
      }
      throw new Error('DEFLATE 哈夫曼码无效');
    }
    const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
    const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
    const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
    const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
    const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

    let final;
    do {
      final = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitBuf = 0; bitCnt = 0; // 字节对齐
        const len = u16(input, pos); pos += 4;
        for (let i = 0; i < len; i++) out.push(input[pos++]);
      } else if (type === 1 || type === 2) {
        let litTree, distTree;
        if (type === 1) {
          const ll = new Array(288).fill(0), dl = new Array(32).fill(0);
          for (let i = 0; i < 288; i++) ll[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
          dl.fill(5);
          litTree = buildTree(ll); distTree = buildTree(dl);
        } else {
          const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
          const cl = new Array(19).fill(0);
          for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]] = bits(3);
          const clTree = buildTree(cl);
          const lengths = [];
          while (lengths.length < hlit + hdist) {
            const sym = decode(clTree);
            if (sym < 16) lengths.push(sym);
            else if (sym === 16) { const r = bits(2) + 3, prev = lengths[lengths.length - 1]; for (let i = 0; i < r; i++) lengths.push(prev); }
            else if (sym === 17) { const r = bits(3) + 3; for (let i = 0; i < r; i++) lengths.push(0); }
            else { const r = bits(7) + 11; for (let i = 0; i < r; i++) lengths.push(0); }
          }
          litTree = buildTree(lengths.slice(0, hlit));
          distTree = buildTree(lengths.slice(hlit, hlit + hdist));
        }
        for (;;) {
          const sym = decode(litTree);
          if (sym < 256) out.push(sym);
          else if (sym === 256) break;
          else {
            const li = sym - 257;
            if (li >= LEN_BASE.length) throw new Error('DEFLATE 长度码无效');
            const length = LEN_BASE[li] + bits(LEN_EXTRA[li]);
            const di = decode(distTree);
            if (di >= DIST_BASE.length) throw new Error('DEFLATE 距离码无效');
            const dist = DIST_BASE[di] + bits(DIST_EXTRA[di]);
            if (dist > out.length) throw new Error('DEFLATE 距离越界');
            for (let i = 0; i < length; i++) out.push(out[out.length - dist]);
          }
        }
      } else throw new Error('DEFLATE 保留块类型');
    } while (!final);
    return Uint8Array.from(out);
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'undefined') {
      try {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([bytes]).stream().pipeThrough(ds);
        return new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (_) { /* 回退到纯 JS 实现 */ }
    }
    return inflateRawFallback(bytes);
  }

  async function deflateRaw(bytes) {
    if (typeof CompressionStream !== 'undefined') {
      try {
        const cs = new CompressionStream('deflate-raw');
        const stream = new Blob([bytes]).stream().pipeThrough(cs);
        return new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (_) { return null; }
    }
    return null;
  }

  // ---- ZIP 解析 ----
  function parse(bytes) {
    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 65557);
    for (let p = bytes.length - 22; p >= minPos; p--) {
      if (u32(bytes, p) === 0x06054b50) { eocd = p; break; }
    }
    if (eocd < 0) throw new Error('未找到 ZIP EOCD，文件不是有效的 APK/ZIP');
    const totalEntries = u16(bytes, eocd + 10);
    const cdSize = u32(bytes, eocd + 12);
    const cdOffset = u32(bytes, eocd + 16);
    const commentLen = u16(bytes, eocd + 20);
    if (cdOffset + cdSize > eocd) throw new Error('ZIP 中央目录偏移异常');

    // 检测 APK Signing Block（尾部 size 字段位于 cdOffset - 24，其后是 16 字节 magic）
    let signingBlockOffset = null, signingBlockSize = 0;
    if (cdOffset >= 24 && equalAt(bytes, cdOffset - 16, MAGIC_SIGNING_BLOCK)) {
      const sizeField = u64(bytes, cdOffset - 24);
      const sbStart = cdOffset - sizeField - 8;
      if (sbStart >= 0 && u64(bytes, sbStart) === sizeField) {
        signingBlockSize = sizeField + 8;
        signingBlockOffset = sbStart;
      }
    }

    const entries = [];
    let p = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (u32(bytes, p) !== 0x02014b50) throw new Error('ZIP 中央目录条目损坏 @' + p);
      const versionMadeBy = u16(bytes, p + 4);
      const versionNeeded = u16(bytes, p + 6);
      const flags = u16(bytes, p + 8);
      const method = u16(bytes, p + 10);
      const modTime = u16(bytes, p + 12);
      const modDate = u16(bytes, p + 14);
      const crc = u32(bytes, p + 16);
      const compSize = u32(bytes, p + 20);
      const uncompSize = u32(bytes, p + 24);
      const nameLen = u16(bytes, p + 28);
      const extraLen = u16(bytes, p + 30);
      const commentLenE = u16(bytes, p + 32);
      const diskStart = u16(bytes, p + 34);
      const internalAttr = u16(bytes, p + 36);
      const externalAttr = u32(bytes, p + 38);
      const localOffset = u32(bytes, p + 42);
      const nameBytes = bytes.slice(p + 46, p + 46 + nameLen);
      const centralExtra = bytes.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      const entryComment = bytes.slice(p + 46 + nameLen + extraLen, p + 46 + nameLen + extraLen + commentLenE);

      if (u32(bytes, localOffset) !== 0x04034b50) throw new Error('ZIP 本地头损坏: ' + dec.decode(nameBytes));
      const lNameLen = u16(bytes, localOffset + 26);
      const lExtraLen = u16(bytes, localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const compressed = bytes.subarray(dataStart, dataStart + compSize);
      if (dataStart + compSize > (signingBlockOffset === null ? cdOffset : signingBlockOffset)) {
        throw new Error('ZIP 条目数据越界: ' + dec.decode(nameBytes));
      }

      entries.push({
        name: dec.decode(nameBytes), nameBytes, method, flags, crc, compSize, uncompSize,
        modTime, modDate, versionMadeBy, versionNeeded, diskStart, internalAttr, externalAttr,
        localOffset, localExtra: bytes.slice(localOffset + 30 + lNameLen, dataStart),
        centralExtra, entryComment, compressed
      });
      p += 46 + nameLen + extraLen + commentLenE;
    }
    return {
      entries, eocdOffset: eocd, cdOffset, cdSize,
      eocdBytes: bytes.slice(eocd, eocd + 22 + commentLen),
      signingBlockOffset, signingBlockSize
    };
  }

  async function entryData(entry) {
    if (entry.method === 0) return entry.compressed;
    if (entry.method === 8) return inflateRaw(entry.compressed);
    throw new Error('不支持的 ZIP 压缩方式: ' + entry.method + ' (' + entry.name + ')');
  }

  // ---- ZIP 重建（未压缩条目 4 字节对齐）----
  function build(entries, { align = 4, eocdComment = new Uint8Array(0) } = {}) {
    const localParts = [];
    const centralEntries = [];
    let offset = 0;

    for (const e of entries) {
      const name = e.nameBytes || enc.encode(e.name);
      let localExtra = e.localExtra || new Uint8Array(0);
      if (e.method === 0 && align > 1) {
        const headerLen = 30 + name.length + localExtra.length;
        const pad = (align - ((offset + headerLen) % align)) % align;
        if (pad) {
          const padded = new Uint8Array(localExtra.length + pad);
          padded.set(localExtra);
          localExtra = padded;
        }
      }
      const flags = (e.flags || 0) & ~0x08; // 清除 data descriptor 标志：本地头已写入准确 CRC 与大小
      const lh = new Uint8Array(30);
      w32(lh, 0, 0x04034b50);
      w16(lh, 4, e.versionNeeded || 20);
      w16(lh, 6, flags);
      w16(lh, 8, e.method);
      w16(lh, 10, e.modTime || 0);
      w16(lh, 12, e.modDate || 0x5821);
      w32(lh, 14, e.crc);
      w32(lh, 18, e.compSize);
      w32(lh, 22, e.uncompSize);
      w16(lh, 26, name.length);
      w16(lh, 28, localExtra.length);
      centralEntries.push({ e, name, localOffset: offset });
      localParts.push(lh, name, localExtra, e.compressed);
      offset += lh.length + name.length + localExtra.length + e.compSize;
    }

    const centralExtraParts = [];
    for (const ce of centralEntries) {
      const e = ce.e, name = ce.name;
      const cExtra = e.centralExtra || new Uint8Array(0);
      const comment = e.entryComment || new Uint8Array(0);
      const ch = new Uint8Array(46);
      w32(ch, 0, 0x02014b50);
      w16(ch, 4, e.versionMadeBy || 20);
      w16(ch, 6, e.versionNeeded || 20);
      w16(ch, 8, (e.flags || 0) & ~0x08);
      w16(ch, 10, e.method);
      w16(ch, 12, e.modTime || 0);
      w16(ch, 14, e.modDate || 0x5821);
      w32(ch, 16, e.crc);
      w32(ch, 20, e.compSize);
      w32(ch, 24, e.uncompSize);
      w16(ch, 28, name.length);
      w16(ch, 30, cExtra.length);
      w16(ch, 32, comment.length);
      w16(ch, 34, e.diskStart || 0);
      w16(ch, 36, e.internalAttr || 0);
      w32(ch, 38, e.externalAttr || 0);
      w32(ch, 42, ce.localOffset);
      centralExtraParts.push(ch, name, cExtra, comment);
    }

    const prefix = concat(localParts);
    const centralDir = concat(centralExtraParts);
    const eocd = new Uint8Array(22 + eocdComment.length);
    w32(eocd, 0, 0x06054b50);
    w16(eocd, 4, 0); w16(eocd, 6, 0);
    w16(eocd, 8, entries.length); w16(eocd, 10, entries.length);
    w32(eocd, 12, centralDir.length);
    w32(eocd, 16, prefix.length);
    w16(eocd, 20, eocdComment.length);
    eocd.set(eocdComment, 22);
    return { prefix, centralDir, eocd };
  }

  function patchEocdCdOffset(eocdBytes, newOffset) {
    const out = eocdBytes.slice();
    w32(out, 16, newOffset);
    return out;
  }

  global.ApkZip = {
    u16, u32, u64, w16, w32, w64, concat, crc32, enc, dec,
    parse, build, entryData, inflateRaw, deflateRaw, patchEocdCdOffset,
    MAGIC_SIGNING_BLOCK
  };
})(typeof window !== 'undefined' ? window : globalThis);
