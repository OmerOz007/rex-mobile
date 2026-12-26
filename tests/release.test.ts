import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildRelease, collectDistFiles, collectSourceFiles } from '../scripts/release.mjs';

function hasGnuTarAndSha256(): boolean {
  try {
    const tarVersion = execFileSync('tar', ['--version'], { encoding: 'utf8' });
    if (!tarVersion.includes('GNU tar')) {
      return false;
    }
    execFileSync('sha256sum', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function trySymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath);
    return true;
  } catch {
    return false;
  }
}

function writeFile(root: string, relPath: string, content = 'x'): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function createFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-web-release-'));
  writeFile(dir, '.gitignore', 'node_modules/\ndist/\nrelease/\n');
  writeFile(dir, 'DESIGN.md', '# Design\n');
  writeFile(dir, 'README.md', '# Rex Web\n');
  writeFile(dir, 'SECURITY.md', '# Security\n');
  writeFile(dir, 'index.html', '<!doctype html>\n');
  writeFile(dir, 'package.json', JSON.stringify({ name: 'rex-web', version: '0.5.2' }));
  writeFile(dir, 'package-lock.json', '{}');
  writeFile(dir, 'svelte.config.js', 'export default {};\n');
  writeFile(dir, 'tsconfig.json', '{}');
  writeFile(dir, 'vite.config.ts', 'export default {};\n');
  writeFile(dir, 'assets/real-ss.jpeg', 'phone');
  writeFile(dir, 'assets/regular.png', 'regular');
  writeFile(dir, 'assets/scrolling.png', 'scrolling');
  writeFile(dir, 'public/icon-192.png', 'png192');
  writeFile(dir, 'public/icon-512.png', 'png512');
  writeFile(dir, 'public/manifest.json', '{}');
  writeFile(dir, 'scripts/release.d.mts', 'export {};\n');
  writeFile(dir, 'scripts/release.mjs', '// release\n');
  writeFile(dir, 'src/main.ts', 'export {};\n');
  writeFile(dir, 'src/App.svelte', '<main></main>\n');
  writeFile(dir, 'tests/sample.test.ts', 'export {};\n');

  writeFile(dir, 'dist/index.html', '<!doctype html>\n');
  writeFile(dir, 'dist/manifest.json', '{}');
  writeFile(dir, 'dist/icon-192.png', 'png192');
  writeFile(dir, 'dist/icon-512.png', 'png512');
  writeFile(dir, 'dist/THIRD-PARTY-NOTICES.md', '# Licenses\n');
  writeFile(dir, 'dist/assets/index-abc.js', 'console.log(1);\n');
  writeFile(dir, 'dist/assets/index-abc.css', 'body{}\n');
  writeFile(
    dir,
    'dist/.vite/manifest.json',
    JSON.stringify({
      'index.html': {
        file: 'assets/index-abc.js',
        css: ['assets/index-abc.css'],
        isEntry: true,
      },
    }),
  );
  return dir;
}

