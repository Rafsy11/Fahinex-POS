import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function normalizeAssetName(fileName) {
  return path.basename(fileName).toLowerCase().replace(/[\s+]+/g, '.');
}

function collectSigFiles(dirPath, out = []) {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return out;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectSigFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sig')) {
      const signature = fs.readFileSync(fullPath, 'utf8').trim();
      if (signature) {
        out.push({
          fileName: entry.name.slice(0, -4),
          fullPath,
          signature,
        });
      }
    }
  }
  return out;
}

function findMatchingAssetUrl(fileName, assetIndex) {
  const exactKey = path.basename(fileName).toLowerCase();
  if (assetIndex.exact.has(exactKey)) {
    return assetIndex.exact.get(exactKey);
  }
  const normalizedKey = normalizeAssetName(fileName);
  return assetIndex.normalized.get(normalizedKey) ?? null;
}

function buildAssetIndex(releaseAssets) {
  const exact = new Map();
  const normalized = new Map();
  for (const asset of releaseAssets) {
    if (!asset || typeof asset.name !== 'string' || typeof asset.url !== 'string') {
      continue;
    }
    const cleanUrl = asset.url.trim();
    if (!cleanUrl) {
      continue;
    }
    const base = path.basename(asset.name);
    exact.set(base.toLowerCase(), cleanUrl);
    normalized.set(normalizeAssetName(base), cleanUrl);
  }
  return { exact, normalized };
}

function pickFirstMatchingPlatform(sigFiles, assetIndex, matchers) {
  for (const matches of matchers) {
    const sorted = sigFiles
      .filter((entry) => matches(entry.fileName))
      .sort((a, b) => a.fileName.localeCompare(b.fileName));
    for (const candidate of sorted) {
      const url = findMatchingAssetUrl(candidate.fileName, assetIndex);
      if (url) {
        return { signature: candidate.signature, url };
      }
    }
  }
  return null;
}

/**
 * Builds a Tauri v2 updater `latest.json` manifest from downloaded `.sig` artifacts
 * and published GitHub Release asset URLs.
 *
 * @param {object} options
 * @param {string} options.version Application semantic version (without leading `v`).
 * @param {string} [options.notes] Release notes text shown to users.
 * @param {string} [options.pubDate] ISO-8601 publication timestamp.
 * @param {string} options.artifactsDir Directory containing staged build artifacts and `.sig` files.
 * @param {Array<{ name: string, url: string }>} options.releaseAssets GitHub Release asset descriptors.
 * @returns {{ version: string, notes: string, pub_date: string, platforms: Record<string, { signature: string, url: string }> }}
 * @example
 * const manifest = buildLatestJson({
 *   version: '0.1.0',
 *   notes: 'Fahinex POS 0.1.0',
 *   artifactsDir: './release-artifacts',
 *   releaseAssets: [{ name: 'Fahinex.POS_0.1.0_x64-setup.exe', url: 'https://example.com/setup.exe' }],
 * });
 */
export function buildLatestJson({
  version,
  notes = '',
  pubDate = new Date().toISOString(),
  artifactsDir,
  releaseAssets,
}) {
  if (!version || typeof version !== 'string') {
    throw new Error('version is required to build latest.json');
  }
  if (!Array.isArray(releaseAssets)) {
    throw new Error('releaseAssets must be an array');
  }

  const sigFiles = collectSigFiles(artifactsDir);
  const assetIndex = buildAssetIndex(releaseAssets);
  const platforms = {};

  const windowsEntry = pickFirstMatchingPlatform(sigFiles, assetIndex, [
    (name) => /-setup\.exe$/i.test(name) && !/-offline-setup\.exe$/i.test(name),
    (name) => /\.nsis\.zip$/i.test(name) && !/-offline-/i.test(name),
  ]);
  if (windowsEntry) {
    platforms['windows-x86_64'] = windowsEntry;
  }

  const macUniversalEntry = pickFirstMatchingPlatform(sigFiles, assetIndex, [
    (name) => /\.app\.tar\.gz$/i.test(name),
  ]);
  if (macUniversalEntry) {
    platforms['darwin-aarch64'] = macUniversalEntry;
    platforms['darwin-x86_64'] = macUniversalEntry;
  }

  const linuxEntry = pickFirstMatchingPlatform(sigFiles, assetIndex, [
    (name) => /\.AppImage$/i.test(name),
    (name) => /\.AppImage\.tar\.gz$/i.test(name),
  ]);
  if (linuxEntry) {
    platforms['linux-x86_64'] = linuxEntry;
  }

  return {
    version: version.trim(),
    notes: String(notes ?? '').trim(),
    pub_date: pubDate,
    platforms,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag.startsWith('--') && i + 1 < argv.length) {
      opts[flag.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function runCli() {
  const opts = parseArgs(process.argv.slice(2));
  const artifactsDir = opts['artifacts-dir'];
  const assetsJsonPath = opts['assets-json'];
  const tauriConfPath = opts['tauri-conf'] ?? 'desktop/src-tauri/tauri.conf.json';
  const outPath = opts.out ?? 'latest.json';
  const notes = opts.notes ?? '';

  if (!artifactsDir || !assetsJsonPath) {
    throw new Error(
      'Usage: node build-latest-json.mjs --artifacts-dir <dir> --assets-json <file> [--tauri-conf <file>] [--out <file>] [--notes <text>]'
    );
  }

  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
  const assetsPayload = JSON.parse(fs.readFileSync(assetsJsonPath, 'utf8'));
  const releaseAssets = Array.isArray(assetsPayload)
    ? assetsPayload
    : Array.isArray(assetsPayload.assets)
      ? assetsPayload.assets
      : [];

  const manifest = buildLatestJson({
    version: tauriConf.version,
    notes: notes || `Fahinex POS ${tauriConf.version}`,
    artifactsDir,
    releaseAssets,
  });

  const platformKeys = Object.keys(manifest.platforms);
  if (platformKeys.length === 0) {
    console.log('No signed updater artifacts matched release assets; skipping latest.json upload.');
    return;
  }

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Generated ${outPath} for version ${manifest.version}: ${platformKeys.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
