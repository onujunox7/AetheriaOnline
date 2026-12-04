'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

// FFmpeg 8 exposes Theora speed_level for CPU-constrained video encoding.
const RELEASE = 'autobuild-2026-12-03-12-48';
const VERSION = 'n8.1.4';
const ASSETS = {
  x64: { platform: 'linux64', sha256: '2dbce42648845a3c2f6907208a95b85e2e53eb1665ecd3fce2af1bcf8f7ca19f' },
  arm64: { platform: 'linuxarm64', sha256: 'bc5fb8d961125fa7644125619a868c4c4462655c62b1f4387003c614692b69aa' }
};
const DIRECTORY = path.join(__dirname, 'node_modules', '.aetheria-tv');
const BINARY = path.join(DIRECTORY, 'ffmpeg');

function getEncoder() {
  if (process.platform === 'linux' && fs.existsSync(BINARY)) return { file: BINARY, fast: true };
  const file = require('ffmpeg-static');
  if (!file || !fs.existsSync(file)) throw new Error('Instale as dependências de vídeo do servidor.');
  return { file, fast: false };
}

async function checksum(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function install() {
  if (process.platform !== 'linux') return false;
  const asset = ASSETS[process.arch];
  if (!asset) throw new Error('Arquitetura sem encoder de vídeo compatível.');
  const manifest = path.join(DIRECTORY, 'source.json');
  try {
    const info = JSON.parse(await fs.promises.readFile(manifest, 'utf8'));
    if (info.release === RELEASE && info.archiveSha256 === asset.sha256 && await checksum(BINARY) === info.binarySha256) return false;
  } catch { }
  await fs.promises.mkdir(DIRECTORY, { recursive: true });
  const job = await fs.promises.mkdtemp(path.join(DIRECTORY, 'install-'));
  const name = 'ffmpeg-' + VERSION + '-' + asset.platform + '-lgpl-8.1';
  const url = 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/' + RELEASE + '/' + name + '.tar.xz';
  let output;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
    if (!response.ok || !response.body) throw new Error('Download do encoder de vídeo falhou (HTTP ' + response.status + ').');
    const archive = path.join(job, 'encoder.tar.xz');
    output = await fs.promises.open(archive, 'wx');
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 160 * 1024 * 1024) throw new Error('Encoder de vídeo ultrapassou o tamanho permitido.');
      hash.update(chunk);
      await output.writeFile(chunk);
    }
    await output.close();
    output = null;
    if (hash.digest('hex') !== asset.sha256) throw new Error('Checksum inválido do encoder de vídeo.');
    await promisify(execFile)('tar', ['-xJf', archive, '--strip-components=2', '-C', job, name + '/bin/ffmpeg'], { timeout: 180000, windowsHide: true });
    const extracted = path.join(job, 'ffmpeg');
    await fs.promises.chmod(extracted, 0o755);
    const { stdout } = await promisify(execFile)(extracted, ['-hide_banner', '-h', 'encoder=libtheora'], { timeout: 15000, windowsHide: true });
    if (!stdout.includes('speed_level')) throw new Error('Encoder de vídeo sem modo rápido Theora.');
    const binarySha256 = await checksum(extracted);
    await fs.promises.rename(extracted, BINARY);
    const data = { release: RELEASE, source: url, license: 'LGPL-2.1-or-later', archiveSha256: asset.sha256, binarySha256 };
    await fs.promises.writeFile(manifest + '.tmp', JSON.stringify(data));
    await fs.promises.rename(manifest + '.tmp', manifest);
    return true;
  } finally {
    if (output) await output.close();
    if (path.dirname(job) === DIRECTORY && path.basename(job).startsWith('install-')) {
      await fs.promises.rm(job, { recursive: true, force: true });
    }
  }
}

module.exports = { getEncoder, install };

if (require.main === module) {
  install().then(changed => {
    if (changed) console.log('Encoder rápido de vídeo instalado.');
  }).catch(error => {
    // The accelerated encoder is optional. A removed upstream release must
    // not stop the multiplayer server from deploying.
    console.warn('Encoder rápido indisponível: ' + error.message);
    try {
      const fallback = getEncoder();
      console.warn('Televisão: usando encoder ' + (fallback.fast ? 'já instalado' : 'FFmpeg padrão') + '.');
    } catch (fallbackError) {
      console.warn('Televisão indisponível até instalar FFmpeg: ' + fallbackError.message);
    }
  });
}
