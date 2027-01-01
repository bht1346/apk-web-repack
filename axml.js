/* axml.js — Android 二进制 AndroidManifest.xml (AXML) 解析与 package 属性替换 */
(function (global) {
  'use strict';
  const Z = global.ApkZip;
  const { u16, u32, w16, w32, enc, dec, concat } = Z;

  const RES_XML_TYPE = 0x0003;
  const RES_STRING_POOL_TYPE = 0x0001;
  const RES_XML_START_ELEMENT_TYPE = 0x0102;
  const TYPE_STRING = 0x03;
  const TYPE_INT_DEC = 0x10;
  const TYPE_INT_HEX = 0x11;
  const UTF8_FLAG = 0x00000100;
  const NO_ENTRY = 0xffffffff;

  function decodeStringPool(bytes, spOffset) {
    if (u16(bytes, spOffset) !== RES_STRING_POOL_TYPE) throw new Error('AXML 字符串池头缺失');
    const headerSize = u16(bytes, spOffset + 2);
    const chunkSize = u32(bytes, spOffset + 4);
    const stringCount = u32(bytes, spOffset + 8);
    const styleCount = u32(bytes, spOffset + 12);
    const flags = u32(bytes, spOffset + 16);
    const stringsStart = u32(bytes, spOffset + 20);
    const stylesStart = u32(bytes, spOffset + 24);
    const utf8 = (flags & UTF8_FLAG) !== 0;
    const offsetsBase = spOffset + headerSize;
    const dataBase = spOffset + stringsStart;
    const offsets = [];
    for (let i = 0; i < stringCount; i++) offsets.push(u32(bytes, offsetsBase + i * 4));
    const strings = new Array(stringCount).fill(null);
    const raw = new Array(stringCount).fill(null);
    for (let i = 0; i < stringCount; i++) {
      let p = dataBase + offsets[i];
      if (p + 2 > bytes.length) continue;
      if (utf8) {
        const charLen = u16(bytes, p);
        const byteLen = u16(bytes, p + 2);
        raw[i] = bytes.slice(p, p + 4 + byteLen + 1);
        strings[i] = dec.decode(bytes.subarray(p + 4, p + 4 + byteLen));
      } else {
        const len = u16(bytes, p);
        raw[i] = bytes.slice(p, p + 2 + len * 2 + 2);
        let s = '';
        for (let j = 0; j < len; j++) s += String.fromCharCode(u16(bytes, p + 2 + j * 2));
        strings[i] = s;
      }
    }
    return {
      spOffset, headerSize, chunkSize, stringCount, styleCount, flags,
      stringsStart, stylesStart, utf8, offsets, strings, raw
    };
  }

  function encodeString(str, utf8) {
    if (utf8) {
      const b = enc.encode(str);
      const out = new Uint8Array(4 + b.length + 1);
      w16(out, 0, str.length);
      w16(out, 2, b.length);
      out.set(b, 4);
      out[4 + b.length] = 0;
      return out;
    }
    const out = new Uint8Array(2 + str.length * 2 + 2);
    w16(out, 0, str.length);
    for (let i = 0; i < str.length; i++) w16(out, 2 + i * 2, str.charCodeAt(i));
    return out;
  }

  function rebuildStringPool(pool, replaceIndex, newString) {
    if (pool.styleCount > 0) throw new Error('该 AXML 含字符串样式，暂不支持替换');
    const count = pool.stringCount;
    const headerSize = 28;
    const stringsStart = headerSize + count * 4;
    const newOffsets = new Uint32Array(count);
    const dataParts = [];
    let cur = 0;
    for (let i = 0; i < count; i++) {
      newOffsets[i] = cur;
      const piece = i === replaceIndex ? encodeString(newString, pool.utf8) : pool.raw[i];
      if (!piece) throw new Error('字符串池条目 #' + i + ' 损坏');
      dataParts.push(piece);
      cur += piece.length;
    }
    const data = concat(dataParts);
    const pad = (4 - (stringsStart + data.length) % 4) % 4;
    const total = stringsStart + data.length + pad;
    const out = new Uint8Array(total);
    w16(out, 0, RES_STRING_POOL_TYPE);
    w16(out, 2, headerSize);
    w32(out, 4, total);
    w32(out, 8, count);
    w32(out, 12, 0);
    w32(out, 16, pool.utf8 ? UTF8_FLAG : 0);
    w32(out, 20, stringsStart);
    w32(out, 24, 0);
    for (let i = 0; i < count; i++) w32(out, headerSize + i * 4, newOffsets[i]);
    out.set(data, stringsStart);
    return out;
  }

  function parse(bytes) {
    if (u16(bytes, 0) !== RES_XML_TYPE) throw new Error('AndroidManifest.xml 不是有效的二进制 AXML（可能是明文 XML）');
    const xmlSize = u32(bytes, 4);
    const pool = decodeStringPool(bytes, u16(bytes, 2));
    const info = { packageName: null, packageIndex: -1, versionCode: null, versionName: null, minSdk: null, targetSdk: null };

    let p = pool.spOffset + pool.chunkSize;
    while (p + 8 <= Math.min(xmlSize, bytes.length)) {
      const type = u16(bytes, p);
      const size = u32(bytes, p + 4);
      if (size < 8) break;
      if (type === RES_XML_START_ELEMENT_TYPE) {
        const nameIdx = u32(bytes, p + 20);
        const elemName = pool.strings[nameIdx] || '';
        const attrStart = u16(bytes, p + 24);
        const attrSize = u16(bytes, p + 26) || 20;
        const attrCount = u16(bytes, p + 28);
        const attrs = {};
        const indices = {};
        for (let i = 0; i < attrCount; i++) {
          const a = p + 16 + attrStart + i * attrSize;
          if (a + 20 > p + size) break;
          const an = pool.strings[u32(bytes, a + 4)] || '';
          const rawIdx = u32(bytes, a + 8);
          const dataType = bytes[a + 15];
          const data = u32(bytes, a + 16);
          let value = null;
          if (rawIdx !== NO_ENTRY && rawIdx < pool.stringCount) value = pool.strings[rawIdx];
          else if (dataType === TYPE_STRING && data < pool.stringCount) value = pool.strings[data];
          else if (dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX) value = data;
          attrs[an] = value;
          indices[an] = { rawIdx, data, dataType };
        }
        if (elemName === 'manifest') {
          info.packageName = attrs.package;
          const pi = indices.package;
          if (pi) info.packageIndex = pi.rawIdx !== NO_ENTRY ? pi.rawIdx : (pi.dataType === TYPE_STRING ? pi.data : -1);
          info.versionCode = attrs.versionCode;
          info.versionName = attrs.versionName;
        } else if (elemName === 'uses-sdk') {
          info.minSdk = attrs.minSdkVersion;
          info.targetSdk = attrs.targetSdkVersion;
        }
      }
      p += size;
    }
    return { xmlSize, pool, info };
  }

  function replacePackageName(bytes, newPkg) {
    const parsed = parse(bytes);
    const oldPkg = parsed.info.packageName;
    const idx = parsed.info.packageIndex;
    if (!oldPkg || idx < 0) throw new Error('未能定位 manifest 的 package 属性');
    if (typeof newPkg !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(newPkg) || newPkg.length > 200) {
      throw new Error('新包名格式不合法（仅允许字母、数字、下划线与点，且不能以数字开头）');
    }
    const newPool = rebuildStringPool(parsed.pool, idx, newPkg);
    const head = bytes.slice(0, 8);
    w32(head, 4, parsed.xmlSize + newPool.length - parsed.pool.chunkSize);
    const tail = bytes.slice(parsed.pool.spOffset + parsed.pool.chunkSize, parsed.xmlSize);
    return {
      bytes: concat([head, newPool, tail]),
      oldPackage: oldPkg,
      newPackage: newPkg,
      info: { ...parsed.info, packageName: newPkg }
    };
  }

  global.ApkAxml = { parse, replacePackageName };
})(typeof window !== 'undefined' ? window : globalThis);
