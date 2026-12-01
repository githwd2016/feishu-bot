import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  AgentRunner,
  extractOpenCodeSessionId,
  openCodeStreamError,
  parseOpenCodeExport,
  parseOpenCodeResult,
  summarizeCodexEvent,
  summarizeOpenCodeEvent,
  parseClaudeCompletion,
  summarizeClaudeEvent,
} from '../src/agent-runner.js';
import { parsePrUrl } from '../src/pr.js';
import { PROGRESS_HEARTBEAT_MS } from '../src/progress.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);

test('agent and Feishu progress heartbeats use the shared five-minute interval', () => {
  assert.equal(PROGRESS_HEARTBEAT_MS, 5 * 60 * 1000);
});

test('AgentRunner runs codex in a temporary worktree and cleans it afterward', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-codex-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const repository = path.join(directory, 'repo');
  await fs.mkdir(repository);
  await git(repository, 'init', '-b', 'main');
  await git(repository, 'config', 'user.name', 'Review Bot Test');
  await git(repository, 'config', 'user.email', 'review-bot@example.com');
  await fs.writeFile(path.join(repository, 'tracked.txt'), 'tracked\n');
  await git(repository, 'add', 'tracked.txt');
  await git(repository, 'commit', '-m', 'initial');
  await fs.mkdir(path.join(repository, '.workbuddy'));
  await fs.writeFile(path.join(repository, '.workbuddy', 'local.txt'), 'main worktree only\n');

  const fakeCodex = path.join(directory, 'codex');
  const observedPath = path.join(directory, 'observed.json');
  await fs.writeFile(fakeCodex, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => {
  const output = args[args.indexOf('--output-last-message') + 1];
  if (!args.includes('exec') || !args.includes('--output-schema') || !prompt.includes('https://gitcode.com/org/repo/pull/9')) process.exit(2);
  if (!args.includes('--json') || args.includes('--ephemeral')) process.exit(5);
  if (!prompt.includes('临时 detached Git worktree') || process.env.REVIEW_BOT_TEMP_WORKTREE !== 'true') process.exit(3);
  if (fs.existsSync(path.join(process.cwd(), '.workbuddy'))) process.exit(4);
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-session-test' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'secret command content' } }) + '\\n');
  fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ cwd: process.cwd() }));
  fs.writeFileSync(output, JSON.stringify({
    status: 'success', action: 'review', prUrl: 'https://gitcode.com/org/repo/pull/9',
    unresolvedCount: 1, unresolvedReviewerLogins: ['reviewer'], commentsPosted: 1,
    commentsReplied: 0, commentsResolved: 0, commitSha: null, summary: 'ok', blockers: []
  }));
});
`, { mode: 0o755 });

  const runner = new AgentRunner({
    projectRoot,
    gitcode: {
      token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5',
      allowedRepos: new Set(['org/repo']), workdirs: { 'org/repo': repository },
    },
    agent: {
      backend: 'codex',
      timeoutMs: 5000,
      codex: { bin: fakeCodex, model: '', profile: '', bypassApprovalsAndSandbox: false },
      opencode: { bin: 'opencode', model: '', agent: '', variant: '', autoApprove: false },
    },
  });
  const output = await runner.runReview({
    pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot',
  });
  assert.equal(output.result.unresolvedCount, 1);
  assert.equal(output.result.status, 'success');
  assert.equal(output.sessionId, 'codex-session-test');
  const observed = JSON.parse(await fs.readFile(observedPath, 'utf8'));
  assert.notEqual(observed.cwd, repository);
  await assert.rejects(fs.access(observed.cwd));
  assert.equal(await fs.readFile(path.join(repository, '.workbuddy', 'local.txt'), 'utf8'), 'main worktree only\n');
  const worktreeList = await git(repository, 'worktree', 'list', '--porcelain');
  assert.equal(worktreeList.stdout.match(/^worktree /gm)?.length, 1);
});

test('AgentRunner supports the OpenCode JSON event backend', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-opencode-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const fakeOpenCode = path.join(directory, 'opencode');
  await fs.writeFile(fakeOpenCode, `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
