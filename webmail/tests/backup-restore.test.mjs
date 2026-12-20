import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/backup-restore.sh');

function realCommand(name) {
  const result = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  assert.equal(result.status, 0, `could not find ${name}: ${result.stderr}`);
  return result.stdout.trim();
}

const REAL_MV = realCommand('mv');

const OLD_STATE = {
  mail: {
    'alice/new/1.msg': 'old mail\n',
    'alice/cur/keep.msg': 'old kept mail\n'
  },
  dkim: {
    'mail.key': 'old private key\n',
    'dkim-value.txt': 'old dkim value\n'
  },
  maps: {
    'blacklist.map': 'old-global@example.com\n',
    'user/user-blacklist.map': 'old@example.com\n'
  },
  ownerMap: '{"version":1,"owners":{"1":"alice"}}\n'
};

const NEW_STATE = {
  mail: {
    'alice/new/1.msg': 'new mail\n',
    'alice/new/new-only.msg': 'new only mail\n'
  },
  dkim: {
    'mail.key': 'new private key\n',
    'new.key': 'new extra key\n'
  },
  maps: {
    'blacklist.map': 'new-global@example.com\n',
    'user/user-blacklist.map': 'new@example.com\n',
    'user/new.map': 'new@example.com\n'
  },
  ownerMap: '{"version":1,"owners":{"2":"bob"}}\n'
};

async function createFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-backup-restore-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const fixture = {
    root,
    mailRoot: path.join(root, 'var/mail/vmail'),
    dkimDir: path.join(root, 'var/lib/rspamd/dkim'),
    mapsDir: path.join(root, 'var/lib/rspamd-maps'),
    ownerMap: path.join(root, 'var/lib/mailserver/forgejo-mailboxes.json'),
    tmpDir: path.join(root, 'tmp'),
    binDir: path.join(root, 'bin')
  };
  await fs.mkdir(fixture.tmpDir, { recursive: true });
  await fs.mkdir(fixture.binDir, { recursive: true });

  await fs.writeFile(path.join(fixture.binDir, 'chown'), '#!/bin/sh\nexit 0\n');
  await fs.chmod(path.join(fixture.binDir, 'chown'), 0o755);

  const mvWrapper = `#!/bin/sh
src=
dst=
for arg in "$@"; do
  if [ "$arg" = "--" ]; then
    continue
  fi
  src=$dst
  dst=$arg
done
if [ -n "\${NANOMAIL_TEST_FAIL_MV_MARKER:-}" ] && [ -n "\${NANOMAIL_TEST_FAIL_MV_DEST:-}" ]; then
  case "$src" in
    *"$NANOMAIL_TEST_FAIL_MV_MARKER"*)
      case "$dst" in
        *"$NANOMAIL_TEST_FAIL_MV_DEST")
          printf 'simulated mv failure: %s -> %s\\n' "$src" "$dst" >&2
          exit 1
          ;;
      esac
      ;;
  esac
fi
exec "${REAL_MV}" "$@"
`;
  await fs.writeFile(path.join(fixture.binDir, 'mv'), mvWrapper);
  await fs.chmod(path.join(fixture.binDir, 'mv'), 0o755);

  await replaceState(fixture, OLD_STATE);
  return fixture;
}

