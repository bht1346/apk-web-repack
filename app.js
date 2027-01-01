/* app.js — 纯本地 APK 工作台：容器解包、清单编辑、任意文本编辑、本地 v2 一日签名 */
(function () {
  'use strict';
  const Z = globalThis.ApkZip, A = globalThis.ApkAxml, S = globalThis.ApkV2Signer;
  const $ = id => document.getElementById(id);
  const OLD_SIG = /(^|\/)META-INF\/(.*\.(SF|RSA|DSA|EC)|MANIFEST\.MF)$/i;
  const TEXT_RE = /\.(xml|txt|json|smali|properties|ini|cfg|html|htm|css|js|md|yml|yaml|toml|csv|sh)$/i;

  const state = {
    containerZip: null,
    apkEntries: [],
    targetEntry: null,
    targetBytes: null,
    targetZip: null,
    manifestInfo: null,
    selected: null,
    overrides: new Map(),
    outputBlob: null,
    outputName: ''
  };

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function log(msg) {
    $('log').textContent += ( $('log').textContent === '本地就绪，等待操作…' ? '' : '\n' ) + msg;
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

  // ---- 上传 ----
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
      $('download').disabled = true;
      $('build').disabled = true;

      // 自身就是 APK
      const selfIsApk = zip.entries.some(e => e.name === 'AndroidManifest.xml') &&
        zip.entries.some(e => /^(classes\d*\.dex|res\/|resources\.arsc)/i.test(e.name));
      if (selfIsApk) {
        state.apkEntries = [{ name: file.name, isSelf: true, uncompSize: bytes.length, method: 0, data: bytes }];
        await selectTarget(state.apkEntries[0]);
      } else {
        state.apkEntries = zip.entries.filter(e => /\.apk$/i.test(e.name) && !OLD_SIG.test(e.name));
        await renderContainer();
        const base = state.apkEntries.find(e => /(^|\/)base\.apk$/i.test(e.name));
        if (state.apkEntries.length === 1) await selectTarget(state.apkEntries[0]);
        else if (base) await selectTarget(base);
      }
      setStatus('就绪', 'ok');
      $('start').disabled = false;
    } catch (e) {
      setStatus('解析失败：' + e.message, 'err');
      $('start').disabled = true;
      log('ERROR ' + e.message);
    }
  }

  async function renderContainer() {
    const view = $('container-view');
    $('tree-title').textContent = '容器内容';
    $('tree-count').textContent = state.containerZip.entries.length + ' 项';
    let html = '';
    if (!state.apkEntries.length) {
      html += '<div class="card-item"><div class="name">未发现内嵌 .apk</div><div class="meta">请确认文件是 APK / XAPK / APKS / APKM 容器。</div></div>';
    } else {
      html += '<div class="section-label">可处理的 APK (' + state.apkEntries.length + ')</div>';
      for (const e of state.apkEntries) {
        const sel = state.targetEntry && state.targetEntry.name === e.name ? ' selected' : '';
        html += `<div class="card-item${sel}"><div class="name">${esc(e.name)}</div>
          <div class="meta">${fmtSize(e.uncompSize)}</div>
          <button class="ghost sm pick" data-name="${esc(e.name)}" type="button">${sel ? '当前目标' : '选为目标'}</button></div>`;
      }
    }
    view.innerHTML = html;
    view.querySelectorAll('.pick').forEach(b => {
      b.onclick = () => {
        const e = state.apkEntries.find(x => x.name === b.dataset.name);
        if (e) selectTarget(e);
      };
    });
  }

  async function selectTarget(entry) {
    try {
      const bytes = entry.data ? entry.data : await Z.entryData(entry);
      const zip = Z.parse(bytes);
      const man = zip.entries.find(e => e.name === 'AndroidManifest.xml');
      if (!man) throw new Error('该 APK 缺少 AndroidManifest.xml（可能不是主包）');
      const info = A.parse(await Z.entryData(man)).info;
      state.targetEntry = entry;
      state.targetBytes = bytes;
      state.targetZip = zip;
      state.manifestInfo = info;
      state.overrides.clear();
      state.selected = null;
      state.outputBlob = null;
      $('download').disabled = true;
      $('build').disabled = false;
      await renderContainer();
      renderTarget();
      renderFileList();
      $('welcome').hidden = false;
      $('editor-wrap').hidden = true;
      $('edit-path').textContent = '编辑器';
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

  function renderFileList() {
    if (!state.targetZip) return;
    $('container-view').hidden = true;
    $('list-view').hidden = false;
    $('tree-title').textContent = 'APK 文件树';
    const q = ($('filter').value || '').trim().toLowerCase();
    const entries = state.targetZip.entries.filter(e => !OLD_SIG.test(e.name) && (!q || e.name.toLowerCase().includes(q)));
    $('tree-count').textContent = entries.length + ' 项';
    $('file-list').innerHTML = entries.map(e => {
      const act = state.selected === e.name ? ' active' : '';
      return `<div class="file-row${act}" data-name="${esc(e.name)}"><span>${esc(e.name)}</span><span class="sz">${fmtSize(e.uncompSize)}</span></div>`;
    }).join('') || '<div class="muted small" style="padding:10px">没有匹配的文件</div>';
    $('file-list').querySelectorAll('.file-row').forEach(row => {
      row.onclick = () => openEntry(row.dataset.name);
    });
  }

  async function openEntry(name) {
    const entry = state.targetZip.entries.find(e => e.name === name);
    if (!entry) return;
    state.selected = name;
    renderFileList();
    $('edit-path').textContent = name;
    $('welcome').hidden = true;
    $('editor-wrap').hidden = false;
    $('manifest-form').hidden = true;
    $('text-edit-wrap').hidden = true;
    $('binary-view').hidden = true;
    $('save-edit').disabled = true;
    $('dirty-badge').hidden = true;
    setTab('edit');

    if (name === 'AndroidManifest.xml') {
      const i = state.manifestInfo;
      $('f-package').value = i.packageName || '';
      $('f-vcode').value = i.versionCode ?? '';
      $('f-vname').value = i.versionName ?? '';
      $('f-minsdk').value = i.minSdk ?? '';
      $('f-targetsdk').value = i.targetSdk ?? '';
      $('manifest-form').hidden = false;
      ['f-package', 'f-vcode', 'f-vname', 'f-minsdk', 'f-targetsdk'].forEach(id => {
        $(id).oninput = markDirty;
      });
      $('save-edit').disabled = false;
      markDirty(false);
      return;
    }

    if (TEXT_RE.test(name) || /(^|\/)assets\/[^.]*$/i.test(name)) {
      try {
        const raw = state.overrides.has(name) ? state.overrides.get(name) : await Z.entryData(entry);
        $('editor').value = Z.dec.decode(raw);
        $('text-edit-wrap').hidden = false;
        $('save-edit').disabled = false;
        $('editor').oninput = markDirty;
        markDirty(false);
      } catch (e) {
        $('binary-view').hidden = false;
        $('binary-view').textContent = '读取失败：' + e.message;
      }
      return;
    }

    const raw = await Z.entryData(entry);
    const head = Array.from(raw.slice(0, 48)).map(b => b.toString(16).padStart(2, '0')).join(' ');
    $('binary-view').hidden = false;
    $('binary-view').innerHTML = `二进制文件 · ${fmtSize(raw.length)}<br><br>前 48 字节：<br>${esc(head)}<br><br>此类文件不支持直接文本编辑。`;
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
      const overrides = $('opt-strip').checked ? state.overrides : null;
      const result = await S.repackAndSign(state.targetBytes, {
        overrides, days,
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
  $('filter').oninput = renderFileList;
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
