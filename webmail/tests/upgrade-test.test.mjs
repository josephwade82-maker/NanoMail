import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/upgrade-test.sh');
const PREVIOUS_IMAGE = 'nanomail:published-amd64';
const NEW_IMAGE = 'nanomail:rebuild';

const DOCKER_STUB = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const imageIds = {
  '${PREVIOUS_IMAGE}': 'sha256:previous-image',
  '${NEW_IMAGE}': 'sha256:new-image'
};
const imageArchitectures = {
  '${PREVIOUS_IMAGE}': 'amd64',
  '${NEW_IMAGE}': 'amd64'
};
const logPath = process.env.DOCKER_LOG;
const statePath = process.env.DOCKER_STUB_STATE;
const argv = process.argv.slice(2);
let state = JSON.parse(fs.readFileSync(statePath, 'utf8'));

function fail(message) {
  process.stderr.write(message + '\\n');
  process.exit(1);
}
function saveState() {
  fs.writeFileSync(statePath, JSON.stringify(state));
}
function log(event) {
  fs.appendFileSync(logPath, JSON.stringify(event) + '\\n');
}
function imageId(image) {
  if (!(image in imageIds)) fail('unknown image: ' + image);
  return imageIds[image];
}

function runCompose(args) {
  let i = 0;
  while (args[i] === '-p' || args[i] === '-f') i += 2;
  const sub = args[i];
  const rest = args.slice(i + 1);

  if (sub === 'logs') {
    process.stderr.write('stub compose logs\\n');
    process.exit(0);
  }
  if (sub === 'version' || sub === 'down') {
    process.exit(0);
  }
  if (sub === 'up') {
    const name = process.env.NANOMAIL_CONTAINER_NAME;
    const image = process.env.NANOMAIL_IMAGE;
    const previous = state.containers[name] || { mail: {}, maps: [], scriptCopied: false };
    state.upCount += 1;
    state.containers[name] = Object.assign({}, previous, {
      id: 'container-instance-' + state.upCount,
      imageId: imageId(image)
    });
    saveState();
    process.exit(0);
  }
  if (sub !== 'exec') fail('unexpected compose subcommand: ' + sub);

  const name = process.env.NANOMAIL_CONTAINER_NAME;
  const container = state.containers[name];
  if (!container) fail('compose exec: missing container ' + name);
  let j = 0;
  while (rest[j] && rest[j].startsWith('-')) j++;
  if (rest[j++] !== 'mailserver') fail('unexpected compose service');
  if (rest[j] === 'env') j++;
  while (j < rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[j])) j++;
  const script = rest[j];
  const action = rest[j + 1];
  if (script !== '/tmp/nanomail-backup-restore.sh' && script !== '/usr/local/bin/backup-restore.sh') {
    fail('unexpected backup script: ' + script);
  }

  if (action === 'backup') {
    if (!container.scriptCopied) fail('backup called before the backup script copy');
    const tmp = fs.mkdtempSync(path.join(path.dirname(statePath), 'backup-'));
    const dataDir = path.join(tmp, 'data');
    for (const [mailPath, content] of Object.entries(container.mail)) {
      const file = path.join(dataDir, mailPath.replace(/^\\/+/, ''));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const tarPath = path.join(tmp, 'backup.tar.gz');
    const tar = spawnSync('tar', ['-czf', tarPath, '-C', dataDir, 'var'], { encoding: 'utf8' });
    if (tar.status !== 0) fail('stub tar failed: ' + tar.stderr);
    state.backup = { mail: Object.assign({}, container.mail), maps: container.maps.slice() };
    saveState();
    process.stdout.write(fs.readFileSync(tarPath));
    fs.rmSync(tmp, { recursive: true, force: true });
    log({ cmd: 'compose-exec', action: action, source: script });
    process.exit(0);
  }
  if (action === 'validate') {
    if (!state.backup) fail('validate called without a backup');
    log({ cmd: 'compose-exec', action: action, source: script });
    process.exit(0);
  }
  if (action === 'restore') {
    if (!state.backup) fail('restore called without a backup');
    container.mail = Object.assign({}, state.backup.mail);
    container.maps = state.backup.maps.slice();
    saveState();
    log({ cmd: 'compose-exec', action: action, source: script });
    process.exit(0);
  }
  fail('unexpected backup script action: ' + action);
}

