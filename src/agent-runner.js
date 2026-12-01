import { activeProvider, repositoryConfig } from './repository.js';
import { assertAllowedPr, isPrClosedOrMerged, isPrMerged } from './pr.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PROGRESS_HEARTBEAT_MS } from './progress.js';
import { WorktreeManager } from './worktree-manager.js';

export class AgentRunner {
  constructor(config, { worktreeManager = new WorktreeManager() } = {}) {
    this.config = config;
    this.provider = activeProvider(config);
    this.repository = repositoryConfig(config);
    this.worktreeManager = worktreeManager;
    this.activeTasks = new Map();
  }

  cancel(prKey) {
    const controllers = this.activeTasks.get(prKey);
    if (!controllers) return false;
    for (const controller of controllers) controller.abort();
    return controllers.size > 0;
  }

  async runReview({ pr, mode, reviewerName }) {
    return this.#run({
      pr,
      repository: this.#repository(pr, false),
      // GitCode review is provided by each agent's native review command.
      // Keep the helper based prompt for GitHub, whose review API needs the
      // explicit line/comment protocol below.
      template: this.provider === 'github' ? 'review.md' : null,
      nativeReview: this.provider !== 'github',
      replacements: { PR_URL: pr.url, REVIEW_MODE: mode, REVIEWER_NAME: reviewerName },
    });
  }

  async runAddressFeedback({ pr }) {
    return this.#run({
      pr,
      repository: this.#repository(pr, true),
      template: 'address-feedback.md',
      replacements: { PR_URL: pr.url },
    });
  }

  async runInspect({ pr }) {
    return this.#run({
      pr,
      repository: this.#repository(pr, false),
      template: 'inspect.md',
      replacements: { PR_URL: pr.url },
    });
  }

  async runWeeklySummary({ prompt }) {
    const startedAt = Date.now();
    const workdir = this.config.projectRoot;
    const env = this.#environment(false, workdir);
    const output = this.config.agent.backend === 'codex'
      ? await this.#runCodexText({ prompt, workdir, env })
      : this.config.agent.backend === 'claude'
        ? await this.#runClaude({ prompt, workdir, env })
        : await this.#runOpenCodeText({ prompt, workdir, env });
    const text = String(output.text || '').trim();
    if (!text) throw new Error(`${this.config.agent.backend} 未返回周报正文`);
    return { text, sessionId: output.sessionId || null, durationMs: Date.now() - startedAt };
  }

  async #runCodexText({ prompt, workdir, env }) {
    const settings = this.config.agent.codex;
    const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-weekly-'));
    const outputPath = path.join(tempDirectory, 'last-message.txt');
    const args = [
      'exec', '--json', '--skip-git-repo-check', '--cd', workdir,
      '--output-last-message', outputPath,
    ];
    if (settings.bypassApprovalsAndSandbox) args.push('--dangerously-bypass-approvals-and-sandbox');
    else args.push('--sandbox', 'workspace-write');
    if (settings.profile) args.push('--profile', settings.profile);
    if (settings.model) args.push('--model', settings.model);
    args.push('-');
    const progress = createJsonEventProgress({
      prefix: '[agent:codex:weekly-report]',
      summarize: summarizeCodexEvent,
      terminalFailure: codexTerminalFailure,
    });
    try {
      await runProcess({
        bin: settings.bin, args, cwd: workdir, env, stdin: prompt,
        timeoutMs: this.config.agent.timeoutMs, onStdout: progress.write,
        // Let Codex finish writing its persistent rollout after a terminal
        // failure so `codex resume <session>` can open the full history.
        stopOnTerminalError: false,
      });
      const text = await fs.readFile(outputPath, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') throw new Error('codex 已结束但未生成周报正文');
        throw error;
      });
      return { text, sessionId: progress.sessionId };
    } finally {
      progress.flush();
      await fs.rm(tempDirectory, { recursive: true, force: true });
    }
  }

  async #runOpenCodeText({ prompt, workdir, env }) {
    const settings = this.config.agent.opencode;
    const args = openCodeRunArgs(settings);
    args.push(prompt);
    const progress = createJsonEventProgress({
      prefix: '[agent:opencode:weekly-report]', summarize: summarizeOpenCodeEvent,
    });
    try {
      const logs = await runProcess({
        bin: settings.bin, args, cwd: workdir, env,
        timeoutMs: this.config.agent.timeoutMs, onStdout: progress.write,
      });
      return { text: parseOpenCodeText(logs.stdout), sessionId: progress.sessionId || extractOpenCodeSessionId(logs.stdout) };
    } finally {
      progress.flush();
    }
  }

  #repository(pr, required) {
    assertAllowedPr(pr, this.repository.allowedRepos, this.provider);
    const directory = this.repository.workdirs[pr.repoKey];
    if (required && !directory) {
      throw new Error(`REPO_WORKDIRS_JSON 未配置 ${pr.owner}/${pr.repo} 的本地仓库`);
    }
    return directory || null;
  }

  async #run({ pr, repository, template, nativeReview = false, replacements }) {
    const controller = new AbortController();
    const controllers = this.activeTasks.get(pr.key) || new Set();
    controllers.add(controller);
    this.activeTasks.set(pr.key, controllers);
    const worktreeNotice = repository
      ? '当前目录是机器人为本次任务创建的临时 detached Git worktree。主工作区中的未跟踪文件与本任务无关，不得因此阻塞；不得访问或修改主工作区。'
      : '此 PR 未配置本地仓库。禁止根据当前目录中的本地文件推断 PR 内容，只能使用目标代码平台的远端数据完成只读审查。';
    const run = (workdir, signal) => this.#runInWorkdir({
      pr,
      workdir,
      template,
      nativeReview,
      replacements: { ...replacements, WORKTREE_NOTICE: worktreeNotice },
      usesWorktree: Boolean(repository),
      signal,
    });
    try {
      if (!repository) return await run(this.config.projectRoot, controller.signal);
      return await this.worktreeManager.run({ repository, label: pr.key },
        (workdir) => run(workdir, controller.signal));
    } finally {
      controllers.delete(controller);
      if (controllers.size === 0) this.activeTasks.delete(pr.key);
    }
  }

  async #runInWorkdir({ pr, workdir, template, nativeReview, replacements, usesWorktree, signal }) {
    const backend = this.config.agent.backend;
    const taskName = nativeReview ? 'review' : template.replace(/\.md$/, '');
    const startedAt = Date.now();
    let prompt = nativeReview
      ? nativeReviewPrompt({ pr, backend, replacements })
      : await this.#loadPrompt({ backend, template, replacements, pr });
    if (!nativeReview && this.provider === 'github') {
      const schema = await fs.readFile(path.join(this.config.projectRoot, 'schemas', 'agent-result.schema.json'), 'utf8');
      prompt += `\n\n最终结果必须符合以下 JSON Schema，所有 required 字段均须填写：\n${schema}`;
    }
    const env = this.#environment(usesWorktree, workdir);
    console.log(`[agent:${backend}] 开始 ${taskName} ${pr.key} cwd=${workdir} timeout=${formatDuration(this.config.agent.timeoutMs)}`);
    const heartbeat = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const remaining = Math.max(0, this.config.agent.timeoutMs - elapsed);
      console.log(`[agent:${backend}] 仍在运行 ${taskName} ${pr.key} elapsed=${formatDuration(elapsed)} remaining=${formatDuration(remaining)}`);
    }, PROGRESS_HEARTBEAT_MS);
    heartbeat.unref();

    let output;
    try {
      output = backend === 'codex'
        ? await this.#runCodex({ pr, prompt, workdir, env, signal, nativeReview })
        : backend === 'claude'
          ? await this.#runClaude({ pr, prompt, workdir, env, signal, nativeReview })
          : await this.#runOpenCode({ pr, prompt, workdir, env, signal, nativeReview });
      if (nativeReview && output.nativeProtocolError && backend === 'opencode') {
        output = await this.#repairOpenCodeReview({ output, pr, workdir, env, signal });
      }
      if (nativeReview && this.provider === 'gitcode') {
        output = await this.#publishNativeFindings({ output, pr, workdir, env, signal });
      }
      validateAgentResult(output.result, pr);
      if (output.result.status !== 'success') {
        const session = output.sessionId ? `（session ${output.sessionId}）` : '';
        throw new Error(`${backend} 任务被阻塞: ${output.result.blockers.join('; ') || output.result.summary}${session}`);
      }
      const durationMs = Date.now() - startedAt;
      const session = output.sessionId ? ` session=${output.sessionId}` : '';
      console.log(`[agent:${backend}] 完成 ${taskName} ${pr.key}${session} elapsed=${formatDuration(durationMs)}`
        + ` unresolved=${output.result.unresolvedCount}`
        + ` posted=${output.result.commentsPosted}`
        + ` replied=${output.result.commentsReplied}`
        + ` resolved=${output.result.commentsResolved}`);
      return { ...output, durationMs };
    } catch (error) {
      if (output?.sessionId && !String(error.message || '').includes(`session ${output.sessionId}`)) {
        error.message = `${error.message}（session ${output.sessionId}）`;
      }
      const durationMs = Date.now() - startedAt;
      console.error(`[agent:${backend}] 失败 ${taskName} ${pr.key} elapsed=${formatDuration(durationMs)} error=${oneLine(error.message)}`);
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  async #loadPrompt({ backend, template, replacements, pr }) {
    const promptBackend = backend === 'claude' ? 'opencode' : backend;
    const promptPath = path.join(this.config.projectRoot, 'prompts', this.provider === 'github' ? 'github' : promptBackend, template);
    let prompt = await fs.readFile(promptPath, 'utf8');
    if (backend === 'claude') prompt = prompt.replaceAll('OpenCode', 'Claude Code');
    for (const [key, value] of Object.entries({ ...replacements, PR_KEY: pr.key })) {
      prompt = prompt.replaceAll(`{{${key}}}`, String(value));
    }
    return prompt;
  }

  async #publishNativeFindings({ output, pr, workdir, env, signal }) {
    const findings = output.nativeFindings || [];
    if (findings.length === 0) return output;
    if (output.result?.status !== 'success') return output;
    const helper = path.join(this.config.projectRoot, 'scripts', 'gitcode-api.js');
    // The review can outlive the PR's open state.  GitCode returns 405 for
    // comments on merged/closed PRs; this is a terminal outcome, not a
    // transient publishing failure that should trigger automatic retries.
    const prDetails = await this.#loadGitCodePr({ helper, pr, workdir, env, signal });
    if (isPrClosedOrMerged(prDetails)) {
      const merged = isPrMerged(prDetails);
      return {
        ...output,
        result: {
          ...output.result,
          status: 'success',
          summary: merged
            ? 'PR 已合并，审查已结束，无需继续写入 inline comment'
            : `${output.result.summary || '审查完成'}；PR 已关闭，跳过 inline comment 写入`,
          blockers: [],
        },
        nativeFindings: undefined,
      };
    }
    const diffMap = await this.#loadGitCodeDiffMap({ helper, pr, workdir, env, signal });
    let commentsPosted = 0;
    try {
      for (const finding of findings) {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-review-comment-'));
        const bodyPath = path.join(directory, 'body.md');
        try {
          await fs.writeFile(bodyPath, finding.body, 'utf8');
          const positions = [finding.position, diffMap.get(`${finding.path}:${finding.position}`)].filter(
            (position, index, values) => Number.isInteger(position) && position > 0 && values.indexOf(position) === index,
          );
          if (positions.length === 0) throw new Error(`finding 行号不在 PR diff 中: ${finding.path}:${finding.position}`);
          let posted = false;
          let lastError;
          for (const position of positions) {
            try {
              await runProcess({
                bin: process.execPath,
                args: [helper, 'inline', pr.url, '--path', finding.path, '--position', String(position),
                  '--body-file', bodyPath, '--confirm-target', pr.key],
                cwd: workdir,
                env,
                timeoutMs: Math.min(this.config.agent.timeoutMs, 60_000),
                signal,
              });
              posted = true;
              break;
            } catch (error) {
              lastError = error;
              if (!/invalid params under position|position param/i.test(error.message)) throw error;
            }
          }
          if (!posted) throw lastError || new Error(`无法发布 inline comment: ${finding.path}:${finding.position}`);
          commentsPosted += 1;
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      }
      const verification = await runProcess({
        bin: process.execPath,
        args: [helper, 'comments', pr.url],
        cwd: workdir,
        env,
        timeoutMs: Math.min(this.config.agent.timeoutMs, 60_000),
        signal,
      });
      JSON.parse(verification.stdout);
      return {
        ...output,
        result: {
          ...output.result,
          unresolvedCount: Math.max(output.result.unresolvedCount, commentsPosted),
          commentsPosted: output.result.commentsPosted + commentsPosted,
        },
        nativeFindings: undefined,
      };
    } catch (error) {
      if (isMergedReviewWriteError(error)) {
        return {
          ...output,
          result: {
            ...output.result,
            status: 'success',
            summary: 'PR 已合并，审查已结束，无需继续写入 inline comment',
            blockers: [],
          },
          nativeFindings: undefined,
        };
      }
      return {
        ...output,
        result: {
          ...output.result,
          status: 'blocked',
          blockers: [...new Set([...(output.result.blockers || []), `inline comment 写入或验证失败: ${oneLine(error.message)}`])],
        },
      };
    }
  }

  async #loadGitCodePr({ helper, pr, workdir, env, signal }) {
    const result = await runProcess({
      bin: process.execPath,
      args: [helper, 'pr', pr.url],
      cwd: workdir,
      env,
      timeoutMs: Math.min(this.config.agent.timeoutMs, 60_000),
      signal,
    });
    if (result.stdoutTruncated) throw new Error('GitCode PR 输出超过限制，无法完整解析');
    try {
      const details = JSON.parse(result.stdout);
      if (!details || typeof details !== 'object' || Array.isArray(details)) {
        throw new Error('GitCode PR 返回了非对象数据');
      }
      return details;
    } catch (error) {
      if (error.message.startsWith('GitCode PR 返回了')) throw error;
      throw new Error('GitCode PR 返回了无效 JSON');
    }
  }

  async #loadGitCodeDiffMap({ helper, pr, workdir, env, signal }) {
    const result = await runProcess({
      bin: process.execPath,
      args: [helper, 'files', pr.url],
      cwd: workdir,
      env,
      timeoutMs: Math.min(this.config.agent.timeoutMs, 60_000),
      signal,
      // A PR file list includes full patches and can exceed the normal log limit.
      stdoutLimit: 20_000_000,
    });
    let files;
    if (result.stdoutTruncated) throw new Error('GitCode changed files 输出超过 2000 万字符，无法完整解析');
    try { files = JSON.parse(result.stdout); } catch { throw new Error('GitCode changed files 返回了无效 JSON'); }
    if (!Array.isArray(files)) throw new Error('GitCode changed files 返回了非数组');
    const positions = new Map();
    for (const file of files) {
      const filePath = file?.filename || file?.new_path || file?.path;
      if (typeof filePath !== 'string' || typeof file?.patch !== 'string') continue;
      for (const [line, position] of diffLinePositions(file.patch)) positions.set(`${filePath}:${line}`, position);
    }
    return positions;
  }

  async #repairOpenCodeReview({ output, pr, workdir, env, signal }) {
    // 修复会话需要的是上一轮 assistant 的结论文本；原始 stdout 是
    // --format json 事件流，直接塞给模型只会得到乱码上下文。
    const previousText = parseOpenCodeText(output.stdout).trim();
    if (!previousText) {
      // 没有任何结论文本时无内容可修复，直接保留原有的阻塞结果。
      return { ...output, nativeProtocolError: true };
    }
    const repairPrompt = `/review ${pr.url}

上一轮审查已经完成，但最终输出不是合法 JSON。请保留上一轮审查结论，只做格式修复。
上一轮输出：
${previousText.slice(-30_000)}

只输出一个 JSON 对象，不要 Markdown，不要解释：
{"findings":[{"path":"repo/relative.py","position":123,"body":"确定的缺陷说明"}],"summary":"审查摘要"}
没有确定缺陷时 findings 必须为空。不要使用 WebFetch、browser 或直接访问 PR URL。`;
    const settings = this.config.agent.opencode;
    const progress = createJsonEventProgress({
      prefix: `[agent:opencode:${pr.key}:repair]`,
      summarize: summarizeOpenCodeEvent,
    });
    try {
      const logs = await runProcess({
        bin: settings.bin,
        args: [...openCodeRunArgs(settings), repairPrompt],
        cwd: workdir,
        env,
        timeoutMs: this.config.agent.timeoutMs,
        signal,
        onStdout: progress.write,
        allowNonZeroExit: true,
      });
      const text = parseOpenCodeText(logs.stdout);
      const repaired = nativeReviewResult(text, pr);
      return {
        ...logs,
        sessionId: progress.sessionId || output.sessionId,
        result: repaired,
        nativeFindings: nativeFindings(text),
        nativeProtocolError: !isNativeReviewJson(text, pr),
      };
    } catch (error) {
      return {
        ...output,
        result: {
          ...output.result,
          status: 'blocked',
          blockers: [...new Set([...(output.result.blockers || []), `JSON 修复调用失败: ${oneLine(error.message)}`])],
        },
      };
    } finally {
      progress.flush();
    }
  }

  #environment(usesWorktree, workdir) {
    const prefix = this.provider.toUpperCase();
    const env = { ...process.env };
    // OpenCode 2.2.5 uses PWD to select the session directory even in standalone mode.
    if (this.config.agent.backend === 'opencode') env.PWD = workdir;
    // Do not pass credentials for the inactive platform to the task process.
    for (const key of ['GITCODE_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) delete env[key];
    return {
      ...env,
      REPO_PROVIDER: this.provider,
      [`${prefix}_TOKEN`]: this.repository.token,
      [`${prefix}_API_BASE`]: this.repository.apiBase,
      ...(this.provider === 'gitcode' ? { GITCODE_API_URL: this.repository.apiBase } : {}),
      [`${prefix}_ALLOWED_REPOS`]: [...this.repository.allowedRepos].join(','),
      REVIEW_BOT_HELPER: path.join(this.config.projectRoot, 'scripts', `${this.provider}-api.js`),
      REVIEW_BOT_TEMP_WORKTREE: usesWorktree ? 'true' : 'false',
    };
  }

  async #runCodex({ pr, prompt, workdir, env, signal, nativeReview = false }) {
    const settings = this.config.agent.codex;
    const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-codex-'));
    const outputPath = path.join(tempDirectory, nativeReview ? 'last-message.txt' : 'last-message.json');
    const schemaPath = path.join(this.config.projectRoot, 'schemas', 'agent-result.schema.json');
    const args = nativeReview ? [
      'review', '--uncommitted',
    ] : [
      'exec', // 非交互执行一次 Codex 任务，适合后台服务调用。
      '--json', // 输出结构化事件；服务只提取阶段，不打印 agent 的原始内容。
      '--skip-git-repo-check', // 没有本地 checkout 的只读 review 也允许从项目目录运行。
      '--cd', workdir, // 把 PR 对应的本地仓库设为 Codex 工作根目录。
      '--output-schema', schemaPath, // 约束最终消息必须符合 agent-result JSON Schema。
      '--output-last-message', outputPath, // 将最终消息单独写入文件，避免从过程日志中提取 JSON。
    ];
    // 无人值守模式会取消确认和沙箱；未开启时仅允许在工作区内写文件。
    if (!nativeReview && settings.bypassApprovalsAndSandbox) args.push('--dangerously-bypass-approvals-and-sandbox');
    else if (!nativeReview) args.push('--sandbox', 'workspace-write');
    // profile 和 model 均为可选项，分别来自 CODEX_PROFILE 与 CODEX_MODEL。
    if (settings.profile) args.push('--profile', settings.profile);
    if (settings.model) args.push('--model', settings.model);
    if (nativeReview) args.push(prompt);
    else args.push('-'); // 从 stdin 读取 prompt，避免把长提示词放进进程命令行。
    const progress = createJsonEventProgress({
      prefix: `[agent:codex:${pr.key}]`,
      summarize: summarizeCodexEvent,
      terminalFailure: codexTerminalFailure,
    });

    try {
      const logs = await runProcess({
        bin: settings.bin, args, cwd: workdir, env, stdin: nativeReview ? undefined : prompt,
        timeoutMs: this.config.agent.timeoutMs,
        signal,
        onStdout: progress.write,
        // Do not SIGTERM a failed turn before Codex persists its rollout.
        stopOnTerminalError: nativeReview,
        // Older Codex builds may not have the review subcommand. Keep a
        // compatibility path for those builds; successful native reviews
        // never enter it.
        allowNonZeroExit: nativeReview,
      });
      if (nativeReview) {
        const nativeResult = parseJsonObject(logs.stdout);
        if (logs.exitCode !== undefined || !nativeResult || nativeResult.prUrl !== pr.url) {
          return this.#runCodex({ pr, prompt, workdir, env, signal, nativeReview: false });
        }
        return { ...logs, sessionId: progress.sessionId, result: nativeResult };
      }
      let resultText;
      try {
        resultText = await fs.readFile(outputPath, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const session = progress.sessionId ? `（session ${progress.sessionId}）` : '';
        throw new Error(`codex 已结束但未生成最终结果${session}，请查看当前机器人日志中的 Codex 事件`);
      }
      let result;
      try {
        result = JSON.parse(resultText);
      } catch {
        throw new Error('codex 生成的最终结果不是有效 JSON');
      }
      return {
        ...logs,
        sessionId: progress.sessionId,
        result,
      };
    } finally {
      progress.flush();
      await fs.rm(tempDirectory, { recursive: true, force: true });
    }
  }

  async #runClaude({ pr, prompt, workdir, env, signal, nativeReview = false }) {
    const settings = this.config.agent.claude;
    // JSON mode is required for schema-backed review results. Weekly reports
    // use stream-json so long-running work still emits progress events.
    const args = ['-p', '--output-format', pr && !nativeReview ? 'json' : 'stream-json'];
    if (!pr) args.push('--verbose');
    if (settings.model) args.push('--model', settings.model);
    if (settings.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
    else if (settings.permissionMode) args.push('--permission-mode', settings.permissionMode);
    if (pr && !nativeReview) {
      const schema = await fs.readFile(path.join(this.config.projectRoot, 'schemas', 'agent-result.schema.json'), 'utf8');
      args.push('--json-schema', schema);
    }
    const progress = createJsonEventProgress({
      prefix: `[agent:claude:${pr?.key || 'weekly-report'}]`,
      summarize: summarizeClaudeEvent,
      terminalFailure: claudeTerminalFailure,
    });
    try {
      const logs = await runProcess({
        bin: settings.bin, args, cwd: workdir, env, stdin: prompt,
        timeoutMs: this.config.agent.timeoutMs, signal, onStdout: progress.write,
        // Claude emits the terminal result before it finishes persisting the
        // session. Sending SIGTERM from the stdout callback can leave the
        // reported session absent from Claude's history.
        stopOnTerminalError: false,
      });
      progress.flush();
      const event = parseClaudeCompletion(logs.stdout);
      if (pr && !nativeReview) {
        const result = event.structured_output || parseJsonObject(event.result);
        if (!result || typeof result !== 'object') throw new Error('claude 未返回符合 schema 的最终结果');
        return { ...logs, sessionId: progress.sessionId || event.session_id, result };
      }
      if (nativeReview) return {
        ...logs,
        sessionId: progress.sessionId || event.session_id,
        result: nativeReviewResult(event.result, pr),
        nativeFindings: nativeFindings(event.result),
      };
      return { ...logs, sessionId: progress.sessionId || event.session_id, text: typeof event.result === 'string' ? event.result : '' };
    } finally {
      progress.flush();
    }
  }

  async #runOpenCode({ pr, prompt, workdir, env, signal, nativeReview = false }) {
    const settings = this.config.agent.opencode;
    const args = openCodeRunArgs(settings);
    args.push(prompt);
    const progress = createJsonEventProgress({
      prefix: `[agent:opencode:${pr.key}]`,
      summarize: summarizeOpenCodeEvent,
    });
    try {
      const logs = await runProcess({
        bin: settings.bin, args, cwd: workdir, env, timeoutMs: this.config.agent.timeoutMs,
        signal,
        onStdout: progress.write,
        // OpenCode can persist a completed session and still exit non-zero
        // while its JSON stream already contains the final result. Preserve
        // that output so it can be parsed or recovered through `export`.
        allowNonZeroExit: true,
      });
      const sessionId = progress.sessionId || extractOpenCodeSessionId(logs.stdout);
      // Provider/model failures surface as a terminal `error` event on stdout
      // (usually with exit code 1). Report the real reason instead of letting
      // the run degrade into export fallback or JSON repair, which cannot
      // recover a dead run.
      const streamFailure = openCodeStreamError(logs.stdout);
      const streamFailureError = streamFailure
        ? new Error(`opencode 模型执行失败: ${oneLine(streamFailure)}${sessionId ? `（session ${sessionId}）` : ''}`)
        : null;
      try {
        const text = parseOpenCodeText(logs.stdout);
        if (nativeReview && !isNativeReviewJson(text, pr) && streamFailureError) throw streamFailureError;
        return {
          ...logs,
          sessionId,
          result: nativeReview ? nativeReviewResult(text, pr) : parseOpenCodeResult(logs.stdout),
          nativeFindings: nativeReview ? nativeFindings(text) : undefined,
          nativeProtocolError: nativeReview ? !isNativeReviewJson(text, pr) : false,
        };
      } catch (error) {
        if (streamFailureError) throw streamFailureError;
        if (!sessionId) throw error;
        const exported = await this.#exportOpenCodeSession({ settings, workdir, env, signal, sessionId });
        const text = parseOpenCodeText(exported.stdout);
        if (nativeReview && !isNativeReviewJson(text, pr) && streamFailureError) throw streamFailureError;
        return {
          stdout: logs.stdout,
          stderr: `${logs.stderr}${exported.stderr}`,
          sessionId,
          result: nativeReview ? nativeReviewResult(text, pr) : parseOpenCodeExport(exported.stdout),
          nativeFindings: nativeReview ? nativeFindings(text) : undefined,
          nativeProtocolError: nativeReview ? !isNativeReviewJson(text, pr) : false,
        };
      }
    } finally {
      progress.flush();
    }
  }

  // The first export attempt can come back corrupted while the background
  // service is still flushing a long session; retry once before failing, and
  // keep the raw output so a persistent failure stays diagnosable.
  async #exportOpenCodeSession({ settings, workdir, env, signal, sessionId }) {
    let lastAttempt;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (attempt > 1) await delay(2_000, signal);
      const exported = await runProcess({
        bin: settings.bin,
        args: ['session', 'export', sessionId],
        cwd: workdir,
        env,
        timeoutMs: Math.min(this.config.agent.timeoutMs, 60_000),
        signal,
        // Export is one JSON document, so retaining only its tail corrupts it.
        stdoutLimit: 20_000_000,
      });
      if (exported.stdoutTruncated) throw new Error('OpenCode session export 超过 2000 万字符，无法完整解析');
      try {
        parseJsonDocument(exported.stdout);
        return exported;
      } catch (error) {
        lastAttempt = { exported, error };
      }
    }
    const dumpPath = await dumpExportDiagnostics(sessionId, lastAttempt.exported);
    throw new Error(`OpenCode export 返回了无效 JSON（session ${sessionId}，原始输出已保存到 ${dumpPath}）`);
  }
}