if (!args.includes('run') || args[args.indexOf('--format') + 1] !== 'json') process.exit(2);
if (!args.includes('--standalone')) process.exit(7);
if (args.includes('--dir') || args.includes('--variant')) process.exit(3);
if (args[args.indexOf('--model') + 1] !== 'provider/model#high') process.exit(4);
if (args[args.indexOf('--agent') + 1] !== 'reviewer' || !args.includes('--auto')) process.exit(5);
if (process.cwd() !== ${JSON.stringify(projectRoot)}) process.exit(6);
if (!prompt.includes('https://gitcode.com/org/repo/pull/9')) {
  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'weekly report' } }) + '\\n');
  process.exit(0);
}
const result = {
  status: 'success', action: 'review', prUrl: 'https://gitcode.com/org/repo/pull/9',
  unresolvedCount: 2, unresolvedReviewerLogins: ['reviewer'], commentsPosted: 2,
  commentsReplied: 0, commentsResolved: 0, commitSha: null, summary: 'ok', blockers: []
};
process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'opencode-session-test', part: { type: 'step-start' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify(result) } }) + '\\n');
// OpenCode may leave a completed JSON stream behind while exiting non-zero.
process.exitCode = 1;
`, { mode: 0o755 });
  const runner = new AgentRunner({
    projectRoot,
    gitcode: {
      token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5',
      allowedRepos: new Set(['org/repo']), workdirs: {},
    },
    agent: {
      backend: 'opencode', timeoutMs: 5000,
      codex: { bin: 'codex', model: '', profile: '', bypassApprovalsAndSandbox: false },
      opencode: { bin: fakeOpenCode, model: 'provider/model', agent: 'reviewer', variant: 'high', autoApprove: true },
    },
  });
  const output = await runner.runReview({
    pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot',
  });
  assert.equal(output.result.unresolvedCount, 2);
  assert.equal(output.sessionId, 'opencode-session-test');
  assert.equal((await runner.runWeeklySummary({ prompt: 'Summarize this week' })).text, 'weekly report');
});

test('AgentRunner reports a missing Codex final result without exposing a temporary path', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-codex-no-result-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const fakeCodex = path.join(directory, 'codex');
  const observedPath = path.join(directory, 'observed-output-path.txt');
  await fs.writeFile(fakeCodex, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const output = args[args.indexOf('--output-last-message') + 1];
fs.writeFileSync(${JSON.stringify(observedPath)}, output);
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-missing-result' }) + '\\n');
`, { mode: 0o755 });
  const runner = new AgentRunner({
    projectRoot,
    gitcode: {
      token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5',
      allowedRepos: new Set(['org/repo']), workdirs: {},
    },
    agent: {
      backend: 'codex', timeoutMs: 5000,
      codex: { bin: fakeCodex, model: '', profile: '', bypassApprovalsAndSandbox: false },
      opencode: { bin: 'opencode', model: '', agent: '', variant: '', autoApprove: false },
    },
  });

  await assert.rejects(
    runner.runReview({
      pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot',
    }),
    (error) => {
      assert.match(error.message, /codex 已结束但未生成最终结果/);
      assert.match(error.message, /session codex-missing-result/);
      assert.doesNotMatch(error.message, /last-message\.json|ENOENT|\/var\/folders/);
      return true;
    },
  );
  const outputPath = await fs.readFile(observedPath, 'utf8');
  await assert.rejects(fs.access(path.dirname(outputPath)));
});

test('AgentRunner stops immediately when Codex reports turn.failed', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-codex-turn-failed-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const fakeCodex = path.join(directory, 'codex');
  await fs.writeFile(fakeCodex, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-turn-failed' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.failed' }) + '\\n');
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const runner = codexRunner(fakeCodex, 10_000);
  const startedAt = Date.now();

  await assert.rejects(
    runner.runReview({
      pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot',
    }),
    /codex 模型报告执行失败（session codex-turn-failed）/,
  );
  assert.ok(Date.now() - startedAt < 3_000, 'turn.failed should not wait for the task timeout');
});