function runInspect(rest) {
  if (rest[0] !== '--format') fail('unexpected inspect arguments');
  const format = rest[1];
  const container = state.containers[rest[2]];
  if (!container) process.exit(1);
  if (format.includes('.State.Status')) process.stdout.write('running\\n');
  else if (format.includes('.Image')) process.stdout.write(container.imageId + '\\n');
  else if (format.includes('.Id')) process.stdout.write(container.id + '\\n');
  else fail('unexpected inspect format: ' + format);
  process.exit(0);
}

function runExec(rest) {
  let i = 0;
  let user = null;
  while (rest[i] && rest[i].startsWith('-')) {
    if (rest[i] === '--user') {
      user = rest[i + 1];
      i += 2;
    } else {
      i++;
    }
  }
  const name = rest[i++];
  const args = rest.slice(i);
  const container = state.containers[name];
  if (!container) fail('exec: missing container ' + name);

  if (args[0] === 'wget') process.exit(0);
  if (args[0] === 'chmod') {
    if (!container.scriptCopied) fail('chmod called before the backup script copy');
    log({ cmd: 'exec', action: 'chmod', name: name, path: args[2] });
    process.exit(0);
  }
  if (args[0] === 'sha256sum') {
    process.stdout.write('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  ' + args[1] + '\\n');
    process.exit(0);
  }
  if (args[0] === 'cat') {
    const content = container.mail[args[1]];
    log({ cmd: 'exec', action: 'cat', user: user, name: name, path: args[1], present: content !== undefined, content: content });
    if (content === undefined) process.exit(1);
    process.stdout.write(content);
    process.exit(0);
  }
  if (args[0] === 'test') {
    const present = container.mail[args[2]] !== undefined;
    log({ cmd: 'exec', action: 'test-exists', name: name, path: args[2], present: present });
    process.exit(present ? 0 : 1);
  }
  if (args[0] !== 'env') fail('unexpected docker exec command: ' + args.join(' '));

  const env = {};
  let j = 1;
  while (j < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[j])) {
    const eq = args[j].indexOf('=');
    env[args[j].slice(0, eq)] = args[j].slice(eq + 1);
    j++;
  }
  const command = args.slice(j);
  if (command[0] === 'sh' && command[1] === '-s') {
    fs.readFileSync(0, 'utf8');
    const mailPath = '/var/mail/vmail/postmaster/new/' + env.SAMPLE_NAME;
    container.mail[mailPath] =
      'From: Upgrade Test <sender@example.com>\\r\\n' +
      'Subject: NanoMail upgrade sample ' + env.SAMPLE_NAME + '\\r\\n' +
      '\\r\\n' +
      'Sample mail from the NanoMail upgrade test ' + env.SAMPLE_NAME + '.\\r\\n';
    saveState();
    log({ cmd: 'exec', action: 'write-mail', name: name, sample: env.SAMPLE_NAME, path: mailPath });
    process.exit(0);
  }
  if (command[0] === 'sh' && command[1] === '-c') {
    if (command[2].includes('>> /var/lib/rspamd-maps')) {
      container.maps.push(env.MAP_ENTRY);
      saveState();
      log({ cmd: 'exec', action: 'add-map', name: name, entry: env.MAP_ENTRY });
      process.exit(0);
    }
    if (command[2].includes('grep -Fq')) {
      const present = container.maps.includes(env.MAP_ENTRY);
      log({ cmd: 'exec', action: 'has-map', name: name, entry: env.MAP_ENTRY, present: present });
      process.exit(present ? 0 : 1);
    }
  }
  fail('unexpected docker exec command: ' + args.join(' '));
}