function isMergedReviewWriteError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return /(?:\b405\b|method not allowed)/.test(message)
    && /(?:merge request|pull request|pr).{0,80}(?:merged|合并)|(?:review|comment).{0,80}(?:after being merged|合并后)/.test(message);
}

function openCodeRunArgs(settings) {
  // 强制私有 server：默认模式 opencode run 接入常驻后台 server，任务会被
  // 重定向到 server 最近活跃的项目（可能是机器人主工作区），agent 随之在
  // 主工作区执行 checkout 等操作。会话目录还需要通过 PWD 对齐。
  const args = ['run', '--standalone', '--format', 'json'];
  if (settings.variant && !settings.model) {
    throw new Error('OPENCODE_VARIANT 需要同时配置 OPENCODE_MODEL');
  }
  if (settings.model) {
    args.push('--model', settings.variant ? `${settings.model}#${settings.variant}` : settings.model);
  }
  if (settings.agent) args.push('--agent', settings.agent);
  if (settings.autoApprove) args.push('--auto');
  return args;
}

function nativeReviewPrompt({ pr, backend, replacements }) {
  if (backend === 'opencode') {
    return `/review ${pr.url}

审查目标是 GitCode PR。只允许通过本地 $REVIEW_BOT_HELPER 命令读取和写入目标 PR，例如：
node "$REVIEW_BOT_HELPER" pr "${pr.url}"
node "$REVIEW_BOT_HELPER" files "${pr.url}"
node "$REVIEW_BOT_HELPER" comments "${pr.url}"
复审时必须使用 comments 返回的完整 discussion 上下文（包括子评论/回复）；不能只看顶层评论，已在回复中明确处理的问题不要重复提出。
禁止使用 WebFetch、browser 或任何网页工具；不要直接访问 PR URL。只操作这个精确 PR。
发现确定缺陷后不要直接调用网页工具，先把每条 finding 放入 findings；由机器人随后使用 inline helper 发布并验证。
最终只输出 JSON：{"findings":[{"path":"repo/relative.py","position":123,"body":"确定的缺陷说明"}],"summary":"审查摘要"}。没有问题时 findings 必须为空。`;
  }
  if (backend === 'claude') return `/code-review ${pr.url}`;
  // Codex's native review command accepts an optional instruction. Keep it
  // limited to the exact PR context; the review methodology comes from Codex.
  return `Review the exact PR ${pr.url} in ${replacements.REVIEW_MODE || 'initial'} mode.\n${replacements.WORKTREE_NOTICE || ''}`;
}