describe('release packaging', () => {
  it('enforces explicit source and dist allowlists and excludes extras/symlinks', () => {
    const dir = createFixtureRepo();
    try {
      writeFile(dir, '.env', 'SECRET=1');
      writeFile(dir, '.git/config', '[core]');
      writeFile(dir, 'assets/unpublished.png', 'private');
      writeFile(dir, 'public/private-notes.txt', 'secret');
      writeFile(dir, 'public/assets/private.js', 'secret');
      writeFile(dir, 'scripts/scratch.sh', 'echo nope');
      writeFile(dir, 'src/debug.log', 'log');
      writeFile(dir, 'src/.env.local', 'SECRET=2');
      writeFile(dir, 'dist/extra.txt', 'nope');
      writeFile(dir, 'dist/assets/private.js', 'copied from public/assets');
      writeFile(dir, 'dist/assets/index-abc.js.map', '{}');
      const symlinkCreated = trySymlink(path.join(dir, 'README.md'), path.join(dir, 'src/link.ts'));

      const srcFiles = collectSourceFiles(dir);
      assert.ok(srcFiles.includes('README.md'));
      assert.ok(srcFiles.includes('DESIGN.md'));
      assert.ok(srcFiles.includes('SECURITY.md'));
      assert.deepEqual(srcFiles.filter((file) => file.startsWith('assets/')), [
        'assets/real-ss.jpeg',
        'assets/regular.png',
        'assets/scrolling.png',
      ]);
      assert.ok(srcFiles.includes('public/manifest.json'));
      assert.ok(srcFiles.includes('scripts/release.mjs'));
      assert.ok(srcFiles.includes('scripts/release.d.mts'));
      assert.ok(srcFiles.includes('src/App.svelte'));
      assert.ok(srcFiles.includes('tests/sample.test.ts'));
      assert.ok(!srcFiles.some((f) => f.includes('.env') || f === '.git' || f.startsWith('.git/')));
      assert.ok(!srcFiles.includes('public/private-notes.txt'));
      assert.ok(!srcFiles.includes('public/assets/private.js'));
      assert.ok(!srcFiles.includes('scripts/scratch.sh'));
      assert.ok(!srcFiles.includes('src/debug.log'));
      if (symlinkCreated) {
        assert.ok(!srcFiles.includes('src/link.ts'));
      }

      const distFiles = collectDistFiles(path.join(dir, 'dist'));
      assert.deepEqual(distFiles, [
        'THIRD-PARTY-NOTICES.md',
        'assets/index-abc.css',
        'assets/index-abc.js',
        'icon-192.png',
        'icon-512.png',
        'index.html',
        'manifest.json',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires README.md, DESIGN.md, and SECURITY.md in source', () => {
    for (const doc of ['README.md', 'DESIGN.md', 'SECURITY.md']) {
      const dir = createFixtureRepo();
      try {
        fs.unlinkSync(path.join(dir, doc));
        assert.throws(() => collectSourceFiles(dir), new RegExp(doc));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('rejects a symlink release directory', () => {
    const dir = createFixtureRepo();
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-web-release-target-'));
    try {
      if (!trySymlink(target, path.join(dir, 'release'))) {
        return;
      }
      assert.throws(() => buildRelease(dir), /non-directory or symlink/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it(
    'builds reproducible archives, includes optional LICENSE/NOTICE, and retains unrelated release files',
    { skip: !hasGnuTarAndSha256() && 'GNU tar and sha256sum are required' },
    () => {
      const dir = createFixtureRepo();
      try {
        writeFile(dir, 'LICENSE', 'MIT License\n');
        writeFile(dir, 'NOTICE', 'Project notice\n');
        writeFile(dir, 'release/prior-release.tar.gz', 'keep me');

        const first = buildRelease(dir);
        const firstSums = fs.readFileSync(first.checksumsFile, 'utf8');

        const second = buildRelease(dir);
        const secondSums = fs.readFileSync(second.checksumsFile, 'utf8');

        assert.equal(firstSums, secondSums);
        assert.equal(
          fs.readFileSync(path.join(second.releaseDir, 'prior-release.tar.gz'), 'utf8'),
          'keep me',
        );

        const releaseEntries = fs.readdirSync(second.releaseDir).sort();
        assert.deepEqual(releaseEntries, [
          'SHA256SUMS',
          'prior-release.tar.gz',
          'rex-web-0.5.2-source.tar.gz',
          'rex-web-0.5.2-static.tar.gz',
        ]);

        const sourceEntries = execFileSync('tar', ['-tzf', second.sourceArchive], {
          encoding: 'utf8',
        })
          .trim()
          .split('\n');
        assert.ok(sourceEntries.every((e) => e.startsWith('rex-web-0.5.2/')));
        assert.ok(sourceEntries.includes('rex-web-0.5.2/LICENSE'));
        assert.ok(sourceEntries.includes('rex-web-0.5.2/NOTICE'));

        const staticEntries = execFileSync('tar', ['-tzf', second.staticArchive], {
          encoding: 'utf8',
        })
          .trim()
          .split('\n');
        assert.ok(staticEntries.includes('index.html'));
        assert.ok(staticEntries.includes('THIRD-PARTY-NOTICES.md'));
        assert.ok(staticEntries.includes('LICENSE'));
        assert.ok(staticEntries.includes('NOTICE'));
        assert.ok(!staticEntries.some((e) => e.startsWith('.vite/')));
        assert.ok(staticEntries.every((e) => !e.startsWith('rex-web-0.5.2/')));

        execFileSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: second.releaseDir });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