const [cmd, ...rest] = argv;
if (cmd === 'info') {
  process.exit(0);
}
if (cmd === 'compose') {
  runCompose(rest);
}
if (cmd === 'image') {
  if (rest[0] !== 'inspect') fail('unexpected image subcommand: ' + rest[0]);
  let format = null;
  let image;
  if (rest[1] === '--format') {
    format = rest[2];
    image = rest[3];
  } else {
    image = rest[1];
  }
  if (format && format.includes('.Architecture')) {
    if (!(image in imageArchitectures)) fail('unknown image: ' + image);
    process.stdout.write(imageArchitectures[image] + '\\n');
  } else if (format && format.includes('.Id')) {
    process.stdout.write(imageId(image) + '\\n');
  }
  process.exit(0);
}
if (cmd === 'inspect') {
  runInspect(rest);
}
if (cmd === 'exec') {
  runExec(rest);
}
if (cmd === 'create') {
  if (rest[0] !== '--name' || !rest[2]) fail('unexpected docker create arguments');
  state.created[rest[1]] = rest[2];
  saveState();
  log({ cmd: 'create', name: rest[1], image: rest[2] });
  process.exit(0);
}
if (cmd === 'cp') {
  const source = rest[0];
  const dest = rest[1];
  const sourceColon = source.indexOf(':');
  if (sourceColon > 0 && state.created[source.slice(0, sourceColon)]) {
    const name = source.slice(0, sourceColon);
    const image = state.created[name];
    const content = '#!/bin/sh\\n# backup-script-from:' + image + '\\n';
    fs.writeFileSync(dest, content, { mode: 0o755 });
    log({ cmd: 'cp-from-image', name: name, image: image, sourcePath: source.slice(sourceColon + 1), content: content });
    process.exit(0);
  }
  const destColon = dest.indexOf(':');
  if (destColon > 0) {
    const name = dest.slice(0, destColon);
    const container = state.containers[name];
    if (!container) fail('docker cp: missing container ' + name);
    const content = fs.readFileSync(source, 'utf8');
    container.scriptCopied = true;
    saveState();
    log({ cmd: 'cp-to-container', name: name, destPath: dest.slice(destColon + 1), content: content });
    process.exit(0);
  }
  fail('unexpected docker cp arguments');
}
if (cmd === 'rm') {
  const name = rest.filter((arg) => !arg.startsWith('-'))[0];
  delete state.created[name];
  saveState();
  process.exit(0);
}

