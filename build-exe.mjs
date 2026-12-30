/**
 * ============================================================================
 * build-exe.mjs — 单文件绿色版 Windows 桌面程序 (.exe) 打包构建脚本
 * ============================================================================
 *
 * 【整体打包流程（4 步完成）】
 * 1. packAssets()               把 public/ 前端文件 + pdfjs-dist (含中文 CMap) 打包并 gzip 压缩为 build/assets.gz
 * 2. bundleServer()             用 esbuild 把 server.js 及全部 npm 依赖打包为单个 CommonJS 文件 build/server.cjs
 * 3. Node.js 22 SEA 准备         调用 `node --experimental-sea-config` 生成内置代码和资源的二进制块 build/sea-prep.blob
 * 4. postject 注入 + PE 去黑框   复制当前 node.exe，用 postject 注入 SEA 块，并将 PE 子系统从 CUI(3) 改为 GUI(2)
 *
 * 最终产物：dist/PDF语音朗读工具.exe（无需目标机器安装 Node.js，双击即开无黑框）
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { inject } from 'postject';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BUILD_DIR = path.join(__dirname, 'build');
const DIST_DIR = path.join(__dirname, 'dist');
const EXE_NAME = 'PDF语音朗读工具.exe';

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
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/**
 * 递归收集指定目录下的全部文件，并映射为 Express 路由路径
 * 例如：public/index.html -> /index.html；cmaps/xxx.bcmap -> /pdfjs/cmaps/xxx.bcmap
 */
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

/**
 * 步骤 1：把所有静态前端资源与离线 PDF.js 资源打进一个自定义二进制包并 gzip 压缩
 *
 * 【自定义二进制包格式（解压后）】
 * +-------------------+--------------------------+--------------------------+
 * | 4 字节大端整数 L  | L 字节 UTF-8 JSON 索引表 | 按顺序紧密拼接的文件字节 |
 * +-------------------+--------------------------+--------------------------+
 * 运行时 server.js 只需解压一次即可通过 offset/length 零拷贝切片返回，避免向磁盘解压一堆临时文件。
 */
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
    manifest[f.route] = {
      offset,
      length: buf.length,
      mime: getMime(f.full),
    };
    chunks.push(buf);
    offset += buf.length;
  }

  const headerBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);

  const rawPack = Buffer.concat([lenBuf, headerBuf, ...chunks]);
  const gzPack = zlib.gzipSync(rawPack, { level: 9 });
  fs.writeFileSync(outPath, gzPack);

  console.log(
    `[1/4] 静态与 PDF.js 资源打包完成: ${files.length} 个文件 (${(rawPack.length / 1024 / 1024).toFixed(2)} MB -> ${(gzPack.length / 1024 / 1024).toFixed(2)} MB gzip)`
  );
}

/**
 * 步骤 2：用 esbuild 把 ESM 格式的 server.js 及全部第三方依赖（Express、EdgeTTS、mammoth、marked）
 * 合并打包为单个 CJS 文件（Node.js 22 SEA 要求入口脚本为 CJS 格式）
 */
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
  console.log(`[2/4] 服务端代码打包完成: ${(stat.size / 1024).toFixed(1)} KB`);
}

/**
 * 步骤 4（关键细节）：修改 Windows PE 可执行文件头中的 Subsystem 字段
 * - 原始 node.exe 是控制台程序（IMAGE_SUBSYSTEM_WINDOWS_CUI = 3），双击会弹出黑色命令行窗口
 * - 将 PE Optional Header 偏移 +68 处改为 2（IMAGE_SUBSYSTEM_WINDOWS_GUI），双击即完全静默无黑框
 * - 同时清零已失效的 CheckSum 和原 node.exe 签名目录指针，避免系统校验异常
 */
