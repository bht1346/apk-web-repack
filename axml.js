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
          indices[an] = { rawIdx, data, dataType, offset: a, elemName };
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

  function replaceManifestFields(bytes, fields = {}) {
    const parsed = parse(bytes);
    const pool = parsed.pool;
    const replacements = new Map(); // 字符串池索引 -> 新字符串
    const intWrites = [];           // { offset, value }
    const info = { ...parsed.info };
    const attrMap = {};

    // 重新扫描以拿到全部属性的偏移
    let p = pool.spOffset + pool.chunkSize;
    while (p + 8 <= Math.min(parsed.xmlSize, bytes.length)) {
      const type = u16(bytes, p), size = u32(bytes, p + 4);
      if (size < 8) break;
      if (type === RES_XML_START_ELEMENT_TYPE) {
        const elemName = pool.strings[u32(bytes, p + 20)] || '';
        const attrStart = u16(bytes, p + 24);
        const attrSize = u16(bytes, p + 26) || 20;
        const attrCount = u16(bytes, p + 28);
        for (let i = 0; i < attrCount; i++) {
          const a = p + 16 + attrStart + i * attrSize;
          if (a + 20 > p + size) break;
          const an = pool.strings[u32(bytes, a + 4)] || '';
          attrMap[elemName + '.' + an] = { rawIdx: u32(bytes, a + 8), dataType: bytes[a + 15], data: u32(bytes, a + 16), offset: a };
        }
      }
      p += size;
    }

    const mapping = {
      packageName: 'manifest.package',
      versionName: 'manifest.versionName',
      versionCode: 'manifest.versionCode',
      minSdk: 'uses-sdk.minSdkVersion',
      targetSdk: 'uses-sdk.targetSdkVersion'
    };
    for (const key of Object.keys(mapping)) {
      if (fields[key] === undefined || fields[key] === null || fields[key] === '') continue;
      const attr = attrMap[mapping[key]];
      if (!attr) continue;
      let val = fields[key];
      if (key === 'packageName') {
        val = String(val).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(val) || val.length > 200) throw new Error('包名格式不合法');
      }
      if (key === 'versionCode' || key === 'minSdk' || key === 'targetSdk') {
        val = Number(val);
        if (!Number.isInteger(val) || val < 0 || val > 0x7fffffff) throw new Error(key + ' 必须是非负整数');
      }
      const sIdx = attr.rawIdx !== NO_ENTRY ? attr.rawIdx : (attr.dataType === TYPE_STRING ? attr.data : -1);
      if (sIdx >= 0 && sIdx < pool.stringCount && (key === 'packageName' || key === 'versionName' || attr.dataType === TYPE_STRING)) {
        replacements.set(sIdx, String(val));
      } else if (attr.dataType === TYPE_INT_DEC || attr.dataType === TYPE_INT_HEX) {
        intWrites.push({ offset: attr.offset, value: val });
      } else {
        throw new Error('无法修改字段 ' + key + '（属性类型不支持）');
      }
      info[key === 'packageName' ? 'packageName' : key === 'versionCode' ? 'versionCode' : key === 'versionName' ? 'versionName' : key] = val;
    }

    let out = bytes.slice(0, parsed.xmlSize);
    // 先写 int 属性（不改变长度）
    for (const w of intWrites) w32(out, w.offset, w.value);
    // 再重建字符串池（可能改变长度，但 int 属性偏移在 pool 之后，且替换池时按原 pool.chunkSize 切尾）
    if (replacements.size > 0) {
      const count = pool.stringCount;
      const headerSize = 28;
      const stringsStart = headerSize + count * 4;
      const newOffsets = new Uint32Array(count);
      const dataParts = [];
      let cur = 0;
      for (let i = 0; i < count; i++) {
        newOffsets[i] = cur;
        const piece = replacements.has(i) ? encodeString(replacements.get(i), pool.utf8) : pool.raw[i];
        if (!piece) throw new Error('字符串池条目 #' + i + ' 损坏');
        dataParts.push(piece);
        cur += piece.length;
      }
      const data = concat(dataParts);
      const pad = (4 - (stringsStart + data.length) % 4) % 4;
      const total = stringsStart + data.length + pad;
      const newPool = new Uint8Array(total);
      w16(newPool, 0, RES_STRING_POOL_TYPE);
      w16(newPool, 2, headerSize);
      w32(newPool, 4, total);
      w32(newPool, 8, count);
      w32(newPool, 12, 0);
      w32(newPool, 16, pool.utf8 ? UTF8_FLAG : 0);
      w32(newPool, 20, stringsStart);
      w32(newPool, 24, 0);
      for (let i = 0; i < count; i++) w32(newPool, headerSize + i * 4, newOffsets[i]);
      newPool.set(data, stringsStart);
      const head = out.slice(0, 8);
      w32(head, 4, parsed.xmlSize + newPool.length - pool.chunkSize);
      out = concat([head, newPool, out.slice(pool.spOffset + pool.chunkSize)]);
    }
    return { bytes: out, info };
  }

  function replacePackageName(bytes, newPkg) {
    const r = replaceManifestFields(bytes, { packageName: newPkg });
    return { bytes: r.bytes, oldPackage: parse(bytes).info.packageName, newPackage: newPkg, info: r.info };
  }

  global.ApkAxml = { parse, replacePackageName, replaceManifestFields };
})(typeof window !== 'undefined' ? window : globalThis);