fail('unexpected docker command: ' + argv.join(' '));
`;

async function createStub(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-upgrade-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'bin');
  const logPath = path.join(root, 'docker.log');
  const statePath = path.join(root, 'state.json');
  await fs.mkdir(binDir);
  await fs.writeFile(path.join(binDir, 'docker'), DOCKER_STUB, { mode: 0o755 });
  await fs.writeFile(
    statePath,
    JSON.stringify({ containers: {}, upCount: 0, created: {}, backup: null })
  );
  return { binDir, logPath, statePath };
}

function runUpgradeTest(stub) {
  const result = spawnSync('sh', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NANOMAIL_PREVIOUS_IMAGE: PREVIOUS_IMAGE,
      NANOMAIL_NEW_IMAGE: NEW_IMAGE,
      NANOMAIL_UPGRADE_ARCH: 'amd64',
      NANOMAIL_UPGRADE_TIMEOUT: '5',
      NANOMAIL_UPGRADE_KEEP: '0',
      PATH: `${stub.binDir}:${process.env.PATH}`,
      DOCKER_LOG: stub.logPath,
      DOCKER_STUB_STATE: stub.statePath
    },
    encoding: 'utf8',
    timeout: 20000
  });
  assert.equal(result.error, undefined, `upgrade test spawned an error: ${result.error?.message}`);
  assert.equal(result.status, 0, `upgrade test failed:\n${result.stderr}\n${result.stdout}`);
  return result;
}

async function readEvents(stub) {
  const log = await fs.readFile(stub.logPath, 'utf8');
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('upgrade test rejects an image with the wrong architecture', { timeout: 20000 }, async (t) => {
  const stub = await createStub(t);
  const result = spawnSync('sh', [SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NANOMAIL_PREVIOUS_IMAGE: PREVIOUS_IMAGE,
      NANOMAIL_NEW_IMAGE: NEW_IMAGE,
      NANOMAIL_UPGRADE_ARCH: 'arm64',
      NANOMAIL_UPGRADE_TIMEOUT: '5',
      NANOMAIL_UPGRADE_KEEP: '0',
      PATH: `${stub.binDir}:${process.env.PATH}`,
      DOCKER_LOG: stub.logPath,
      DOCKER_STUB_STATE: stub.statePath
    },
    encoding: 'utf8',
    timeout: 20000
  });
  assert.equal(result.status, 2, `upgrade test failed to reject the wrong architecture:\n${result.stderr}\n${result.stdout}`);
  assert.match(result.stderr, /image nanomail:published-amd64 architecture is amd64, expected arm64/);
});

test('upgrade test copies the new-image backup script and checks mail after restore', { timeout: 20000 }, async (t) => {
  const stub = await createStub(t);
  const result = runUpgradeTest(stub);
  assert.match(result.stdout, /== Upgrade and restore test passed/);

  const events = await readEvents(stub);
  const indexOf = (predicate, label) => {
    const index = events.findIndex(predicate);
    assert.ok(index >= 0, `missing ${label} call`);
    return index;
  };

  const createIndex = indexOf((event) => event.cmd === 'create', 'create');
  const copyFromIndex = indexOf((event) => event.cmd === 'cp-from-image', 'copy from image');
  const copyToIndex = indexOf((event) => event.cmd === 'cp-to-container', 'copy to container');
  const chmodIndex = indexOf((event) => event.cmd === 'exec' && event.action === 'chmod', 'chmod');
  const backupIndex = indexOf((event) => event.cmd === 'compose-exec' && event.action === 'backup', 'backup');
  const validateIndex = indexOf((event) => event.cmd === 'compose-exec' && event.action === 'validate', 'validate');
  const restoreIndex = indexOf((event) => event.cmd === 'compose-exec' && event.action === 'restore', 'restore');

  const create = events[createIndex];
  const copyFrom = events[copyFromIndex];
  const copyTo = events[copyToIndex];
  assert.equal(create.image, NEW_IMAGE, 'the backup script container did not use the new image');
  assert.match(create.name, /^nanomail-upgrade-script-\d+-\d+$/);
  assert.equal(copyFrom.name, create.name);
  assert.equal(copyFrom.image, NEW_IMAGE);
  assert.equal(copyFrom.sourcePath, '/usr/local/bin/backup-restore.sh');
  assert.ok(copyFrom.content.includes(`backup-script-from:${NEW_IMAGE}`));
  assert.equal(copyTo.content, copyFrom.content, 'the copied backup script did not match the new-image copy');
  assert.equal(copyTo.destPath, '/tmp/nanomail-backup-restore.sh');
  assert.equal(events[chmodIndex].path, '/tmp/nanomail-backup-restore.sh');
  assert.ok(
    createIndex < copyFromIndex && copyFromIndex < copyToIndex && copyToIndex < chmodIndex && chmodIndex < backupIndex,
    'the backup script copy did not happen before the backup'
  );
  assert.equal(events[backupIndex].source, '/tmp/nanomail-backup-restore.sh');
  assert.equal(events[restoreIndex].source, '/usr/local/bin/backup-restore.sh');
  assert.ok(backupIndex < validateIndex && validateIndex < restoreIndex, 'backup, validate and restore ran out of order');

  const catEvents = events.filter((event) => event.cmd === 'exec' && event.action === 'cat');
  assert.equal(catEvents.length, 3, 'expected the sample mail check on the previous image, the new image and after restore');
  const postRestoreCat = catEvents[catEvents.length - 1];
  assert.ok(events.indexOf(postRestoreCat) > restoreIndex, 'the post-restore mail check did not run after the restore');
  assert.equal(postRestoreCat.user, 'vmail');
  assert.equal(postRestoreCat.present, true);
  assert.match(postRestoreCat.path, /^\/var\/mail\/vmail\/postmaster\/new\/upgrade-\d+-\d+$/);
  assert.match(result.stdout, /== Sample mail is readable by vmail \(after restore\)/);

  const postSampleCheckIndex = indexOf(
    (event) => event.cmd === 'exec' && event.action === 'test-exists',
    'post-upgrade mail check'
  );
  assert.ok(postSampleCheckIndex > restoreIndex);
  assert.equal(events[postSampleCheckIndex].present, false);
});

test('upgrade test backs up with the new image script and restores the original sample mail token', { timeout: 20000 }, async (t) => {
  const stub = await createStub(t);
  const result = runUpgradeTest(stub);
  const events = await readEvents(stub);

  const createIndex = events.findIndex((event) => event.cmd === 'create');
  const copyFromIndex = events.findIndex((event) => event.cmd === 'cp-from-image');
  const copyToIndex = events.findIndex((event) => event.cmd === 'cp-to-container');
  const backupIndex = events.findIndex((event) => event.cmd === 'compose-exec' && event.action === 'backup');
  const restoreIndex = events.findIndex((event) => event.cmd === 'compose-exec' && event.action === 'restore');
  assert.ok(createIndex >= 0, 'the new image backup script container was not created');
  assert.ok(copyFromIndex > createIndex, 'the backup script was not copied from the new image container');
  assert.ok(copyToIndex > copyFromIndex, 'the backup script was not copied into the mail container');
  assert.ok(backupIndex > copyToIndex, 'the backup did not use the copied script');
  assert.ok(restoreIndex > backupIndex, 'the restore did not run after the backup');

  assert.equal(events[createIndex].image, NEW_IMAGE);
  assert.equal(events[copyFromIndex].image, NEW_IMAGE);
  assert.equal(events[copyFromIndex].sourcePath, '/usr/local/bin/backup-restore.sh');
  assert.ok(events[copyFromIndex].content.includes(`backup-script-from:${NEW_IMAGE}`));
  assert.equal(events[copyToIndex].content, events[copyFromIndex].content);
  assert.equal(events[backupIndex].source, '/tmp/nanomail-backup-restore.sh');

  const writeMailEvents = events.filter((event) => event.action === 'write-mail');
  assert.equal(writeMailEvents.length, 2, 'expected the original and post-upgrade sample mail');
  const [originalMail, postUpgradeMail] = writeMailEvents;
  assert.match(originalMail.sample, /^upgrade-\d+-\d+$/);
  assert.match(postUpgradeMail.sample, /^upgrade-after-\d+-\d+$/);
  assert.notEqual(postUpgradeMail.path, originalMail.path);

  const postRestoreCat = events.slice(restoreIndex + 1).find((event) => event.action === 'cat');
  assert.ok(postRestoreCat, 'the restore check did not read the sample mail after the restore');
  assert.equal(postRestoreCat.path, originalMail.path, 'the restore check did not use the original sample mail');
  assert.equal(postRestoreCat.present, true);
  assert.ok(
    postRestoreCat.content.includes(`NanoMail upgrade sample ${originalMail.sample}`),
    'the restore check did not keep the original sample mail token'
  );
  assert.equal(postRestoreCat.content.includes(postUpgradeMail.sample), false);
  assert.match(result.stdout, /== Sample mail is readable by vmail \(after restore\)/);
});