function nativeReviewResult(output, pr) {
  const parsed = parseJsonObject(output);
  if (parsed && ((Array.isArray(parsed.findings) && parsed.findings.every(isNativeFinding))
    || (parsed.status === 'success' && parsed.prUrl === pr.url && parsed.findings === undefined))) {
    // Native review commands may use `blocked` for a review that completed
    // with findings. In this workflow findings are a valid review outcome;
    // only an explicit blocker should fail the task.
    const blockers = Array.isArray(parsed.blockers) ? parsed.blockers.filter((item) => typeof item === 'string') : [];
    return {
      status: parsed.status === 'blocked' && blockers.length > 0 ? 'blocked' : 'success',
      action: 'review',
      prUrl: pr.url,
      unresolvedCount: Number.isInteger(parsed.unresolvedCount) ? parsed.unresolvedCount : 0,
      unresolvedReviewerLogins: Array.isArray(parsed.unresolvedReviewerLogins) ? parsed.unresolvedReviewerLogins : [],
      commentsPosted: Number.isInteger(parsed.commentsPosted) ? parsed.commentsPosted : 0,
      commentsReplied: Number.isInteger(parsed.commentsReplied) ? parsed.commentsReplied : 0,
      commentsResolved: Number.isInteger(parsed.commentsResolved) ? parsed.commentsResolved : 0,
      commitSha: typeof parsed.commitSha === 'string' ? parsed.commitSha : null,
      summary: typeof parsed.summary === 'string' ? parsed.summary : String(output || '').trim(),
      blockers,
    };
  }
  return {
    status: 'blocked',
    action: 'review',
    prUrl: pr.url,
    unresolvedCount: 0,
    unresolvedReviewerLogins: [],
    commentsPosted: 0,
    commentsReplied: 0,
    commentsResolved: 0,
    commitSha: null,
    summary: '原生 review 未返回符合约定的 JSON findings',
    blockers: ['必须返回包含 findings 数组的 JSON 对象，不能返回 Markdown 或纯文本'],
  };
}

