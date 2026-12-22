import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github/workflows');
const CI_WORKFLOW = path.join(WORKFLOWS_DIR, 'ci.yml');
const GATE_FIXTURE_DIR = path.join(REPO_ROOT, '.github/fixtures/trivy-gate');
const TRIVY_ACTION = /uses: aquasecurity\/trivy-action@[0-9a-f]{40}(?:\s|$)/;
const ARM64_TRIVY_IGNORE = '.github/trivyignore-arm64.yaml';
const ARM64_TRIVY_IGNORE_PATH = path.join(REPO_ROOT, ARM64_TRIVY_IGNORE);
const ARM64_TRIVY_IGNORE_IDS = [
  'CVE-2026-11822',
  'CVE-2026-11824',
  'CVE-2026-119373',
  'CVE-2026-119374',
  'CVE-2026-119379',
  'CVE-2026-124747',
  'CVE-2026-38754'
];

function indentation(line) {
  return line.match(/^ */)[0].length;
}

function getJob(workflow, jobId) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobId}:`);
  assert.notEqual(start, -1, `job ${jobId} is missing`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function getStep(jobBlock, name) {
  const lines = jobBlock.split('\n');
  const start = lines.findIndex((line) => line === `      - name: ${name}`);
  assert.notEqual(start, -1, `step "${name}" is missing`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^      - name: /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function getWithInputs(stepBlock) {
  const lines = stepBlock.split('\n');
  const withIndex = lines.findIndex((line) => line === '        with:');
  if (withIndex === -1) {
    return {};
  }
  const inputs = {};
  for (let i = withIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      continue;
    }
    if (indentation(line) <= 8) {
      break;
    }
    const match = line.match(/^          ([A-Za-z0-9-]+):\s*(.*)$/);
    assert.ok(match, `unexpected "with" line: ${line}`);
    let value = match[2].trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    inputs[match[1]] = value;
  }
  return inputs;
}

function getIfLines(stepBlock) {
  return stepBlock
    .split('\n')
    .filter((line) => /^        if:/.test(line))
    .map((line) => line.replace(/^        if:\s*/, ''));
}

function assertStrictTrivyInputs(stepBlock, expected) {
  assert.match(stepBlock, TRIVY_ACTION);
  assert.deepEqual(getWithInputs(stepBlock), {
    'image-ref': expected.imageRef,
    format: expected.format,
    ...(expected.output ? { output: expected.output } : {}),
    ...(expected.trivyignores ? { trivyignores: expected.trivyignores } : {}),
    'exit-code': '1',
    'ignore-unfixed': 'true',
    'vuln-type': 'os,library',
    severity: 'CRITICAL,HIGH'
  });
}

async function listRepoFiles(dir, files = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (['.git', 'node_modules', 'build', '.svelte-kit'].includes(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listRepoFiles(fullPath, files);
    } else {
      files.push(path.relative(REPO_ROOT, fullPath));
    }
  }
  return files;
}

test('CI builds arm64 natively and scans it with the strict Trivy gate', async () => {
  const workflow = await fs.readFile(CI_WORKFLOW, 'utf8');
  const arm64Job = getJob(workflow, 'image-arm64');
  assert.match(arm64Job, /^    runs-on: ubuntu-24\.04-arm$/m);
  assert.match(arm64Job, /--platform linux\/arm64/);
  assert.match(arm64Job, /if \[ "\$arch" != "aarch64" \]/);

  const imageJob = getJob(workflow, 'image');
  assert.match(imageJob, /^      - image-arm64$/m);
  assert.match(imageJob, /--override-arch arm64/);
  assert.match(imageJob, /docker-daemon:nanomail:ci-arm64/);
  assert.match(imageJob, /\[ "\$arm64_arch" != "arm64" \]/);

  for (const [name, imageRef, trivyignores] of [
    ['Scan amd64 image for vulnerabilities', 'nanomail:ci-amd64'],
    ['Scan arm64 image for vulnerabilities', 'nanomail:ci-arm64', ARM64_TRIVY_IGNORE]
  ]) {
    const step = getStep(imageJob, name);
    assertStrictTrivyInputs(step, { imageRef, format: 'table', trivyignores });
    assert.doesNotMatch(step, /^\s+continue-on-error:/m, `${name} must not ignore scan failures`);
    assert.equal(getIfLines(step).length, 0, `${name} must always run on this job`);
  }
});

test('CI runs the full smoke test on the amd64 and arm64 images', async () => {
  const workflow = await fs.readFile(CI_WORKFLOW, 'utf8');
  const imageJob = getJob(workflow, 'image');
  const arm64Job = getJob(workflow, 'image-arm64');

  const loadStep = getStep(arm64Job, 'Load linux/arm64 image for smoke test');
  assert.match(loadStep, /skopeo copy --override-os linux --override-arch arm64/);
  assert.match(loadStep, /docker-daemon:nanomail:ci-arm64/);
  assert.match(loadStep, /\[ "\$arm64_arch" != "arm64" \]/);

  for (const [job, name, imageRef, arch] of [
    [imageJob, 'Run smoke test on the amd64 image', 'nanomail:ci-amd64', 'amd64'],
    [arm64Job, 'Run smoke test on the arm64 image', 'nanomail:ci-arm64', 'arm64']
  ]) {
    const step = getStep(job, name);
    assert.match(step, new RegExp(`^          NANOMAIL_SMOKE_IMAGE: ${imageRef}$`, 'm'));
    assert.match(step, new RegExp(`^          NANOMAIL_SMOKE_ARCH: ${arch}$`, 'm'));
    assert.match(step, /^        run: \.\/scripts\/smoke-test\.sh$/m);
  }

  const arm64Smoke = arm64Job.indexOf('      - name: Run smoke test on the arm64 image');
  const upload = arm64Job.indexOf('      - name: Upload linux/arm64 image archive');
  const build = arm64Job.indexOf('      - name: Build linux/arm64 Docker image archive');
  assert.ok(build >= 0 && build < upload && upload < arm64Smoke, 'the arm64 smoke test must run after the archive is built');
  assert.match(imageJob, /^      - image-arm64$/m, 'the publish job must wait for the arm64 smoke test');
});

test('CI has an arm64 Trivy gate test that must fail on a fixable finding', async () => {
  const workflow = await fs.readFile(CI_WORKFLOW, 'utf8');
  const imageJob = getJob(workflow, 'image');

  const buildStep = getStep(imageJob, 'Build vulnerable arm64 image for Trivy gate test');
  assert.match(buildStep, /docker buildx build/);
  assert.match(buildStep, /--platform linux\/arm64/);
  assert.match(buildStep, /--tag nanomail:trivy-gate-arm64/);
  assert.match(buildStep, /--load/);
  assert.match(buildStep, /\.github\/fixtures\/trivy-gate/);
  assert.match(buildStep, /if \[ "\$arch" != "arm64" \]/);

  const gateStep = getStep(imageJob, 'Confirm strict scan rejects a vulnerable arm64 test image');
  assert.match(gateStep, /^        id: trivy-gate$/m);
  assert.match(gateStep, /^        continue-on-error: true$/m);
  assertStrictTrivyInputs(gateStep, {
    imageRef: 'nanomail:trivy-gate-arm64',
    format: 'json',
    output: 'trivy-gate-test.json'
  });

  const verifyStep = getStep(imageJob, 'Verify the Trivy gate failed on the vulnerable arm64 test image');
  assert.match(verifyStep, /steps\.trivy-gate\.outcome/);
  assert.match(verifyStep, /!= "failure"/);
  assert.match(verifyStep, /trivy-gate-test\.json/);
  assert.match(verifyStep, /FixedVersion/);
  assert.match(verifyStep, /Severity == "HIGH" or \.Severity == "CRITICAL"/);

  const dockerfile = await fs.readFile(path.join(GATE_FIXTURE_DIR, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^FROM scratch$/m);
  assert.match(dockerfile, /^COPY os-release \/etc\/os-release$/m);
  assert.match(dockerfile, /^COPY alpine-release \/etc\/alpine-release$/m);
  assert.match(dockerfile, /^COPY installed \/lib\/apk\/db\/installed$/m);

  const installed = await fs.readFile(path.join(GATE_FIXTURE_DIR, 'installed'), 'utf8');
  assert.match(installed, /^P:busybox$/m);
  assert.match(installed, /^V:1\.37\.0-r20$/m);
  assert.match(installed, /^P:busybox-binsh$/m);
  assert.match(installed, /^P:ssl_client$/m);

  const osRelease = await fs.readFile(path.join(GATE_FIXTURE_DIR, 'os-release'), 'utf8');
  assert.match(osRelease, /^ID=alpine$/m);
  assert.match(osRelease, /^VERSION_ID=3\.22\.0$/m);
  const alpineRelease = await fs.readFile(path.join(GATE_FIXTURE_DIR, 'alpine-release'), 'utf8');
  assert.equal(alpineRelease.trim(), '3.22.0');
});

test('CI keeps scans ahead of publish and does not ignore scan failures', async () => {
  const workflow = await fs.readFile(CI_WORKFLOW, 'utf8');
  const imageJob = getJob(workflow, 'image');

  const orderedSteps = [
    'Scan amd64 image for vulnerabilities',
    'Scan arm64 image for vulnerabilities',
    'Build vulnerable arm64 image for Trivy gate test',
    'Confirm strict scan rejects a vulnerable arm64 test image',
    'Verify the Trivy gate failed on the vulnerable arm64 test image',
    'Run smoke test on the amd64 image',
    'Verify the tested images are unchanged',
    'Start temporary local registry for publish preflight',
    'Test publish logic against the local registry',
    'Log in to GitHub Container Registry',
    'Publish the tested multi-architecture image'
  ];
  let previousPosition = -1;
  for (const name of orderedSteps) {
    const position = imageJob.indexOf(`      - name: ${name}`);
    assert.ok(position > previousPosition, `${name} is missing or out of order`);
    previousPosition = position;
  }

  for (const name of [
    'Scan amd64 image for vulnerabilities',
    'Scan arm64 image for vulnerabilities',
    'Verify the tested images are unchanged',
    'Start temporary local registry for publish preflight',
    'Test publish logic against the local registry',
    'Log in to GitHub Container Registry',
    'Publish the tested multi-architecture image'
  ]) {
    const step = getStep(imageJob, name);
    assert.doesNotMatch(step, /^\s+continue-on-error:/m, `${name} must not ignore failures`);
    for (const condition of getIfLines(step)) {
      assert.doesNotMatch(
        condition,
        /\b(always|failure|cancelled)\(\)/,
        `${name} must not run after an earlier step fails`
      );
    }
  }
});

test('CI limits the arm64 Trivy exception to busybox and sqlite-libs findings and expires it automatically', async () => {
  const workflow = await fs.readFile(CI_WORKFLOW, 'utf8');
  const imageJob = getJob(workflow, 'image');

  assert.equal(
    getWithInputs(getStep(imageJob, 'Scan arm64 image for vulnerabilities')).trivyignores,
    ARM64_TRIVY_IGNORE
  );

  for (const name of [
    'Scan amd64 image for vulnerabilities',
    'Confirm strict scan rejects a vulnerable arm64 test image'
  ]) {
    const step = getStep(imageJob, name);
    assert.doesNotMatch(
      step,
      /trivyignore|ignorefile|ignore-policy/i,
      `${name} must not use a Trivy ignore file`
    );
  }

  const ignoreSettings = workflow
    .split('\n')
    .filter((line) => /trivyignore|ignorefile|ignore-policy/i.test(line))
    .map((line) => line.trim());
  assert.deepEqual(
    ignoreSettings,
    [`trivyignores: ${ARM64_TRIVY_IGNORE}`],
    'only the arm64 scan step may use the temporary ignore file'
  );

  for (const name of await fs.readdir(WORKFLOWS_DIR)) {
    if (name === 'ci.yml') {
      continue;
    }
    const content = await fs.readFile(path.join(WORKFLOWS_DIR, name), 'utf8');
    assert.doesNotMatch(content, /trivyignore|ignorefile|ignore-policy/i, `${name} must not ignore findings`);
  }

  const files = await listRepoFiles(REPO_ROOT);
  const unexpectedIgnoreFiles = files.filter((file) => {
    const base = path.basename(file);
    return /trivyignore/i.test(base) && file !== ARM64_TRIVY_IGNORE;
  });
  assert.deepEqual(unexpectedIgnoreFiles, [], 'only the arm64 YAML ignore file may exist');

  const forbidden = files.filter((file) => {
    const base = path.basename(file);
    return /^\.?trivyignore(\.ya?ml)?$/i.test(base) || /^trivy\.ya?ml$/i.test(base);
  });
  assert.deepEqual(forbidden, [], 'Trivy ignore or config files weaken the scan gate');

  const ignoreContent = await fs.readFile(ARM64_TRIVY_IGNORE_PATH, 'utf8');
  assert.match(ignoreContent, /^vulnerabilities:\s*$/m);
  const entries = ignoreContent.split(/^  - id: /m).slice(1);
  const ids = entries.map((entry) => entry.split('\n')[0].trim()).sort();
  assert.deepEqual(ids, [...ARM64_TRIVY_IGNORE_IDS].sort());

  for (const entry of entries) {
    const [idLine, ...lines] = entry.split('\n');
    const id = idLine.trim();
    const body = lines.join('\n');
    assert.match(id, /^CVE-\d{4}-\d+$/, `invalid vulnerability ID: ${id}`);
    assert.match(body, /^    statement: \S.+$/m, `${id} must have a statement`);
    const expiry = body.match(/^    expired_at: (\d{4}-\d{2}-\d{2})$/m);
    assert.ok(expiry, `${id} must have an expired_at date`);
    const [year, month, day] = expiry[1].split('-').map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    assert.equal(parsed.toISOString().slice(0, 10), expiry[1], `${id} expired_at must be a valid date`);
  }
});
