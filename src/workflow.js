import { activeProvider, repositoryConfig, identityLogin, identityByLogin } from './repository.js';
import { assertAllowedPr, isPrClosedOrMerged, prMetadata, parsePrUrl } from './pr.js';
import { KeyedQueue } from './keyed-queue.js';
import { PROGRESS_HEARTBEAT_MS } from './progress.js';
import {
  buildWeeklySummaryPrompt,
  collectWeeklyCommits,
  formatWeeklyReport,
  isWeeklyReportRequest,
} from './weekly-report.js';

const BOT_PROTOCOL_PREFIX = 'review-bot';
const TERMINAL_PHASES = new Set(['completed', 'failed', 'cancelled']);
const BOT_PROTOCOL_PATTERN = /\[review-bot action=(request|result) mode=(initial|rereview) cycle=(\d+)(?: status=(success|failed))?\]/i;
const COMPATIBLE_BOT_FAILURE_PATTERN = /(?:审查|复审|检视|评审|review).{0,16}(?:失败|出错|报错|无法完成|被阻塞|failed|error|blocked)/i;
const COMPATIBLE_BOT_PROGRESS_PATTERN = /(?:正在|处理中|已收到|开始(?:审查|复审|检视|评审)|稍后|完成后|请(?:审查|复审|检视|评审))/i;
const COMPATIBLE_BOT_REQUEST_PATTERN = /(?:请|麻烦|帮忙|协助).{0,16}(?:审查|复审|检视|评审|review)|please.{0,16}(?:review|re-review)/i;
const COMPATIBLE_BOT_BARE_REQUEST_PATTERN = /(?:再次|重新|继续)?(?:审查|复审|检视|评审)(?:一下)?[\s:：，,]*(?:https?:\/\/|\[https?:\/\/)|(?:re-?review|review(?:\s+again)?)[\s:：,]*(?:https?:\/\/|\[https?:\/\/)/i;
const COMPATIBLE_FEEDBACK_RESOLVED_PATTERN = /(?:审查|review)?(?:意见|评论|comments?).{0,8}(?:(?:均|都|全部)?已|已经)(?:解决|处理|修复|回复)|(?:review\s+)?comments?.{0,8}(?:resolved|addressed|fixed)/i;
const COMPATIBLE_BOT_SUCCESS_PATTERNS = [
  /(?:审查|复审|检视|评审)(?:意见|评论)?.{0,8}(?:已提交|提交完成|已完成|完成|完毕)/i,
  /已(?:完成|结束)(?:本次)?(?:审查|复审|检视|评审)/i,
  /(?:意见|评论|inline\s+comments?|comments?).{0,8}(?:已提交|提交完成|已发布|发布完成)/i,
  /(?:review).{0,8}(?:completed|done|finished|submitted|已完成|完成|完毕|已提交)/i,
  /(?:comments?).{0,8}(?:submitted|posted|completed)/i,
  /未发现.{0,8}(?:问题|意见|评论)/i,
];
export class ReviewWorkflow {
  constructor({ config, store, feishu, agent, client, gitcode, identities }) {
    this.config = config;
    this.store = store;
    this.feishu = feishu;
    this.agent = agent;
    this.client = client || gitcode;
    this.provider = activeProvider(config);
    this.repository = repositoryConfig(config);
    this.identities = identities;
    this.queue = new KeyedQueue();
    this.agentQueue = new KeyedQueue();
    this.activeAgentTasks = new Map();
    this.cancelledAgentKeys = new Set();
  }

  async recoverInterruptedTasks() {
    for (const request of this.store.listRunningExternalReviewRequests()) {
      if ((parsePrUrl(request.prUrl)?.provider || (request.prKey?.startsWith('github:') ? 'github' : 'gitcode')) !== this.provider) continue;
      const marker = buildReviewBotProtocol({
        action: 'result', mode: request.mode, cycle: request.cycle, status: 'failed',
      });
      const message = `${marker} 服务重启中断了审查任务，请重新发起：${request.prUrl || request.prKey}`;
      await this.store.completeExternalReviewRequest(request, message, { success: false });
      await this.#sendProgress(request.chatId, message,
        [this.#person(request.requesterOpenId, '发起机器人')]);
    }
    for (const savedState of this.store.listPrs()) {
      if ((parsePrUrl(savedState.url)?.provider || 'gitcode') !== this.provider) continue;
      let state = savedState;
      if (TERMINAL_PHASES.has(state.phase)) continue;
      if ((!Array.isArray(state.reviewers) || state.reviewers.length === 0)
        && Object.keys(state.pending || {}).length > 0) {
        const migrated = Object.keys(state.pending).map((login) => identityByLogin(this.identities, login));
        if (migrated.every(Boolean)) {
          state = await this.store.updatePr(state.key, (current) => ({
            ...current,
            reviewers: migrated.map(reviewerFromIdentity),
          }));
        } else if (state.phase !== 'addressing_feedback') {
          const reason = '旧状态中的 reviewer 无法映射到 IDENTITY_MAPPINGS_JSON，请重新发起该 PR 的审查';
          await this.store.updatePr(state.key, (current) => ({ ...current, phase: 'failed', lastError: reason }));
          await this.#sendProgress(state.chatId, `${reason}：${state.url}`,
            state.requesterOpenId ? [this.#person(state.requesterOpenId, state.requesterName || '发起人')] : []);
          continue;
        }
      }
      if (state.phase !== 'addressing_feedback') continue;

      const reason = '服务重启中断了本地 agent 任务，请重新发起该 PR 的审查';
      await this.store.updatePr(state.key, (current) => ({ ...current, phase: 'failed', lastError: reason }));
      console.warn(`[workflow] 恢复中断任务 ${state.key}: ${reason}`);
      await this.#sendProgress(state.chatId, `${reason}：${state.url}`,
        state.requesterOpenId ? [this.#person(state.requesterOpenId, state.requesterName || '发起人')] : []);
    }
  }

  async onFeishuMessage(event, contextualPr = null) {
    if (!event.messageId || !event.chatId || !event.senderOpenId) return;
    if (!(await this.store.claimMessage(event.messageId))) return;
    if (event.messageType && event.messageType !== 'text') {
      await this.feishu.send(event.chatId, '请使用文本消息并附上 PR 链接。');
      return;
    }
    // Feishu may deliver the bot's own group message back through the event
    // stream. It must never be treated as a new user review request.
    if (event.senderOpenId === this.identities.self.botOpenId) {
      console.log(`[workflow] 忽略当前 bot 自身回流消息 message=${event.messageId}`);
      return;
    }

    const protocol = parseReviewBotProtocol(event.text);
    if (isWeeklyReportRequest(event.text) && !isBotSender(event, protocol)) {
      return this.queue.enqueue('weekly-report', () => this.#sendWeeklyReport(event))
        .catch((error) => this.#reportWeeklyReportFailure(event, error));
    }
    if (isChatIdRequest(event.text) && !isBotSender(event, protocol)) {
      console.log(`[setup] AUTO_REVIEW_CHAT_ID=${event.chatId}`);
      await this.feishu.send(event.chatId,
        `当前会话 chat_id：${event.chatId}。请写入 AUTO_REVIEW_CHAT_ID 后重启服务。`,
        [this.#person(event.senderOpenId, '配置人')]);
      return;
    }
    if (isOpenIdRequest(event.text) && !isBotSender(event, protocol)) {
      console.log(`[setup] FEISHU_OPEN_ID=${event.senderOpenId}`);
      await this.feishu.send(event.chatId,
        `你的飞书 open_id 是 ${event.senderOpenId}，请填入 IDENTITY_MAPPINGS_JSON 的 feishuOpenId。`,
        [this.#person(event.senderOpenId, '配置人')]);
      return;
    }

    let pr = parsePrUrl(event.text) || contextualPr;
    if (!pr) {
      const active = this.store.findActivePr(event.chatId);
      if (active) pr = parsePrUrl(active.url);
    }
    if (isCancellationRequest(event.text) && !isBotSender(event, protocol)) {
      if (pr) {
        try { assertAllowedPr(pr, this.repository.allowedRepos, this.provider); }
        catch (error) {
          await this.feishu.send(event.chatId, error.message, [this.#person(event.senderOpenId, '操作人')]);
          return;
        }
      }
      return this.#cancelRequestedTask(pr, event);
    }
    try {
      assertAllowedPr(pr, this.repository.allowedRepos, this.provider);
    } catch (error) {
      await this.feishu.send(event.chatId, error.message, [this.#person(event.senderOpenId, '发起人')]);
      return;
    }

    const owned = this.store.getPr(pr.key);
    if (isManualReviewCompletionRequest(event.text) && !isBotSender(event, protocol)) {
      if (!owned) {
        await this.feishu.send(event.chatId, `当前没有等待人工确认的审查任务：${pr.url}`,
          [this.#person(event.senderOpenId, '操作人')]);
        return;
      }
      return this.queue.enqueue(pr.key, () => this.#confirmReviewComplete(pr, event))
        .catch((error) => this.#reportFailure(event.chatId, pr, error));
    }
    if (!owned && isBotSender(event, protocol) && !isReviewRequest(event.text, protocol)) {
      console.warn(`[workflow] 忽略无对应任务的机器人状态消息 sender=${event.senderOpenId} pr=${pr.key}`);
      return;
    }

    if (event.senderOpenId === this.identities.self.feishuOpenId) {
      return this.queue.enqueue(pr.key, () => this.#startManualRequest(pr, event, protocol))
        .catch((error) => this.#reportFailure(event.chatId, pr, error));
    }

    if (owned) {
      return this.queue.enqueue(pr.key, () => this.#handleOwnedPrSignal(pr, event, protocol))
        .catch((error) => this.#reportFailure(event.chatId, pr, error));
    }

    try {
      const request = await this.#claimExternalReview(pr, event, protocol);
      if (!request) return;
      return this.queue.enqueue(pr.key, () => this.#reviewForExternalRequester(pr, event, protocol, request))
        .catch((error) => this.#reportFailure(event.chatId, pr, error));
    } catch (error) {
      return this.#reportFailure(event.chatId, pr, error);
    }
  }

  async #startManualRequest(pr, event, protocol) {
    const details = await this.client.getPr(pr);
    const metadata = prMetadata(details, this.provider);
    if (metadata.authorLogin.toLowerCase() !== identityLogin(this.identities.self).toLowerCase()) {
      const request = await this.#claimExternalReview(pr, event, protocol, metadata);
      if (!request) return;
      return this.#reviewForExternalRequester(pr, event, protocol, request);
    }
    if (this.provider === 'github' && details.requested_teams?.length) {
      throw new Error('GitHub 团队审查请求暂不支持自动分发，请在 PR Reviewers 中指定个人');
    }
    const reviewers = this.#reviewersForAssignees(metadata.assigneeLogins);
    if (reviewers.missing.length > 0 || reviewers.matched.length === 0) {
      const reason = reviewers.missing.length
        ? `以下审查人缺少三方映射：${reviewers.missing.join(', ')}`
        : '该 PR 尚未配置其他审查人';
      await this.feishu.send(event.chatId, `${reason}：${pr.url}`,
        [this.#person(event.senderOpenId, this.identities.self.displayName)]);
      return;
    }
    return this.#startOwnedReview(pr, event, reviewers.matched, { source: 'manual', headSha: metadata.headSha });
  }

  async startAutomaticOwnedReview({ pr, reviewers, headSha }) {
    return this.queue.enqueue(pr.key, () => this.#startOwnedReview(pr, {
      chatId: this.config.feishu.autoReviewChatId,
      chatType: 'group',
      senderOpenId: this.identities.self.feishuOpenId,
    }, reviewers, { source: 'automatic', headSha }));
  }

  async #sendWeeklyReport(event) {
    await this.#sendProgress(event.chatId, '正在汇总各仓库的本周提交，请稍候…',
      [this.#person(event.senderOpenId, '发起人')]);
    const collected = await collectWeeklyCommits(this.config.weeklyWorkdirs || this.repository.workdirs);
    let report;
    if (typeof this.agent.runWeeklySummary === 'function') {
      const prompt = buildWeeklySummaryPrompt({
        ...collected,
        identities: this.config.identityMappings || [],
      });
      const generated = await this.agent.runWeeklySummary({ prompt, data: collected });
      report = String(generated?.text || generated || '').trim();
      if (!report) throw new Error('AI 未返回周报正文');
    } else {
      report = formatWeeklyReport(collected);
    }
    await this.feishu.send(event.chatId, report, [this.#person(event.senderOpenId, '发起人')]);
    return { sent: true };
  }

  async #reportWeeklyReportFailure(event, error) {
    const reason = safeError(error);
    console.error('[workflow] 生成周报失败:', error);
    await this.feishu.send(event.chatId, `生成本周提交周报失败：${reason}`,
      [this.#person(event.senderOpenId, '发起人')]);
    return { sent: false, reason };
  }

  async reviewAutomatically({ pr, authorIdentity, authorLogin, headSha, attempt, maxAttempts }) {
    return this.queue.enqueue(pr.key,
      () => this.#reviewAutomatically(pr, authorIdentity, authorLogin, { headSha, attempt, maxAttempts }));
  }

  async #startOwnedReview(pr, event, reviewers, { source, headSha }) {
    // Recheck inside the PR queue: a Feishu round may finish after the scan.
    if (source === 'automatic') {
      const reason = this.store.automaticOwnedReviewBlockReason(pr.key, {
        headSha, maxReviewCycles: this.config.maxReviewCycles,
      });
      if (reason) return { started: false, skipped: true, reason };
    }
    if (event.chatType === 'p2p') {
      await this.feishu.send(event.chatId,
        `PR 审查人使用飞书机器人协作，无法在单聊中完成互审。请在包含全部机器人的群聊中重新发起：${pr.url}`,
        [this.#person(event.senderOpenId, this.identities.self.displayName)]);
      return { started: false, reason: 'p2p' };
    }
    const existing = this.store.getPr(pr.key);
    if (existing && !TERMINAL_PHASES.has(existing.phase)) {
      await this.feishu.send(event.chatId, `该 PR 已在处理中（${existing.phase}）：${pr.url}`,
        [this.#person(event.senderOpenId, this.identities.self.displayName)]);
      return { started: false, reason: 'active' };
    }
    this.cancelledAgentKeys.delete(pr.key);
    const pending = Object.fromEntries(reviewers.map((reviewer) => [reviewer.id, 'pending']));
    const state = await this.store.putPr({
      key: pr.key,
      url: pr.url,
      chatId: event.chatId,
      requesterOpenId: event.senderOpenId,
      requesterName: this.identities.self.displayName,
      phase: 'awaiting_review',
      cycle: 0,
      pending,
      reviewers,
      source,
      headSha,
    });
    await this.#sendProgress(event.chatId,
      `已收到 PR 审查请求，正在启动 ${reviewers.length} 个 reviewer：${pr.url}`);
    const delivered = await this.#requestReviewers(pr, state, reviewers, 'initial');
    if (!delivered) throw new Error('至少一个审查机器人请求发送失败');
    return { started: true };
  }

  async #requestReviewers(pr, state, reviewers, mode) {
    for (const reviewer of reviewers) {
      const marker = buildReviewBotProtocol({ action: 'request', mode, cycle: state.cycle });
      const instruction = mode === 'rereview' ? '请复审并验证已回复的 comments' : '请审查并提交 inline comments';
      try {
        await this.feishu.send(state.chatId, `${marker} ${instruction}：${pr.url}`, [reviewer]);
      } catch (error) {
        await this.#recordReviewerOutcome(pr, reviewer.id, false, safeError(error));
        return false;
      }
    }
    return true;
  }

  async #handleOwnedPrSignal(pr, event, protocol) {
    const state = this.store.getPr(pr.key);
    if (!state || TERMINAL_PHASES.has(state.phase)) return;

    const reviewer = (state.reviewers || []).find((item) => item.openId === event.senderOpenId);
    if (reviewer) {
      let success;
      if (protocol?.action === 'result') {
        if (protocol.cycle !== state.cycle) {
          console.log(`[workflow] 忽略 ${reviewer.id} 的过期复审结果: cycle=${protocol.cycle}, current=${state.cycle}`);
          return;
        }
        success = protocol.status !== 'failed';
      } else {
        const linkedPr = parsePrUrl(event.text);
        const compatibleResult = parseCompatibleReviewBotResult(event.text);
        if (!linkedPr || linkedPr.key !== pr.key) {
          console.warn(`[workflow] 忽略 ${reviewer.id} 缺少结果标记的消息`);
          return;
        }
        if (compatibleResult) {
          success = compatibleResult.status === 'success';
          console.warn(`[workflow] 接收 ${reviewer.id} 的第三方兼容结果 status=${compatibleResult.status} pr=${pr.key}`);
        } else {
          success = await this.#inferReviewerCompletion(pr, reviewer);
          if (success === null) {
            console.warn(`[workflow] 忽略 ${reviewer.id} 缺少结果标记的消息，当前 PR 尚无该 reviewer 评论`);
            return;
          }
          console.warn(`[workflow] 根据 GitCode 当前状态接收 ${reviewer.id} 的审查结果 pr=${pr.key}`);
        }
      }
      await this.#recordReviewerOutcome(pr, reviewer.id, success,
        success ? undefined : `审查机器人 ${reviewer.name} 报告执行失败`);
      return;
    }

    if (isBotSender(event, protocol)) {
      console.warn(`[workflow] 忽略未配置机器人 ${event.senderOpenId} 对 ${pr.key} 的状态消息`);
      return;
    }

    // 已映射的人工 reviewer @ 本机器人时，保留直接以远端 comments
    // 为准的协作方式；其他普通人工消息需要明确的确认命令。
    const humanReviewer = (state.reviewers || []).some((item) => {
      const identity = typeof this.identities.byBotOpenId === 'function'
        ? this.identities.byBotOpenId(item.openId)
        : null;
      return identity?.feishuOpenId === event.senderOpenId;
    });
    if (humanReviewer) {
      await this.#processReviewRound(pr, state);
      return;
    }
    console.log(`[workflow] 忽略未确认的人工消息 pr=${pr.key} message=${event.messageId} sender=${event.senderOpenId} senderType=${event.senderType || 'unknown'} phase=${state.phase} reviewerOpenIds=${(state.reviewers || []).map((item) => item.openId).join(',')}`);
  }

  async #confirmReviewComplete(pr, event) {
    const state = this.store.getPr(pr.key);
    // Older failed states predate failedFromPhase. A round whose reviewers all
    // completed and which did not stop at the cycle limit is a resumable
    // feedback-addressing failure.
    const legacyFeedbackFailure = state?.phase === 'failed'
      && !state.stopReason
      && Object.keys(state.pending || {}).length > 0
      && Object.values(state.pending || {}).every((status) => ['done', 'manual_done'].includes(status));
    const canResumeFeedback = state?.phase === 'failed'
      && (state.failedFromPhase === 'addressing_feedback' || legacyFeedbackFailure);
    if (!state || (TERMINAL_PHASES.has(state.phase) && !canResumeFeedback)) {
      await this.feishu.send(event.chatId, `该 PR 当前没有等待人工确认的审查任务：${pr.url}`,
        [this.#person(event.senderOpenId, '操作人')]);
      return { confirmed: false, reason: 'not-awaiting-review' };
    }
    if (!canResumeFeedback && !['awaiting_review', 'awaiting_rereview'].includes(state.phase)) {
      await this.feishu.send(event.chatId,
        `该 PR 当前处于 ${state.phase}，暂不能人工确认审查完成：${pr.url}`,
        [this.#person(event.senderOpenId, '操作人')]);
      return { confirmed: false, reason: 'phase' };
    }

    const pending = Object.fromEntries(Object.entries(state.pending || {})
      .map(([reviewerId, status]) => [reviewerId, status === 'pending' ? 'manual_done' : status]));
    const skippedReviewers = Object.entries(state.pending || {})
      .filter(([, status]) => status === 'pending')
      .map(([reviewerId]) => reviewerId);
    const confirmed = await this.store.updatePr(pr.key, (current) => ({
      ...current,
      ...(canResumeFeedback ? { phase: 'awaiting_review' } : {}),
      pending,
      manualReviewSkippedReviewers: skippedReviewers,
      manualReviewConfirmedAt: new Date().toISOString(),
      manualReviewConfirmedBy: event.senderOpenId,
    }));
    const pendingCount = Object.values(state.pending || {})
      .filter((status) => status === 'pending').length;
    await this.#sendProgress(state.chatId,
      `已人工确认审查完成${pendingCount ? `（跳过 ${pendingCount} 个未返回结果的 reviewer）` : ''}，正在同步 ${this.provider === 'gitcode' ? 'GitCode' : '远端'} comments 状态：${pr.url}`,
      [this.#person(event.senderOpenId, '操作人')]);
    await this.#processReviewRound(pr, confirmed, { completionAnnounced: true });
    return { confirmed: true, skippedReviewers: pendingCount };
  }

  async #inferReviewerCompletion(pr, reviewer) {
    try {
      const details = await this.client.getPr(pr);
      if (isPrClosedOrMerged(details)) return true;
      const comments = await this.client.listComments(pr);
      const login = String(reviewer.gitcodeLogin || reviewer.githubLogin || reviewer.id || '').toLowerCase();
      if (!login) return null;
      const hasReviewerComment = comments.some((comment) => {
        const author = comment?.user?.login
          ?? comment?.user?.username
          ?? comment?.author?.login
          ?? comment?.author?.username
          ?? comment?.creator?.login
          ?? comment?.creator?.username;
        return String(author || '').trim().toLowerCase() === login;
      });
      return hasReviewerComment ? true : null;
    } catch (error) {
      console.warn(`[workflow] 无法根据 GitCode 当前状态判断 ${reviewer.id} 的结果: ${safeError(error)}`);
      return null;
    }
  }

  async #recordReviewerOutcome(pr, reviewerId, success, error) {
    let state = this.store.getPr(pr.key);
    if (!state || TERMINAL_PHASES.has(state.phase)) return;
    if (!(reviewerId in state.pending)) {
      console.warn(`[workflow] 忽略当前轮次之外的 reviewer: ${reviewerId}`);
      return;
    }
    if (state.pending[reviewerId] !== 'pending') return;

    state = await this.store.updatePr(pr.key, (current) => ({
      ...current,
      pending: { ...current.pending, [reviewerId]: success ? 'done' : 'failed' },
      lastError: success ? current.lastError : error,
    }));
    if (!success) {
      await this.store.updatePr(pr.key, (current) => ({ ...current, phase: 'failed' }));
      await this.feishu.send(state.chatId, `PR 审查机器人执行失败，请查看对应机器人日志：${pr.url}`,
        [this.#person(state.requesterOpenId, state.requesterName)]);
      return;
    }
    const statuses = Object.values(state.pending);
    const remaining = statuses.filter((status) => status === 'pending').length;
    let completionMessage;
    if (statuses.length > 1) {
      const reviewerName = state.reviewers?.find((reviewer) => reviewer.id === reviewerId)?.name || reviewerId;
      const reviewType = state.phase === 'awaiting_rereview' ? '复审' : '审查';
      completionMessage = `已收到 ${reviewerName} 的${reviewType}结果，本轮还有 ${remaining} 位 reviewer 未回复`;
      if (remaining > 0) await this.#sendProgress(state.chatId, `${completionMessage}：${pr.url}`);
    }
    if (remaining > 0) return;
    await this.#processReviewRound(pr, state, { completionMessage });
  }

  async #processReviewRound(pr, state, { completionAnnounced = false, completionMessage } = {}) {
    if (TERMINAL_PHASES.has(this.store.getPr(pr.key)?.phase)) return;
    const manuallySkipped = (state.manualReviewSkippedReviewers || []).length > 0
      && !Object.values(state.pending || {}).some((status) => status === 'pending');
    const reviewCompletion = completionMessage ?? (manuallySkipped
      ? `已人工确认审查完成（跳过 ${(state.manualReviewSkippedReviewers || []).length} 个未返回结果的 reviewer）`
      : '所有 reviewer 已完成');
    if (!completionAnnounced) {
      await this.#sendProgress(state.chatId, `${reviewCompletion}，正在同步 ${this.provider === 'gitcode' ? 'GitCode' : '远端'} comments 状态：${pr.url}`);
    }
    const inspection = await this.client.unresolvedSummary(pr);
    if (TERMINAL_PHASES.has(this.store.getPr(pr.key)?.phase)) return;
    console.log(`[workflow] ${pr.key} comments unresolved=${inspection.unresolvedCount} reviewers=${inspection.unresolvedReviewerLogins.join(',') || '-'}`);
    if (inspection.unresolvedCount === 0) {
      await this.store.updatePr(pr.key, (current) => ({ ...current, phase: 'completed' }));
      await this.feishu.send(state.chatId, `全部 review comments 已完成，可以合入：${pr.url}`,
        [this.#person(state.requesterOpenId, state.requesterName)]);
      return;
    }
    if (state.cycle >= this.config.maxReviewCycles) {
      await this.store.updatePr(pr.key, (current) => ({
        ...current, phase: 'failed', stopReason: 'max-review-cycles',
      }));
      await this.feishu.send(state.chatId,
        `已达到最大复审轮次，仍有 ${inspection.unresolvedCount} 条未解决评论，请人工处理：${pr.url}`,
        [this.#person(state.requesterOpenId, state.requesterName)]);
      return;
    }

    await this.store.updatePr(pr.key, (current) => ({ ...current, phase: 'addressing_feedback' }));
    await this.#sendProgress(state.chatId, `检测到 ${inspection.unresolvedCount} 条未解决评论，正在修改、测试并提交：${pr.url}`);
    const addressOutput = await this.#runAgentWithHeartbeat({
      chatId: state.chatId,
      pr,
      action: '正在按 review comments 修改代码',
      task: () => this.agent.runAddressFeedback({ pr }),
    });
    if (TERMINAL_PHASES.has(this.store.getPr(pr.key)?.phase)) return;

    const targets = reviewersForLogins(state.reviewers || [], inspection.unresolvedReviewerLogins);
    if (targets.length === 0) {
      const reason = `未解决评论的 reviewer 无法匹配到已配置身份：${inspection.unresolvedReviewerLogins.join(', ') || '未知'}`;
      await this.store.updatePr(pr.key, (current) => ({ ...current, phase: 'failed', lastError: reason }));
      await this.feishu.send(state.chatId, `无法确定需要复审的 reviewer，已停止自动流程：${pr.url}`,
        [this.#person(state.requesterOpenId, state.requesterName)]);
      return;
    }
    const pending = Object.fromEntries(targets.map((reviewer) => [reviewer.id, 'pending']));
    const next = await this.store.updatePr(pr.key, (current) => ({
      ...current,
      phase: 'awaiting_rereview',
      cycle: current.cycle + 1,
      headSha: addressOutput.result.commitSha || current.headSha,
      pending,
    }));
    const commit = addressOutput.result.commitSha ? `，commit ${addressOutput.result.commitSha.slice(0, 8)}` : '';
    await this.#sendProgress(state.chatId,
      `已按评论完成修改、测试和回复（${formatDuration(addressOutput.durationMs)}${commit}），正在请求原 reviewer 复审：${pr.url}`);
    const delivered = await this.#requestReviewers(pr, next, targets, 'rereview');
    if (!delivered) throw new Error('至少一个复审机器人请求发送失败');
  }

  async #claimExternalReview(pr, event, protocol, loadedMetadata) {
    const mode = protocol?.action === 'request' ? protocol.mode : inferReviewMode(event.text);
    const metadata = loadedMetadata || prMetadata(await this.client.getPr(pr), this.provider);
    if (!metadata.headSha) throw new Error(`PR 未返回 head SHA: ${pr.url}`);
    const claim = await this.store.claimExternalReviewRequest({
      prKey: pr.key,
      prUrl: pr.url,
      chatId: event.chatId,
      requesterOpenId: event.senderOpenId,
      mode,
      cycle: protocol?.cycle,
      headSha: metadata.headSha,
    });
    const decision = claim.claimed ? 'claimed' : claim.record.status;
    console.log(`[workflow] external-review message=${event.messageId} sender=${event.senderOpenId} pr=${pr.key} mode=${mode} cycle=${claim.record.cycle} head=${metadata.headSha} decision=${decision}`);
    if (claim.claimed) return claim.record;

    const requesterIsBot = isBotSender(event, protocol);
    const requester = this.#person(event.senderOpenId, requesterIsBot ? '发起机器人' : '发起人');
    if (claim.record.status === 'running') {
      await this.#sendProgress(event.chatId,
        `该 PR 已在${mode === 'rereview' ? '复审' : '审查'}处理中（cycle ${claim.record.cycle}）：${pr.url}`,
        requesterIsBot ? [] : [requester]);
    } else if (claim.record.resultMessage) {
      // The stored result reflects the review's end time; the discussion state
      // can move on afterwards (author replies or resolves threads) without
      // the head SHA changing. Re-check the provider before replaying so a
      // resolved PR is not reported as still having pending comments.
      const message = claim.record.status === 'completed'
        ? await this.#currentExternalReviewResult(pr, claim.record)
        : claim.record.resultMessage;
      await this.feishu.send(event.chatId, message, [requester]);
    } else {
      await this.#sendProgress(event.chatId, `该 PR 本轮审查已完成：${pr.url}`, [requester]);
    }
    return null;
  }

  async #currentExternalReviewResult(pr, record) {
    try {
      const summary = await this.client.unresolvedSummary(pr);
      const marker = buildReviewBotProtocol({
        action: 'result', mode: record.mode, cycle: record.cycle, status: 'success',
      });
      const message = summary.unresolvedCount > 0
        ? `${marker} 当前有 ${summary.unresolvedCount} 条待处理 inline comments：${record.prUrl}`
        : `${marker} 当前所有 review comments 均已解决，可以合入：${record.prUrl}`;
      await this.store.updateExternalReviewResult(record.key, message);
      return message;
    } catch (error) {
      console.warn(`[workflow] 无法刷新 ${record.prKey} 的审查结果，沿用上次消息: ${safeError(error)}`);
      return record.resultMessage;
    }
  }

  async #reviewForExternalRequester(pr, event, protocol, request) {
    const { mode, cycle } = request;
    const requesterIsBot = isBotSender(event, protocol);
    const requester = this.#person(event.senderOpenId, requesterIsBot ? '发起机器人' : '发起人');
    this.cancelledAgentKeys.delete(pr.key);
    await this.#sendProgress(event.chatId, `已收到，正在${mode === 'rereview' ? '复审' : '审查'}，耗时较长时会定期报告进度：${pr.url}`,
      requesterIsBot ? [] : [requester]);

    try {
      const output = await this.#runAgentWithHeartbeat({
        chatId: event.chatId,
        pr,
        action: mode === 'rereview' ? '正在复审' : '正在审查',
        task: () => this.agent.runReview({
          pr,
          mode,
          reviewerName: this.config.feishu.botName,
        }),
      });
      const marker = buildReviewBotProtocol({ action: 'result', mode, cycle, status: 'success' });
      const message = output.result.unresolvedCount
        ? `${marker} 审查完成（${formatDuration(output.durationMs)}），当前有 ${output.result.unresolvedCount} 条待处理 inline comments：${pr.url}`
        : `${marker} 审查完成（${formatDuration(output.durationMs)}），未发现待解决问题：${pr.url}`;
      const completed = await this.store.completeExternalReviewRequest(request, message);
      if (completed.status === 'cancelled') return;
      await this.feishu.send(event.chatId, message, [requester]);
    } catch (error) {
      if (isCancellationError(error)) return;
      const marker = buildReviewBotProtocol({ action: 'result', mode, cycle, status: 'failed' });
      const message = `${marker} 审查执行失败，请查看当前机器人日志：${safeError(error)} ${pr.url}`;
      await this.store.completeExternalReviewRequest(request, message, { success: false });
      await this.feishu.send(event.chatId, message, [requester]);
    }
  }

  async #reviewAutomatically(pr, authorIdentity, authorLogin, attemptDetails) {
    // A PR author without a Feishu mapping cannot be mentioned in the shared
    // review group. Keep the automatic review updates private to the current
    // reviewer instead of posting noise to a group where the author is absent.
    const target = authorIdentity
      ? { type: 'chat', id: this.config.feishu.autoReviewChatId }
      : { type: 'user', id: this.identities.self.feishuOpenId };
    const attempt = formatAutomaticReviewAttempt(attemptDetails);
    const attemptSuffix = attempt ? `（${attempt}）` : '';
    await this.#sendProgress(target,
      `定时扫描发现分配给当前账号的 PR，正在自动审查${attemptSuffix}：${pr.url}`);
    const output = await this.#runAgentWithHeartbeat({
      target,
      pr,
      action: `正在自动审查${attemptSuffix}`,
      task: () => this.agent.runReview({
        pr,
        mode: 'initial',
        reviewerName: this.config.feishu.botName,
      }),
    });
    const hasFindings = output.result.unresolvedCount > 0;
    const finding = hasFindings
      ? `已提交审查意见，当前有 ${output.result.unresolvedCount} 条待处理 inline comments`
      : '审查完成，未发现待解决问题';
    const mappingNotice = hasFindings && !authorIdentity
      ? `；PR 作者 ${authorLogin || '未知'} 未配置飞书映射`
      : '';
    const recipient = hasFindings ? authorIdentity : this.identities.self;
    const completionDetails = [formatDuration(output.durationMs), attempt].filter(Boolean).join('，');
    await this.#sendNotification(target,
      `${finding}（${completionDetails}）${mappingNotice}：${pr.url}`,
      recipient && authorIdentity ? [this.#person(recipient.feishuOpenId, recipient.displayName)] : []);
    return output;
  }

  #reviewersForAssignees(assigneeLogins) {
    const matched = [];
    const missing = [];
    for (const login of assigneeLogins) {
      if (login.toLowerCase() === identityLogin(this.identities.self).toLowerCase()) continue;
      const identity = identityByLogin(this.identities, login);
      if (!identity) {
        missing.push(login);
        continue;
      }
      matched.push(reviewerFromIdentity(identity));
    }
    return { matched, missing };
  }

  #person(openId, name) {
    return { openId, name };
  }

  async #runAgentWithHeartbeat({ chatId, target, pr, action, task }) {
    const notificationTarget = target || chatId;
    return this.agentQueue.enqueue('agent', () => {
      if (this.cancelledAgentKeys.delete(pr.key)) throw taskCancellationError();
      return this.#runAgentTaskWithHeartbeat({ target: notificationTarget, pr, action, task });
    });
  }

  async #runAgentTaskWithHeartbeat({ target, pr, action, task }) {
    this.activeAgentTasks.set(pr.key, { target, pr });
    const startedAt = Date.now();
    const heartbeat = setInterval(() => {
      const elapsed = formatDuration(Date.now() - startedAt);
      void this.#sendProgress(target, `${action}，已运行 ${elapsed}：${pr.url}`);
    }, PROGRESS_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      const result = await task();
      if (this.cancelledAgentKeys.delete(pr.key)) throw taskCancellationError();
      return result;
    } finally {
      clearInterval(heartbeat);
      this.cancelledAgentKeys.delete(pr.key);
      if (this.activeAgentTasks.get(pr.key)?.pr?.key === pr.key) this.activeAgentTasks.delete(pr.key);
    }
  }

  async #sendProgress(chatId, message, mentions = []) {
    try {
      await this.#sendNotification(chatId, message, mentions);
    } catch (error) {
      console.warn(`[workflow] 进度消息发送失败: ${safeError(error)}`);
    }
  }

  async #sendNotification(target, message, mentions = []) {
    if (target && typeof target === 'object' && target.type === 'user') {
      if (typeof this.feishu.sendUser === 'function') {
        return this.feishu.sendUser(target.id, message, mentions);
      }
      return this.feishu.send(target.id, message, mentions, { receiveIdType: 'open_id' });
    }
    const chatId = target && typeof target === 'object' ? target.id : target;
    return this.feishu.send(chatId, message, mentions);
  }

  async #reportFailure(chatId, pr, error) {
    const reason = safeError(error);
    console.error(`[workflow] ${pr.key} 执行失败:`, error);
    const state = this.store.getPr(pr.key);
    if (state?.phase === 'cancelled' || isCancellationError(error)) return;
    if (state && !TERMINAL_PHASES.has(state.phase)) {
      await this.store.updatePr(pr.key, (current) => ({
        ...current,
        phase: 'failed',
        failedFromPhase: current.phase,
        lastError: reason,
      }));
    }
    if (chatId) {
      const recovery = state?.phase === 'addressing_feedback'
        ? '，可发送“手动推进”继续处理'
        : '，可重新发起';
      await this.feishu.send(chatId, `执行失败，已停止自动流程${recovery}。原因：${reason} ${pr.url}`,
        state?.requesterOpenId ? [this.#person(state.requesterOpenId, state.requesterName || '发起人')] : []);
    }
  }

  async #cancelRequestedTask(pr, event) {
    const active = pr?.key
      ? this.activeAgentTasks.get(pr.key)
      : [...this.activeAgentTasks.values()].find((item) => targetMatchesChat(item.target, event.chatId));
    const key = pr?.key || active?.pr?.key;
    if (!pr && active?.pr) pr = active.pr;
    const state = key ? this.store.getPr(key) : null;
    const external = this.store.findRunningExternalReview({ chatId: event.chatId, prKey: key });
    const targetKey = key || external?.prKey;
    const agentCancelled = typeof this.agent.cancel === 'function' && targetKey
      ? this.agent.cancel(targetKey)
      : false;
    if (!state && !external && !active && !agentCancelled) {
      await this.feishu.send(event.chatId, '当前没有可取消的审查或修复任务。',
        [this.#person(event.senderOpenId, '操作人')]);
      return { cancelled: false, reason: 'not-found' };
    }
    if (targetKey) this.cancelledAgentKeys.add(targetKey);
    if (state && !TERMINAL_PHASES.has(state.phase)) {
      await this.store.updatePr(state.key, (current) => ({
        ...current, phase: 'cancelled', lastError: '用户取消了任务',
      }));
    }
    let cancellationMessage;
    if (external) {
      const marker = buildReviewBotProtocol({ action: 'result', mode: external.mode,
        cycle: external.cycle, status: 'failed' });
      cancellationMessage = `${marker} 审查任务已取消：${external.prUrl}`;
      await this.store.cancelExternalReviewRequest(external, cancellationMessage);
    }
    const url = state?.url || external?.prUrl || pr?.url || targetKey;
    await this.feishu.send(event.chatId, cancellationMessage || `已取消审查/修复任务：${url}`,
      [this.#person(event.senderOpenId, '操作人')]);
    return { cancelled: true, key: targetKey };
  }
}

export function buildReviewBotProtocol({ action, mode, cycle, status }) {
  const resultStatus = action === 'result' ? ` status=${status || 'success'}` : '';
  return `[${BOT_PROTOCOL_PREFIX} action=${action} mode=${mode} cycle=${cycle}${resultStatus}]`;
}

export function parseReviewBotProtocol(text = '') {
  const match = String(text).match(BOT_PROTOCOL_PATTERN);
  if (!match) return null;
  return {
    action: match[1].toLowerCase(),
    mode: match[2].toLowerCase(),
    cycle: Number(match[3]),
    status: match[4]?.toLowerCase(),
  };
}

export function parseCompatibleReviewBotResult(text = '') {
  const value = String(text);
  if (COMPATIBLE_BOT_FAILURE_PATTERN.test(value)) return { status: 'failed' };
  if (COMPATIBLE_BOT_PROGRESS_PATTERN.test(value)) return null;
  if (COMPATIBLE_BOT_SUCCESS_PATTERNS.some((pattern) => pattern.test(value))) return { status: 'success' };
  return null;
}

function inferReviewMode(text = '') {
  return /复审|rereview/i.test(text) || COMPATIBLE_FEEDBACK_RESOLVED_PATTERN.test(String(text))
    ? 'rereview'
    : 'initial';
}

export function isCancellationRequest(text = '') {
  return /(?:取消|停止|终止|中止)\s*(?:审查|复审|检视|评审|修复|修改|任务)?/i.test(String(text))
    && /(?:取消|停止|终止|中止)/i.test(String(text));
}

// 人工确认必须是显式命令，避免群内普通消息意外开始修改代码。
export function isManualReviewCompletionRequest(text = '') {
  const value = String(text);
  return /(?:人工|手动|手工)?\s*(?:确认|确定|决定|同意)\s*(?:本轮|此次|这次)?\s*(?:审查|复审|检视|评审|review)\s*(?:已|已经|is\s*)?(?:完成|结束|完毕|complete|completed|done|finished)/i.test(value)
    || /(?:审查|复审|检视|评审|review)\s*(?:已|已经|is\s*)?(?:完成|结束|完毕|complete|completed|done|finished)\s*(?:[，,:：\s]*(?:确认|开始修改|继续|start\s+modifying))/i.test(value)
    || /(?:confirm|approve)\s+(?:the\s+)?(?:review|re-?review)\s+(?:is\s+)?(?:complete|completed|done|finished)/i.test(value)
    || /(?:^|[\s，,:：])(?:人工|手动|手工)?\s*(?:确认|确定)\s*(?:完成|结束|完毕)(?:$|[\s，,:：])/i.test(value)
    || /(?:^|[\s，,:：])(?:审查|复审|检视|评审|review)\s*(?:已|已经|is\s*)?(?:完成|结束|完毕|complete|completed|done|finished)(?:$|[\s，,:：])/i.test(value)
    // “手动推进”是给群里使用的短命令；只在已有等待中的 PR 任务时生效。
    || /(?:人工|手动|手工)\s*(?:推进|继续|开始修改|进入修改)/i.test(value)
    || /(?:确认|同意)\s*(?:继续推进|开始修改|继续修改)/i.test(value)
    || /(?:proceed|continue)\s+(?:manually|with\s+(?:the\s+)?changes?)/i.test(value);
}

function isCancellationError(error) {
  return /任务已取消|任务取消|已取消/i.test(String(error?.message || error));
}

function taskCancellationError() {
  const error = new Error('任务已取消');
  error.code = 'TASK_CANCELLED';
  return error;
}

function targetMatchesChat(target, chatId) {
  return (typeof target === 'string' && target === chatId)
    || (target && ['chat', 'user'].includes(target.type) && target.id === chatId);
}

function isOpenIdRequest(text = '') {
  return /获取(?:我的)?\s*open[_ -]?id/i.test(String(text));
}

function isChatIdRequest(text = '') {
  return /获取(?:当前)?\s*chat[_ -]?id/i.test(String(text));
}

function isReviewRequest(text, protocol) {
  if (protocol) return protocol.action === 'request';
  const value = String(text);
  if (COMPATIBLE_BOT_FAILURE_PATTERN.test(value)) return false;
  if (COMPATIBLE_FEEDBACK_RESOLVED_PATTERN.test(value)) return true;
  if (COMPATIBLE_BOT_SUCCESS_PATTERNS.some((pattern) => pattern.test(value))) return false;
  if (COMPATIBLE_BOT_REQUEST_PATTERN.test(value)) return true;
  if (COMPATIBLE_BOT_PROGRESS_PATTERN.test(value)) return false;
  return COMPATIBLE_BOT_BARE_REQUEST_PATTERN.test(value);
}

function isBotSender(event, protocol) {
  return protocol?.action === 'request'
    || protocol?.action === 'result'
    || ['app', 'bot'].includes(String(event.senderType || '').toLowerCase());
}

function reviewersForLogins(reviewers, reviewerLogins) {
  const logins = new Set(reviewerLogins.map((item) => item.toLowerCase()).filter(Boolean));
  const matched = reviewers.filter((reviewer) => identityLogin(reviewer) && logins.has(identityLogin(reviewer).toLowerCase()));
  // When the platform gives us reviewer logins, only those reviewers own the
  // unresolved discussions. Fall back to everyone only when the API omitted
  // author information entirely.
  return logins.size > 0 ? matched : reviewers;
}

export function reviewerFromIdentity(identity) {
  return {
    id: identityLogin(identity).toLowerCase(),
    name: `${identity.displayName} bot`,
    openId: identity.botOpenId,
    ...(identity.provider === 'github' || (!identity.gitcodeLogin && identity.githubLogin)
      ? { githubLogin: identityLogin(identity) } : { gitcodeLogin: identityLogin(identity) }),
  };
}

function safeError(error) {
  return String(error?.message || error).slice(0, 1000);
}

function formatAutomaticReviewAttempt({ headSha, attempt, maxAttempts } = {}) {
  const parts = [];
  if (headSha) parts.push(`commit ${String(headSha).slice(0, 8)}`);
  if (Number.isInteger(attempt) && Number.isInteger(maxAttempts)) {
    parts.push(`第 ${attempt}/${maxAttempts} 次尝试`);
  }
  return parts.join('，');
}

function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '未知耗时';
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分钟`;
}