function nativeFindings(output) {
  const parsed = parseJsonObject(output);
  if (!Array.isArray(parsed?.findings) || !parsed.findings.every(isNativeFinding)) return [];
  return parsed.findings.map((finding) => ({
    path: finding.path.trim(), position: finding.position, body: finding.body.trim(),
  }));
}

function isNativeReviewJson(output, pr) {
  const parsed = parseJsonObject(output);
  return Boolean(parsed && ((Array.isArray(parsed.findings) && parsed.findings.every(isNativeFinding))
    || (parsed.status === 'success' && parsed.prUrl === pr.url && parsed.findings === undefined)));
}

function diffLinePositions(patch) {
  const result = [];
  let newLine = 0;
  let diffPosition = 0;
  for (const line of String(patch).split(/\r?\n/)) {
    const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      newLine = Number(header[1]);
      diffPosition = 0;
      continue;
    }
    if (!newLine || line.startsWith('\\')) continue;
    diffPosition += 1;
    if (line.startsWith('+') || line.startsWith(' ')) {
      if (line.startsWith('+')) result.push([newLine, diffPosition]);
      newLine += 1;
    }
  }
  return result;
}

function isNativeFinding(finding) {
  return finding && typeof finding.path === 'string' && finding.path.trim()
    && !path.isAbsolute(finding.path) && !path.normalize(finding.path).startsWith(`..${path.sep}`)
    && Number.isInteger(finding.position) && finding.position > 0
    && typeof finding.body === 'string' && finding.body.trim();
}