test('AgentRunner does not wait for inherited pipes after the Codex process exits', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-codex-leaked-pipe-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const fakeCodex = path.join(directory, 'codex');
  await fs.writeFile(fakeCodex, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
descendant.unref();
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-leaked-pipe' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'error', message: 'request failed' }) + '\\n');
`, { mode: 0o755 });
  const runner = codexRunner(fakeCodex, 10_000);
  const startedAt = Date.now();

  await assert.rejects(
    runner.runReview({
      pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot',
    }),
    /codex 已结束但未生成最终结果（session codex-leaked-pipe）/,
  );
  assert.ok(Date.now() - startedAt < 4_000, 'an exited main process should not wait for inherited pipes');
});

test('AgentRunner preserves a timeout error when Codex exits cleanly after SIGTERM', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-codex-timeout-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const fakeCodex = path.join(directory, 'codex');
  await fs.writeFile(fakeCodex, `#!/usr/bin/env node
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const runner = codexRunner(fakeCodex, 500);

  await assert.rejects(
    runner.runReview({
      pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot',
    }),
    /codex 运行超过 1s，已终止/,
  );
});

test('progress summaries never include agent text, commands, or tool arguments', () => {
  assert.equal(summarizeCodexEvent({
    type: 'item.started',
    item: { type: 'command_execution', command: 'curl https://secret.example/token' },
  }), '正在运行命令或测试');
  assert.equal(summarizeCodexEvent({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'very long private agent output' },
  }), null);
  assert.equal(summarizeCodexEvent({
    type: 'error', message: 'private provider error',
  }), '模型报告错误，等待 Codex 重试或退出');
  assert.equal(summarizeOpenCodeEvent({
    type: 'tool_use',
    part: { input: { token: 'secret' } },
  }), '正在调用工具');
  assert.equal(summarizeOpenCodeEvent({
    type: 'text',
    part: { text: 'very long private agent output' },
  }), null);
});

test('parseOpenCodeResult accepts fenced JSON text events', () => {
  const result = parseOpenCodeResult(JSON.stringify({
    type: 'text',
    part: { text: '```json\\n{"status":"success","prUrl":"x"}\\n```' },
  }));
  assert.equal(result.status, 'success');
});

test('parseOpenCodeResult extracts the final JSON fence after prose containing braces', () => {
  const expected = { status: 'success', prUrl: 'https://github.com/org/repo/pull/9' };
  const text = ['Reviewed PUT /sessions/{session_id}/goal.', '```json', JSON.stringify(expected), '```'].join('\n');
  assert.deepEqual(parseOpenCodeResult(JSON.stringify({ type: 'text', part: { text } })), expected);
});

