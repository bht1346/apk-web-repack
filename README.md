# APKTool Web Workbench

纯静态网页的 **APKTool 式反编译工作台**：上传 APK / XAPK / APKS / APKM → 本地拆解容器 → 调用远程真实 **apktool 3.1.0（内置 aapt2）+ zipalign + apksigner** 完成 `decode` / `build` → 在线编辑 `AndroidManifest.xml`、smali、资源 → 随机一日签名并下载。

- 在线体验（GitHub Pages）：https://bht1346.github.io/apk-web-repack/
- 在线体验（Cloudflare Pages）：https://apk-web-repack.pages.dev/
- 快捷重签名（纯本地单页）：`quick.html`

## 为什么需要 GitHub Actions

Apktool 3.x 是 Java 应用且只使用原生 aapt2，浏览器与 Cloudflare Workers 都无法运行。本方案**没有后端服务器**：静态页面通过你自己的 GitHub PAT 在仓库中建立临时 `job-<id>` 分支，上传输入文件与参数，再 `workflow_dispatch` 触发公开仓库的 Actions（公开仓库免费无限分钟），由 Actions 跑 apktool 与 apksigner，结果写回该分支供网页下载。任务完成后点「清理作业分支」删除临时分支。

## 使用流程

1. 打开页面，弹出上传框，选择或拖入 `APK / XAPK / APKS / APKM / ZIP`。
   - 容器在浏览器本地解析；若含 `base.apk` 与多个 `split_*.apk`，可在左侧列表选择目标 APK。
   - XAPK / APKS 根目录本来就没有 `AndroidManifest.xml`，这是正常的，工具会自动解出目标 APK 再检查清单。
2. 展开「GitHub 连接」，填入 PAT 并点保存（仅存在当前浏览器 `sessionStorage`，不写入仓库）。
3. 点击「进入工作台」，在右侧按需要勾选 apktool 参数，点 **Decode 反编译**。
4. 左侧生成真实的文件树；点击 `AndroidManifest.xml`、`.smali`、`.xml` 等文本文件可直接编辑，`Ctrl/Cmd+S` 或「保存修改」暂存（仅上传改动文件，不传整棵目录）。
5. 点 **Build 并签名**：远程重建原始目录 → 应用你的编辑补丁 → `apktool b`（aapt2 回编译）→ 随机 RSA-2048 证书（默认有效期 1 天）→ zipalign + v1/v2/v3 签名 → 下载成品。
6. 点「清理作业分支」删除 `job-<id>`，避免仓库堆积临时文件。

## PAT 权限

| 令牌类型 | 所需权限 |
|---|---|
| Fine-grained PAT | 仅选仓库 `bht1346/apk-web-repack`，`Contents: Read and write`、`Actions: Read and write` |
| Classic PAT | 勾选 `repo` 与 `workflow` |

触发 `workflow_dispatch` 必须带 `workflow` 权限；仓库 Actions 需允许运行工作流（默认已开启）。单文件建议不超过 80 MB（GitHub Git blob 上限 100 MB）。

## 参数与 apktool 官方 CLI 对照

选项名与语义对齐 [apktool 3.x CLI 参数文档](https://apktool.org/docs/cli-parameters/)：

| 页面选项 | CLI 参数 | 阶段 |
|---|---|---|
| 强制覆盖 | `-f, --force` | d / b |
| 不反编译资源 | `-r, --no-res` | d |
| 不反编译 dex | `-s, --no-src` | d |
| 仅清单 | `--only-manifest` | d |
| 反编译全部 dex | `-a, --all-src` | d |
| 不写调试信息 | `--no-debug-info` | d |
| 保留损坏资源 | `--keep-broken-res` | d |
| 忽略 raw 属性值 | `--ignore-raw-values` | d |
| 不复制未知 assets | `--no-assets` | d |
| 匹配原始文件 | `--match-original` | d |
| 资源解析模式 | `--res-resolve-mode default\|greedy\|lazy` | d |
| 可调试 | `--debuggable` | b |
| 禁用位图优化 | `--no-crunch` | b |
| 注入网络安全配置 | `--net-sec-conf` | b |
| 复制原清单与 META-INF | `--copy-original` | b |
| 线程数 | `-j, --jobs N`（1–8） | d / b |

远程端固定使用 `apktool 3.1.0`（自带 aapt2，并校验官方 SHA-256）与 `uber-apk-signer 1.3.0`；证书由 `keytool` 每次随机生成，CN 随机、有效期默认 1 天。

## 作业分支文件约定

```
in/<jobId>/input.apk      原始目标 APK
in/<jobId>/meta.json      decode / build 参数
in/<jobId>/patch.zip      编辑补丁：patch.json + files/<path>
out/<jobId>/status.json   queued / running / done / error
out/<jobId>/log.txt       apktool 与签名日志
out/<jobId>/decoded.zip   decode 产物（反编译目录）
out/<jobId>/signed.apk    build 产物（已签名）
```

`.github/workflows/apktool-remote.yml` 只响应 `workflow_dispatch`，不会因分支 push 循环触发。

## 限制与合规

- Android 安装校验**不因证书过期而拒绝安装**，「1 天有效期」是随机身份与过期标记，不是自动失效开关。
- 带签名校验、完整性检测或加固壳的应用，重签后会失效；依赖 framework 资源的系统应用可能需要先 `apktool if` 安装对应 framework。
- 仅用于**自有应用调试、逆向学习与安全研究**；请勿篡改或重新分发他人应用，也不要用于绕过授权、付费或安全机制。