function runProcess({
  bin, args, cwd, env, stdin, timeoutMs, onStdout, onStderr, signal,
  stopOnTerminalError = true, terminalErrorGraceMs = 30_000, allowNonZeroExit = false,
  stdoutLimit = 200_000,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancellationError());
      return;
    }
    const child = spawn(bin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stdoutTruncated = false;
    let stderr = '';
    let timedOut = false;
    let terminalError;
    let cancelled = false;
    let settled = false;
    let forceKillTimer;
    let exitDrainTimer;
    const settle = (code, exitSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKillTimer);
      clearTimeout(exitDrainTimer);
      signal?.removeEventListener('abort', onAbort);
      if (timedOut) {
        reject(new Error(`${path.basename(bin)} 运行超过 ${formatDuration(timeoutMs)}，已终止`));
        return;
      }
      if (cancelled) {
        reject(cancellationError());
        return;
      }
      if (terminalError) {
        reject(terminalError);
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr, ...(stdoutTruncated ? { stdoutTruncated: true } : {}) });
        return;
      }
      if (allowNonZeroExit) {
        resolve({ stdout, stderr, exitCode: code, exitSignal, ...(stdoutTruncated ? { stdoutTruncated: true } : {}) });
        return;
      }
      reject(new Error(`${path.basename(bin)} 退出异常 code=${code} signal=${exitSignal || '-'} stderr=${stderr.slice(-2000)}`));
    };
    const stopForTerminalError = (error) => {
      if (!(error instanceof Error) || terminalError || timedOut || settled) return;
      terminalError = error;
      if (!stopOnTerminalError) {
        // Give the CLI time to flush its persistent session, then clean up a
        // process that failed to exit on its own.
        forceKillTimer = setTimeout(() => {
          if (settled) return;
          console.error(`[agent:process] ${path.basename(bin)} 终态失败后未退出，正在终止进程组`);
          terminateProcessTree(child, 'SIGTERM');
          forceKillTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 10_000);
          forceKillTimer.unref();
        }, terminalErrorGraceMs);
        forceKillTimer.unref();
        return;
      }
      console.error(`[agent:process] ${path.basename(bin)} 报告终态失败，正在终止进程组`);
      terminateProcessTree(child, 'SIGTERM');
      forceKillTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 10_000);
      forceKillTimer.unref();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      console.error(`[agent:process] ${path.basename(bin)} 超过 ${formatDuration(timeoutMs)}，正在终止进程组`);
      terminateProcessTree(child, 'SIGTERM');
      forceKillTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 10_000);
      forceKillTimer.unref();
    }, timeoutMs);
    const onAbort = () => {
      if (settled || timedOut || cancelled) return;
      cancelled = true;
      console.error(`[agent:process] ${path.basename(bin)} 收到取消请求，正在终止进程组`);
      terminateProcessTree(child, 'SIGTERM');
      forceKillTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 10_000);
      forceKillTimer.unref();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on('data', (chunk) => {
      const next = stdout + chunk.toString();
      if (next.length > stdoutLimit) stdoutTruncated = true;
      stdout = next.length > stdoutLimit ? next.slice(-stdoutLimit) : next;
      stopForTerminalError(onStdout?.(chunk.toString()));
    });
    child.stderr.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk);
      onStderr?.(chunk.toString());
    });
    if (child.stdin) {
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') reject(error);
      });
    }
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKillTimer);
      clearTimeout(exitDrainTimer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      // Descendants can inherit stdout/stderr and keep Node's `close` event from
      // firing after the actual CLI process has exited. Give the pipes a short
      // drain window, then clean up the orphaned process group and use the main
      // process exit status instead of waiting until the task timeout.
      exitDrainTimer = setTimeout(() => {
        if (settled) return;
        console.warn(`[agent:process] ${path.basename(bin)} 主进程已退出但输出管道未关闭，正在清理遗留进程组`);
        terminateProcessTree(child, 'SIGKILL');
        settle(code, signal);
      }, 1_000);
    });
    child.on('close', settle);
    if (child.stdin) child.stdin.end(stdin);
  });
}

