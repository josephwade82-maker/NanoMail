import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/merge-oci-archives.sh');

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

async function writeBlob(layout, content) {
  const hex = sha256Hex(content);
  const file = path.join(layout, 'blobs', 'sha256', hex);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return { digest: `sha256:${hex}`, size: Buffer.byteLength(content) };
}

async function createOciArchive(t, name, platform, { nested = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-oci-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const layout = path.join(root, 'layout');
  await fs.mkdir(layout);
  await fs.writeFile(path.join(layout, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}\n');

  const configDesc = await writeBlob(
    layout,
    JSON.stringify({ architecture: platform.architecture, os: platform.os })
  );
  const layerDesc = await writeBlob(layout, `layer data for ${platform.architecture}\n`);
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', ...configDesc },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar', ...layerDesc }]
  });
  const manifestDesc = await writeBlob(layout, manifest);
  const imageDescriptor = {
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    ...manifestDesc,
    platform
  };

  let index;
  if (nested) {
    const innerDesc = await writeBlob(
      layout,
      JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [imageDescriptor]
      })
    );
    index = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [{ mediaType: 'application/vnd.oci.image.index.v1+json', ...innerDesc }]
    };
  } else {
    index = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [imageDescriptor]
    };
  }
  await fs.writeFile(path.join(layout, 'index.json'), JSON.stringify(index));

  // Buildx archives can contain read-only blob files and directories.
  const blobDir = path.join(layout, 'blobs', 'sha256');
  const blobNames = await fs.readdir(blobDir);
  for (const blobName of blobNames) {
    await fs.chmod(path.join(blobDir, blobName), 0o444);
  }
  await fs.chmod(blobDir, 0o555);

  const archive = path.join(root, `${name}.tar`);
  let tar;
  try {
    tar = spawnSync('tar', ['-cf', archive, '-C', layout, 'oci-layout', 'index.json', 'blobs'], {
      encoding: 'utf8'
    });
  } finally {
    await fs.chmod(blobDir, 0o755);
    for (const blobName of blobNames) {
      await fs.chmod(path.join(blobDir, blobName), 0o644);
    }
  }
  assert.equal(tar.status, 0, tar.stderr);
  return {
    archive,
    manifestDigest: manifestDesc.digest,
    configDigest: configDesc.digest,
    layerDigest: layerDesc.digest
  };
}

function readArchiveFile(archive, file) {
  const result = spawnSync('tar', ['-xOf', archive, file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function listArchive(archive) {
  const result = spawnSync('tar', ['-tf', archive], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(Boolean);
}

function readMergedPlatformIndex(archive) {
  const top = JSON.parse(readArchiveFile(archive, 'index.json'));
  assert.equal(top.manifests.length, 1, 'expected one top-level OCI image descriptor');
  const descriptor = top.manifests[0];
  assert.equal(descriptor.mediaType, 'application/vnd.oci.image.index.v1+json');
  assert.equal(descriptor.platform, undefined);
  const content = readArchiveFile(
    archive,
    `blobs/sha256/${descriptor.digest.slice('sha256:'.length)}`
  );
  assert.equal(Buffer.byteLength(content), descriptor.size);
  assert.equal(`sha256:${sha256Hex(content)}`, descriptor.digest);
  return JSON.parse(content);
}

function runMerge(output, inputs) {
  return spawnSync('sh', [SCRIPT_PATH, output, ...inputs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 20000
  });
}

test('merge keeps linux/amd64 and linux/arm64 manifest digests and blobs', async (t) => {
  const amd64 = await createOciArchive(t, 'amd64', { os: 'linux', architecture: 'amd64' });
  const arm64 = await createOciArchive(t, 'arm64', { os: 'linux', architecture: 'arm64' });
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-oci-out-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const output = path.join(outputDir, 'nanomail-image.tar');

  const result = runMerge(output, [amd64.archive, arm64.archive]);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);

  const index = readMergedPlatformIndex(output);
  assert.equal(index.manifests.length, 2);
  const byArch = Object.fromEntries(
    index.manifests.map((descriptor) => [descriptor.platform.architecture, descriptor])
  );
  assert.equal(byArch.amd64.digest, amd64.manifestDigest);
  assert.equal(byArch.arm64.digest, arm64.manifestDigest);
  assert.equal(byArch.amd64.platform.os, 'linux');
  assert.equal(byArch.arm64.platform.os, 'linux');

  const entries = listArchive(output);
  for (const digest of [
    amd64.manifestDigest,
    amd64.configDigest,
    amd64.layerDigest,
    arm64.manifestDigest,
    arm64.configDigest,
    arm64.layerDigest
  ]) {
    assert.ok(entries.includes(`blobs/sha256/${digest.slice('sha256:'.length)}`), `missing ${digest}`);
  }
  assert.ok(entries.includes('oci-layout'));
});

test('merge flattens a nested OCI index and keeps the platform digest', async (t) => {
  const amd64 = await createOciArchive(t, 'amd64', { os: 'linux', architecture: 'amd64' });
  const arm64 = await createOciArchive(
    t,
    'arm64',
    { os: 'linux', architecture: 'arm64' },
    { nested: true }
  );
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-oci-out-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const output = path.join(outputDir, 'nanomail-image.tar');

  const result = runMerge(output, [amd64.archive, arm64.archive]);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);

  const index = readMergedPlatformIndex(output);
  assert.equal(index.manifests.length, 2);
  const arm64Descriptor = index.manifests.find(
    (descriptor) => descriptor.platform.architecture === 'arm64'
  );
  assert.equal(arm64Descriptor.digest, arm64.manifestDigest);
  assert.ok(
    listArchive(output).includes(`blobs/sha256/${arm64.configDigest.slice('sha256:'.length)}`)
  );
});

test('merge rejects a missing platform or duplicate platform', async (t) => {
  const amd64 = await createOciArchive(t, 'amd64', { os: 'linux', architecture: 'amd64' });
  const arm64 = await createOciArchive(t, 'arm64', { os: 'linux', architecture: 'arm64' });
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-oci-out-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const output = path.join(outputDir, 'nanomail-image.tar');

  const duplicate = runMerge(output, [amd64.archive, amd64.archive]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /expected exactly one linux\/amd64 and one linux\/arm64/);

  const invalid = runMerge(output, [amd64.archive, amd64.archive, arm64.archive]);
  assert.notEqual(invalid.status, 0);
});