function patchWindowsGuiSubsystem(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('Invalid MZ header');
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error('Invalid PE signature');
  }

  const optHeaderOffset = peOffset + 24;
  const magic = buf.readUInt16LE(optHeaderOffset);
  const isPE32Plus = magic === 0x20b;

  // Patch Subsystem from CUI (3) to GUI (2) to hide the black console window
  const subsystemOffset = optHeaderOffset + 68;
  const prevSubsystem = buf.readUInt16LE(subsystemOffset);
  buf.writeUInt16LE(2, subsystemOffset);

  // Zero out stale PE CheckSum and Authenticode Certificate Table pointer
  buf.writeUInt32LE(0, optHeaderOffset + 64);
  const certDirOffset = optHeaderOffset + (isPE32Plus ? 144 : 128);
  buf.writeUInt32LE(0, certDirOffset);
  buf.writeUInt32LE(0, certDirOffset + 4);

  fs.writeFileSync(exePath, buf);
  console.log(
    `[4/4] 已切换为 Windows 桌面 GUI 子系统 (Subsystem ${prevSubsystem} -> 2，双击无黑框)`
  );
}

async function main() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const assetsGzPath = path.join(BUILD_DIR, 'assets.gz');
  const bundleCjsPath = path.join(BUILD_DIR, 'server.cjs');
  const seaBlobPath = path.join(BUILD_DIR, 'sea-prep.blob');
  const seaConfigPath = path.join(BUILD_DIR, 'sea-config.json');
  const outExePath = path.join(DIST_DIR, EXE_NAME);

  // 1. Pack static & PDF.js assets
  packAssets(assetsGzPath);

  // 2. Bundle Node backend + dependencies to single CJS file
  await bundleServer(bundleCjsPath);

  // 3. Build Node.js 22 SEA blob
  const seaConfig = {
    main: bundleCjsPath,
    output: seaBlobPath,
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
    assets: {
      'assets.gz': assetsGzPath,
    },
  };
  fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');

  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: __dirname,
    stdio: 'inherit',
  });
  console.log('[3/4] Node SEA 二进制资源块生成完成');

  // 4. Copy node.exe to staging file, inject SEA blob, and patch to GUI subsystem
  const stageExePath = path.join(BUILD_DIR, 'app-stage.exe');
  fs.copyFileSync(process.execPath, stageExePath);
  const blobData = fs.readFileSync(seaBlobPath);
  await inject(stageExePath, 'NODE_SEA_BLOB', blobData, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    overwrite: true,
  });

  patchWindowsGuiSubsystem(stageExePath);

  // Clean up any leftover previous .old*.exe files if no longer locked
  for (const name of fs.readdirSync(DIST_DIR)) {
    if (name.startsWith('.PDF语音朗读工具.old') && name.endsWith('.exe')) {
      try {
        fs.unlinkSync(path.join(DIST_DIR, name));
      } catch {
        // still running from an earlier session; ignore
      }
    }
  }

  let finalOutPath = outExePath;
  try {
    fs.copyFileSync(stageExePath, outExePath);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      // Windows allows renaming a running EXE inside the same folder
      try {
        const runningBackup = path.join(DIST_DIR, `.PDF语音朗读工具.old.${Date.now()}.exe`);
        fs.renameSync(outExePath, runningBackup);
        fs.copyFileSync(stageExePath, outExePath);
        console.log('检测到旧版 EXE 正在运行，已安全切换为新版（重启软件即生效）');
      } catch {
        finalOutPath = path.join(DIST_DIR, 'PDF语音朗读工具_新版.exe');
        fs.copyFileSync(stageExePath, finalOutPath);
        console.log(`旧版 EXE 正在占用，已输出新版至: ${finalOutPath}`);
      }
    } else {
      throw err;
    }
  }

  try {
    fs.unlinkSync(stageExePath);
  } catch {
    // ignore
  }

  const finalStat = fs.statSync(finalOutPath);
  console.log('');
  console.log('======================================================');
  console.log(`构建成功！独立 EXE 已生成：`);
  console.log(`  ${finalOutPath}`);
  console.log(`  文件大小: ${(finalStat.size / 1024 / 1024).toFixed(2)} MB`);
  console.log('======================================================');
}

main().catch((err) => {
  console.error('构建失败:', err);
  process.exit(1);
});
