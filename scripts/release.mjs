import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE_REQUIRED_FILES = [
  '.gitignore',
  'DESIGN.md',
  'README.md',
  'SECURITY.md',
  'assets/real-ss.jpeg',
  'assets/regular.png',
  'assets/scrolling.png',
  'index.html',
  'package-lock.json',
  'package.json',
  'public/icon-192.png',
  'public/icon-512.png',
  'public/manifest.json',
  'scripts/release.d.mts',
  'scripts/release.mjs',
  'svelte.config.js',
  'tsconfig.json',
  'vite.config.ts',
];

export const OPTIONAL_LEGAL_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'NOTICE'];

export const DIST_REQUIRED_FILES = [
  'THIRD-PARTY-NOTICES.md',
  'icon-192.png',
  'icon-512.png',
  'index.html',
  'manifest.json',
];

const SOURCE_CODE_EXTS = new Set(['.css', '.js', '.svelte', '.ts']);
const TEST_CODE_EXTS = new Set(['.js', '.ts']);

function assertRegularFile(absPath, label) {
  let stat;
  try {
    stat = fs.lstatSync(absPath);
  } catch {
    throw new Error(`Missing required file: ${label}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Expected regular file: ${label}`);
  }
}

function collectByExtension(baseDir, relDir, allowedExts, results) {
  const absDir = path.join(baseDir, relDir);
  let dirStat;
  try {
    dirStat = fs.lstatSync(absDir);
  } catch {
    throw new Error(`Missing required directory: ${relDir}`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Expected directory: ${relDir}`);
  }

  for (const name of fs.readdirSync(absDir).sort()) {
    if (name.startsWith('.')) {
      continue;
    }
    const relPath = `${relDir}/${name}`;
    const stat = fs.lstatSync(path.join(absDir, name));
    if (stat.isDirectory()) {
      collectByExtension(baseDir, relPath, allowedExts, results);
    } else if (stat.isFile() && allowedExts.has(path.extname(name).toLowerCase())) {
      results.push(relPath);
    }
  }
}

export function collectOptionalLegalFiles(rootDir) {
  return OPTIONAL_LEGAL_FILES.filter((relPath) => {
    const absPath = path.join(rootDir, relPath);
    return fs.existsSync(absPath) && fs.lstatSync(absPath).isFile();
  }).sort();
}

export function collectSourceFiles(rootDir) {
  const files = [];

  for (const relPath of SOURCE_REQUIRED_FILES) {
    assertRegularFile(path.join(rootDir, relPath), relPath);
    files.push(relPath);
  }

  files.push(...collectOptionalLegalFiles(rootDir));

  for (const [relDir, exts] of [
    ['src', SOURCE_CODE_EXTS],
    ['tests', TEST_CODE_EXTS],
  ]) {
    const before = files.length;
    collectByExtension(rootDir, relDir, exts, files);
    if (files.length === before) {
      throw new Error(`No allowlisted files found in ${relDir}/`);
    }
  }

  return files.sort();
}

export function collectDistFiles(distDir, legalFiles = []) {
  const files = new Set();

  for (const relPath of [...DIST_REQUIRED_FILES, ...legalFiles]) {
    assertRegularFile(path.join(distDir, relPath), `dist/${relPath}`);
    files.add(relPath);
  }

  const manifestPath = path.join(distDir, '.vite', 'manifest.json');
  assertRegularFile(manifestPath, 'dist/.vite/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  let assetCount = 0;
  for (const chunk of Object.values(manifest)) {
    const outputs = [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])];
    for (const relPath of outputs) {
      if (
        typeof relPath !== 'string' ||
        !relPath.startsWith('assets/') ||
        relPath.includes('..') ||
        relPath.includes('\\')
      ) {
        throw new Error(`Unexpected Vite manifest output path: ${String(relPath)}`);
      }
      assertRegularFile(path.join(distDir, relPath), `dist/${relPath}`);
      if (!files.has(relPath)) {
        files.add(relPath);
        assetCount += 1;
      }
    }
  }

  if (assetCount === 0) {
    throw new Error('No built asset files found in dist/.vite/manifest.json');
  }

  return [...files].sort();
}

function resolveMtime(env = process.env) {
  const raw = env.SOURCE_DATE_EPOCH;
  if (raw === undefined || raw === '') {
    return '@0';
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH: ${raw}`);
  }
  return `@${raw}`;
}

