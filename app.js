/* app.js — 纯本地 APK 工作台：层级文件树、内容校验预览、清单/文本编辑、本地 v2 一日签名 */
(function () {
  'use strict';
  const Z = globalThis.ApkZip, A = globalThis.ApkAxml, S = globalThis.ApkV2Signer;
  const $ = id => document.getElementById(id);
  const OLD_SIG = /(^|\/)META-INF\/(.*\.(SF|RSA|DSA|EC)|MANIFEST\.MF)$/i;
  const TEXT_EXT = /\.(xml|txt|json|smali|properties|ini|cfg|html|htm|css|js|md|yml|yaml|toml|csv|sh|bat|gradle|pro|aidl|idl|conf|log|gitignore|version|manifest)$/i;
  const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

  const state = {
    containerZip: null,
    apkEntries: [],
    targetEntry: null,
    targetBytes: null,
    targetZip: null,
    tree: null,
    expanded: new Set(),
    manifestInfo: null,
    selected: null,
    overrides: new Map(),
    outputBlob: null,
    outputName: '',
    previewUrl: null,
    zoomActual: false
  };

  const ICONS = {
    folder: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.3l1.5 1.6H13A1.5 1.5 0 0 1 14.5 5v7.5A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5v-9z"/></svg>',
    image: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><circle cx="5.3" cy="6" r="1.2"/><path d="M2.5 12l3.6-3.6 2.4 2.4 2.2-2.2 3 3.4"/></svg>',
    text: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M4 2h5.5L13 5.5V14H4z"/><path d="M9.5 2v3.5H13M6 8.5h5M6 11h4"/></svg>',
    axml: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M4 2h5.5L13 5.5V14H4z"/><path d="M9.5 2v3.5H13M6 9l2 2-2 2M9 13h2"/></svg>',
    binary: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2" width="12" height="12" rx="1.5"/><path d="M5 6h6M5 9h6M5 12h3"/></svg>'
  };

  function fmtSize(n) {
    if (n == null) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function log(msg) {
    $('log').textContent += ($('log').textContent === '本地就绪，等待操作…' ? '' : '\n') + msg;
    $('log').scrollTop = $('log').scrollHeight;
  }
  function setStatus(msg, kind) {
    $('status').textContent = msg;
    $('status').className = 'status' + (kind ? ' ' + kind : '');
  }
  function setTab(name) {
    ['tree', 'edit', 'ops'].forEach(t => {
      $('tab-' + t).classList.toggle('active', t === name);
      $('pane-' + t).classList.toggle('active', t === name);
    });
  }
  function clearPreviewUrl() {
    if (state.previewUrl) { URL.revokeObjectURL(state.previewUrl); state.previewUrl = null; }
  }

  // ---- 上传与容器 ----
  async function handleFile(file) {
    if (!file) return;
    setStatus('解析容器…');
    $('picked').hidden = false;
    $('picked').textContent = file.name + ' · ' + fmtSize(file.size);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const zip = Z.parse(bytes);
      state.containerZip = zip;
      state.apkEntries = [];
      state.targetEntry = null;
      state.overrides.clear();
      state.outputBlob = null;
      clearPreviewUrl();
      $('download').disabled = true;
      $('build').disabled = true;

      const selfIsApk = zip.entries.some(e => e.name === 'AndroidManifest.xml') &&
        zip.entries.some(e => /^(classes\d*\.dex|res\/|resources\.arsc)/i.test(e.name));
      if (selfIsApk) {
        state.apkEntries = [{ name: file.name, isSelf: true, uncompSize: bytes.length, method: 0, data: bytes }];
        await selectTarget(state.apkEntries[0]);
      } else {
        state.apkEntries = zip.entries.filter(e => /\.apk$/i.test(e.name) && !OLD_SIG.test(e.name));
        renderContainer();
        const base = state.apkEntries.find(e => /(^|\/)base\.apk$/i.test(e.name));
        if (state.apkEntries.length === 1) await selectTarget(state.apkEntries[0]);
        else if (base) await selectTarget(base);
        else {
          state.tree = null;
          $('tree-count').textContent = '未发现 APK';
          $('file-tree').innerHTML = '<div class="tree-empty">容器内未发现内嵌 .apk 文件。<br>请上传 APK / XAPK / APKS / APKM。</div>';
        }
      }
      setStatus('就绪', 'ok');
      $('start').disabled = false;
    } catch (e) {
      setStatus('解析失败：' + e.message, 'err');
      $('start').disabled = true;
      log('ERROR ' + e.message);
    }
  }

  function renderContainer() {
    const view = $('container-view');
    if (state.apkEntries.length <= 1) { view.hidden = true; return; }
    view.hidden = false;
    const cur = state.targetEntry ? state.targetEntry.name : '';
    view.innerHTML = `<label for="apk-select">容器内 APK（${state.apkEntries.length} 个，切换目标）</label>
      <select id="apk-select">${state.apkEntries.map(e =>
        `<option value="${esc(e.name)}"${e.name === cur ? ' selected' : ''}>${esc(e.name)} · ${fmtSize(e.uncompSize)}</option>`
      ).join('')}</select>
      <div class="container-hint">选择后左侧显示该 APK 的目录树</div>`;
    $('apk-select').onchange = ev => {
      const e = state.apkEntries.find(x => x.name === ev.target.value);
      if (e) selectTarget(e);
    };
  }

  // ---- 层级文件树 ----
  function buildTree(entries) {
    const root = { name: '', path: '', dir: true, children: new Map(), entry: null, fileCount: 0 };
    for (const e of entries) {
      const parts = e.name.split('/').filter(Boolean);
      if (!parts.length) continue;
      let node = root;
      for (let i = 0; i < parts.length; i++) {
        const isFile = i === parts.length - 1;
        const key = parts[i];
        let child = node.children.get(key);
        if (!child) {
          child = { name: key, path: parts.slice(0, i + 1).join('/'), dir: !isFile, children: new Map(), entry: isFile ? e : null, fileCount: 0 };
          node.children.set(key, child);
        }
        if (isFile) child.entry = e;
        else child.dir = true;
        node = child;
      }
    }
    (function count(node) {
      if (!node.dir) { node.fileCount = 1; return 1; }
      let n = 0;
      for (const c of node.children.values()) n += count(c);
      node.fileCount = n;
      return n;
    })(root);
    return root;
  }

  function collectDirs(node, out) {
    for (const c of node.children.values()) {
      if (c.dir) { out.push(c.path); collectDirs(c, out); }
    }
    return out;
  }

  function iconKind(name) {
    if (name === 'AndroidManifest.xml') return 'axml';
    if (IMG_EXT.test(name)) return 'image';
    if (TEXT_EXT.test(name) || /(^|\/)assets\/[^.]*$/i.test(name)) return 'text';
    return 'binary';
  }

  function hasMatch(node, q) {
    if (!q) return true;
    if (node.path.toLowerCase().includes(q)) return true;
    if (!node.dir) return false;
    for (const c of node.children.values()) if (hasMatch(c, q)) return true;
    return false;
  }

  function renderTree() {
    if (!state.targetZip) return;
    const q = ($('filter').value || '').trim().toLowerCase();
    const root = state.tree;
    const parts = [`<div class="tree-root">${esc(state.targetEntry.name)} <span class="muted">(${root.fileCount} 个文件)</span></div>`];
    const renderNode = (node, depth, forceOpen) => {
      if (!hasMatch(node, q)) return;
      const sorted = Array.from(node.children.values()).sort((a, b) =>
        (a.dir === b.dir) ? a.name.localeCompare(b.name) : (a.dir ? -1 : 1));
      for (const c of sorted) {
        const open = q ? true : forceOpen || state.expanded.has(c.path);
        const oldsig = OLD_SIG.test(c.path) ? ' oldsig' : '';
        const act = state.selected === c.path ? ' active' : '';
        if (c.dir) {
          const meta = c.fileCount + ' 项';
          parts.push(`<div class="tree-node"><div class="tree-row dir${act}${oldsig}" data-path="${esc(c.path)}" data-dir="1" style="padding-left:${6 + depth * 2}px">
            <span class="twisty">${open ? '▾' : '▸'}</span>
            <span class="ico folder">${ICONS.folder}</span>
            <span class="nm">${esc(c.name)}</span><span class="sz">${meta}</span>
          </div>${open ? '<div class="tree-children">' : ''}`);
          if (open) { renderNode(c, depth + 1, false); parts.push('</div>'); }
          parts.push('</div>');
        } else {
          const k = iconKind(c.name);
          parts.push(`<div class="tree-row file${act}${oldsig}" data-path="${esc(c.path)}" data-dir="0" style="padding-left:${6 + depth * 2}px">
            <span class="twisty"></span>
            <span class="ico ${k}">${ICONS[k]}</span>
            <span class="nm">${esc(c.name)}</span><span class="sz">${fmtSize(c.entry.uncompSize)}</span>
          </div>`);
        }
      }
    };
    renderNode(root, 0, false);
    if (parts.length === 1) parts.push('<div class="tree-empty">没有匹配的文件</div>');
    $('file-tree').innerHTML = parts.join('');
    const visible = $('file-tree').querySelectorAll('.tree-row').length;
    $('tree-count').textContent = root.fileCount + ' 文件 · ' + collectDirs(root, []).length + ' 目录';
  }

  async function selectTarget(entry) {
    try {
      clearPreviewUrl();
      const bytes = entry.data ? entry.data : await Z.entryData(entry);
      const zip = Z.parse(bytes);
      const man = zip.entries.find(e => e.name === 'AndroidManifest.xml');
      if (!man) throw new Error('该 APK 缺少 AndroidManifest.xml（可能不是主包）');
      const info = A.parse(await Z.entryData(man)).info;
      state.targetEntry = entry;
      state.targetBytes = bytes;
      state.targetZip = zip;
      state.tree = buildTree(zip.entries);
      state.manifestInfo = info;
      state.overrides.clear();
      state.selected = null;
      state.outputBlob = null;
      state.expanded = new Set(['res']); // 顶层目录与 res 子目录默认展开
      $('download').disabled = true;
      $('build').disabled = false;
      $('job-badge').textContent = '';
      renderContainer();
      renderTarget();
      renderTree();
      $('welcome').hidden = false;
      $('editor-wrap').hidden = true;
      $('edit-path').textContent = '预览 / 编辑';
      $('save-edit').disabled = true;
      $('dirty-badge').hidden = true;
      log('已选目标 ' + entry.name + ' · 包名 ' + (info.packageName || '未知'));
      setStatus('目标已就绪', 'ok');
    } catch (e) {
      setStatus('选择目标失败：' + e.message, 'err');
      log('ERROR ' + e.message);
    }
  }

  function renderTarget() {
    const i = state.manifestInfo;
    if (!i) return;
    $('target-summary').innerHTML = [
      '包名：<code>' + esc(i.packageName || '未知') + '</code>',
      '版本：' + esc(i.versionName ?? '?') + ' (' + esc(i.versionCode ?? '?') + ')',
      'SDK：min ' + esc(i.minSdk ?? '?') + ' / target ' + esc(i.targetSdk ?? '?'),
      '条目：' + state.targetZip.entries.length + ' · ' + fmtSize(state.targetBytes.length)
    ].join('<br>');
    $('hdr-file').textContent = state.targetEntry.name;
    $('hdr-meta').textContent = fmtSize(state.targetBytes.length) + ' · ' + (i.packageName || '');
  }

  // ---- 内容识别与预览 ----
  function detectImage(raw) {
    const has = (...sig) => sig.length <= raw.length && sig.every((b, i) => raw[i] === b);
    if (has(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mime: 'image/png', label: 'PNG' };
    if (has(0xff, 0xd8, 0xff)) return { mime: 'image/jpeg', label: 'JPEG' };
    if (has(0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || has(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) return { mime: 'image/gif', label: 'GIF' };
    if (has(0x52, 0x49, 0x46, 0x46) && raw.length >= 12 &&
        String.fromCharCode(...raw.slice(8, 12)) === 'WEBP') return { mime: 'image/webp', label: 'WebP' };
    if (has(0x42, 0x4d)) return { mime: 'image/bmp', label: 'BMP' };
    return null;
  }
  function extOf(name) { const m = /\.([^./]+)$/.exec(name); return m ? m[1].toLowerCase() : ''; }
  function expectedImageFromExt(name) {
    const e = extOf(name);
    if (e === 'png') return 'PNG';
    if (e === 'jpg' || e === 'jpeg') return 'JPEG';
    if (e === 'gif') return 'GIF';
    if (e === 'webp') return 'WebP';
    if (e === 'bmp') return 'BMP';
    return null;
  }
  function analyzeText(raw) {
    if (!raw.length) return { ok: true, text: '' };
    const sample = raw.length > 65536 ? raw.subarray(0, 65536) : raw;
    let nul = 0, ctrl = 0;
    for (const b of sample) {
      if (b === 0) nul++;
      else if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) ctrl++;
    }
    if (nul > 0 || ctrl / sample.length > 0.02) return { ok: false };
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      let bad = 0;
      for (let i = 0; i < Math.min(text.length, 20000); i++) if (text.charCodeAt(i) === 0xfffd) bad++;
      if (bad > 0) return { ok: false };
      return { ok: true, text };
    } catch (_) { return { ok: false }; }
  }
  function hexHead(raw) {
    return Array.from(raw.slice(0, 48)).map(b => b.toString(16).padStart(2, '0')).join(' ');
  }
  function showNotice({ broken = true, title, reason, raw = new Uint8Array(0) }) {
    const view = $('error-view');
    $('manifest-form').hidden = true;
    $('image-view').hidden = true;
    $('text-edit-wrap').hidden = true;
    view.hidden = false;
    view.classList.toggle('unsupported', !broken);
    view.querySelector('.error-mark').textContent = broken ? '!' : 'i';
    view.querySelector('h3').textContent = title;
    $('error-reason').textContent = reason;
    $('error-hex').textContent = hexHead(raw);
    $('error-hex-wrap').hidden = raw.length === 0;
    $('save-edit').disabled = true;
    $('dirty-badge').hidden = true;
    $('file-kind').className = 'badge ' + (broken ? 'bin' : 'info');
    $('file-kind').textContent = broken ? '已损坏' : '不支持预览';
    $('image-stage').innerHTML = '';
    clearPreviewUrl();
  }
  function showBroken(ext, reason, raw, mismatch = false) {
    showNotice({
      broken: true,
      title: '该文件已损坏，无法打开',
      reason: (mismatch && ext ? '扩展名 .' + ext + ' 与文件内容不符。' : '') + reason,
      raw
    });
  }
  function showUnsupported(kind, raw) {
    showNotice({
      broken: false,
      title: '无法预览此文件',
      reason: kind
        ? '文件本身正常，识别为 ' + kind + '；网页暂不支持解析或预览该格式，可点右上角「保存此文件」导出原始字节。'
        : '这是未识别的二进制文件，文件本身未必损坏；网页不支持预览，可点右上角「保存此文件」导出原始字节。',
      raw
    });
  }
  function showText(text) {
    $('manifest-form').hidden = true;
    $('image-view').hidden = true;
    $('error-view').hidden = true;
    $('text-edit-wrap').hidden = false;
    $('editor').value = text;
    $('editor').oninput = markDirty;
    $('save-edit').disabled = false;
    markDirty(false);
    $('file-kind').className = 'badge text';
    $('file-kind').textContent = '文本 · 可编辑';
  }
  async function showImage(raw, img, objUrl, note = '') {
    try {
      const bm = await createImageBitmap(new Blob([raw], { type: img.mime }));
      const w = bm.width, h = bm.height;
      bm.close();
      if (!w || !h) throw new Error('空图像');
      clearPreviewUrl();
      state.previewUrl = objUrl;
      $('manifest-form').hidden = true;
      $('text-edit-wrap').hidden = true;
      $('error-view').hidden = true;
      $('image-view').hidden = false;
      state.zoomActual = false;
      $('image-info').textContent = `${img.label} · ${w} × ${h} px · ${fmtSize(raw.length)}` + (note ? ' · ' + note : '');
      $('image-stage').innerHTML = '';
      const el = document.createElement('img');
      el.src = objUrl;
      el.alt = state.selected || '图片预览';
      $('image-stage').appendChild(el);
      $('save-edit').disabled = true;
      $('dirty-badge').hidden = true;
      $('file-kind').className = 'badge img';
      $('file-kind').textContent = img.label + ' 图片';
    } catch (_) {
      URL.revokeObjectURL(objUrl);
      showNotice({ broken: true, title: '该文件已损坏，无法打开', reason: '图像数据解码失败，文件可能已截断或损坏。', raw });
    }
  }

  async function openEntry(name) {
    const entry = state.targetZip && state.targetZip.entries.find(e => e.name === name);
    if (!entry) return;
    state.selected = name;
    renderTree();
    $('edit-path').textContent = name;
    $('welcome').hidden = true;
    $('editor-wrap').hidden = false;
    $('file-size').textContent = fmtSize(entry.uncompSize);
    $('save-edit').disabled = true;
    $('dirty-badge').hidden = true;
    $('manifest-form').hidden = true;
    $('image-view').hidden = true;
    $('text-edit-wrap').hidden = true;
    $('error-view').hidden = true;
    clearPreviewUrl();
    setTab('edit');

    let raw;
    try {
      raw = state.overrides.has(name) ? state.overrides.get(name) : await Z.entryData(entry);
    } catch (e) {
      showBroken(extOf(name), 'ZIP 解压失败：' + e.message, new Uint8Array(0));
      return;
    }
    const ext = extOf(name);
    const wantImg = expectedImageFromExt(name);
    const img = detectImage(raw);

    // 二进制 AndroidManifest.xml：走专用表单
    if (name === 'AndroidManifest.xml' && !img) {
      try {
        const i = state.manifestInfo;
        $('f-package').value = i.packageName || '';
        $('f-vcode').value = i.versionCode ?? '';
        $('f-vname').value = i.versionName ?? '';
        $('f-minsdk').value = i.minSdk ?? '';
        $('f-targetsdk').value = i.targetSdk ?? '';
        $('manifest-form').hidden = false;
        $('image-view').hidden = true;
        $('text-edit-wrap').hidden = true;
        $('error-view').hidden = true;
        ['f-package', 'f-vcode', 'f-vname', 'f-minsdk', 'f-targetsdk'].forEach(id => { $(id).oninput = markDirty; });
        $('save-edit').disabled = false;
        markDirty(false);
        $('file-kind').className = 'badge axml';
        $('file-kind').textContent = 'AXML 清单 · 表单';
      } catch (_) {
        showBroken(ext, '无法解析二进制 AndroidManifest.xml。', raw);
      }
      return;
    }

    // 图片：扩展名声明图片，或真实文件头是图片
    if (wantImg || img) {
      if (!img) {
        showBroken(ext, '扩展名声明为图片，但文件头不匹配 PNG / JPG / GIF / WebP / BMP，图像内容无效。', raw, true);
        return;
      }
      const note = (wantImg && wantImg !== img.label) ? '扩展名 .' + ext + '，实际为 ' + img.label : '';
      const objUrl = URL.createObjectURL(new Blob([raw], { type: img.mime }));
      await showImage(raw, img, objUrl, note);
      return;
    }

    // 文本：扩展名声明文本，或真实内容是可读 UTF-8 文本（assets 无后缀文件）
    const lookedText = analyzeText(raw);
    if (TEXT_EXT.test(name) || lookedText.ok) {
      if (!lookedText.ok) {
        showBroken(ext, '文件包含二进制字节或非法 UTF-8 字符，不是有效文本。', raw, true);
        return;
      }
      showText(lookedText.text);
      return;
    }

    // 正常二进制：文件没损坏，只是网页不支持解析/预览
    let kind = null;
    const magic = String.fromCharCode(...raw.slice(0, 4));
    if (raw[0] === 0x64 && raw[1] === 0x65 && raw[2] === 0x78 && raw[3] === 0x0a) kind = 'DEX 字节码';
    else if (magic === 'PK\x03\x04') kind = 'ZIP / 压缩包';
    else if (magic === '\x02\x00\x0c\x00') kind = 'resources.arsc 资源表';
    else if (magic === '\x7fELF') kind = 'ELF 动态库 (.so)';
    else if (raw[0] === 0x03 && raw[1] === 0x00 && raw[2] === 0x08 && raw[3] === 0x00) kind = '二进制 AXML';
    showUnsupported(kind, raw);
  }

  function markDirty(flag = true) {
    $('dirty-badge').hidden = !flag;
  }

  async function applyEdit() {
    const name = state.selected;
    if (!name) return;
    try {
      if (name === 'AndroidManifest.xml') {
        const orig = state.targetZip.entries.find(e => e.name === 'AndroidManifest.xml');
        const baseBytes = await Z.entryData(orig);
        const fields = {
          packageName: $('f-package').value.trim(),
          versionCode: $('f-vcode').value.trim(),
          versionName: $('f-vname').value.trim(),
          minSdk: $('f-minsdk').value.trim(),
          targetSdk: $('f-targetsdk').value.trim()
        };
        const res = A.replaceManifestFields(baseBytes, fields);
        state.overrides.set('AndroidManifest.xml', res.bytes);
        state.manifestInfo = res.info;
        renderTarget();
        log('已应用清单修改：' + JSON.stringify(state.manifestInfo));
      } else {
        state.overrides.set(name, Z.enc.encode($('editor').value));
        log('已应用修改：' + name);
      }
      markDirty(false);
      state.outputBlob = null;
      $('download').disabled = true;
      setStatus('修改已暂存，请点「本地生成 APK」', 'ok');
      $('job-badge').textContent = state.overrides.size + ' 处改动';
    } catch (e) {
      setStatus('应用失败：' + e.message, 'err');
      log('ERROR ' + e.message);
    }
  }

  async function build() {
    if (!state.targetBytes) return;
    $('build').disabled = true;
    $('download').disabled = true;
    setStatus('本地生成中…');
    try {
      const days = Math.max(1, Math.min(3650, Number($('cert-days').value) || 1));
      const result = await S.repackAndSign(state.targetBytes, {
        overrides: state.overrides,
        stripOldSig: $('opt-strip').checked,
        days,
        onProgress: msg => { setStatus(msg); log(msg); }
      });
      state.outputBlob = new Blob([result.output], { type: 'application/vnd.android.package-archive' });
      const base = state.targetEntry.name.replace(/\.(apk|xapk|apks|apkm|zip)$/i, '');
      state.outputName = base + '-resigned.apk';
      $('download').disabled = false;
      setStatus('完成 · 证书 ' + result.cert.cn + ' · ' + fmtSize(result.info.outputSize), 'ok');
      log('DONE 包名 ' + result.info.packageName + ' · 移除旧签名 ' + result.info.removedSignatures +
        ' · 证书 ' + result.cert.cn + ' · 有效期至 ' + result.cert.notAfter.toISOString().slice(0, 10));
    } catch (e) {
      setStatus('生成失败：' + e.message, 'err');
      log('ERROR ' + e.message);
    } finally {
      $('build').disabled = false;
    }
  }

  // ---- 事件绑定 ----
  $('drop').onclick = () => $('file').click();
  $('drop').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };
  $('file').onchange = e => handleFile(e.target.files[0]);
  ['dragenter', 'dragover'].forEach(ev => $('drop').addEventListener(ev, e => { e.preventDefault(); $('drop').classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => $('drop').addEventListener(ev, e => { e.preventDefault(); $('drop').classList.remove('over'); }));
  $('drop').addEventListener('drop', e => handleFile(e.dataTransfer.files[0]));
  $('start').onclick = () => {
    if (!state.targetBytes) return;
    $('upload-modal').hidden = true;
    $('app').hidden = false;
    setTab('tree');
  };
  $('change-file').onclick = () => {
    $('app').hidden = true;
    $('upload-modal').hidden = false;
    $('file').value = '';
  };
  ['tree', 'edit', 'ops'].forEach(t => $('tab-' + t).onclick = () => setTab(t));
  $('filter').oninput = renderTree;
  $('expand-all').onclick = () => { if (!state.tree) return; state.expanded = new Set(collectDirs(state.tree, [])); renderTree(); };
  $('collapse-all').onclick = () => { state.expanded.clear(); renderTree(); };
  $('file-tree').onclick = e => {
    const row = e.target.closest('.tree-row');
    if (!row) return;
    const path = row.dataset.path;
    if (row.dataset.dir === '1') {
      if (state.expanded.has(path)) state.expanded.delete(path);
      else state.expanded.add(path);
      renderTree();
    } else openEntry(path);
  };
  $('image-zoom').onclick = () => {
    state.zoomActual = !state.zoomActual;
    const img = $('image-stage').querySelector('img');
    if (img) img.classList.toggle('actual', state.zoomActual);
  };
  $('download-file').onclick = () => {
    if (!state.selected || !state.targetZip) return;
    const entry = state.targetZip.entries.find(e => e.name === state.selected);
    if (!entry) return;
    const raw = state.overrides.has(state.selected) ? state.overrides.get(state.selected) : null;
    const done = data => {
      const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = state.selected.split('/').pop();
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    };
    if (raw) done(raw); else Z.entryData(entry).then(done);
  };
  $('save-edit').onclick = applyEdit;
  $('build').onclick = build;
  $('download').onclick = () => {
    if (!state.outputBlob) return;
    const url = URL.createObjectURL(state.outputBlob);
    const a = document.createElement('a');
    a.href = url; a.download = state.outputName;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };
})();
