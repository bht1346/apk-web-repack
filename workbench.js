/* workbench.js — APKTool 式网页工作台（静态前端 + GitHub Actions 远程 apktool/aapt2） */
(function () {
  'use strict';

  const Z = window.ApkZip;
  const A = window.ApkAxml;
  const OWNER = 'bht1346';
  const REPO = 'apk-web-repack';
  const API = 'https://api.github.com';
  const WORKFLOW = 'apktool-remote.yml';
  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: false });
  const $ = (id) => document.getElementById(id);

  const state = {
    file: null,
    containerBytes: null,
    containerZip: null,
    apkEntries: [],
    targetName: null,
    targetBytes: null,
    targetInfo: {},
    jobId: null,
    decodedFiles: new Map(),
    dirty: new Map(),
    deleted: new Set(),
    currentPath: null,
    pat: sessionStorage.getItem('apktool_pat') || '',
    polling: false,
    lastLogLen: 0,
    mobileTab: 'tree'
  };

  // ---------- 工具 ----------
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  function bytesToB64(bytes) {
    let s = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(s);
  }
  function b64ToBytes(b64) {
    const s = atob(b64.replace(/\s/g, ''));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg;
    el.className = 'status ' + (kind || '');
  }
  function appendLog(text) {
    const el = $('log');
    if (text !== undefined) el.textContent = text;
    el.scrollTop = el.scrollHeight;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function isText(bytes) {
    if (bytes.length === 0) return true;
    const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) return false;
    return true;
  }
  function textExts(path) {
    return /\.(xml|smali|json|txt|md|yml|yaml|toml|ini|properties|cfg|conf|html|js|css|pro|aidl|MF)$/i.test(path)
      || /(^|\/)AndroidManifest\.xml$/i.test(path);
  }
  function downloadBlob(bytes, filename, mime) {
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  // ---------- GitHub API ----------
  async function gh(method, path, body, isRaw) {
    if (!state.pat) throw new Error('请先填写 GitHub PAT（在「GitHub 连接」中保存）');
    const headers = {
      Authorization: 'Bearer ' + state.pat,
      Accept: isRaw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const resp = await fetch(API + path, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (isRaw) {
      if (!resp.ok) throw new Error('GitHub API ' + resp.status + ': ' + (await resp.text()).slice(0, 300));
      return new Uint8Array(await resp.arrayBuffer());
    }
    let data = {};
    const txt = await resp.text();
    if (txt) { try { data = JSON.parse(txt); } catch (_) { data = { raw: txt }; } }
    if (!resp.ok) {
      const detail = (data.errors || []).map(e => e.message).join('; ') || data.message || resp.statusText;
      throw new Error('GitHub API ' + resp.status + ': ' + detail);
    }
    return data;
  }

  // 读取作业分支上的任意文件（>1MB 时 contents API 不返回 content，回退到 git/blobs）
  async function readJobFile(path, ref) {
    const q = encodeURIComponent(path);
    const info = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${q}?ref=${encodeURIComponent(ref)}`);
    let b64 = info.content;
    if (!b64 && info.sha) {
      const blob = await gh('GET', `/repos/${OWNER}/${REPO}/git/blobs/${info.sha}`);
      b64 = blob.content;
    }
    if (!b64) throw new Error('无法读取文件内容: ' + path);
    return b64ToBytes(b64);
  }

  async function createJobBranch(files) {
    const jobId = 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const ref = 'job-' + jobId;
    const base = await gh('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/main`);
    const tree = [];
    for (const [path, bytes] of Object.entries(files)) {
      const blob = await gh('POST', `/repos/${OWNER}/${REPO}/git/blobs`, {
        content: bytesToB64(bytes), encoding: 'base64'
      });
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await gh('POST', `/repos/${OWNER}/${REPO}/git/trees`, {
      base_tree: base.object.sha, tree
    });
    const commit = await gh('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
      message: 'job ' + jobId + ': upload input', tree: newTree.sha, parents: [base.object.sha]
    });
    await gh('POST', `/repos/${OWNER}/${REPO}/git/refs`, {
      ref: 'refs/heads/' + ref, sha: commit.sha
    });
    state.jobId = jobId;
    return { jobId, ref };
  }

  async function addJobFiles(ref, files) {
    const cur = await gh('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${ref}`);
    const commit = await gh('GET', `/repos/${OWNER}/${REPO}/git/commits/${cur.object.sha}`);
    const tree = [];
    for (const [path, bytes] of Object.entries(files)) {
      const blob = await gh('POST', `/repos/${OWNER}/${REPO}/git/blobs`, {
        content: bytesToB64(bytes), encoding: 'base64'
      });
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await gh('POST', `/repos/${OWNER}/${REPO}/git/trees`, {
      base_tree: commit.tree.sha, tree
    });
    const newCommit = await gh('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
      message: 'job ' + state.jobId + ': add files', tree: newTree.sha, parents: [cur.object.sha]
    });
    await gh('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/${ref}`, { sha: newCommit.sha });
  }

  async function dispatch(mode) {
    await gh('POST', `/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
      ref: 'main', inputs: { job_id: state.jobId, mode }
    });
  }

  async function pollJob(ref, mode) {
    const start = Date.now();
    const MAX_MS = 25 * 60 * 1000;
    let tick = 0;
    for (;;) {
      await new Promise(r => setTimeout(r, tick < 2 ? 1500 : 3000));
      tick++;
      try {
        const statusBytes = await readJobFile(`out/${state.jobId}/status.json`, ref);
        const status = JSON.parse(dec.decode(statusBytes));
        try {
          const logBytes = await readJobFile(`out/${state.jobId}/log.txt`, ref);
          appendLog(dec.decode(logBytes));
        } catch (_) { /* 日志尚未写出 */ }
        setStatus(`${status.state === 'done' ? '完成' : status.state === 'error' ? '失败' : '运行中'}：${status.message || ''}（第 ${tick} 次轮询）`,
          status.state === 'done' ? 'ok' : status.state === 'error' ? 'err' : 'busy');
        $('job-badge').textContent = ref;
        if (status.state === 'done') return status;
        if (status.state === 'error') throw new Error(status.message || '远程作业失败，请查看日志');
      } catch (e) {
        if (/远程作业失败/.test(e.message)) throw e;
        if (Date.now() - start > MAX_MS) throw new Error('等待作业超时（25 分钟）：' + e.message);
        setStatus('等待 Actions 启动 / 轮询中（第 ' + tick + ' 次）...', 'busy');
      }
      if (Date.now() - start > MAX_MS) throw new Error('等待作业超时（25 分钟）');
    }
  }

  function decodeOptions() {
    return {
      force: $('d-force').checked,
      no_res: $('d-nores').checked,
      no_src: $('d-nosrc').checked,
      only_manifest: $('d-onlymanifest').checked,
      all_src: $('d-allsrc').checked,
      no_debug_info: $('d-nodebug').checked,
      keep_broken_res: $('d-keepbroken').checked,
      ignore_raw_values: $('d-ignoreraw').checked,
      no_assets: $('d-noassets').checked,
      match_original: $('d-match').checked,
      res_resolve_mode: $('d-resmode').value,
      jobs: Math.max(1, Math.min(8, parseInt($('d-jobs').value, 10) || 4))
    };
  }
  function buildOptions() {
    return {
      force: $('b-force').checked,
      debuggable: $('b-debuggable').checked,
      no_crunch: $('b-nocrunch').checked,
      net_sec_conf: $('b-netsec').checked,
      copy_original: $('b-copyorig').checked,
      jobs: Math.max(1, Math.min(8, parseInt($('b-jobs').value, 10) || 4)),
      cert_days: Math.max(1, Math.min(3650, parseInt($('b-days').value, 10) || 1))
    };
  }

  // ---------- 上传与容器解析 ----------
  async function loadFile(file) {
    state.file = file;
    state.targetName = null;
    state.targetBytes = null;
    state.targetInfo = {};
    state.decodedFiles = new Map();
    state.dirty = new Map();
    state.deleted = new Set();
    state.currentPath = null;
    state.jobId = null;
    $('tree-view').hidden = true;
    $('container-view').hidden = false;
    $('welcome').hidden = false;
    $('editor-wrap').hidden = true;
    $('download-file').disabled = true;
    $('run-build').disabled = true;
    $('download-apk').disabled = true;
    $('cleanup').hidden = true;
    $('start').disabled = false;
    $('picked').hidden = false;
    $('picked').innerHTML = `<strong>${escapeHtml(file.name)}</strong> <span class="muted">${fmtSize(file.size)}</span>`;
    $('hdr-file').textContent = file.name;
    $('hdr-meta').textContent = fmtSize(file.size);
    setStatus('正在本地解析容器...', 'busy');

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      state.containerBytes = bytes;
      const zip = Z.parse(bytes);
      state.containerZip = zip;
      const apks = zip.entries.filter(e => /\.apk$/i.test(e.name) && !/(^|\/)META-INF\//i.test(e.name));
      const looksLikeApk = zip.entries.some(e => e.name === 'AndroidManifest.xml') &&
        (zip.entries.some(e => /^classes\d*\.dex$/.test(e.name)) || zip.entries.some(e => e.name === 'resources.arsc'));
      state.apkEntries = (looksLikeApk && apks.length === 0)
        ? [{ name: file.name, uncompSize: bytes.length, method: 0, self: true }]
        : apks;
      await renderContainer();
      if (state.apkEntries.length === 1) {
        await selectTarget(state.apkEntries[0].name);
      } else {
        const base = apks.find(e => /(^|\/)base\.apk$/i.test(e.name));
        if (base) await selectTarget(base.name);
      }
      setStatus('容器解析完成，请选择目标 APK 或直接 Decode', 'ok');
    } catch (e) {
      setStatus('解析失败：' + e.message, 'err');
      appendLog('容器解析失败：' + e.stack);
    }
  }

  async function renderContainer() {
    const view = $('container-view');
    const zip = state.containerZip;
    $('tree-title').textContent = '容器内容';
    $('tree-count').textContent = zip.entries.length + ' 项';
    let html = '';
    const meta = zip.entries.find(e => /(^|\/)(manifest|config)\.json$/i.test(e.name));

    if (state.apkEntries.length === 0) {
      html += '<div class="card-item"><div class="name">未发现内嵌 .apk</div><div class="meta">若这是单个 APK 但被改名，可检查文件是否完整；XAPK / APKS 通常包含 base.apk 与若干 split apk。</div></div>';
    } else {
      html += '<div class="section-label">可处理的 APK (' + state.apkEntries.length + ')</div>';
      for (const e of state.apkEntries) {
        const sel = state.targetName === e.name ? ' selected' : '';
        html += `<div class="card-item${sel}"><div class="name">${escapeHtml(e.name)}</div>
          <div class="meta">${fmtSize(e.uncompSize)} · ${e.method === 0 ? '存储' : '压缩'}</div>
          <button class="ghost sm pick-apk" data-name="${escapeHtml(e.name)}" type="button">选为目标</button></div>`;
      }
    }
    view.innerHTML = html;
    view.querySelectorAll('.pick-apk').forEach(btn => {
      btn.onclick = () => selectTarget(btn.dataset.name);
    });
    if (meta) {
      const txt = dec.decode(await Z.entryData(meta));
      const box = document.createElement('div');
      box.className = 'json-view';
      box.innerHTML = '<div class="section-label" style="padding-left:0">' + escapeHtml(meta.name) + '</div>' + escapeHtml(txt.slice(0, 1200));
      view.appendChild(box);
    }
  }

  async function selectTarget(name) {
    const entry = state.apkEntries.find(e => e.name === name);
    if (!entry) return;
    setStatus('正在提取 ' + name + ' ...', 'busy');
    const bytes = entry.self ? state.containerBytes : await Z.entryData(entry);
    state.targetName = name;
    state.targetBytes = bytes;
    let info = { name, size: bytes.length };
    try {
      const inner = Z.parse(bytes);
      const man = inner.entries.find(e => e.name === 'AndroidManifest.xml');
      if (man) {
        const axml = A.parse(await Z.entryData(man));
        info = { ...info, ...axml.info, entries: inner.entries.length, signed: inner.signingBlockOffset !== null };
      } else {
        info.entries = inner.entries.length;
        info.note = '明文 manifest 或无根 AndroidManifest.xml';
      }
    } catch (e) { info.note = 'manifest 解析失败：' + e.message; }
    state.targetInfo = info;
    await renderContainer();
    const parts = [];
    if (info.packageName) parts.push('包名 ' + info.packageName);
    if (info.versionName) parts.push('版本 ' + info.versionName);
    if (info.minSdk != null) parts.push('minSdk ' + info.minSdk);
    if (info.entries) parts.push(info.entries + ' 条目');
    if (info.signed) parts.push('已有 v2 签名');
    $('target-summary').innerHTML = `<strong>${escapeHtml(name)}</strong><br>${escapeHtml(parts.join(' · ') || fmtSize(bytes.length))}`;
    $('hdr-meta').textContent = `${fmtSize(state.file.size)} · 目标 ${name}`;
    setStatus('已选定目标：' + name, 'ok');
  }

  // ---------- 文件树与编辑器 ----------
  function renderTree() {
    const view = $('tree-view');
    $('tree-title').textContent = '反编译文件树';
    const roots = new Map();
    for (const path of state.decodedFiles.keys()) {
      const parts = path.split('/');
      let node = roots;
      for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (!node.has(key)) node.set(key, new Map());
        node = node.get(key);
      }
      node.set(parts[parts.length - 1], path);
    }
    function walk(node, depth, prefix) {
      let html = '';
      const items = [...node.entries()].sort((a, b) => {
        const da = a[1] instanceof Map ? 0 : 1, db = b[1] instanceof Map ? 0 : 1;
        return da - db || a[0].localeCompare(b[0]);
      });
      for (const [name, val] of items) {
        const pad = 8 + depth * 14;
        if (val instanceof Map) {
          html += `<div class="tree-item dir" style="padding-left:${pad}px"><span class="ic">▾</span><span>${escapeHtml(name)}/</span></div>`;
          html += walk(val, depth + 1, prefix + name + '/');
        } else {
          const changed = state.dirty.has(val);
          const del = state.deleted.has(val);
          const sz = state.decodedFiles.get(val).length;
          html += `<div class="tree-item${state.currentPath === val ? ' active' : ''}" data-path="${escapeHtml(val)}" style="padding-left:${pad}px"><span class="ic">·</span><span>${escapeHtml(name)}</span>${changed ? '<span class="mark">•</span>' : ''}${del ? '<span class="mark">×</span>' : ''}<span class="sz">${fmtSize(sz)}</span></div>`;
        }
      }
      return html;
    }
    view.innerHTML = walk(roots, 0, '') || '<div class="card-item">暂无文件</div>';
    view.querySelectorAll('.tree-item[data-path]').forEach(el => {
      el.onclick = () => openFile(el.dataset.path);
    });
    $('tree-count').textContent = state.decodedFiles.size + ' 文件 · ' + state.dirty.size + ' 改动';
  }

  function openFile(path) {
    if (!state.decodedFiles.has(path)) return;
    state.currentPath = path;
    $('welcome').hidden = true;
    $('editor-wrap').hidden = false;
    $('edit-path').textContent = path;
    $('download-file').disabled = false;
    renderTree();

    const bytes = state.dirty.get(path) || state.decodedFiles.get(path);
    const textOk = textExts(path) && isText(bytes);
    if (textOk) {
      $('editor').hidden = false;
      $('binary-view').hidden = true;
      $('editor').value = dec.decode(bytes);
      $('save-edit').disabled = false;
      $('editor').focus();
    } else {
      $('editor').hidden = true;
      $('binary-view').hidden = false;
      const head = Array.from(bytes.subarray(0, 128)).map(b => b.toString(16).padStart(2, '0')).join(' ');
      $('binary-view').innerHTML = `<div>二进制文件 · ${fmtSize(bytes.length)}</div><div style="margin-top:10px">${head}${bytes.length > 128 ? ' ...' : ''}</div>`;
      $('save-edit').disabled = true;
    }
    $('dirty-badge').hidden = !state.dirty.has(path);
  }

  function saveEdit() {
    const path = state.currentPath;
    if (!path) return;
    const bytes = enc.encode($('editor').value);
    const orig = state.decodedFiles.get(path);
    let same = bytes.length === orig.length;
    if (same) for (let i = 0; i < bytes.length; i++) if (bytes[i] !== orig[i]) { same = false; break; }
    if (same) state.dirty.delete(path); else state.dirty.set(path, bytes);
    if (state.deleted.has(path)) state.deleted.delete(path);
    $('dirty-badge').hidden = same;
    renderTree();
    setStatus(same ? '内容未变化' : '已暂存修改：' + path + '（点 Build 时提交到远程编译）', 'ok');
  }

  // ---------- ZIP 打包（patch） ----------
  function zipEntriesFromMap(map) {
    return [...map.entries()].map(([name, data]) => ({
      name, nameBytes: enc.encode(name), method: 0, flags: 0,
      crc: Z.crc32(data), compSize: data.length, uncompSize: data.length,
      compressed: data, versionNeeded: 20, versionMadeBy: 20, modTime: 0, modDate: 0x5821
    }));
  }
  function makeZip(filesMap) {
    const { prefix, centralDir, eocd } = Z.build(zipEntriesFromMap(filesMap), { align: 1 });
    return Z.concat([prefix, centralDir, eocd]);
  }

  // ---------- 作业执行 ----------
  async function runDecode() {
    if (!state.targetBytes) { setStatus('请先选择目标 APK', 'err'); return; }
    if (state.targetBytes.length > 80 * 1048576) {
      setStatus('目标 APK 超过 80MB，超过 GitHub 单文件建议上限，请裁剪后重试', 'err'); return;
    }
    if (state.polling) return;
    state.polling = true;
    $('run-decode').disabled = true;
    try {
      appendLog('');
      setStatus('正在创建作业分支并上传 APK...', 'busy');
      const meta = enc.encode(JSON.stringify({ decode: decodeOptions(), build: buildOptions(),
        target: state.targetName, source: state.file.name }, null, 2));
      const { jobId, ref } = await createJobBranch({
        [`in/${jobId}/input.apk`]: state.targetBytes,
        [`in/${jobId}/meta.json`]: meta,
        [`out/${jobId}/status.json`]: enc.encode(JSON.stringify({ state: 'queued', message: '等待 Actions' }))
      });
      $('job-badge').textContent = ref;
      setStatus('正在触发 GitHub Actions（' + ref + '）...', 'busy');
      await dispatch('decode');
      await pollJob(ref, 'decode');
      setStatus('正在下载反编译结果...', 'busy');
      const zbytes = await readJobFile(`out/${jobId}/decoded.zip`, ref);
      const z = Z.parse(zbytes);
      const files = new Map();
      for (const e of z.entries) {
        if (e.name.endsWith('/')) continue;
        files.set(e.name, await Z.entryData(e));
      }
      state.decodedFiles = files;
      state.dirty = new Map();
      state.deleted = new Set();
      state.currentPath = null;
      $('container-view').hidden = true;
      $('tree-view').hidden = false;
      $('welcome').hidden = false;
      $('editor-wrap').hidden = true;
      $('run-build').disabled = false;
      $('cleanup').hidden = false;
      renderTree();
      setStatus('Decode 完成：' + files.size + ' 个文件，可以开始编辑', 'ok');
      switchMobileTab('tree');
    } catch (e) {
      setStatus('Decode 失败：' + e.message, 'err');
      appendLog('[前端错误] ' + e.message);
    } finally {
      state.polling = false;
      $('run-decode').disabled = false;
    }
  }

  async function runBuild() {
    if (!state.jobId || state.decodedFiles.size === 0) { setStatus('请先执行 Decode', 'err'); return; }
    if (state.polling) return;
    state.polling = true;
    $('run-build').disabled = true;
    const ref = 'job-' + state.jobId;
    try {
      setStatus('正在生成编辑补丁...', 'busy');
      const patchFiles = new Map();
      const fileList = [...state.dirty.keys()];
      patchFiles.set('patch.json', enc.encode(JSON.stringify({
        files: fileList, delete: [...state.deleted]
      }, null, 2)));
      for (const [p, data] of state.dirty) patchFiles.set('files/' + p, data);
      const patchZip = makeZip(patchFiles);
      const meta = enc.encode(JSON.stringify({ decode: decodeOptions(), build: buildOptions(),
        target: state.targetName, source: state.file.name }, null, 2));
      setStatus('正在上传补丁并触发回编译...', 'busy');
      await addJobFiles(ref, {
        [`in/${state.jobId}/patch.zip`]: patchZip,
        [`in/${state.jobId}/meta.json`]: meta,
        [`out/${state.jobId}/status.json`]: enc.encode(JSON.stringify({ state: 'queued', message: '等待 build' }))
      });
      appendLog('');
      await dispatch('build');
      await pollJob(ref, 'build');
      $('download-apk').disabled = false;
      setStatus('Build & 签名完成，可下载成品 APK', 'ok');
    } catch (e) {
      setStatus('Build 失败：' + e.message, 'err');
      appendLog('[前端错误] ' + e.message);
    } finally {
      state.polling = false;
      $('run-build').disabled = false;
    }
  }

  async function downloadSignedApk() {
    if (!state.jobId) return;
    try {
      setStatus('正在下载签名 APK...', 'busy');
      const bytes = await readJobFile(`out/${state.jobId}/signed.apk`, 'job-' + state.jobId);
      const base = (state.targetName || 'app').replace(/\.apk$/i, '');
      downloadBlob(bytes, base + '-rebuilt.apk', 'application/vnd.android.package-archive');
      setStatus('已开始下载 ' + fmtSize(bytes.length), 'ok');
    } catch (e) { setStatus('下载失败：' + e.message, 'err'); }
  }

  async function cleanupJob() {
    if (!state.jobId) return;
    try {
      await gh('DELETE', `/repos/${OWNER}/${REPO}/git/refs/heads/job-${state.jobId}`);
      setStatus('临时作业分支已清理', 'ok');
      $('cleanup').hidden = true;
      $('download-apk').disabled = true;
      $('run-build').disabled = true;
    } catch (e) {
      if (/404/.test(e.message)) { setStatus('作业分支已不存在', 'ok'); $('cleanup').hidden = true; }
      else setStatus('清理失败：' + e.message, 'err');
    }
  }

  // ---------- 手机 tab ----------
  function switchMobileTab(tab) {
    state.mobileTab = tab;
    for (const t of ['tree', 'edit', 'ops']) {
      $('pane-' + t).classList.toggle('show', t === tab);
      $('tab-' + t).classList.toggle('active', t === tab);
    }
  }

  // ---------- 事件绑定 ----------
  function bind() {
    const drop = $('drop'), fileInput = $('file');
    drop.onclick = () => fileInput.click();
    drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } };
    drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); };
    fileInput.onchange = () => { if (fileInput.files[0]) loadFile(fileInput.files[0]); };

    $('start').onclick = () => {
      $('upload-modal').hidden = true;
      $('app').hidden = false;
      switchMobileTab('tree');
    };
    $('change-file').onclick = () => { $('upload-modal').hidden = false; };
    $('save-pat').onclick = async () => {
      state.pat = $('pat').value.trim();
      sessionStorage.setItem('apktool_pat', state.pat);
      if (!state.pat) { $('pat-status').textContent = '已清空'; return; }
      try {
        const u = await gh('GET', '/user');
        $('pat-status').innerHTML = `<span class="badge ok">已连接 @${escapeHtml(u.login)}</span>`;
      } catch (e) {
        $('pat-status').innerHTML = `<span class="badge err">令牌无效或权限不足：${escapeHtml(e.message.slice(0, 120))}</span>`;
      }
    };
    if (state.pat) $('pat').value = state.pat;

    $('run-decode').onclick = runDecode;
    $('run-build').onclick = runBuild;
    $('download-apk').onclick = downloadSignedApk;
    $('cleanup').onclick = cleanupJob;
    $('save-edit').onclick = saveEdit;
    $('editor').addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveEdit(); }
    });
    $('download-file').onclick = () => {
      if (!state.currentPath) return;
      const bytes = state.dirty.get(state.currentPath) || state.decodedFiles.get(state.currentPath);
      downloadBlob(bytes, state.currentPath.split('/').pop());
    };
    for (const t of ['tree', 'edit', 'ops']) $('tab-' + t).onclick = () => switchMobileTab(t);
  }

  bind();
})();
