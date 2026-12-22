import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/smoke-test.sh');

async function createDockerStub(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-smoke-test-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const binDir = path.join(root, 'bin');
  const logPath = path.join(root, 'docker.log');
  await fs.mkdir(binDir);

  const dockerStub = `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$1" in
  compose)
    printf 'COMPOSE_IMAGE=%s\\n' "\${NANOMAIL_IMAGE:-}" >> "$DOCKER_LOG"
    exit 0
    ;;
  build|info|exec)
    exit 0
    ;;
  image)
    if [ "$2" = "inspect" ] && [ "$3" = "--format" ] && [ "$4" = "{{.Architecture}}" ]; then
      printf '%s\\n' "\${SMOKE_STUB_IMAGE_ARCH:-amd64}"
    fi
    exit 0
    ;;
  inspect)
    if [ "$2" = "--format" ]; then
      printf 'running\\n'
    fi
    exit 0
    ;;
esac
exit 0
`;
  await fs.writeFile(path.join(binDir, 'docker'), dockerStub, { mode: 0o755 });
  return { binDir, logPath };
}

function spawnSmokeTest(stub, overrides = {}) {
  const env = {
    ...process.env,
    NANOMAIL_SMOKE_KEEP: '0',
    NANOMAIL_SMOKE_TIMEOUT: '5',
    PATH: `${stub.binDir}:${process.env.PATH}`,
    DOCKER_LOG: stub.logPath,
    ...overrides
  };
  for (const name of ['NANOMAIL_SMOKE_IMAGE', 'NANOMAIL_SMOKE_ARCH']) {
    if (!(name in overrides)) {
      delete env[name];
    }
  }

  return spawnSync('sh', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 20000
  });
}

function runSmokeTest(stub, overrides = {}) {
  const result = spawnSmokeTest(stub, overrides);
  assert.equal(result.error, undefined, `smoke test spawned an error: ${result.error?.message}`);
  assert.equal(result.status, 0, `smoke test failed:\n${result.stderr}`);
  return result;
}

async function readDockerCalls(stub) {
  const log = await fs.readFile(stub.logPath, 'utf8');
  return log.split('\n').filter(Boolean);
}

test('smoke test uses NANOMAIL_SMOKE_IMAGE without building or removing it', async (t) => {
  const stub = await createDockerStub(t);
  const image = 'ghcr.io/example/nanomail:prebuilt';

  runSmokeTest(stub, { NANOMAIL_SMOKE_IMAGE: image });
  const calls = await readDockerCalls(stub);

  assert.ok(calls.includes(`image inspect ${image}`), 'the supplied image was not inspected');
  assert.ok(calls.includes(`COMPOSE_IMAGE=${image}`), 'Compose did not use the supplied image');
  assert.equal(calls.some((line) => line.startsWith('build ')), false, 'the supplied image was built');
  assert.equal(calls.some((line) => line.startsWith('image rm ')), false, 'an image was removed');
});

test('smoke test builds and removes its own image without NANOMAIL_SMOKE_IMAGE', async (t) => {
  const stub = await createDockerStub(t);

  runSmokeTest(stub);
  const calls = await readDockerCalls(stub);

  assert.equal(calls.some((line) => line.startsWith('image inspect ')), false, 'the script inspected a prebuilt image');
  const buildCalls = calls.filter((line) => line.startsWith('build '));
  assert.equal(buildCalls.length, 1, 'the script did not build exactly one image');
  const image = buildCalls[0].split(' ')[2];
  assert.match(image, /^nanomail:smoke-\d+-\d+$/);
  assert.ok(calls.includes(`COMPOSE_IMAGE=${image}`), 'Compose did not use the built image');
  assert.equal(calls.filter((line) => line === `image rm ${image}`).length, 1, 'the built image was not removed exactly once');
});

test('smoke test checks the requested image architecture', async (t) => {
  const stub = await createDockerStub(t);
  const image = 'nanomail:arm64';

  const result = runSmokeTest(stub, {
    NANOMAIL_SMOKE_IMAGE: image,
    NANOMAIL_SMOKE_ARCH: 'arm64',
    SMOKE_STUB_IMAGE_ARCH: 'arm64'
  });
  const calls = await readDockerCalls(stub);

  assert.ok(
    calls.includes(`image inspect --format {{.Architecture}} ${image}`),
    'the script did not inspect the image architecture'
  );
  assert.match(result.stdout, new RegExp(`== Image ${image} has architecture arm64`));
  assert.ok(calls.includes(`COMPOSE_IMAGE=${image}`), 'Compose did not use the arm64 image');
});

test('smoke test rejects a prebuilt image with the wrong architecture', async (t) => {
  const stub = await createDockerStub(t);
  const image = 'nanomail:amd64';

  const result = spawnSmokeTest(stub, {
    NANOMAIL_SMOKE_IMAGE: image,
    NANOMAIL_SMOKE_ARCH: 'arm64',
    SMOKE_STUB_IMAGE_ARCH: 'amd64'
  });
  const calls = await readDockerCalls(stub);

  assert.equal(result.error, undefined, `smoke test spawned an error: ${result.error?.message}`);
  assert.equal(result.status, 2, `smoke test did not reject the wrong architecture:\n${result.stderr}`);
  assert.match(result.stderr, /image nanomail:amd64 architecture is amd64, expected arm64/);
  assert.equal(calls.some((line) => line.startsWith('compose -p ')), false, 'the smoke test started Compose');
  assert.equal(calls.some((line) => line.startsWith('image rm ')), false, 'the smoke test removed a prebuilt image');
});

test('smoke test rejects an invalid NANOMAIL_SMOKE_ARCH value', async (t) => {
  const stub = await createDockerStub(t);

  const result = spawnSmokeTest(stub, {
    NANOMAIL_SMOKE_IMAGE: 'nanomail:prebuilt',
    NANOMAIL_SMOKE_ARCH: 'riscv64'
  });

  assert.equal(result.status, 2, `smoke test did not reject the invalid architecture:\n${result.stderr}`);
  assert.match(result.stderr, /NANOMAIL_SMOKE_ARCH must be amd64 or arm64/);
});

test('smoke test requires NANOMAIL_SMOKE_IMAGE when NANOMAIL_SMOKE_ARCH is set', async (t) => {
  const stub = await createDockerStub(t);

  const result = spawnSmokeTest(stub, { NANOMAIL_SMOKE_ARCH: 'arm64' });

  assert.equal(result.status, 2, `smoke test did not require an image:\n${result.stderr}`);
  assert.match(result.stderr, /NANOMAIL_SMOKE_ARCH requires NANOMAIL_SMOKE_IMAGE/);
});
