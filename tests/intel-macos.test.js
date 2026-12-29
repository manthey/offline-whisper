// End-to-end check of the Intel macOS download path fixed in issue #73: the
// asset the plugin requests on x86_64 Macs must resolve in the binary
// provider's release, download, match its published checksum, extract, and
// contain a runnable whisper-cli. The Accelerate build is CPU-only, so on
// macOS the test also executes it - on Apple Silicon that goes through
// Rosetta, which is as close to real Intel hardware as CI gets.
const { getPlatformInfo, getLatestReleaseUrl, downloadFile, extractZip } = require('../src/desktop-transcriber.js');

globalThis.require = require;

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin';
// Ground truth for the jfk.wav sample bundled with whisper.cpp distributions.
const EXPECTED_PHRASE = /fellow\s+americans/i;

// Runs fn while the process reports the platform and architecture the plugin
// sees on an Intel Mac, so the archive pattern under test is the one the
// production code actually requests there.
function withIntelMacPlatform(fn) {
  const savedPlatform = process.platform;
  const savedArch = process.arch;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'arch', { value: 'x64' });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: savedPlatform });
    Object.defineProperty(process, 'arch', { value: savedArch });
  }
}

function findFile(dir, name) {
  if (!fs.existsSync(dir)) {
    return null;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(fullPath, name);
      if (found) {
        return found;
      }
    } else if (entry.name === name) {
      return fullPath;
    }
  }
  return null;
}

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// Returns true when x86_64 binaries can run. GitHub's macOS runners ship with
// Rosetta preinstalled; the sudo attempt covers images without it and fails
// fast elsewhere (sudo -n never prompts for a password).
function x86_64Executable() {
  if (spawnSync('arch', ['-x86_64', '/usr/bin/true'], { stdio: 'ignore' }).status === 0) {
    return true;
  }
  for (const prefix of [[], ['sudo', '-n']]) {
    const result = spawnSync([...prefix, 'softwareupdate', '--install-rosetta', '--agree-to-license'], {
      stdio: 'ignore',
    });
    if (result.status === 0 && spawnSync('arch', ['-x86_64', '/usr/bin/true'], { stdio: 'ignore' }).status === 0) {
      return true;
    }
  }
  return false;
}

describe('Intel Mac binary path (issue #73)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-intel-macos-'));
  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  let extractedDir;
  let whisperCliPath;

  test('resolves, downloads, and verifies the Accelerate asset the plugin requests on Intel Macs', async () => {
    const platformInfo = withIntelMacPlatform(() => getPlatformInfo(false));
    expect(platformInfo.archivePattern).toBe('whisper-cpp-v1.8.2-macos-x86_64-accelerate.zip');

    // The plugin's own release-resolution logic, which produced the error
    // in issue #73 when the requested asset did not exist.
    const url = await getLatestReleaseUrl(platformInfo.archivePattern, platformInfo.repo);
    const zipPath = path.join(tempRoot, platformInfo.archivePattern);
    await downloadFile(url, zipPath, undefined, 3, 2000);
    expect(fs.statSync(zipPath).size).toBeGreaterThan(1000000);

    const checksumPath = zipPath + '.sha256';
    await downloadFile(url + '.sha256', checksumPath, undefined, 3, 2000);
    const published = fs.readFileSync(checksumPath, 'utf8').trim().split(/\s+/)[0];
    expect(sha256(zipPath)).toBe(published);

    extractedDir = path.join(tempRoot, 'extracted');
    fs.mkdirSync(extractedDir, { recursive: true });
    await extractZip(zipPath, extractedDir, process.platform);
    whisperCliPath = findFile(extractedDir, 'whisper-cli');
    expect(whisperCliPath).toBeTruthy();
  }, 300000);

  test('the extracted whisper-cli is a Mach-O x86_64 executable', () => {
    expect(whisperCliPath).toBeTruthy();
    const header = fs.readFileSync(whisperCliPath).subarray(0, 8);
    // 64-bit Mach-O magic (feedfacf) followed by the x86_64 CPU type.
    expect([...header]).toEqual([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]);
  });

  test('the CPU build transcribes the bundled sample on macOS (via Rosetta on Apple Silicon)', async () => {
    if (process.platform !== 'darwin') {
      console.warn('Skipping Intel binary execution: the macOS binary only runs on macOS');
      return;
    }
    if (!x86_64Executable()) {
      console.warn('Skipping Intel binary execution: Rosetta is unavailable');
      return;
    }
    const modelPath = path.join(tempRoot, 'ggml-tiny.en.bin');
    await downloadFile(MODEL_URL, modelPath, undefined, 3, 5000);
    const samplePath = findFile(extractedDir, 'jfk.wav');
    expect(samplePath).toBeTruthy();

    const output = await new Promise((resolve, reject) => {
      const proc = spawn(whisperCliPath, ['-m', modelPath, '-f', samplePath]);
      let text = '';
      proc.stdout.on('data', (chunk) => (text += chunk));
      proc.stderr.on('data', (chunk) => (text += chunk));
      proc.on('error', reject);
      proc.on('close', (code) => resolve({ code, text }));
    });
    expect(output.code).toBe(0);
    expect(output.text).toMatch(EXPECTED_PHRASE);
  }, 900000);
});
