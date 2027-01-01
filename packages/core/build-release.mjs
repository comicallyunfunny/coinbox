import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadGameConfig } from './game-config.mjs';

export function bumpPatch(version) {
  const m = String(version).trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`Invalid semver version: ${version}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

export function updateVersionFiles(repoRoot, versionFiles = [], nextVersion) {
  let prevVersion = null;
  const updated = [];
  for (const vf of versionFiles) {
    const fullPath = path.resolve(repoRoot, vf.path);
    if (!fs.existsSync(fullPath)) continue;
    if (vf.type === 'json') {
      const obj = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const field = vf.field || 'version';
      if (prevVersion === null && obj[field]) prevVersion = String(obj[field]);
      obj[field] = nextVersion;
      fs.writeFileSync(fullPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      updated.push(vf.path);
    } else if (vf.type === 'regex' && vf.pattern) {
      const src = fs.readFileSync(fullPath, 'utf8');
      const re = new RegExp(vf.pattern);
      const next = src.replace(re, (match, g1) =>
        g1 !== undefined ? match.replace(g1, nextVersion) : String(vf.replacement || '$1').replace('$VERSION', nextVersion)
      );
      if (next !== src) {
        fs.writeFileSync(fullPath, next, 'utf8');
        updated.push(vf.path);
      }
    }
  }
  return { prevVersion, nextVersion, updated };
}

function walkDir(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkDir(full));
    else out.push(full);
  }
  return out;
}

/**
 * Strict cleanliness audit for a platform build directory.
 * Ensures zero forbidden SDK files or cross-platform endpoints leak into a clean target.
 */
export function auditPlatformBuild(buildDir, rules = {}) {
  const dir = path.resolve(buildDir);
  if (!fs.existsSync(dir)) {
    throw new Error(`Build directory not found: ${dir}`);
  }
  const files = walkDir(dir);
  const forbiddenFiles = (rules.forbiddenFiles || []).map((p) => (p instanceof RegExp ? p : new RegExp(p, 'i')));
  const forbiddenPatterns = (rules.forbiddenPatterns || []).map((p) =>
    p instanceof RegExp ? p : new RegExp(p, 'i')
  );
  const requiredFiles = rules.requiredFiles || ['index.html'];
  const requiredIndexSnippets = rules.requiredIndexSnippets || [];

  for (const reqFile of requiredFiles) {
    if (!fs.existsSync(path.join(dir, reqFile))) {
      throw new Error(`Cleanliness audit failed: missing required file "${reqFile}" in ${dir}`);
    }
  }

  for (const filePath of files) {
    const rel = path.relative(dir, filePath);
    for (const re of forbiddenFiles) {
      if (re.test(rel)) {
        throw new Error(`Cleanliness audit failed: forbidden file "${rel}" matched ${re}`);
      }
    }
    if (forbiddenPatterns.length > 0 && /\.(html|js|mjs|css|json)$/i.test(rel)) {
      const txt = fs.readFileSync(filePath, 'utf8');
      for (const re of forbiddenPatterns) {
        if (re.test(txt)) {
          throw new Error(`Cleanliness audit failed: pattern ${re} matched inside "${rel}"`);
        }
      }
    }
  }

  if (requiredIndexSnippets.length > 0) {
    const indexPath = path.join(dir, 'index.html');
    const html = fs.readFileSync(indexPath, 'utf8');
    for (const snippet of requiredIndexSnippets) {
      if (!html.includes(snippet)) {
        throw new Error(`Cleanliness audit failed: index.html missing required snippet "${snippet}"`);
      }
    }
  }

  return { ok: true, fileCount: files.length };
}

export function packageZip(buildDir, zipPath, requiredRootFiles = ['index.html']) {
  const dir = path.resolve(buildDir);
  const out = path.resolve(zipPath);
  if (fs.existsSync(out)) fs.unlinkSync(out);
  execFileSync('zip', ['-rq', out, '.'], { cwd: dir, stdio: 'inherit' });
  const listing = execFileSync('unzip', ['-Z1', out], { encoding: 'utf8' });
  const entries = listing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const req of requiredRootFiles) {
    if (!entries.includes(req)) {
      throw new Error(`Archive verification failed: "${req}" missing at root of ${out}`);
    }
  }
  return { zipPath: out, contentSize: fs.statSync(out).size, entryCount: entries.length };
}

function runShell(cmd, cwd) {
  if (!cmd) return;
  execFileSync('bash', ['-lc', cmd], { cwd, stdio: 'inherit' });
}

export function buildRelease({
  repoRoot,
  automationDir,
  bumpPatchVersion = false,
  explicitVersion = null,
  skipE2e = false,
  noZip = false,
}) {
  const config = loadGameConfig(automationDir);
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { version: '0.1.0' };
  let prevVersion = pkg.version || '0.1.0';
  let version = prevVersion;

  const vFiles = Array.isArray(config.versionFiles) && config.versionFiles.length
    ? config.versionFiles
    : [{ path: 'package.json', type: 'json', field: 'version' }];

  if (explicitVersion) {
    ({ prevVersion, nextVersion: version } = updateVersionFiles(repoRoot, vFiles, explicitVersion));
    prevVersion = prevVersion || pkg.version;
  } else if (bumpPatchVersion) {
    const next = bumpPatch(pkg.version || '0.1.0');
    updateVersionFiles(repoRoot, vFiles, next);
    version = next;
  }

  if (config.commands?.test) runShell(config.commands.test, repoRoot);
  if (config.commands?.build) runShell(config.commands.build, repoRoot);

  const platformResults = [];
  for (const p of config.platforms || []) {
    if (!p.enabled) continue;
    if (p.buildCommand) runShell(p.buildCommand, repoRoot);
    const outDir = path.resolve(repoRoot, p.buildDir || config.commands?.buildDir || 'dist');
    const audit = p.audit ? auditPlatformBuild(outDir, p.audit) : { ok: true, skipped: true };
    let zipInfo = null;
    if (!noZip && p.archivePath) {
      const zipPath = path.resolve(repoRoot, p.archivePath);
      zipInfo = packageZip(outDir, zipPath, p.audit?.requiredFiles || ['index.html']);
    }
    platformResults.push({ id: p.id, name: p.name, buildDir: outDir, audit, zip: zipInfo });
  }

  if (!skipE2e && config.commands?.e2e) {
    runShell(config.commands.e2e, repoRoot);
  }

  const mainBuildDir = path.resolve(repoRoot, config.commands?.buildDir || 'dist');
  let mainZip = null;
  if (!noZip && fs.existsSync(mainBuildDir) && fs.existsSync(path.join(mainBuildDir, 'index.html'))) {
    mainZip = packageZip(mainBuildDir, path.join(repoRoot, 'dist.zip'), ['index.html']);
  }

  return {
    ok: true,
    prevVersion,
    version,
    archiveName: `${config.game?.slug || 'game'}-${version}`,
    mainZip,
    platforms: platformResults,
    skippedE2e: skipE2e,
  };
}