function terminateProcessTree(child, signal) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error.code !== 'ESRCH') console.warn(`[agent:process] 无法发送 ${signal}: ${error.message}`);
  }
}

function cancellationError() {
  const error = new Error('任务已取消');
  error.code = 'TASK_CANCELLED';
  return error;
}

function createJsonEventProgress({ prefix, summarize, terminalFailure }) {
  let pending = '';
  let sessionId = null;
  let terminalError = null;
  let lastErrorDetail = '';
  const emitted = new Set();
  const consume = (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const discoveredSessionId = extractAgentSessionId(event);
    if (!sessionId && discoveredSessionId) {
      sessionId = discoveredSessionId;
      console.log(`${prefix} 会话已识别 session=${sessionId}`);
    }
    const eventError = eventErrorDetail(event);
    if (eventError && (event.type === 'error' || event.type === 'turn.failed')) {
      lastErrorDetail = eventError;
    }
    if (!terminalError) {
      const failure = terminalFailure?.(event);
      if (failure) {
        const session = sessionId ? `（session ${sessionId}）` : '';
        const detail = lastErrorDetail && !failure.includes(lastErrorDetail) ? `: ${lastErrorDetail}` : '';
        terminalError = new Error(`${failure}${detail}${session}`);
      }
    }
    const message = summarize(event);
    if (!message || emitted.has(message)) return;
    emitted.add(message);
    console.log(`${prefix} ${message}`);
  };
  return {
    get sessionId() {
      return sessionId;
    },
    write(chunk) {
      pending += String(chunk).replaceAll('\r', '\n');
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      for (const line of lines) consume(line);
      return terminalError;
    },
    flush() {
      if (pending) consume(pending);
      pending = '';
    },
  };
}