test('Claude completion parsing accepts schema JSON and stream events', () => {
  const structured = { status: 'success', action: 'inspect', prUrl: 'https://gitcode.com/org/repo/pull/9' };
  const json = JSON.stringify({ session_id: 'claude-json', result: JSON.stringify(structured), structured_output: structured });
  assert.deepEqual(parseClaudeCompletion(json).structured_output, structured);
  assert.equal(parseClaudeCompletion(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-stream' })
    + '\n' + JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', session_id: 'claude-stream' })).result, 'ok');
  assert.equal(summarizeClaudeEvent({ type: 'system', subtype: 'init' }), '模型开始处理');
  assert.equal(summarizeClaudeEvent({ type: 'result', subtype: 'success' }), '模型处理完成，正在校验结果');
  assert.throws(() => parseClaudeCompletion(JSON.stringify({ type: 'result', subtype: 'error', is_error: true })), /claude 模型报告执行失败/);
});

test('OpenCode export fallback finds the last structured assistant text', () => {
  const stream = '{"type":"step_start","sessionID":"ses_test","part":{"type":"step-start"}}\n';
  assert.equal(extractOpenCodeSessionId(stream), 'ses_test');
  const result = parseOpenCodeExport(JSON.stringify({ messages: [{ parts: [
    { type: 'text', text: 'intermediate' },
    { type: 'text', text: '{"status":"success","prUrl":"x"}' },
  ] }] }));
  assert.equal(result.prUrl, 'x');
});

test('OpenCode export tolerates diagnostic lines around the JSON document', () => {
  const exported = JSON.stringify({ messages: [{ content: [{ type: 'text', text: '{"status":"success","prUrl":"x"}' }] }] });
  const result = parseOpenCodeExport(`warning: using cached session\n${exported}\nexport complete`);
  assert.equal(result.status, 'success');
});

test('OpenCode export reports an interrupted length-limited session', () => {
  assert.throws(() => parseOpenCodeExport(JSON.stringify({ messages: [
    { type: 'assistant', finish: 'length', content: [{ type: 'text', text: 'Still working' }] },
    { type: 'idle', outcome: 'succeeded' },
  ] })), /模型输出长度上限/);
});

test('OpenCode export rejects unrelated JSON from tools or earlier messages', () => {
  const exported = { messages: [
    { type: 'assistant', content: [{ type: 'text', text: '{"status":"success"}' }] },
    { type: 'assistant', content: [
      { type: 'text', text: 'Review finished' },
      { type: 'tool', output: [{ type: 'text', text: '[]' }] },
    ] },
  ] };
  assert.throws(() => parseOpenCodeExport(JSON.stringify(exported)), /没有可解析的 JSON 最终结果/);
});

test('AgentRunner preserves large OpenCode session exports', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-opencode-export-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'opencode');
  await fs.writeFile(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_large' }) + '\\n');
} else {
  if (args.join(' ') !== 'session export ses_large') process.exit(2);
  process.stdout.write(JSON.stringify({ messages: [
    { type: 'assistant', content: [{ type: 'text', text: 'x'.repeat(550000) }] },
    { type: 'assistant', content: [{ type: 'text', text: ['Reviewed /sessions/{session_id}/goal.', '\`\`\`json', JSON.stringify({
      status: 'success', action: 'inspect', prUrl: 'https://gitcode.com/org/repo/pull/9',
      unresolvedCount: 0, unresolvedReviewerLogins: [], commentsPosted: 0,
      commentsReplied: 0, commentsResolved: 0, commitSha: null, summary: 'ok', blockers: [],
    }), '\`\`\`'].join('\\n') }] },
  ] }));
}
`, { mode: 0o755 });
  const runner = new AgentRunner({
    projectRoot,
    gitcode: { token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5', allowedRepos: new Set(['org/repo']), workdirs: {} },
    agent: { backend: 'opencode', timeoutMs: 5000, opencode: { bin } },
  });
  const output = await runner.runInspect({ pr: parsePrUrl('https://gitcode.com/org/repo/pull/9') });
  assert.equal(output.result.status, 'success');
  assert.equal(output.sessionId, 'ses_large');
});

test('AgentRunner retries a corrupted OpenCode session export once', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-opencode-retry-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'opencode');
  await fs.writeFile(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_retry' }) + '\\n');
  process.exit(1);
}
if (args[0] !== 'session' || args[1] !== 'export' || args[2] !== 'ses_retry') process.exit(2);
const stateFile = ${JSON.stringify(path.join(directory, 'export-calls'))};
const fs = require('node:fs');
const calls = Number(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : 0) + 1;
fs.writeFileSync(stateFile, String(calls));
if (calls === 1) {
  // First export is truncated mid-document while the service is still flushing.
  process.stdout.write('{"messages":[{"type":"assistant","content":[{"type":"text","text":"{"');
  process.exit(0);
}
const result = JSON.stringify({
  status: 'success', action: 'inspect', prUrl: 'https://gitcode.com/org/repo/pull/9',
  unresolvedCount: 0, unresolvedReviewerLogins: [], commentsPosted: 0,
  commentsReplied: 0, commentsResolved: 0, commitSha: null, summary: 'ok', blockers: [],
});
process.stdout.write(JSON.stringify({ messages: [
  { type: 'assistant', content: [{ type: 'text', text: result }] },
] }));
process.exit(0);
`, { mode: 0o755 });
  const runner = new AgentRunner({
    projectRoot,
    gitcode: { token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5', allowedRepos: new Set(['org/repo']), workdirs: {} },
    agent: { backend: 'opencode', timeoutMs: 5000, opencode: { bin } },
  });
  const output = await runner.runInspect({ pr: parsePrUrl('https://gitcode.com/org/repo/pull/9') });
  assert.equal(output.result.status, 'success');
  assert.equal(output.sessionId, 'ses_retry');
  assert.equal(await fs.readFile(path.join(directory, 'export-calls'), 'utf8'), '2');
});

