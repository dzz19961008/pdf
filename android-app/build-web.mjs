import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WWW_DIR = path.join(__dirname, 'www');
const SRC_DIR = path.join(__dirname, 'src');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

async function main() {
  fs.rmSync(WWW_DIR, { recursive: true, force: true });
  fs.mkdirSync(WWW_DIR, { recursive: true });

  // Copy HTML & CSS
  fs.copyFileSync(path.join(SRC_DIR, 'index.html'), path.join(WWW_DIR, 'index.html'));
  fs.copyFileSync(path.join(SRC_DIR, 'styles.css'), path.join(WWW_DIR, 'styles.css'));

  // Bundle app.js (including mammoth, marked, @capacitor/core) as a clean ES module
  await esbuild.build({
    entryPoints: [path.join(SRC_DIR, 'app.js')],
    bundle: true,
    format: 'esm',
    target: ['es2020', 'chrome90'],
    outfile: path.join(WWW_DIR, 'app.bundle.js'),
    external: ['/pdfjs/*'],
    minify: true,
    define: {
      global: 'window',
    },
  });

  // Copy offline PDF.js assets (build + Chinese cmaps + standard_fonts)
  const pdfBuildDest = path.join(WWW_DIR, 'pdfjs', 'build');
  fs.mkdirSync(pdfBuildDest, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'node_modules/pdfjs-dist/build/pdf.min.mjs'),
    path.join(pdfBuildDest, 'pdf.min.mjs')
  );
  fs.copyFileSync(
    path.join(__dirname, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'),
    path.join(pdfBuildDest, 'pdf.worker.min.mjs')
  );
  copyDir(
    path.join(__dirname, 'node_modules/pdfjs-dist/cmaps'),
    path.join(WWW_DIR, 'pdfjs', 'cmaps')
  );
  copyDir(
    path.join(__dirname, 'node_modules/pdfjs-dist/standard_fonts'),
    path.join(WWW_DIR, 'pdfjs', 'standard_fonts')
  );

  console.log('Android web assets built successfully -> www/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
