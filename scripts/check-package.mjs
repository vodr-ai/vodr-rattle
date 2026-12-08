import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodr-package-check-'));
const extractDir = path.join(packDir, 'extracted');

const FORBIDDEN_FILES = new Set(['docs/MASTER_PLAN.md', 'docs/LAUNCH_COPY.md']);
const TEXT_EXT_RE = /\.(?:md|txt|ts|mts|js|mjs|cjs|json|yml|yaml|html|css|sh)$/i;
const PUBLIC_LEAK_RULES = [
  { id: 'HOST_HOME_PATH', re: /\/Users\/[A-Za-z0-9._-]+\//g },
  { id: 'VOLUME_PATH', re: /\/Volumes\/(?:VLIF|Untitled)\//g },
  { id: 'PRIVATE_TMP_PATH', re: /\/private\/tmp\/vodr-/g },
  { id: 'FILE_URI_LOCAL', re: /file:\/\/\/(?:Users|Volumes|private|home)\//gi },
  { id: 'RETIRED_ONE_SHOT', re: /\bVodr One Shot\b|\bvodr-one-shot\b/gi },
  { id: 'RETIRED_LEGACY_REPO', re: /\bvodr-(?:nexus|graph)-releases\b/gi },
];

function extractPublishSummary(rawJson, packageName) {
  const parsed = JSON.parse(rawJson);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed[packageName] && typeof parsed[packageName] === 'object') {
      return parsed[packageName];
    }
    if (parsed.name === packageName) {
      return parsed;
    }
  }
  if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object') {
    return parsed[0];
  }
  throw new Error(`Unable to locate publish summary entry for "${packageName}" in npm JSON output.`);
}

function scanContentForLeaks(relPath, content) {
  for (const rule of PUBLIC_LEAK_RULES) {
    rule.re.lastIndex = 0;
    const match = rule.re.exec(content);
    assert.equal(
      match,
      null,
      `G0 leak (${rule.id}) in ${relPath}: matched "${match ? match[0] : ''}"`,
    );
  }
}

const isWin = process.platform === 'win32';

function runNpm(args, cwd) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && fs.existsSync(npmExecPath) && /\.(?:c?js|mjs)$/i.test(npmExecPath)) {
    return execFileSync(process.execPath, [npmExecPath, ...args], {
      cwd,
      encoding: 'utf8',
    });
  }
  if (isWin) {
    const bundledNpmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(bundledNpmCli)) {
      return execFileSync(process.execPath, [bundledNpmCli, ...args], {
        cwd,
        encoding: 'utf8',
      });
    }
    return execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...args], {
      cwd,
      encoding: 'utf8',
    });
  }
  return execFileSync('npm', args, {
    cwd,
    encoding: 'utf8',
  });
}

function resolveTarBinary() {
  if (isWin) {
    const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(systemTar)) return systemTar;
  }
  return 'tar';
}