function codexTerminalFailure(event) {
  return event?.type === 'turn.failed' ? 'codex 模型报告执行失败' : null;
}

function eventErrorDetail(event) {
  const values = [
    event?.error,
    event?.message,
    event?.detail,
    event?.reason,
    event?.cause,
    event?.item?.error,
    event?.item?.message,
  ];
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text) return oneLine(text);
  }
  return '';
}

function extractAgentSessionId(event) {
  for (const value of [
    event?.session_id,
    event?.thread_id,
    event?.sessionID,
    event?.sessionId,
    event?.part?.sessionID,
    event?.part?.sessionId,
  ]) {
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

export function summarizeCodexEvent(event) {
  if (event?.type === 'turn.started') return '模型开始处理';
  if (event?.type === 'turn.completed') return '模型处理完成，正在校验结果';
  if (event?.type === 'turn.failed') return '模型报告执行失败';
  if (event?.type === 'error') return '模型报告错误，等待 Codex 重试或退出';
  if (!event?.type?.startsWith('item.') || !event.item) return null;
  const failed = ['failed', 'error'].includes(event.item.status);
  if (failed && event.item.type === 'command_execution') return '命令或测试执行失败';
  if (failed && event.item.type === 'mcp_tool_call') return '外部工具调用失败';
  if (event.type !== 'item.started') return null;
  const messages = {
    command_execution: '正在运行命令或测试',
    file_change: '正在修改代码',
    mcp_tool_call: '正在调用 GitCode 或其他工具',
    web_search: '正在检索资料',
    plan_update: '正在更新执行计划',
  };
  return messages[event.item.type] || null;
}

export function summarizeOpenCodeEvent(event) {
  const type = String(event?.type || event?.part?.type || '').replaceAll('-', '_').toLowerCase();
  if (type === 'step_start') return '模型开始处理';
  if (type === 'step_finish' || type === 'step_completed') return '模型处理完成，正在校验结果';
  if (type.includes('file') && (type.includes('change') || type.includes('edit'))) return '正在修改代码';
  if (type.includes('tool')) return '正在调用工具';
  if (type.includes('error') || type.includes('failed')) return '模型报告执行失败';
  return null;
}

function claudeTerminalFailure(event) {
  const isResult = event?.type === 'result' || (!event?.type && (event?.result !== undefined || event?.structured_output));
  if (!isResult || !(event.is_error || event.subtype === 'error' || event.subtype === 'failed')) return null;
  const details = [
    event.subtype && `subtype=${event.subtype}`,
    event.error && `error=${typeof event.error === 'string' ? event.error : JSON.stringify(event.error)}`,
    typeof event.result === 'string' && event.result,
    Array.isArray(event.permission_denials) && event.permission_denials.length
      && `permission_denials=${JSON.stringify(event.permission_denials)}`,
  ].filter(Boolean).join(' ');
  return `claude 模型报告执行失败${details ? `: ${oneLine(details)}` : ''}`;
}

export function summarizeClaudeEvent(event) {
  if (event?.type === 'system' && event.subtype === 'init') return '模型开始处理';
  if (event?.type === 'result') return claudeTerminalFailure(event)
    ? '模型报告执行失败' : '模型处理完成，正在校验结果';
  if (event?.type === 'assistant' && event.message?.content?.some((part) => part.type === 'tool_use')) {
    return '正在调用工具';
  }
  return null;
}

export function parseClaudeCompletion(stdout) {
  let result;
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.type === 'result' || (!event?.type && (event?.result !== undefined || event?.structured_output))) result = event;
    } catch {}
  }
  if (!result) throw new Error('claude 已结束但未生成最终结果');
  if (claudeTerminalFailure(result)) throw new Error('claude 模型报告执行失败');
  return result;
}

