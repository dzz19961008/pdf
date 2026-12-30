/**
 * ============================================================================
 * build-mac.mjs — macOS 独立双击版 (.app + .dmg) 打包脚本（在 macOS 上运行）
 * ============================================================================
 * 流程：
 * 1. 打包 public/ 与 pdfjs-dist 到 build/assets.gz
 * 2. 用 esbuild 合并 server.js 为 build/server.cjs
 * 3. Node.js 22 SEA 生成 build/sea-prep.blob
 * 4. 组装 .app（注入 SEA + 编译 Swift 原生悬浮字幕 + 生成 AppIcon.icns + ad-hoc codesign）
 * 5. 用 hdiutil 生成可双击拖拽安装到「应用程序」的 .dmg 镜像
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { inject } from 'postject';

if (process.platform !== 'darwin') {
  console.error('错误：build-mac.mjs 需要在 macOS 上运行（依赖 codesign / swiftc / hdiutil）。');
  process.exit(1);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BUILD_DIR = path.join(__dirname, 'build-mac');
const DIST_DIR = path.join(__dirname, 'dist');
const APP_DISPLAY_NAME = '文档语音朗读工具';
const APP_BUNDLE_NAME = `${APP_DISPLAY_NAME}.app`;
const EXEC_NAME = 'doc-voice-reader';
const ARCH_TAG = process.arch === 'arm64' ? 'AppleSilicon-M芯片' : 'Intel芯片';
const DMG_NAME = process.env.DMG_NAME || `${APP_DISPLAY_NAME}-macOS-${ARCH_TAG}.dmg`;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function getMime(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function collectFiles(rootDir, urlPrefix) {
  const entries = [];
  function walk(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full);
      } else if (item.isFile()) {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        const route = `${urlPrefix}/${rel}`.replace(/\/+/g, '/');
        entries.push({ route, full });
      }
    }
  }
  walk(rootDir);
  return entries;
}

function packAssets(outPath) {
  const files = [
    ...collectFiles(path.join(__dirname, 'public'), ''),
    {
      route: '/pdfjs/build/pdf.min.mjs',
      full: path.join(__dirname, 'node_modules/pdfjs-dist/build/pdf.min.mjs'),
    },
    {
      route: '/pdfjs/build/pdf.worker.min.mjs',
      full: path.join(__dirname, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'),
    },
    ...collectFiles(path.join(__dirname, 'node_modules/pdfjs-dist/cmaps'), '/pdfjs/cmaps'),
    ...collectFiles(
      path.join(__dirname, 'node_modules/pdfjs-dist/standard_fonts'),
      '/pdfjs/standard_fonts'
    ),
  ];

  const manifest = {};
  const chunks = [];
  let offset = 0;

  for (const f of files) {
    const buf = fs.readFileSync(f.full);
    manifest[f.route] = { offset, length: buf.length, mime: getMime(f.full) };
    chunks.push(buf);
    offset += buf.length;
  }

  const headerBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);

  const rawPack = Buffer.concat([lenBuf, headerBuf, ...chunks]);
  const gzPack = zlib.gzipSync(rawPack, { level: 9 });
  fs.writeFileSync(outPath, gzPack);
  console.log(`[1/6] 静态与 PDF.js 资源打包完成: ${files.length} 个文件 (${(gzPack.length / 1024 / 1024).toFixed(2)} MB gzip)`);
}

async function bundleServer(outPath) {
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'server.js')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: outPath,
    minify: true,
    logLevel: 'warning',
  });
  const stat = fs.statSync(outPath);
  console.log(`[2/6] 服务端代码打包完成: ${(stat.size / 1024).toFixed(1)} KB`);
}

function buildIcnsIcon(resourcesDir) {
  try {
    const iconBasePng = path.join(BUILD_DIR, 'icon_1024.png');
    const iconsetDir = path.join(BUILD_DIR, 'AppIcon.iconset');
    fs.rmSync(iconsetDir, { recursive: true, force: true });
    fs.mkdirSync(iconsetDir, { recursive: true });

    execFileSync('swift', [path.join(__dirname, 'mac', 'make-icon.swift'), iconBasePng], {
      stdio: 'inherit',
    });

    const sizes = [
      [16, 'icon_16x16.png'],
      [32, 'icon_16x16@2x.png'],
      [32, 'icon_32x32.png'],
      [64, 'icon_32x32@2x.png'],
      [128, 'icon_128x128.png'],
      [256, 'icon_128x128@2x.png'],
      [256, 'icon_256x256.png'],
      [512, 'icon_256x256@2x.png'],
      [512, 'icon_512x512.png'],
      [1024, 'icon_512x512@2x.png'],
    ];
    for (const [px, name] of sizes) {
      execFileSync('sips', ['-z', String(px), String(px), iconBasePng, '--out', path.join(iconsetDir, name)], {
        stdio: 'ignore',
      });
    }

    const icnsPath = path.join(resourcesDir, 'AppIcon.icns');
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], { stdio: 'inherit' });
    console.log('[4/6] macOS AppIcon.icns 图标生成完成');
  } catch (err) {
    console.warn('图标生成跳过（不影响运行）:', err?.message || err);
  }
}

async function main() {
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const assetsGzPath = path.join(BUILD_DIR, 'assets.gz');
  const bundleCjsPath = path.join(BUILD_DIR, 'server.cjs');
  const seaBlobPath = path.join(BUILD_DIR, 'sea-prep.blob');
  const seaConfigPath = path.join(BUILD_DIR, 'sea-config.json');

  // 1. Pack static assets
  packAssets(assetsGzPath);

  // 2. Bundle server.js
  await bundleServer(bundleCjsPath);

  // 3. Build Node.js 22 SEA blob
  const seaConfig = {
    main: bundleCjsPath,
    output: seaBlobPath,
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
    assets: { 'assets.gz': assetsGzPath },
  };
  fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: __dirname,
    stdio: 'inherit',
  });
  console.log('[3/6] Node SEA 二进制资源块生成完成');

  // 4. Assemble .app bundle
  const appPath = path.join(BUILD_DIR, APP_BUNDLE_NAME);
  const contentsDir = path.join(appPath, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const binPath = path.join(macOsDir, EXEC_NAME);
  fs.copyFileSync(process.execPath, binPath);
  fs.chmodSync(binPath, 0o755);

  execFileSync('codesign', ['--remove-signature', binPath], { stdio: 'inherit' });
  const blobData = fs.readFileSync(seaBlobPath);
  await inject(binPath, 'NODE_SEA_BLOB', blobData, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    machoSegmentName: 'NODE_SEA',
    overwrite: true,
  });
  fs.chmodSync(binPath, 0o755);

  // Compile Swift native floating subtitle overlay
  const subtitleBinPath = path.join(macOsDir, 'subtitle-overlay');
  execFileSync(
    'swiftc',
    ['-O', '-swift-version', '5', '-framework', 'Cocoa', path.join(__dirname, 'mac', 'subtitle-overlay.swift'), '-o', subtitleBinPath],
    { stdio: 'inherit' }
  );
  fs.chmodSync(subtitleBinPath, 0o755);
  console.log('[4/6] Swift 原生透明桌面悬浮字幕编译完成');

  // Generate icon
  buildIcnsIcon(resourcesDir);

  // Write Info.plist
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${EXEC_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>com.docvoicereader.mac</string>
  <key>CFBundleVersion</key>
  <string>1.3</string>
  <key>CFBundleShortVersionString</key>
  <string>1.3</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plist, 'utf8');

  // Sign whole .app bundle (required on Apple Silicon)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  console.log('[5/6] .app 签名完成');

  // 5. Build .dmg disk image
  const dmgStageDir = path.join(BUILD_DIR, 'dmg-stage');
  fs.rmSync(dmgStageDir, { recursive: true, force: true });
  fs.mkdirSync(dmgStageDir, { recursive: true });
  execFileSync('cp', ['-R', appPath, path.join(dmgStageDir, APP_BUNDLE_NAME)], { stdio: 'inherit' });
  fs.symlinkSync('/Applications', path.join(dmgStageDir, 'Applications'));

  const readmeTxt = `文档语音朗读工具（macOS 独立版 v1.3）
==========================================

【安装方法】
把「文档语音朗读工具.app」拖到右侧「Applications（应用程序）」文件夹即可，双击打开使用。
优先使用 Microsoft Edge 独立窗口运行；若未安装 Edge 会自动使用 Chrome 或系统 Safari。

【首次打开如果系统提示“无法验证开发者 / 已损坏”】
这是因为个人开源小工具未购买苹果每年 $99 的开发者证书，完全安全，任选以下一种方式放行即可：

方式一（最简单，推荐）：
  打开「终端」输入下面一行命令后回车：
  xattr -cr /Applications/文档语音朗读工具.app
  然后正常双击图标即可打开！

方式二（系统设置放行）：
  1. 右键点击「文档语音朗读工具.app」-> 点「打开」；
  2. 如果仍拦截，打开「系统设置 -> 隐私与安全性」，拉到最下方点击「仍要打开」。

【历史进度保存位置】
默认保存在：文稿/文档语音朗读-历史进度（可在软件右上角「历史目录」一键在访达中打开）。
`;
  fs.writeFileSync(path.join(dmgStageDir, 'Mac首次打开说明.txt'), readmeTxt, 'utf8');

  const outDmgPath = path.join(DIST_DIR, DMG_NAME);
  fs.rmSync(outDmgPath, { force: true });
  execFileSync(
    'hdiutil',
    ['create', '-volname', APP_DISPLAY_NAME, '-srcfolder', dmgStageDir, '-ov', '-format', 'UDZO', outDmgPath],
    { stdio: 'inherit' }
  );

  const stat = fs.statSync(outDmgPath);
  console.log('');
  console.log('======================================================');
  console.log('macOS DMG 构建成功！');
  console.log(`  文件: ${outDmgPath}`);
  console.log(`  大小: ${(stat.size / 1024 / 1024).toFixed(2)} MB`);
  console.log('======================================================');
}

main().catch((err) => {
  console.error('macOS 构建失败:', err);
  process.exit(1);
});