try {
  // 1. Ensure zero runtime dependencies
  assert.deepEqual(pkg.dependencies ?? {}, {}, 'dependencies must remain empty');

  // 2. Pack tarball into isolated temp directory
  const packManifest = JSON.parse(
    runNpm(['pack', '--json', '--pack-destination', packDir], root),
  );
  assert.ok(Array.isArray(packManifest) && packManifest.length === 1, 'npm pack must produce one archive');
  const packEntry = packManifest[0];
  const tarballPath = path.join(packDir, packEntry.filename);
  assert.ok(fs.existsSync(tarballPath), `Packed tarball missing at ${tarballPath}`);

  const packageFiles = new Set(packEntry.files.map((file) => file.path));
  for (const forbidden of FORBIDDEN_FILES) {
    assert.equal(packageFiles.has(forbidden), false, `Forbidden internal file shipped in tarball: ${forbidden}`);
    assert.equal(fs.existsSync(path.join(root, forbidden)), false, `Forbidden internal file present in repo: ${forbidden}`);
  }

  // 3. Extract tarball and verify executable mode + G0 hygiene + ALL Markdown links across ALL packed files
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync(resolveTarBinary(), ['-xzf', tarballPath, '-C', extractDir], { encoding: 'utf8' });
  const unpackedRoot = path.join(extractDir, 'package');

  const cliPath = path.join(unpackedRoot, 'dist', 'cli.js');
  const mcpPath = path.join(unpackedRoot, 'dist', 'mcp.js');
  const runtimeBundlePath = path.join(unpackedRoot, 'dist', 'runtime.bundle.js');
  assert.ok(fs.existsSync(cliPath), 'Packed archive missing dist/cli.js');
  assert.ok(fs.existsSync(mcpPath), 'Packed archive missing dist/mcp.js');
  assert.ok(packageFiles.has('dist/runtime.bundle.js'), 'Packed tarball manifest missing dist/runtime.bundle.js');
  assert.ok(fs.existsSync(runtimeBundlePath), 'Packed archive missing dist/runtime.bundle.js');
  assert.ok(fs.statSync(runtimeBundlePath).size > 0, 'Packed dist/runtime.bundle.js must be non-empty');
  scanContentForLeaks('tarball:dist/runtime.bundle.js', fs.readFileSync(runtimeBundlePath, 'utf8'));
  if (!isWin) {
    const cliMode = fs.statSync(cliPath).mode & 0o777;
    assert.equal(cliMode, 0o755, `Expected packed dist/cli.js mode 0755, got 0${cliMode.toString(8)}`);
    const mcpMode = fs.statSync(mcpPath).mode & 0o777;
    assert.equal(mcpMode, 0o755, `Expected packed dist/mcp.js mode 0755, got 0${mcpMode.toString(8)}`);
  }

  let linksChecked = 0;
  let filesScanned = 0;
  for (const relPath of packageFiles) {
    const fullPath = path.join(unpackedRoot, relPath);
    assert.ok(fs.existsSync(fullPath), `Packed entry missing after extract: ${relPath}`);
    if (!TEXT_EXT_RE.test(relPath) && !/^(?:LICENSE|NOTICE)$/.test(path.basename(relPath))) {
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    filesScanned += 1;
    scanContentForLeaks(`tarball:${relPath}`, content);

    if (relPath.endsWith('.md')) {
      const stripped = content.replace(/```[\s\S]*?```/g, '');
      for (const match of stripped.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const rawTarget = match[1].trim().replace(/^<|>$/g, '').split(/\s+/)[0];
        if (!rawTarget) continue;
        assert.equal(
          /^file:/i.test(rawTarget),
          false,
          `Packed markdown ${relPath} contains forbidden file:// link: ${rawTarget}`,
        );
        if (/^(?:https?:|mailto:|#|javascript:|data:)/i.test(rawTarget)) continue;
        const cleanTarget = decodeURIComponent(rawTarget.split('#')[0].split('?')[0]);
        if (!cleanTarget) continue;
        const referencedPath = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), cleanTarget));
        assert.ok(
          packageFiles.has(referencedPath),
          `${relPath} links to missing package file ${referencedPath} (raw: ${rawTarget})`,
        );
        linksChecked += 1;
      }
    }
  }

  // 4. Scan all tracked AND untracked non-ignored public repo files (docs, workflows, source, scripts) for G0 leaks
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean);
  const repoFiles = new Set([...tracked, ...untracked]);
  for (const relPath of repoFiles) {
    assert.equal(FORBIDDEN_FILES.has(relPath), false, `Forbidden internal file present in repo: ${relPath}`);
    if (relPath.startsWith('src/test/') || relPath === 'scripts/check-package.mjs') continue;
    if (!TEXT_EXT_RE.test(relPath) && !/^(?:LICENSE|NOTICE)$/.test(path.basename(relPath))) continue;
    const fullPath = path.join(root, relPath);
    if (!fs.existsSync(fullPath)) continue;
    scanContentForLeaks(`repo:${relPath}`, fs.readFileSync(fullPath, 'utf8'));
  }

  // 5. Run offline script-disabled npm publish --dry-run --json and assert keyed summary fields
  const publishJson = runNpm(
    ['publish', tarballPath, '--dry-run', '--json', '--offline', '--ignore-scripts'],
    packDir,
  );
  const summary = extractPublishSummary(publishJson, pkg.name);
  assert.equal(summary.name, pkg.name, 'publish dry-run name mismatch');
  assert.equal(summary.version, pkg.version, 'publish dry-run version mismatch');
  assert.equal(summary.entryCount, packEntry.entryCount, 'publish dry-run entryCount mismatch');
  assert.equal(summary.size, packEntry.size, 'publish dry-run size mismatch');
  assert.ok(typeof summary.unpackedSize === 'number' && summary.unpackedSize > 0, 'unpackedSize missing');
  assert.ok(typeof summary.shasum === 'string' && summary.shasum.length === 40, 'shasum missing');
  assert.ok(typeof summary.integrity === 'string' && summary.integrity.startsWith('sha512-'), 'integrity missing');

  console.log(
    `Package hygiene verified: ${summary.name}@${summary.version} (${summary.entryCount} files, ${summary.size} B, ${filesScanned} packed text files scanned, ${linksChecked} markdown links resolved, 0 G0 leaks)`,
  );
} finally {
  fs.rmSync(packDir, { recursive: true, force: true });
}
