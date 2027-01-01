import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildLatestJson } from './build-latest-json.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fahinex-latest-json-'));
}

test('resolves windows, macos universal, and linux platforms and ignores offline installer', () => {
  const dir = makeTempDir();
  try {
    const winDir = path.join(dir, 'fahinex-desktop-windows-x64', 'nsis');
    const macDir = path.join(dir, 'fahinex-desktop-macos-universal', 'macos');
    const linuxDir = path.join(dir, 'fahinex-desktop-linux-x64', 'appimage');
    fs.mkdirSync(winDir, { recursive: true });
    fs.mkdirSync(macDir, { recursive: true });
    fs.mkdirSync(linuxDir, { recursive: true });

    fs.writeFileSync(path.join(winDir, 'Fahinex POS_0.1.0_x64-offline-setup.exe.sig'), 'SIG_OFFLINE\n');
    fs.writeFileSync(path.join(winDir, 'Fahinex POS_0.1.0_x64-setup.exe.sig'), 'SIG_WIN\n');
    fs.writeFileSync(path.join(macDir, 'Fahinex POS.app.tar.gz.sig'), 'SIG_MAC\n');
    fs.writeFileSync(path.join(linuxDir, 'Fahinex POS_0.1.0_amd64.AppImage.sig'), 'SIG_LINUX\n');

    const manifest = buildLatestJson({
      version: '0.1.0',
      notes: 'Fahinex POS 0.1.0',
      pubDate: '2027-01-01T00:00:00.000Z',
      artifactsDir: dir,
      releaseAssets: [
        {
          name: 'Fahinex.POS_0.1.0_x64-offline-setup.exe',
          url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS_0.1.0_x64-offline-setup.exe',
        },
        {
          name: 'Fahinex.POS_0.1.0_x64-setup.exe',
          url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS_0.1.0_x64-setup.exe',
        },
        {
          name: 'Fahinex.POS.app.tar.gz',
          url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS.app.tar.gz',
        },
        {
          name: 'Fahinex.POS_0.1.0_amd64.AppImage',
          url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS_0.1.0_amd64.AppImage',
        },
      ],
    });

    assert.equal(manifest.version, '0.1.0');
    assert.equal(manifest.notes, 'Fahinex POS 0.1.0');
    assert.equal(manifest.pub_date, '2027-01-01T00:00:00.000Z');
    assert.deepEqual(manifest.platforms['windows-x86_64'], {
      signature: 'SIG_WIN',
      url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS_0.1.0_x64-setup.exe',
    });
    assert.deepEqual(manifest.platforms['darwin-aarch64'], {
      signature: 'SIG_MAC',
      url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS.app.tar.gz',
    });
    assert.deepEqual(manifest.platforms['darwin-x86_64'], {
      signature: 'SIG_MAC',
      url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS.app.tar.gz',
    });
    assert.deepEqual(manifest.platforms['linux-x86_64'], {
      signature: 'SIG_LINUX',
      url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS_0.1.0_amd64.AppImage',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('returns empty platforms safely when no signatures exist', () => {
  const dir = makeTempDir();
  try {
    const manifest = buildLatestJson({
      version: '0.1.0',
      artifactsDir: dir,
      releaseAssets: [
        {
          name: 'Fahinex.POS_0.1.0_x64-setup.exe',
          url: 'https://github.com/org/repo/releases/download/desktop-v0.1.0/Fahinex.POS_0.1.0_x64-setup.exe',
        },
      ],
    });

    assert.deepEqual(manifest.platforms, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
