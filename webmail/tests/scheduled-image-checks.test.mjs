import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/scheduled-image-checks.yml');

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

function getRunScript(stepBlock) {
  const lines = stepBlock.split('\n');
  const start = lines.findIndex((line) => line === '        run: |');
  assert.notEqual(start, -1, 'run script is missing');
  const script = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      script.push('');
      continue;
    }
    if (!line.startsWith('          ')) {
      break;
    }
    script.push(line.slice(10));
  }
  return script.join('\n');
}

async function runCloseStep(t, issues) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-close-failure-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const binDir = path.join(root, 'bin');
  const logPath = path.join(root, 'gh.log');
  const issuesPath = path.join(root, 'issues.json');
  await fs.mkdir(binDir);
  await fs.writeFile(issuesPath, JSON.stringify(issues));
  const ghStub = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
case "$1 $2" in
  "issue list")
    cat "$GH_ISSUES"
    ;;
  "issue close")
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`;
  await fs.writeFile(path.join(binDir, 'gh'), ghStub, { mode: 0o755 });

  const workflow = await fs.readFile(WORKFLOW_PATH, 'utf8');
  const job = getJob(workflow, 'close-resolved-failure');
  const script = getRunScript(getStep(job, 'Close failure issue with workflow link'));
  const result = spawnSync('bash', ['-c', script], {
    cwd: root,
    env: {
      ...process.env,
      GH_TOKEN: 'test-token',
      GH_REPO: 'example/nanomail',
      GH_LOG: logPath,
      GH_ISSUES: issuesPath,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'example/nanomail',
      GITHUB_RUN_ID: '123456',
      PATH: `${binDir}:${process.env.PATH}`
    },
    encoding: 'utf8',
    timeout: 20000
  });
  assert.equal(result.error, undefined, `close step spawned an error: ${result.error?.message}`);
  assert.equal(result.status, 0, `close step failed:\n${result.stderr}\n${result.stdout}`);
  const log = await fs.readFile(logPath, 'utf8').catch(() => '');
  return { result, calls: log.split('\n').filter(Boolean) };
}

test('normal scheduled check closes the open failure issue with a workflow run link', async (t) => {
  const workflow = await fs.readFile(WORKFLOW_PATH, 'utf8');
  const job = getJob(workflow, 'close-resolved-failure');

  assert.match(job, /^    name: Close resolved failure issue$/m);
  for (const needed of ['build', 'scan', 'alpine_watch', 'upgrade']) {
    assert.match(job, new RegExp(`^      - ${needed}$`, 'm'), `close job must wait for ${needed}`);
  }
  assert.match(job, /^    if: \$\{\{ success\(\) && \(github\.event_name != 'workflow_dispatch' \|\| inputs\.test_scenario == 'none'\) \}\}$/m);
  assert.match(job, /^    permissions:\n      issues: write$/m);

  const step = getStep(job, 'Close failure issue with workflow link');
  assert.match(step, /^          GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
  assert.match(step, /^          GH_REPO: \$\{\{ github\.repository \}\}$/m);

  const { calls } = await runCloseStep(t, [{ number: 42, title: 'Scheduled image checks failed' }]);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^issue list --state open --limit 100 --search "Scheduled image checks failed" in:title --json number,title$/);
  assert.match(
    calls[1],
    /^issue close 42 --comment The Scheduled image checks workflow succeeded at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\. Workflow run: https:\/\/github\.com\/example\/nanomail\/actions\/runs\/123456$/
  );
});

test('scheduled check ignores unrelated issues and handles no open failure issue', async (t) => {
  const unrelated = await runCloseStep(t, [{ number: 7, title: 'Other issue' }]);
  assert.equal(unrelated.calls.length, 1);
  assert.match(unrelated.result.stdout, /No open failure issue to close\./);

  const none = await runCloseStep(t, []);
  assert.equal(none.calls.length, 1);
  assert.match(none.result.stdout, /No open failure issue to close\./);
});