async function replaceState(fixture, state) {
  await fs.rm(fixture.mailRoot, { recursive: true, force: true });
  await fs.rm(fixture.dkimDir, { recursive: true, force: true });
  await fs.rm(fixture.mapsDir, { recursive: true, force: true });
  await fs.rm(fixture.ownerMap, { force: true });

  for (const [dataset, baseDir] of [
    ['mail', fixture.mailRoot],
    ['dkim', fixture.dkimDir],
    ['maps', fixture.mapsDir]
  ]) {
    await fs.mkdir(baseDir, { recursive: true });
    for (const [relativePath, content] of Object.entries(state[dataset])) {
      const filePath = path.join(baseDir, relativePath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }
  }
  await fs.mkdir(path.dirname(fixture.ownerMap), { recursive: true });
  await fs.writeFile(fixture.ownerMap, state.ownerMap);
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function relativeToRoot(filePath) {
  return filePath.replace(/^\/+/, '');
}

function runScript(fixture, args, { input, env = {} } = {}) {
  const childEnv = {
    ...process.env,
    NANOMAIL_BACKUP_IN_CONTAINER: '1',
    NANOMAIL_BACKUP_MANAGE_SERVICES: '0',
    MAILDIR_ROOT: fixture.mailRoot,
    DKIM_DIR: fixture.dkimDir,
    MAP_DIR: fixture.mapsDir,
    FORGEJO_MAILBOX_MAP: fixture.ownerMap,
    TMPDIR: fixture.tmpDir,
    NANOMAIL_MAIL_OWNER: 'vmail:vmail',
    NANOMAIL_DKIM_OWNER: 'rspamd:rspamd',
    NANOMAIL_MAP_OWNER: 'rspamd:rspamd',
    NANOMAIL_MAP_USER_OWNER: 'vmail:rspamd',
    NANOMAIL_OWNER_MAP_OWNER: '',
    PATH: `${fixture.binDir}:${process.env.PATH}`
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete childEnv[key];
    } else {
      childEnv[key] = value;
    }
  }
  const result = spawnSync('sh', [SCRIPT_PATH, ...args], {
    cwd: fixture.root,
    env: childEnv,
    input,
    encoding: undefined,
    timeout: 20000,
    maxBuffer: 16 * 1024 * 1024
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout,
    stderr: String(result.stderr ?? '')
  };
}

function expectSuccess(result, label) {
  assert.equal(result.error, undefined, `${label} spawned an error: ${result.error?.message}`);
  assert.equal(result.status, 0, `${label} failed:\n${result.stderr}`);
}

function listArchive(archivePath) {
  const result = spawnSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
  assert.equal(result.status, 0, `tar -tzf failed: ${result.stderr}`);
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

async function assertState(fixture, state) {
  for (const [relativePath, content] of Object.entries(state.mail)) {
    assert.equal(await fs.readFile(path.join(fixture.mailRoot, relativePath), 'utf8'), content);
  }
  for (const [relativePath, content] of Object.entries(state.dkim)) {
    assert.equal(await fs.readFile(path.join(fixture.dkimDir, relativePath), 'utf8'), content);
  }
  for (const [relativePath, content] of Object.entries(state.maps)) {
    assert.equal(await fs.readFile(path.join(fixture.mapsDir, relativePath), 'utf8'), content);
  }
  assert.equal(await fs.readFile(fixture.ownerMap, 'utf8'), state.ownerMap);
}

test('backup includes the mailbox owner map and restore restores it', { timeout: 20000 }, async (t) => {
  const fixture = await createFixture(t);
  const archive = path.join(fixture.root, 'backup.tar.gz');

  expectSuccess(runScript(fixture, ['backup', archive]), 'backup');
  const entries = listArchive(archive);
  for (const target of [fixture.mailRoot, fixture.dkimDir, fixture.mapsDir, fixture.ownerMap]) {
    const expected = relativeToRoot(target);
    assert.ok(
      entries.some(
        (entry) => entry === expected || entry === `${expected}/` || entry.startsWith(`${expected}/`)
      ),
      `archive missing ${expected}`
    );
  }

  const archivedOwnerMap = spawnSync(
    'tar',
    ['-xOzf', archive, relativeToRoot(fixture.ownerMap)],
    { encoding: 'utf8' }
  );
  assert.equal(archivedOwnerMap.status, 0, archivedOwnerMap.stderr);
  assert.equal(archivedOwnerMap.stdout, OLD_STATE.ownerMap);

  await replaceState(fixture, NEW_STATE);
  expectSuccess(runScript(fixture, ['restore', archive]), 'restore');
  await assertState(fixture, OLD_STATE);
  assert.equal(await exists(path.join(fixture.mailRoot, 'alice/new/new-only.msg')), false);
  assert.equal(await exists(path.join(fixture.dkimDir, 'new.key')), false);
  assert.equal(await exists(path.join(fixture.mapsDir, 'user/new.map')), false);
});

test('container mode uses the default sender map directory /var/lib/rspamd-maps', { timeout: 20000 }, async (t) => {
  const fixture = await createFixture(t);

  const guard = runScript(fixture, ['backup', path.join(fixture.root, 'guard.tar.gz')], {
    env: {
      MAP_DIR: undefined,
      FORGEJO_MAILBOX_MAP: '/var/lib/rspamd-maps/forgejo-mailboxes.json'
    }
  });
  assert.notEqual(guard.status, 0, 'expected backup to reject an owner map inside the default sender map directory');
  assert.match(
    guard.stderr,
    /FORGEJO_MAILBOX_MAP must be outside the mail, DKIM and sender map directories: \/var\/lib\/rspamd-maps\/forgejo-mailboxes\.json/
  );

  const archive = path.join(fixture.root, 'default-maps.tar.gz');
  const tarResult = spawnSync(
    'tar',
    [
      '-czf',
      archive,
      '-C',
      '/',
      relativeToRoot(fixture.mailRoot),
      relativeToRoot(fixture.dkimDir),
      '-C',
      fixture.root,
      'var/lib/rspamd-maps'
    ],
    { encoding: 'utf8' }
  );
  assert.equal(tarResult.status, 0, `tar -czf failed: ${tarResult.stderr}`);

  const validate = runScript(fixture, ['validate', archive], {
    env: { MAP_DIR: undefined }
  });
  expectSuccess(validate, 'validate with the default sender map directory');
});

test('validate reads a backup archive from stdin', { timeout: 20000 }, async (t) => {
  const fixture = await createFixture(t);
  const backup = runScript(fixture, ['backup', '-']);
  expectSuccess(backup, 'backup -');
  assert.ok(backup.stdout.length > 0, 'expected archive data on stdout');

  const valid = runScript(fixture, ['validate', '-'], { input: backup.stdout });
  expectSuccess(valid, 'validate -');

  const invalid = runScript(fixture, ['validate', '-'], {
    input: Buffer.from('not a backup archive')
  });
  assert.notEqual(invalid.status, 0, 'expected invalid stdin archive to fail validation');
  assert.match(invalid.stderr, /not a valid gzip-compressed tar archive/);

  await assertState(fixture, OLD_STATE);
});

test('restore rolls back when a swap step fails', { timeout: 20000 }, async (t) => {
  const fixture = await createFixture(t);
  await replaceState(fixture, NEW_STATE);
  const archive = path.join(fixture.root, 'new-backup.tar.gz');
  expectSuccess(runScript(fixture, ['backup', archive]), 'backup new state');
  await replaceState(fixture, OLD_STATE);

  const restore = runScript(fixture, ['restore', archive], {
    env: {
      NANOMAIL_TEST_FAIL_MV_MARKER: '.nanomail-restore-new.',
      NANOMAIL_TEST_FAIL_MV_DEST: 'forgejo-mailboxes.json'
    }
  });
  assert.notEqual(restore.status, 0, 'expected restore to fail when a swap move fails');
  assert.match(restore.stderr, /simulated mv failure/);
  assert.match(restore.stderr, /restore failed; rolling back to the previous data/);
  assert.match(restore.stderr, /previous data restored after failed swap/);

  await assertState(fixture, OLD_STATE);
  assert.equal(await exists(path.join(fixture.mailRoot, 'alice/new/new-only.msg')), false);
  assert.equal(await exists(path.join(fixture.dkimDir, 'new.key')), false);
  assert.equal(await exists(path.join(fixture.mapsDir, 'user/new.map')), false);

  for (const dir of [fixture.mailRoot, fixture.dkimDir, fixture.mapsDir]) {
    const entries = await fs.readdir(dir);
    assert.equal(
      entries.some((name) => name.startsWith('.nanomail-restore-')),
      false,
      `leftover restore path in ${dir}: ${entries.join(', ')}`
    );
  }
  const ownerEntries = await fs.readdir(path.dirname(fixture.ownerMap));
  assert.equal(
    ownerEntries.some((name) => name.startsWith('forgejo-mailboxes.json.nanomail-restore-')),
    false,
    `leftover owner map restore path: ${ownerEntries.join(', ')}`
  );
});