function ensureRealDirectory(dirPath, label) {
  if (fs.existsSync(dirPath)) {
    const stat = fs.lstatSync(dirPath);
    if (!stat.isDirectory()) {
      throw new Error(`Refusing to write into non-directory or symlink: ${label}`);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
}

function createReproducibleTarGz({ cwd, files, outFile, prefix, mtime }) {
  const args = [
    '--format=gnu',
    '--sort=name',
    `--mtime=${mtime}`,
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--mode=a+rX,u+w,go-w,a-s',
    '--no-recursion',
    '-I',
    'gzip -n',
  ];
  if (prefix) {
    args.push(`--transform=s,^,${prefix}/,`);
  }
  args.push('-cf', outFile, '--null', '--verbatim-files-from', '--files-from=-');

  execFileSync('tar', args, {
    cwd,
    input: files.join('\0'),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function buildRelease(rootDir, options = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const { name, version } = pkg;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
    throw new Error(`Invalid package name: ${String(name)}`);
  }
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid package version: ${String(version)}`);
  }

  const distDir = path.join(rootDir, 'dist');
  const releaseDir = path.join(rootDir, 'release');
  const mtime = resolveMtime(options.env);

  const legalFiles = collectOptionalLegalFiles(rootDir);
  for (const relPath of legalFiles) {
    fs.copyFileSync(path.join(rootDir, relPath), path.join(distDir, relPath));
  }

  const sourceFiles = collectSourceFiles(rootDir);
  const distFiles = collectDistFiles(distDir, legalFiles);

  ensureRealDirectory(releaseDir, 'release/');

  const baseName = `${name}-${version}`;
  const sourceArchive = `${baseName}-source.tar.gz`;
  const staticArchive = `${baseName}-static.tar.gz`;

  const stagingDir = fs.mkdtempSync(path.join(releaseDir, '.staging-'));
  try {
    const stagedSource = path.join(stagingDir, sourceArchive);
    const stagedStatic = path.join(stagingDir, staticArchive);
    const stagedSums = path.join(stagingDir, 'SHA256SUMS');

    createReproducibleTarGz({
      cwd: rootDir,
      files: sourceFiles,
      outFile: stagedSource,
      prefix: baseName,
      mtime,
    });

    createReproducibleTarGz({
      cwd: distDir,
      files: distFiles,
      outFile: stagedStatic,
      prefix: '',
      mtime,
    });

    const archives = [sourceArchive, staticArchive].sort();
    const checksumLines = archives.map(
      (archive) => `${sha256File(path.join(stagingDir, archive))}  ${archive}`,
    );
    fs.writeFileSync(stagedSums, `${checksumLines.join('\n')}\n`, 'utf8');

    for (const fileName of [...archives, 'SHA256SUMS']) {
      const dest = path.join(releaseDir, fileName);
      if (fs.existsSync(dest) && fs.lstatSync(dest).isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink: release/${fileName}`);
      }
      fs.renameSync(path.join(stagingDir, fileName), dest);
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  return {
    releaseDir,
    sourceArchive: path.join(releaseDir, sourceArchive),
    staticArchive: path.join(releaseDir, staticArchive),
    checksumsFile: path.join(releaseDir, 'SHA256SUMS'),
    sourceFiles,
    distFiles,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = buildRelease(rootDir);
  console.log(`Built release artifacts in ${path.relative(rootDir, result.releaseDir)}/`);
  console.log(`  ${path.basename(result.sourceArchive)} (${result.sourceFiles.length} files)`);
  console.log(`  ${path.basename(result.staticArchive)} (${result.distFiles.length} files)`);
  console.log(`  ${path.basename(result.checksumsFile)}`);
}