function formatDuration(durationMs) {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m${remainder}s` : `${minutes}m`;
}

function oneLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

export function parseOpenCodeResult(stdout) {
  const textParts = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      const text = event?.part?.text ?? event?.text ?? event?.content?.text;
      if (typeof text === 'string') textParts.push(text);
    } catch {
      textParts.push(line);
    }
  }
  const candidates = [...textParts].reverse();
  candidates.push(textParts.join(''));
  for (const candidate of candidates) {
    const parsed = parseJsonObject(candidate);
    if (parsed) return parsed;
  }
  throw new Error('OpenCode 没有返回可解析的 JSON 最终结果');
}

export function parseOpenCodeText(stdout) {
  const textParts = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      const text = event?.part?.text ?? event?.text ?? event?.content?.text;
      if (typeof text === 'string' && text.trim()) textParts.push(text.trim());
    } catch {
      textParts.push(line.trim());
    }
  }
  return textParts.at(-1) || '';
}

export function extractOpenCodeSessionId(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (typeof event.sessionID === 'string' && event.sessionID) return event.sessionID;
    } catch {}
  }
  return null;
}

// `opencode run --format json` reports provider/model failures as terminal
// `error` events on stdout while exiting non-zero, e.g.
// {"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: ..."}}.
export function openCodeStreamError(stdout) {
  let message = null;
  for (const line of String(stdout).split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.type !== 'error') continue;
      const detail = event.error?.message ?? event.message ?? event.error;
      message = typeof detail === 'string' && detail.trim() ? detail.trim() : '未知错误';
    } catch {}
  }
  return message;
}

export function parseOpenCodeExport(stdout) {
  let exported;
  try {
    exported = parseJsonDocument(stdout);
  } catch {
    throw new Error('OpenCode export 返回了无效 JSON');
  }
  const messages = Array.isArray(exported?.messages) ? exported.messages : [];
  const lastAssistant = messages.findLast((message) => (message?.info?.role ?? message?.type) === 'assistant');
  // Older exports may omit message roles. Read only message text, never
  // nested tool content, which can contain unrelated JSON.
  const finalMessage = lastAssistant ?? messages.findLast((message) => !(message?.info?.role ?? message?.type));
  const parts = finalMessage?.parts ?? finalMessage?.content;
  const texts = Array.isArray(parts)
    ? parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text)
    : [];
  for (const text of [...texts].reverse().concat(texts.join(''))) {
    const parsed = parseJsonObject(text);
    if (parsed) return parsed;
  }
  if (lastAssistant?.finish === 'length' || lastAssistant?.info?.finish === 'length') {
    throw new Error('OpenCode 达到模型输出长度上限，任务未生成最终结果；请缩小任务范围后重试');
  }
  throw new Error('OpenCode session export 中没有可解析的 JSON 最终结果');
}

// `session export` normally writes one JSON document, but some OpenCode
// versions prepend/append diagnostic lines. Accept the document when it is
// surrounded by such lines while still rejecting truncated JSON.
function parseJsonDocument(value) {
  const text = String(value).trim();
  try { return JSON.parse(text); } catch {}
  const starts = [text.indexOf('{'), text.indexOf('[')].filter((index) => index >= 0);
  if (!starts.length) throw new Error('no JSON document');
  const start = Math.min(...starts);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (end < start) throw new Error('incomplete JSON document');
  return JSON.parse(text.slice(start, end + 1));
}

// Exports occasionally fail while the OpenCode background service is under
// load; persist the raw output so the failure can be inspected afterwards.
async function dumpExportDiagnostics(sessionId, exported) {
  try {
    const directory = path.join(os.tmpdir(), 'feishu-bot-diagnostics');
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, `opencode-export-${sessionId}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
    const body = `--- stdout (${exported.stdout.length} chars) ---\n${exported.stdout}\n--- stderr ---\n${exported.stderr || ''}\n`;
    await fs.writeFile(file, body);
    return file;
  } catch {
    return '<诊断输出保存失败>';
  }
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancellationError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancellationError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseJsonObject(value) {
  const text = String(value).trim();
  const fences = [...text.matchAll(/^[ \t]*```([^\r\n]*)\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm)];
  const lastFence = fences.at(-1);
  const cleaned = lastFence && lastFence.index + lastFence[0].length === text.length
    && ['', 'json'].includes(lastFence[1].trim().toLowerCase()) ? lastFence[2].trim() : text;
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}

function validateAgentResult(result, pr) {
  const allowedKeys = new Set([
    'status', 'action', 'prUrl', 'unresolvedCount', 'unresolvedReviewerLogins',
    'commentsPosted', 'commentsReplied', 'commentsResolved', 'commitSha', 'summary', 'blockers',
  ]);
  if (!result || typeof result !== 'object' || result.prUrl !== pr.url) {
    throw new Error('agent 返回结果中的 PR URL 不匹配');
  }
  if (Object.keys(result).some((key) => !allowedKeys.has(key)) || Object.keys(result).length !== allowedKeys.size) {
    throw new Error('agent 返回结果不符合约定字段集合');
  }
  if (!['success', 'blocked'].includes(result.status)) throw new Error(`agent 返回了未知状态: ${oneLine(result.status)}`);
  if (!['inspect', 'review', 'address_feedback'].includes(result.action)) throw new Error(`agent 返回了未知 action: ${oneLine(result.action)}`);
  for (const field of ['unresolvedCount', 'commentsPosted', 'commentsReplied', 'commentsResolved']) {
    if (!Number.isInteger(result[field]) || result[field] < 0) throw new Error(`agent 返回的 ${field} 无效`);
  }
  if (!Array.isArray(result.unresolvedReviewerLogins)
    || result.unresolvedReviewerLogins.some((item) => typeof item !== 'string')
    || !Array.isArray(result.blockers)
    || result.blockers.some((item) => typeof item !== 'string')) {
    throw new Error('agent 返回的列表字段无效');
  }
  if (typeof result.summary !== 'string' || (result.commitSha !== null && typeof result.commitSha !== 'string')) {
    throw new Error('agent 返回的摘要或 commitSha 无效');
  }
}

function appendBounded(current, chunk) {
  const next = current + chunk.toString();
  return next.length > 200_000 ? next.slice(-200_000) : next;
}