test('AgentRunner dumps OpenCode export diagnostics when the retry also fails', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-opencode-dump-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'opencode');
  await fs.writeFile(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_broken' }) + '\\n');
  process.exit(1);
}
if (args[0] === 'session' && args[1] === 'export' && args[2] === 'ses_broken') {
  process.stdout.write('{"messages":[{"type":"assistant","content":[{"type":"text","text":"{"');
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });
  const runner = new AgentRunner({
    projectRoot,
    gitcode: { token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5', allowedRepos: new Set(['org/repo']), workdirs: {} },
    agent: { backend: 'opencode', timeoutMs: 5000, opencode: { bin } },
  });
  let failure;
  try {
    await runner.runInspect({ pr: parsePrUrl('https://gitcode.com/org/repo/pull/9') });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, '任务应因 export 持续失败而报错');
  assert.match(failure.message, /session ses_broken/);
  const match = failure.message.match(/已保存到 (.+?)）/);
  assert.ok(match, '错误信息应包含诊断文件路径');
  const content = await fs.readFile(match[1], 'utf8');
  assert.ok(content.includes('--- stdout'), '诊断文件应包含原始 stdout');
});

test('openCodeStreamError extracts the last terminal error event', () => {
  const stream = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_err', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'error', sessionID: 'ses_err', error: { type: 'provider.no-route', message: 'Model unavailable: volcengine/deepseek-v4-flash' } }),
  ].join('\n');
  assert.equal(extractOpenCodeSessionId(stream), 'ses_err');
  assert.equal(openCodeStreamError(stream), 'Model unavailable: volcengine/deepseek-v4-flash');
  assert.equal(openCodeStreamError(JSON.stringify({ type: 'step_start' })), null);
});

test('AgentRunner reports the stream error instead of repairing a dead OpenCode run', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-opencode-error-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'opencode');
  await fs.writeFile(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_dead' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'error', sessionID: 'ses_dead', error: { type: 'provider.no-route', message: 'Model unavailable: volcengine/deepseek-v4-flash' } }) + '\\n');
  process.exit(1);
}
// export 与修复调用都不应发生：直接退出异常码，若被触发会导致不同的报错。
process.exit(2);
`, { mode: 0o755 });
  const runner = new AgentRunner({
    projectRoot,
    gitcode: { token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5', allowedRepos: new Set(['org/repo']), workdirs: {} },
    agent: { backend: 'opencode', timeoutMs: 5000, opencode: { bin } },
  });
  await assert.rejects(
    () => runner.runReview({ pr: parsePrUrl('https://gitcode.com/org/repo/pull/9'), mode: 'initial', reviewerName: '测试bot' }),
    (error) => {
      assert.match(error.message, /opencode 模型执行失败: Model unavailable: volcengine\/deepseek-v4-flash/);
      assert.match(error.message, /session ses_dead/);
      assert.doesNotMatch(error.message, /findings 数组/);
      return true;
    },
  );
});

function git(cwd, ...args) {
  return execFileAsync('git', args, { cwd, encoding: 'utf8' });
}

function codexRunner(bin, timeoutMs) {
  return new AgentRunner({
    projectRoot,
    gitcode: {
      token: 'test-token', apiBase: 'https://api.gitcode.com/api/v5',
      allowedRepos: new Set(['org/repo']), workdirs: {},
    },
    agent: {
      backend: 'codex', timeoutMs,
      codex: { bin, model: '', profile: '', bypassApprovalsAndSandbox: false },
      opencode: { bin: 'opencode', model: '', agent: '', variant: '', autoApprove: false },
    },
  });
}
test('GitHub tasks select GitHub prompts, helper and credentials for both agent backends', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'github-agent-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const originalPwd = process.env.PWD;
  process.env.PWD = projectRoot;
  t.after(() => {
    if (originalPwd === undefined) delete process.env.PWD;
    else process.env.PWD = originalPwd;
  });
  const fakeAgent = path.join(directory, 'agent');
  await fs.writeFile(fakeAgent, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
function finish(prompt) {
  if (args[0] === 'run' && (!process.env.PWD || fs.realpathSync(process.env.PWD) !== process.cwd())) process.exit(8);
  if (!prompt.includes('https://github.com/org/repo/pull/9') || prompt.includes('{{')) process.exit(2);
  if (!process.env.REVIEW_BOT_HELPER.endsWith('/scripts/github-api.js')) process.exit(3);
  if (process.env.GITHUB_TOKEN !== 'gh-test' || process.env.GITCODE_TOKEN || process.env.GH_TOKEN) process.exit(4);
  if (process.env.GITHUB_ALLOWED_REPOS !== 'org/repo') process.exit(5);
  if (prompt.includes('gitcode:gitcode') || prompt.includes('--position')) process.exit(6);
  if (!prompt.includes('"commentsReplied"') || !prompt.includes('"additionalProperties": false')) process.exit(7);
  const action = prompt.includes('自动处理自己') ? 'address_feedback' : prompt.includes('只读检查') ? 'inspect' : 'review';
  const result = { status: 'success', action, prUrl: 'https://github.com/org/repo/pull/9',
    unresolvedCount: 0, unresolvedReviewerLogins: [], commentsPosted: 0, commentsReplied: 0,
    commentsResolved: 0, commitSha: null, summary: 'ok', blockers: [] };
  if (args[0] === 'exec') fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(result));
  else process.stdout.write(JSON.stringify({ type: 'text', part: { text: JSON.stringify(result) } }) + '\\n');
}
if (args[0] === 'exec') {
  let prompt = ''; process.stdin.on('data', chunk => prompt += chunk); process.stdin.on('end', () => finish(prompt));
} else finish(args.at(-1));
`, { mode: 0o755 });
  for (const backend of ['codex', 'opencode']) {
    const runner = new AgentRunner({
      projectRoot, repoProvider: 'github',
      gitcode: { token: 'gc-test', allowedRepos: new Set(['org/repo']), workdirs: { 'org/repo': '/wrong-platform' } },
      github: { token: 'gh-test', apiBase: 'https://api.github.com', allowedRepos: new Set(['org/repo']), workdirs: { 'org/repo': directory } },
      agent: { backend, timeoutMs: 5000, codex: { bin: fakeAgent }, opencode: { bin: fakeAgent } },
    }, { worktreeManager: { run: async ({ repository }, callback) => {
      assert.equal(repository, directory);
      return callback(directory);
    } } });
    const pr = parsePrUrl('https://github.com/org/repo/pull/9');
    assert.equal((await runner.runReview({ pr, mode: 'initial', reviewerName: 'Bot' })).result.action, 'review');
    assert.equal((await runner.runAddressFeedback({ pr })).result.action, 'address_feedback');
    assert.equal((await runner.runInspect({ pr })).result.action, 'inspect');
  }
});
