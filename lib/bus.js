/**
 * The session-bus core.
 *
 * The bus turns "push a message into another Session" into an operation the
 * DSH runtime already performs for non-human input: the target Agent is resumed
 * if it is cold, the message is admitted to its inbox (next Turn when idle, the
 * running step when steering), and its driver wakes.
 *
 * Presentation is part of the contract. By default the message carries the DSH
 * `agent-message` source, so the receiving Web UI shows it as a left, full-width
 * "task message received" card rather than a right-aligned bubble that looks
 * like the local user typed it. `inboundPresentation: 'bubble'` restores the
 * legacy path (`sessionController.prompt()` records an ordinary `user` message).
 * Either way no Session has to be paused, copied from, or pasted into by hand.
 *
 * Everything host-specific enters through the injected `ctx`, so this module
 * stays free of plugin-runtime imports and can be unit-tested with a fake host.
 *
 * @module dsh-session-bus/bus
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { renderEnvelope, parseEnvelope } from './envelope.js';
import { resolveSessionQuery, resolveWorkspaceQuery, sameWorkspace } from './resolve.js';
import { KIND_VALUES, MODE_VALUES, normalizeConfig, isKnownPreset, permissionRank } from './config.js';
import { LeaseLedger, leasePath } from './leases.js';
import { AttentionLedger, RoleRegistry, ROLE_VALUES, TASK_STATUS_VALUES, TaskLedger, samePath } from './coordination.js';

/** Delivery modes accepted by the bus. */
const MODES = new Set(MODE_VALUES);

/** Optional message kinds accepted by the bus. */
const KIND_SET = new Set(KIND_VALUES);

/**
 * Source kind carried by a delivery that must not look like local typing.
 *
 * DSH declares `agent-message` for "another agent addressed this Session" and
 * the Web UI renders it as a non-human card. The producer-specific fields the
 * bus adds beside it (`busMessageId`, `threadId`, `hop`) ride in the same
 * durable source; they are what makes a retried delivery idempotent.
 */
const NOTICE_SOURCE_KIND = 'agent-message';

/**
 * Source kind carried by the per-turn task card.
 *
 * The card is a user-role message the bus inserts in front of the model's input,
 * so it must be distinguishable from a real human turn: the Web UI keys its
 * rendering on `source.kind`, and the injection is skipped when one is already
 * present in the turn.
 */
const TASK_CARD_SOURCE_KIND = 'session-bus-task-card';

/** Upper bound on the event window scanned when reading a transcript tail. */
const MAX_SCAN_EVENTS = 200000;

/** Upper bound on remembered threads and messages in the persisted ledger. */
const MAX_THREADS = 400;
const MAX_MESSAGES = 1000;

/** A delivery was refused; `code` is the machine-readable reason. */
export class BusError extends Error {
  /**
   * @param {string} code - stable reason code (for example `hop_budget_exhausted`).
   * @param {string} message - human-readable explanation.
   * @param {object} [details] - extra facts for the caller and the audit record.
   */
  constructor(code, message, details = {}) {
    super(`[${code}] ${message}`);
    this.name = 'BusError';
    this.code = code;
    this.details = details;
  }
}

/**
 * The conversation ledger.
 *
 * Loop protection must count hops **per conversation**, not per Session: one
 * Session routinely talks to several peers, and a per-Session counter lets an
 * unrelated peer consume the budget of a conversation it is not part of. So a
 * thread owns the hop count, and only a hand-off to the other side increments
 * it. Naming the thread or the message it answers continues that thread; so does
 * writing again to a peer that has not answered yet. Anything else starts a new
 * thread at hop 1.
 */
export class ThreadLedger {
  /** @type {Map<string, {id: string, hop: number, participants: string[], lastMessageId: string, lastFrom: string, lastTo: string, awaitingReplyFrom: string|undefined, lastAt: number}>} */
  #threads = new Map();
  /** @type {Map<string, {threadId: string, messageId: string, from: string, hop: number, at: number}>} */
  #inbound = new Map();
  /** @type {Map<string, {threadId: string, at: number, from: string, to: string}>} */
  #messages = new Map();

  /**
   * The thread a send continues, if any.
   *
   * A send continues a thread when the caller names one (`thread`), names the
   * message it answers (`reply_to`), or is writing again to a peer that has not
   * answered yet: a follow-up belongs to the conversation it follows, never to a
   * parallel one. Anything else starts a thread of its own.
   * @param {object} input - `{senderId, targetId, replyTo, threadId}`.
   * @returns {{threadId: string, hop: number, replyTo?: string, continued: boolean}} the thread context.
   */
  next(input) {
    if (input.newThread !== true) {
      const continuation = this.#continuation(input);
      if (continuation !== undefined) return continuation;
    }
    return { threadId: `t-${randomUUID().replace(/-/g, '').slice(0, 12)}`, hop: 1, continued: false };
  }

  /**
   * The thread context this send continues, when there is one.
   *
   * A `newThread` send skips every continuation rule. A `closing` send still
   * costs the hop it hand-offs (see #hopFor) but is exempt from the budget
   * refusal, so a thread that ran out of budget can always be closed cleanly.
   * @param {object} input - `{senderId, targetId, replyTo, threadId, closing}`.
   * @returns {{threadId: string, hop: number, replyTo?: string, continued: true}|undefined} the continued context.
   */
  #continuation(input) {
    const resume = (known, replyTo) => ({
      threadId: known.id,
      hop: this.#hopFor(known, input.senderId),
      ...replyTo === undefined ? {} : { replyTo },
      continued: true,
    });
    if (typeof input.threadId === 'string' && input.threadId !== '') {
      const known = this.#threads.get(input.threadId);
      if (known === undefined) {
        return {
          threadId: input.threadId,
          hop: 1,
          ...input.replyTo === undefined ? {} : { replyTo: input.replyTo },
          continued: true,
        };
      }
      return resume(known, input.replyTo);
    }
    if (typeof input.replyTo === 'string' && input.replyTo !== '') {
      const owner = this.#messages.get(input.replyTo)?.threadId;
      const known = owner === undefined ? undefined : this.#threads.get(owner);
      if (known !== undefined) return resume(known, input.replyTo);
    }
    // Writing again before the peer answered: without this the second message
    // opens a parallel thread and the first one stays pending until it is pruned,
    // so a "here is one more detail" after a long body would strand the request.
    const pending = this.#pending(input.senderId, input.targetId);
    if (pending !== undefined) return resume(pending, pending.lastMessageId);
    const inbound = this.#inbound.get(input.senderId);
    // Only the peer that just wrote to us continues this conversation; sending
    // to anybody else is a new conversation with its own budget.
    if (inbound !== undefined && inbound.from === input.targetId) {
      const known = this.#threads.get(inbound.threadId);
      if (known !== undefined) return resume(known, inbound.messageId);
    }
    return undefined;
  }

  /**
   * The hop a send lands on.
   *
   * Only a hand-off to the other side costs a hop. A second message from the
   * side that already holds the turn is the same hand-off still going on, so a
   * caller pushing two updates in a row does not spend the budget that exists to
   * stop two Sessions from bouncing.
   * @param {object|undefined} thread - the thread being continued, if known.
   * @param {string} senderId - the Session sending now.
   * @returns {number} the hop number this send lands on.
   */
  #hopFor(thread, senderId) {
    if (thread === undefined || thread.lastFrom !== senderId) return (thread?.hop ?? 0) + 1;
    return thread.hop;
  }

  /**
   * The newest thread in which `peerId` still owes `selfId` an answer.
   * @param {string} selfId - the Session sending now.
   * @param {string} peerId - the Session being written to.
   * @returns {object|undefined} the pending thread, if there is one.
   */
  #pending(selfId, peerId) {
    return this.threadsOf(selfId).find((thread) => thread.awaitingReplyFrom === peerId);
  }

  /**
   * Record one delivered message on both sides of the ledger.
   * @param {object} input - `{threadId, hop, messageId, fromId, toId, at, taskId}`.
   * @returns {void}
   */
  record(input) {
    const existing = this.#threads.get(input.threadId);
    const participants = new Set(existing?.participants ?? []);
    participants.add(input.fromId);
    participants.add(input.toId);
    const closing = input.closing === true;
    const maxHops = Math.max(existing?.maxHops ?? 0, typeof input.maxHops === 'number' ? input.maxHops : 0);
    const preview = typeof input.preview === 'string' ? input.preview : undefined;
    // The task sticks to the thread: a follow-up that does not restate it still
    // belongs to the same requirement, which is what the card and the receipts
    // rely on.
    const taskId = typeof input.taskId === 'string' && input.taskId !== '' ? input.taskId : existing?.taskId;
    this.#threads.set(input.threadId, {
      id: input.threadId,
      hop: input.hop,
      participants: [...participants].slice(0, 4),
      lastMessageId: input.messageId,
      lastFrom: input.fromId,
      lastTo: input.toId,
      awaitingReplyFrom: closing ? undefined : input.toId,
      lastAt: input.at,
      ...maxHops > 0 ? { maxHops } : {},
      ...taskId === undefined ? {} : { taskId },
      ...typeof input.kind === 'string' ? { lastKind: input.kind } : {},
      ...preview === undefined ? {} : { lastPreview: preview },
      closed: closing,
    });
    this.#inbound.set(input.toId, {
      threadId: input.threadId,
      messageId: input.messageId,
      from: input.fromId,
      hop: input.hop,
      at: input.at,
    });
    this.#messages.set(input.messageId, {
      threadId: input.threadId,
      at: input.at,
      from: input.fromId,
      to: input.toId,
    });
    this.#prune();
  }

  /**
   * One thread by id.
   * @param {string} threadId - thread id.
   * @returns {object|undefined} the thread record.
   */
  thread(threadId) {
    return this.#threads.get(threadId);
  }

  /**
   * When a message was sent, for `bus_read since` and thread views.
   *
   * The message table holds every message this Host delivered in either
   * direction, so an id the caller saw in an inbound envelope resolves here too,
   * not only ids the caller sent.
   * @param {string} messageId - message id.
   * @returns {{threadId: string, at: number}|undefined} the message record.
   */
  message(messageId) {
    const sent = this.#messages.get(messageId);
    if (sent !== undefined) return sent;
    // The inbox row outlives the message table when the oldest entries are
    // pruned, and it is the only record left for a message this Host received.
    for (const record of this.#inbound.values()) {
      if (record.messageId === messageId) return { threadId: record.threadId, at: record.at };
    }
    return undefined;
  }

  /**
   * Which Session sent one message this Host recorded.
   *
   * The delivery policy needs exactly this answer: a reply whose `reply_to` is
   * the peer's own message is the conclusion the peer is waiting for, so it may
   * cut into the peer's running turn. Only recorded messages resolve here; an
   * unknown id simply yields `undefined` and the caller keeps the normal mode.
   * @param {string} messageId - message id, as seen in an envelope or receipt.
   * @returns {string|undefined} the sender's Session id.
   */
  senderOf(messageId) {
    return this.#messages.get(messageId)?.from;
  }

  /**
   * Every thread one Session participates in, newest first.
   * @param {string} sessionId - Session id.
   * @returns {object[]} matching thread records.
   */
  threadsOf(sessionId) {
    return [...this.#threads.values()]
      .filter((thread) => thread.participants.includes(sessionId))
      .sort((left, right) => right.lastAt - left.lastAt);
  }

  /** Serializable snapshot of the ledger. */
  toJSON() {
    return {
      threads: [...this.#threads.values()],
      inbound: [...this.#inbound.entries()],
      messages: [...this.#messages.entries()],
    };
  }

  /**
   * Adopt a snapshot written by an earlier Host process.
   * @param {object} [data] - snapshot from {@link ThreadLedger#toJSON}.
   * @returns {void}
   */
  restore(data) {
    if (data === null || typeof data !== 'object') return;
    if (Array.isArray(data.threads)) for (const thread of data.threads) if (thread?.id !== undefined) this.#threads.set(thread.id, thread);
    if (Array.isArray(data.inbound)) for (const [key, value] of data.inbound) if (typeof key === 'string' && value !== undefined) this.#inbound.set(key, value);
    if (Array.isArray(data.messages)) for (const [key, value] of data.messages) if (typeof key === 'string' && value !== undefined) this.#messages.set(key, value);
    this.#prune();
  }

  /** Keep the ledger bounded so a long-lived Host cannot grow it forever. */
  #prune() {
    if (this.#threads.size > MAX_THREADS) {
      for (const thread of [...this.#threads.values()].sort((left, right) => left.lastAt - right.lastAt).slice(0, this.#threads.size - MAX_THREADS)) {
        this.#threads.delete(thread.id);
      }
    }
    if (this.#messages.size > MAX_MESSAGES) {
      for (const [id, record] of [...this.#messages.entries()].sort((left, right) => left[1].at - right[1].at).slice(0, this.#messages.size - MAX_MESSAGES)) {
        this.#messages.delete(id);
      }
    }
  }
}

/**
 * Owns every session-bus operation.
 */
export class SessionBus {
  /**
   * @param {object} options - construction options.
   * @param {object} options.ctx - plugin context carrying `sessionController`, `workspaceRegistry`, `sessions`.
   * @param {object} [options.config] - raw plugin config.
   * @param {{info?: Function, warn?: Function, error?: Function}} [options.logger] - host logger.
   * @param {() => number} [options.clock] - epoch-millisecond clock (tests).
   * @param {() => string} [options.idFactory] - message id factory (tests).
   * @param {boolean} [options.persist] - read and write `<DSH_HOME>/session-bus/state.json` (default true).
   */
  constructor({ ctx, config, logger, clock, idFactory, persist }) {
    /** @type {object} */
    this.ctx = ctx;
    /** @type {ReturnType<typeof normalizeConfig>} */
    this.config = normalizeConfig(config);
    this.logger = logger ?? {};
    this.clock = clock ?? (() => Date.now());
    this.idFactory = idFactory ?? (() => randomUUID().replace(/-/g, '').slice(0, 12));
    this.ledger = new ThreadLedger();
    /** Shared write leases: who is editing which paths in which workspace. */
    this.leaseLedger = new LeaseLedger({ clock: this.clock });
    /** Who coordinates a workspace, which work is open, and which question blocks it. */
    const refuse = (code, message, details) => this.#reject(code, message, details);
    this.roleRegistry = new RoleRegistry({ clock: this.clock, reject: refuse });
    this.taskLedger = new TaskLedger({ clock: this.clock, idFactory: this.idFactory, reject: refuse });
    this.attentionLedger = new AttentionLedger({
      clock: this.clock,
      idFactory: this.idFactory,
      reject: refuse,
      tasks: this.taskLedger,
    });
    this.auditQueue = Promise.resolve();
    /** @type {Map<string, {from: string|undefined, to: string, at: number}>} permissions this bus raised, awaiting restore. */
    this.elevated = new Map();
    this.persist = persist !== false;
    this.saveTimer = undefined;
    // Bind to the Harness home this bus was created in: a debounced write must
    // never land in whatever home the process happens to point at later.
    const home = process.env.DSH_HOME;
    this.home = typeof home === 'string' && home !== '' ? home : undefined;
    if (this.persist) this.#loadState();
  }

  /** The `sessionController` service, resolved lazily so load order never matters. */
  get sessionsApi() {
    const service = this.ctx.sessionController;
    if (service === undefined) throw new Error('session-bus: the sessionController service is unavailable in this Host');
    return service;
  }

  /** The `workspaceRegistry` service when the Host provides one. */
  get workspacesApi() {
    return this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry;
  }

  /** The `permissionPresets` service when the Host provides one. */
  get permissionPresets() {
    return this.ctx.get?.('permissionPresets') ?? this.ctx.permissionPresets;
  }

  /** The live-Session store when the Host provides one. */
  get sessionStore() {
    return this.ctx.get?.('sessions') ?? this.ctx.sessions;
  }

  /**
   * List the Sessions this Host can see, newest activity first.
   * @param {object} [options] - listing options.
   * @param {string} [options.query] - optional case-insensitive filter over id, title, and cwd.
   * @param {boolean} [options.includeSubagents] - include subagent-owned Sessions.
   * @param {number} [options.limit] - maximum rows.
   * @param {number} [options.offset] - rows to skip, for paging past the first page.
   * @param {number} [options.updatedWithinMinutes] - keep Sessions active within this window.
   * @param {boolean} [options.activeOnly] - keep only Sessions this caller already shares a thread with.
   * @param {string} [options.selfId] - the calling Session, used to mark `isSelf`.
   * @param {string} [options.selfCwd] - the calling Session's working directory.
   * @param {AbortSignal} [options.signal] - cancellation.
   * @returns {Promise<{sessions: Array<object>, total: number, returned: number, offset: number, hasMore: boolean}>} the listing.
   */
  async list(options = {}) {
    const rows = await this.rows(options.signal);
    const includeSubagents = options.includeSubagents === true;
    const limit = clampInteger(options.limit, this.config.listLimit, 1, 200);
    const offset = clampInteger(options.offset, 0, 0, 100000);
    const needle = String(options.query ?? '').trim().toLowerCase();
    const now = this.clock();
    const within = typeof options.updatedWithinMinutes === 'number' && Number.isFinite(options.updatedWithinMinutes)
      ? now - options.updatedWithinMinutes * 60000
      : undefined;
    const known = options.activeOnly === true && typeof options.selfId === 'string'
      ? new Set(this.ledger.threadsOf(options.selfId).flatMap((thread) => thread.participants))
      : undefined;
    const visible = rows
      .filter((row) => includeSubagents || row.targetable)
      .filter((row) => needle === '' || row.searchText.includes(needle))
      .filter((row) => within === undefined || row.updatedAt >= within)
      .filter((row) => known === undefined || known.has(row.sessionId))
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const registered = new Map(this.roleRegistry.list().map((record) => [record.sessionId, record]));
    const page = visible.slice(offset, offset + limit);
    return {
      total: visible.length,
      offset,
      returned: page.length,
      hasMore: offset + page.length < visible.length,
      sessions: page.map((row) => ({
        sessionId: row.sessionId,
        title: row.title ?? null,
        cwd: row.cwd ?? null,
        running: row.running,
        agentAvailable: row.agentAvailable,
        busy: row.running,
        isSelf: row.sessionId === options.selfId,
        isSubagent: row.isSubagent,
        targetable: row.targetable,
        // Roles turn "the Session the user talks to" into an address that
        // survives restarts, so the listing has to show them.
        role: registered.get(row.sessionId)?.role ?? null,
        module: registered.get(row.sessionId)?.module ?? null,
        // Two Sessions editing one working directory is the failure the bus can
        // see and the caller cannot: say so before work is pushed into it.
        sameCwdAsCaller: options.selfCwd !== undefined && sameWorkspace(row.cwd, options.selfCwd),
        updatedAt: row.updatedAt,
        updatedAtIso: new Date(row.updatedAt).toISOString(),
      })),
    };
  }

  /**
   * Resolve one target reference, or explain why it cannot be resolved.
   * @param {string} reference - id, id prefix, title, cwd, or `self`.
   * @param {object} [options] - options.
   * @param {string} [options.selfId] - the calling Session.
   * @param {boolean} [options.allowSelf] - whether the caller may target itself.
   * @param {AbortSignal} [options.signal] - cancellation.
   * @returns {Promise<object>} the normalized target row.
   */
  async resolveTarget(reference, options = {}) {
    const rows = await this.rows(options.signal);
    const outcome = resolveSessionQuery(rows, reference, {
      selfId: options.selfId,
      allowSelf: options.allowSelf ?? this.config.allowSelf,
    });
    if (outcome.ok) return outcome.row;
    const candidates = outcome.candidates.length === 0
      ? ''
      : ` Candidates: ${outcome.candidates.map(formatCandidate).join('; ')}`;
    throw new Error(`${outcome.message}.${candidates}`);
  }

  /**
   * Push one message into another Session.
   * @param {object} input - send request.
   * @param {string} input.to - target reference.
   * @param {string} input.message - message body.
   * @param {'queue'|'steer'|'interrupt'|'inbox'} [input.mode] - delivery mode.
   * @param {'queue'|'spawn'} [input.whenBusy] - hand a task to a worker when the target is running.
   * @param {boolean} [input.force] - bypass the hop budget for this delivery.
   * @param {string} [input.taskId] - task (requirement) this message belongs to.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the delivery receipt.
   */
  async send(input) {
    const reference = typeof input.to === 'string' ? input.to.trim() : input.to;
    // A real Session always wins: a title such as "Main" must stay addressable
    // by name. Only when nothing resolves does `to: "main"` fall back to the
    // workspace's coordinating Session, which is exactly the one a user talks to.
    let target;
    try {
      target = await this.resolveTarget(reference, {
        selfId: input.sender?.id,
        signal: input.signal,
      });
    } catch (error) {
      if (!isMainReference(reference)) throw error;
      target = await this.#resolveMainTarget(input.sender, input.signal);
    }
    // Which requirement this message answers is resolved once, here, so the
    // envelope, the thread, the receipt, and the task ledger can never disagree
    // about it: an explicit task wins, then the thread's task, then the single
    // active task of the sending Session.
    const taskId = this.#resolveTaskReference({
      explicit: input.taskId,
      replyTo: input.replyTo,
      threadId: input.threadId,
      senderId: input.sender?.id,
    });
    // `whenBusy: "spawn"` exists for one situation: the work must not wait for
    // the target's current turn to end. A fresh Session is the only real
    // parallelism the Host offers (one Session runs one turn at a time), so the
    // task is handed to a worker instead of being queued behind that turn.
    if (input.whenBusy === 'spawn' && await this.#targetRunning(target)) {
      return this.#handOffToWorker({ ...input, target, taskId });
    }
    return this.deliver({ ...input, target, taskId });
  }

  /**
   * Stop work that a message can only ask the peer to stop.
   *
   * A bus message is cooperative: a running Session reads it between steps, so
   * work that was withdrawn, already delivered by another path, or is a
   * duplicate can still burn a whole turn (and every tool call in it) before the
   * peer notices. Cancelling the Agent is the Host's only lever that ends that
   * turn; the reason then reaches the Session as a silent inbox notice so a later
   * turn does not resume the abandoned plan.
   * @param {object} input - `{to, reason?, taskId?, dropTask?, sender, signal}`.
   * @returns {Promise<object>} what actually happened.
   */
  async stop(input) {
    const reference = typeof input.to === 'string' ? input.to.trim() : input.to;
    let target;
    try {
      target = await this.resolveTarget(reference, {
        selfId: input.sender?.id,
        signal: input.signal,
      });
    } catch (error) {
      if (!isMainReference(reference)) throw error;
      target = await this.#resolveMainTarget(input.sender, input.signal);
    }
    const taskId = this.#resolveTaskReference({
      explicit: input.taskId,
      senderId: input.sender?.id,
    });
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    const running = await this.#targetRunning(target);
    const controller = this.sessionsApi;
    let cancelled = false;
    let note = '';
    if (!running) {
      note = 'The target Session is not running a turn, so nothing needed cancelling; it will read the reason (if any) when it next runs.';
    } else if (typeof controller.cancel !== 'function') {
      note = 'This Host exposes no Session cancel operation, so the turn keeps running; the reason still reaches the Session between steps.';
    } else {
      try {
        const outcome = controller.cancel({ sessionId: target.sessionId });
        cancelled = outcome?.accepted === true;
        note = cancelled
          ? 'Cancelled the running turn before it could finish the abandoned work.'
          : 'The Host accepted the cancel request but reported no active turn to cancel.';
      } catch (error) {
        note = `The Host refused to cancel the running turn: ${error?.message ?? error}`;
      }
    }
    let task;
    if (taskId !== undefined && input.dropTask === true) {
      try {
        task = this.taskLedger.update({
          taskId,
          by: input.sender?.id,
          status: 'dropped',
          note: reason === '' ? 'Stopped by the dispatcher; the work is no longer needed.' : reason,
        });
        this.#scheduleSave();
      } catch (error) {
        note = `${note} The requirement could not be closed: ${error?.message ?? error}`.trim();
      }
    }
    let notice;
    if (reason !== '') {
      try {
        notice = await this.deliver({
          ...input,
          target,
          message: `[session-bus] stopped: ${reason}`,
          kind: 'notice',
          mode: 'inbox',
          taskId,
        });
      } catch (error) {
        note = `${note} The reason could not be delivered: ${error?.message ?? error}`.trim();
      }
    }
    await this.#audit({
      event: 'stop',
      from: input.sender?.id ?? null,
      to: target.sessionId,
      running,
      cancelled,
      task: task?.taskId ?? taskId ?? null,
    });
    return {
      stopped: cancelled,
      cancelled,
      sessionId: target.sessionId,
      ...(typeof target.title === 'string' && target.title !== '' ? { title: target.title } : {}),
      running,
      ...(task === undefined ? {} : { task: { taskId: task.taskId, title: task.title, status: task.status } }),
      ...(notice === undefined ? {} : { messageId: notice.messageId, threadId: notice.threadId }),
      note: note.trim(),
    };
  }

  /**
   * Work out which task a send belongs to.
   *
   * The task is the "which requirement is this" answer a busy coordinator needs,
   * so it is resolved with a fixed priority: an explicitly named task, then the
   * task carried by the thread (or by the message being answered), then the one
   * active task assigned to the sending Session. The last step is what makes a
   * dev Session's conclusion carry its task automatically without restating it.
   * @param {object} input - `{explicit, replyTo, threadId, senderId}`.
   * @returns {string|undefined} the resolved task id.
   */
  #resolveTaskReference(input) {
    const explicit = typeof input.explicit === 'string' ? input.explicit.trim() : '';
    if (explicit !== '') return this.taskLedger.get(explicit).taskId;
    const fromThread = this.#taskIdOfReference(input.replyTo) ?? this.#taskIdOfReference(input.threadId);
    if (fromThread !== undefined) return fromThread;
    const senderId = typeof input.senderId === 'string' ? input.senderId : '';
    if (senderId === '') return undefined;
    const active = this.taskLedger.list({ assignee: senderId, status: 'active', limit: 4 }).tasks;
    return active.length === 1 ? active[0].taskId : undefined;
  }

  /**
   * The task id a message id or thread id carries, when it carries one.
   * @param {string} [reference] - message id or thread id.
   * @returns {string|undefined} the task id.
   */
  #taskIdOfReference(reference) {
    if (typeof reference !== 'string' || reference.trim() === '') return undefined;
    const id = reference.trim();
    const threadId = this.ledger.message(id)?.threadId ?? id;
    const taskId = this.ledger.thread(threadId)?.taskId;
    return typeof taskId === 'string' && taskId !== '' ? taskId : undefined;
  }

  /**
   * Read one task for a delivery, tolerating a vanished task.
   * @param {string} [taskId] - task id.
   * @returns {object|undefined} the task view.
   */
  #taskForDelivery(taskId) {
    if (typeof taskId !== 'string' || taskId.trim() === '') return undefined;
    try {
      return this.taskLedger.get(taskId.trim());
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the resolved target is executing a turn right now.
   *
   * Mirrors the delivery path's own rule: the live Agent is authoritative and a
   * row's `running` flag is only a fallback, because the row is a snapshot that
   * can already be stale when the message arrives.
   * @param {object} target - resolved target row.
   * @returns {Promise<boolean>} true when a turn is running.
   */
  async #targetRunning(target) {
    if (target.running === true) return true;
    const controller = this.sessionsApi;
    if (typeof controller.resolveAgent !== 'function') return false;
    try {
      const resolved = await controller.resolveAgent(target.sessionId);
      if (resolved === null || typeof resolved !== 'object') return false;
      if ('error' in resolved && resolved.error !== undefined) return false;
      return agentIsRunning(resolved.agent, target);
    } catch {
      // A Host that cannot resolve the Agent is treated as idle: queueing is
      // still correct, and the delivery path will resume it as usual.
      return false;
    }
  }

  /**
   * Number of live worker Sessions in one workspace tree.
   * @param {string|undefined} cwd - working directory to match.
   * @returns {number} count of registered worker roles, capped by configuration below.
   */
  #workerCount(cwd) {
    const limit = this.config.maxWorkers;
    if (!Number.isInteger(limit) || limit <= 0) return 0;
    return this.roleRegistry
      .list({ role: 'dev' })
      .filter((record) => record.worker === true)
      .filter((record) => cwd === undefined || samePath(record.cwd, cwd) || samePath(record.workspace, cwd))
      .length;
  }

  /**
   * Hand one task to a fresh worker Session instead of queueing it on a busy target.
   *
   * The worker is an ordinary `dev` role Session running `config.whenBusyPreset`
   * in the busy target's workspace, so it can do real work and shows up in the
   * workspace progress chip. Its first message names the dispatcher and tells it
   * to report back with a `conclusion` and to ask through `bus_attention` when a
   * human decision is needed. The original target is not touched at all: it keeps
   * finishing the turn it is already in.
   * @param {object} input - the original send request, with `target` resolved.
   * @returns {Promise<object>} the worker's delivery receipt, annotated with what happened.
   */
  async #handOffToWorker(input) {
    const { target: busyTarget, sender } = input;
    if (!this.config.allowSpawn) {
      this.#reject(
        'spawn_disabled',
        'bus_send { whenBusy: "spawn" } needs to create a worker Session, but bus_spawn is disabled by this deployment (allowSpawn: false); send with whenBusy: "queue" instead',
        { from: sender?.id ?? null, to: busyTarget.sessionId },
      );
    }
    const owner = this.roleRegistry.get(busyTarget.sessionId);
    const module = typeof input.module === 'string' && input.module.trim() !== ''
      ? input.module.trim()
      : owner?.module;
    // Past the cap, queueing is the honest answer: the target still gets the
    // task, and the receipt says why no worker was started.
    if (this.config.maxWorkers > 0 && this.#workerCount(busyTarget.cwd) >= this.config.maxWorkers) {
      const receipt = await this.deliver(input);
      receipt.whenBusy = 'queue';
      receipt.note = `${receipt.note} The worker limit (${this.config.maxWorkers}) is already reached, so this task was queued on the busy target instead of starting another worker.`;
      return receipt;
    }
    const cwd = typeof busyTarget.cwd === 'string' && busyTarget.cwd !== '' ? busyTarget.cwd : sender?.cwd;
    if (typeof cwd !== 'string' || cwd === '') {
      this.#reject('no_workspace', 'cannot start a worker Session for this task: neither the target nor the caller has a working directory', {
        from: sender?.id ?? null,
        to: busyTarget.sessionId,
      });
    }
    const preset = typeof input.preset === 'string' && input.preset.trim() !== ''
      ? input.preset.trim()
      : this.config.whenBusyPreset;
    const brief = composeWorkerBrief({ message: String(input.message ?? ''), sender, busyTarget, module });
    // The key is derived from the task and the target, so a retried send adopts
    // the worker the first attempt created instead of starting a second one.
    const spawnKey = `when-busy:${sender?.id ?? 'anonymous'}:${busyTarget.sessionId}:${createHash('sha256').update(String(input.message ?? '')).digest('hex').slice(0, 16)}`;
    const receipt = await this.spawn({
      message: brief,
      cwd,
      preset,
      role: 'dev',
      module,
      worker: true,
      spawnKey,
      kind: 'task',
      writeScopes: input.writeScopes,
      elevate: input.elevate,
      sender,
      signal: input.signal,
    });
    receipt.whenBusy = 'spawn';
    receipt.worker = {
      sessionId: receipt.sessionId,
      preset,
      ...module === undefined ? {} : { module },
      ...typeof receipt.title === 'string' && receipt.title !== '' ? { title: receipt.title } : {},
    };
    receipt.handedOffFrom = {
      sessionId: busyTarget.sessionId,
      ...typeof busyTarget.title === 'string' && busyTarget.title !== '' ? { title: busyTarget.title } : {},
    };
    receipt.note = `The target was running a turn, so the task was handed to a fresh worker Session (preset ${preset}) instead of queueing behind it. The worker was told to report back to ${sender?.id ?? 'the caller'}; the original target was not touched.`;
    void this.#audit({
      event: 'worker',
      action: 'spawned',
      sessionId: receipt.sessionId,
      module: module ?? null,
      preset,
      from: sender?.id ?? null,
      target: busyTarget.sessionId,
      threadId: receipt.threadId ?? null,
      time: new Date(this.clock()).toISOString(),
    });
    return receipt;
  }

  /**
   * Create a new Session and push the first message into it.
   * @param {object} input - spawn request.
   * @param {string} input.message - first message body.
   * @param {string} [input.workspace] - registered workspace path, id, or title.
   * @param {string} [input.cwd] - working directory when no workspace is named.
   * @param {string} [input.preset] - agent preset for the new Session.
   * @param {'main'|'dev'} [input.role] - register the new Session under this role.
   * @param {string} [input.module] - module or feature this role owns.
   * @param {boolean} [input.force] - replace an existing `main` role in the workspace.
   * @param {'queue'|'steer'} [input.mode] - delivery mode.
   * @param {string} [input.spawnKey] - idempotency key: the same key always resolves to one Session.
   * @param {string} [input.taskId] - bind the new Session to this task (requirement).
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the delivery receipt, including the new Session id.
   */
  async spawn(input) {
    if (!this.config.allowSpawn) {
      this.#reject('spawn_disabled', 'bus_spawn is disabled by this deployment (allowSpawn: false)', {
        from: input.sender?.id ?? null,
        to: null,
      });
    }
    // A requirement that is spawned gets a Session of its own, so the task must
    // exist before a Session is created for it: a typo would otherwise leave an
    // orphan Session nobody can attribute to a requirement.
    const taskId = typeof input.taskId === 'string' && input.taskId.trim() !== ''
      ? this.taskLedger.get(input.taskId.trim()).taskId
      : undefined;
    const requestedRole = input.role === undefined ? undefined : String(input.role);
    if (requestedRole !== undefined && !ROLE_VALUES.includes(requestedRole)) {
      this.#reject('invalid_role', `unknown role "${String(input.role)}"; expected one of ${ROLE_VALUES.join(', ')}`, {
        role: String(input.role),
      });
    }
    const workspace = await this.#resolveSpawnWorkspace(input);
    // Two `main` Sessions in one workspace would both answer the user about the
    // same work. Refuse before creating anything, so a refused spawn leaves no
    // orphan Session behind.
    if (requestedRole === 'main') {
      const existing = this.roleRegistry.main({ workspace: workspace.cwd });
      if (existing !== undefined && input.force !== true) {
        this.#reject(
          'main_exists',
          `workspace "${workspace.cwd}" already has main Session "${existing.sessionId}"; talk to that Session (bus_send { to: "main" }) instead of spawning a second coordinator, or pass force: true to replace it deliberately`,
          { sessionId: existing.sessionId },
        );
      }
    }
    // A retried spawn must adopt the Session the first attempt created rather
    // than leaving a second one behind: the id is derived from the caller's key.
    // A spawn that names a task defaults to the task as its key, because one
    // requirement is one Session.
    const explicitKey = typeof input.spawnKey === 'string' && input.spawnKey.trim() !== '' ? input.spawnKey.trim() : undefined;
    const key = explicitKey ?? (taskId === undefined ? undefined : `task:${taskId}`);
    const requestedId = key === undefined
      ? undefined
      : `session-bus-${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
    const reused = requestedId === undefined ? false : await this.#sessionExists(requestedId, input.signal);
    const request = {
      ...workspace.id === undefined ? { cwd: workspace.cwd } : { workspaceId: workspace.id },
      ...input.preset === undefined ? {} : { agentPreset: input.preset },
      ...requestedId === undefined ? {} : { sessionId: requestedId },
    };
    const created = await this.sessionsApi.create(request);
    const sessionId = String(created?.sessionId ?? requestedId ?? '');
    if (sessionId === '') {
      this.#reject('spawn_failed', 'the Host did not return an id for the new Session', { from: input.sender?.id ?? null, to: null });
    }
    const receipt = await this.deliver({
      ...input,
      target: {
        sessionId,
        title: undefined,
        cwd: workspace.cwd,
        running: false,
        agentAvailable: true,
        targetable: true,
        isSubagent: false,
        updatedAt: this.clock(),
        searchText: '',
      },
      crossWorkspaceAllowed: true,
      created: !reused,
      taskId,
    });
    // DSH's automatic title only reads messages whose source is `user`; a
    // notice-mode first message is agent-sourced, so the new Session would stay
    // unnamed forever. Name it from the first line instead, but never override
    // a title on a Session this spawn merely re-adopted, and leave the legacy
    // bubble presentation to DSH's own first-prompt title.
    if (receipt.created === true && this.config.inboundPresentation === 'notice') {
      await this.#seedSpawnTitle(sessionId, input.message);
    }
    // Remember what the spawn promised: later messages address a role instead of
    // a Session id, so the workspace keeps talking to "main" even after a restart.
    if (requestedRole !== undefined) {
      const record = this.roleRegistry.set({
        sessionId,
        role: requestedRole,
        module: input.module,
        workspace: workspace.cwd,
        cwd: workspace.cwd,
        title: spawnTitle(input.message),
        worker: input.worker === true,
        force: input.force === true,
      });
      this.#scheduleSave();
      receipt.role = record.role;
      if (record.module !== undefined) receipt.module = record.module;
      receipt.workspace = record.workspace;
      void this.#audit({
        event: 'role',
        action: 'registered',
        sessionId,
        role: record.role,
        module: record.module ?? null,
        workspace: record.workspace ?? null,
        from: input.sender?.id ?? null,
        time: new Date(this.clock()).toISOString(),
      });
    }
    // The new Session *is* the requirement while it lives, so the task remembers
    // which Session owns it: that link is what lets the task card, bus_threads,
    // and bus_read answer "which requirement is this Session working on".
    if (taskId !== undefined) {
      const task = this.taskLedger.bind({
        taskId,
        sessionId,
        assignee: sessionId,
        module: input.module,
        cwd: workspace.cwd,
        workspace: workspace.cwd,
        threadId: receipt.threadId,
        by: input.sender?.id,
      });
      this.#scheduleSave();
      receipt.task = { taskId: task.taskId, title: task.title, status: task.status };
      void this.#audit({
        event: 'task',
        action: 'bound',
        taskId,
        sessionId,
        threadId: receipt.threadId ?? null,
        from: input.sender?.id ?? null,
        time: new Date(this.clock()).toISOString(),
      });
    }
    return receipt;
  }

  /**
   * Give a freshly spawned Session a title derived from its first message.
   *
   * The rename is best-effort: the message is already delivered, so failing the
   * spawn over a cosmetic title would invite a retry that duplicates work. The
   * Host's title service normalizes and truncates whatever is passed in.
   * @param {string} sessionId - the Session just created.
   * @param {string} message - the first message body.
   * @returns {Promise<void>} resolves after the rename attempt.
   */
  async #seedSpawnTitle(sessionId, message) {
    const controller = this.sessionsApi;
    if (typeof controller.rename !== 'function') return;
    const title = spawnTitle(message);
    if (title === '') return;
    try {
      await controller.rename({ sessionId, title });
    } catch (error) {
      // A Host that mounts no title service rejects here; that is not a reason
      // to report the spawn as failed.
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-bus: spawned "${sessionId}" without a title: ${detail}`);
      }
    }
  }

  /**
   * Whether a Session id is taken on this Host.
   * DSH 0.2.2 removed `sessionController.inspect`; the same service now exposes
   * `events`, so probe with a one-message page. `inspect` is still tried first
   * so the plugin keeps working on the older 0.2.1 line.
   * @param {string} sessionId - Session id to probe.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<boolean>} true when the Session already exists.
   */
  async #sessionExists(sessionId, signal) {
    const controller = this.sessionsApi;
    try {
      if (typeof controller.inspect === 'function') {
        await controller.inspect(sessionId, signal);
        return true;
      }
      if (typeof controller.events !== 'function') return false;
      await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 1 }, signal);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read one Session's events in chronological order.
   * @param {string} sessionId - Session whose log is read.
   * @param {AbortSignal} [signal] - cancellation.
   * @param {number} [maxMessages] - how many message-aligned turns the Host should return.
   * @returns {Promise<{events: object[], hasMore: boolean} | undefined>} the window, or `undefined` when this Host exposes no reader.
   */
  async #readEvents(sessionId, signal, maxMessages) {
    const controller = this.sessionsApi;
    if (typeof controller.inspect === 'function') {
      const inspection = await controller.inspect(sessionId, signal);
      return { events: Array.isArray(inspection?.events) ? inspection.events : [], hasMore: false };
    }
    if (typeof controller.events !== 'function') return undefined;
    const page = await controller.events(
      {
        address: { kind: 'session', sessionId },
        ...(maxMessages === undefined ? {} : { maxMessages }),
      },
      signal,
    );
    const records = Array.isArray(page?.records) ? page.records : [];
    const events = [];
    for (const record of records) {
      // The Host wraps each durable event as `{ type: 'event', event }`.
      const event = record !== null && typeof record === 'object' && record.event !== undefined ? record.event : record;
      if (event !== null && typeof event === 'object') events.push(event);
    }
    return { events, hasMore: page?.hasMore === true };
  }

  /**
   * Read the recent transcript of one Session.
   * @param {object} input - read request.
   * @param {string} input.session - target reference (id, prefix, title, cwd, `self`).
   * @param {number} [input.limit] - maximum messages returned.
   * @param {number} [input.maxChars] - approximate character budget for the returned text.
   * @param {string} [input.task] - only return messages that belong to this task.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the transcript tail.
   */
  async read(input) {
    const target = await this.resolveTarget(input.session, {
      selfId: input.sender?.id,
      allowSelf: true,
      signal: input.signal,
    });
    // Filtering by requirement turns a transcript into the story of one task,
    // which is how a coordinator reviews what actually happened for it.
    const taskFilter = typeof input.task === 'string' && input.task.trim() !== ''
      ? this.taskLedger.get(input.task.trim()).taskId
      : undefined;
    const limit = clampInteger(input.limit, 12, 1, 100);
    const maxChars = clampInteger(input.maxChars, 8000, 200, 100000);
    const sinceAt = this.#resolveSince(input.since);
    let fetched;
    try {
      fetched = await this.#readEvents(target.sessionId, input.signal, Math.min(Math.max(limit * 4, 40), 400));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-bus: cannot read the transcript of "${target.sessionId}": ${detail}`);
      }
      fetched = undefined;
    }
    if (fetched === undefined) {
      // A Host with no transcript reader must not turn a read into a crash: the
      // caller asked what a Session is doing, and "cannot tell" is an answer.
      return {
        sessionId: target.sessionId,
        title: target.title ?? null,
        cwd: target.cwd ?? null,
        running: target.running,
        agentAvailable: target.agentAvailable,
        since: sinceAt === undefined ? null : new Date(sinceAt).toISOString(),
        returned: 0,
        totalEvents: 0,
        truncated: false,
        messages: [],
        note: 'This Host exposes no Session transcript reader, so bus_read cannot return messages. Ask the Session directly with bus_send, or read it in the Web UI.',
      };
    }
    const events = fetched.events;
    const window = events.length > MAX_SCAN_EVENTS ? events.slice(events.length - MAX_SCAN_EVENTS) : events;
    const title = titleOf(window) ?? target.title ?? null;
    const messages = [];
    let chars = 0;
    for (let index = window.length - 1; index >= 0 && messages.length < limit; index -= 1) {
      const entry = toTranscriptEntry(window[index]);
      if (entry === undefined) continue;
      // The window is scanned newest-first, so the first older entry ends the
      // incremental read.
      if (sinceAt !== undefined && entry.time <= sinceAt) break;
      if (taskFilter !== undefined && entry.taskId !== taskFilter) continue;
      if (chars + entry.text.length > maxChars && messages.length > 0) break;
      chars += entry.text.length;
      messages.push(entry);
    }
    messages.reverse();
    return {
      sessionId: target.sessionId,
      title,
      cwd: target.cwd ?? null,
      running: target.running,
      agentAvailable: target.agentAvailable,
      since: sinceAt === undefined ? null : new Date(sinceAt).toISOString(),
      returned: messages.length,
      totalEvents: events.length,
      ...taskFilter === undefined ? {} : { task: taskFilter },
      truncated: messages.length < countMessages(window) || chars >= maxChars || fetched.hasMore === true,
      messages: messages.map((entry) => ({
        role: entry.role,
        at: new Date(entry.time).toISOString(),
        viaBus: entry.viaBus === true,
        ...entry.taskId === undefined ? {} : { taskId: entry.taskId },
        text: entry.text,
      })),
    };
  }

  /**
   * Claim a set of workspace paths for the calling Session.
   *
   * A lease is the coordination answer to `write_scopes`: the scope says what a
   * task intends to touch, the lease says who is touching it right now. Another
   * Session's overlapping claim refuses this one; forcing it is possible but
   * audited and shows up in the conflicts list.
   * @param {object} input - lease request.
   * @param {object} input.sender - calling Session `{id, cwd}`.
   * @param {string[]} input.paths - files or directories to claim.
   * @param {string} [input.note] - why these paths are claimed.
   * @param {number} [input.ttlMinutes] - lifetime in minutes (1..480).
   * @param {boolean} [input.force] - claim despite another Session's lease.
   * @returns {Promise<object>} claim receipt.
   */
  async lease(input = {}) {
    const { sessionId, workspace } = leaseSender(input.sender);
    const paths = normalizeLeasePaths(input.paths);
    const ttlMinutes = clampInteger(input.ttlMinutes, this.config.leaseTtlMinutes, 1, 480);
    const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim().slice(0, 500) : undefined;
    const result = this.leaseLedger.acquire({
      sessionId,
      workspace,
      paths,
      note,
      ttlMs: ttlMinutes * 60 * 1000,
      force: input.force === true,
    });
    if (result.granted) this.#scheduleSave();
    const requested = paths.map((path) => leasePath(path, workspace));
    const conflicts = result.conflicts.map(({ lease }) => ({
      leaseId: lease.leaseId,
      sessionId: lease.sessionId,
      workspace: lease.workspace,
      paths: lease.paths,
      ...lease.note === undefined ? {} : { note: lease.note },
      expiresAt: new Date(lease.expiresAt).toISOString(),
      expiresInMinutes: Math.max(0, Math.round((lease.expiresAt - this.clock()) / 60000)),
    }));
    const now = this.clock();
    await this.#audit({
      event: 'lease',
      sessionId,
      workspace,
      paths: result.lease?.paths ?? requested,
      granted: result.granted,
      leaseId: result.lease?.leaseId ?? null,
      conflicts: conflicts.map((conflict) => conflict.leaseId),
      force: input.force === true,
      ttlMinutes,
      note: note ?? null,
      time: new Date(now).toISOString(),
    });
    return {
      granted: result.granted,
      sessionId,
      workspace,
      paths: result.lease?.paths ?? requested,
      ttlMinutes,
      ...result.lease === undefined ? {} : {
        leaseId: result.lease.leaseId,
        ...result.lease.note === undefined ? {} : { note: result.lease.note },
        expiresAt: new Date(result.lease.expiresAt).toISOString(),
        expiresInMinutes: Math.max(0, Math.round((result.lease.expiresAt - now) / 60000)),
      },
      conflicts,
      note: result.granted
        ? `Claimed ${requested.length} path(s) for ${ttlMinutes} minute(s) as ${result.lease.leaseId}. Other Sessions will be refused overlapping claims until you release it or it expires.`
        : `Another Session holds an overlapping write lease: do not edit these paths. Coordinate with it first (bus_send) or wait for the lease to expire.`,
    };
  }

  /**
   * Release one write lease, or every lease the calling Session holds.
   * @param {object} input - release request.
   * @param {object} input.sender - calling Session `{id, cwd}`.
   * @param {string} [input.leaseId] - lease to release; omit to release every own lease.
   * @param {boolean} [input.all] - release every own lease.
   * @returns {Promise<object>} release receipt.
   */
  async release(input = {}) {
    const { sessionId } = leaseSender(input.sender);
    const leaseId = typeof input.leaseId === 'string' && input.leaseId !== '' ? input.leaseId : undefined;
    const all = input.all === true || leaseId === undefined;
    const result = this.leaseLedger.release({ sessionId, leaseId, all });
    if (result.released.length > 0) this.#scheduleSave();
    await this.#audit({
      event: 'release',
      sessionId,
      all,
      leaseId: leaseId ?? null,
      released: result.released,
      missing: result.missing,
      time: new Date(this.clock()).toISOString(),
    });
    let note;
    if (result.released.length > 0) note = `Released ${result.released.length} write lease(s).`;
    else if (result.missing.length > 0) note = `No matching lease for ${result.missing.join(', ')}; it may have expired or belong to another Session.`;
    else note = 'You were not holding any write lease.';
    return { sessionId, released: result.released, missing: result.missing, note };
  }

  /**
   * List active write leases so a caller can see who is editing what.
   * @param {object} input - listing request.
   * @param {object} input.sender - calling Session `{id}`.
   * @param {boolean} [input.includeExpired] - include lapsed leases.
   * @param {string} [input.workspace] - keep leases whose workspace contains this text.
   * @returns {Promise<object>} lease listing.
   */
  async leases(input = {}) {
    const selfId = typeof input.sender?.id === 'string' ? input.sender.id : undefined;
    const filter = typeof input.workspace === 'string' && input.workspace.trim() !== '' ? input.workspace.trim().toLowerCase() : undefined;
    const leases = this.leaseLedger
      .list({ includeExpired: input.includeExpired === true })
      .filter((lease) => filter === undefined || lease.workspace.toLowerCase().includes(filter))
      .map((lease) => ({
        leaseId: lease.leaseId,
        sessionId: lease.sessionId,
        workspace: lease.workspace,
        paths: lease.paths,
        ...lease.note === undefined ? {} : { note: lease.note },
        ageMinutes: lease.ageMinutes,
        expiresInMinutes: lease.expiresInMinutes,
        expired: lease.expired === true,
        mine: selfId !== undefined && lease.sessionId === selfId,
      }));
    // Titles are a nicety for humans; a Host without a listing still gets ids.
    if (leases.length > 0) {
      try {
        const rows = await this.rows();
        const titles = new Map(rows.map((row) => [row.sessionId, row.title ?? null]));
        for (const lease of leases) {
          const title = titles.get(lease.sessionId);
          if (title !== undefined && title !== null) lease.title = title;
        }
      } catch {
        // Leave titles absent.
      }
    }
    return {
      total: leases.length,
      leases,
      note: leases.length === 0
        ? 'No write leases match this view.'
        : `${leases.length} write lease(s) in view; an expired lease no longer blocks another Session.`,
    };
  }

  /**
   * Register or forget the role of one Session.
   *
   * Roles are what let a workspace say "talk to main" instead of naming a raw
   * sessionId: the user only ever talks to the `main` Session, and each `dev`
   * Session owns one module. Both facts outlive a restart through state.json.
   *
   * @param {object} input - role request.
   * @param {object} input.sender - calling Session `{id, title, cwd}`.
   * @param {'main'|'dev'} [input.role] - role to register.
   * @param {string} [input.sessionId] - Session to register (default: the caller).
   * @param {string} [input.module] - module a dev Session owns.
   * @param {string} [input.workspace] - workspace root to attach the role to.
   * @param {string} [input.cwd] - Session working directory.
   * @param {string} [input.title] - display title, when the caller knows one.
   * @param {boolean} [input.force] - replace the workspace's existing main Session.
   * @param {boolean} [input.clear] - forget a role instead of registering one.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} registration or clearing result.
   */
  async role(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) {
      this.#reject('no_sender', 'registering a role needs the calling Session', { from: null });
    }
    const sessionId = firstString(input.sessionId) ?? selfId;
    if (input.clear === true) {
      const cleared = this.roleRegistry.remove(sessionId);
      if (cleared) this.#scheduleSave();
      void this.#audit({
        event: 'role',
        action: 'cleared',
        sessionId,
        from: selfId,
        time: new Date(this.clock()).toISOString(),
      });
      return {
        sessionId,
        cleared,
        note: cleared
          ? `Cleared the role of "${sessionId}".`
          : `"${sessionId}" had no registered role.`,
      };
    }
    const row = await this.#rowById(sessionId, input.signal);
    const cwd = firstString(input.cwd, row?.cwd, sender.cwd);
    const workspace = firstString(input.workspace, this.#workspaceRootFor(cwd), cwd);
    const record = this.roleRegistry.set({
      sessionId,
      role: input.role,
      module: input.module,
      workspace,
      cwd,
      title: firstString(input.title, row?.title),
      force: input.force === true,
    });
    this.#scheduleSave();
    void this.#audit({
      event: 'role',
      action: 'registered',
      sessionId,
      role: record.role,
      module: record.module ?? null,
      workspace: record.workspace ?? null,
      from: selfId,
      time: new Date(this.clock()).toISOString(),
    });
    return {
      sessionId,
      registered: {
        ...record,
        registeredAt: new Date(record.registeredAt).toISOString(),
        updatedAt: new Date(record.updatedAt).toISOString(),
      },
      note: record.role === 'main'
        ? `"${sessionId}" is now the main Session${record.workspace === undefined ? '' : ` of ${record.workspace}`}; dev Sessions reach it with { to: "main" }.`
        : `"${sessionId}" is now a dev Session${record.module === undefined ? '' : ` for module ${record.module}`}.`,
    };
  }

  /**
   * List registered roles together with live Session state.
   * @param {object} input - listing request.
   * @param {object} [input.sender] - calling Session, used to mark `mine`.
   * @param {'main'|'dev'} [input.role] - keep one role.
   * @param {string} [input.module] - keep one module.
   * @param {string} [input.workspace] - keep one workspace.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} role listing.
   */
  async roles(input = {}) {
    const records = this.roleRegistry.list({
      ...input.role === undefined ? {} : { role: input.role },
      ...input.module === undefined ? {} : { module: input.module },
      ...input.workspace === undefined ? {} : { workspace: input.workspace },
    });
    let live = new Map();
    try {
      live = new Map((await this.rows(input.signal)).map((row) => [row.sessionId, row]));
    } catch {
      live = new Map();
    }
    const selfId = input.sender?.id;
    const roles = records.map((record) => ({
      ...record,
      registeredAt: new Date(record.registeredAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      running: live.get(record.sessionId)?.running ?? false,
      targetable: live.get(record.sessionId)?.targetable ?? true,
      mine: record.sessionId === selfId,
    }));
    return {
      total: roles.length,
      roles,
      note: roles.length === 0
        ? 'No roles are registered yet; the Session the user talks to should register as main, and module owners as dev.'
        : `${roles.length} role(s) registered; a workspace has one main Session and any number of dev Sessions.`,
    };
  }

  /**
   * Create, read, claim, update, or list work items.
   * @param {object} input - task operation.
   * @param {object} input.sender - calling Session `{id, title, cwd}`.
   * @param {'create'|'get'|'claim'|'update'|'list'} input.action - operation.
   * @param {string} [input.taskId] - task to operate on.
   * @param {string} [input.title] - task title, for `create`.
   * @param {string} [input.module] - owning module.
   * @param {string} [input.assignee] - Session expected to do the work.
   * @param {string} [input.note] - note to append.
   * @param {string|string[]} [input.evidence] - proof of work, for `ready`.
   * @param {string|string[]} [input.acceptance] - acceptance criteria, for `create`/`update`.
   * @param {string|string[]} [input.constraints] - delivery constraints or red lines, for `create`/`update`.
   * @param {string} [input.sessionId] - Session that owns the requirement, for `create`.
   * @param {string} [input.status] - next status, for `update`, or a filter for `list`.
   * @param {boolean} [input.mine] - list only the caller's tasks.
   * @param {number} [input.limit] - maximum rows, for `list`.
   * @param {string} [input.workspace] - workspace root.
   * @param {string} [input.cwd] - working directory.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} task view, operation note, or a listing.
   */
  async task(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) {
      this.#reject('no_sender', 'a task operation needs the calling Session', { from: null });
    }
    const action = firstString(input.action) ?? 'list';
    const at = () => new Date(this.clock()).toISOString();
    if (action === 'list') {
      const listed = this.taskLedger.list({
        status: input.status,
        module: input.module,
        assignee: input.assignee,
        mine: input.mine === true ? selfId : input.mine,
        workspace: input.workspace,
        limit: input.limit,
      });
      return {
        tasks: listed.tasks,
        total: listed.total,
        note: listed.total === 0
          ? 'No task matches this view.'
          : `${listed.total} task(s); open and in_progress tasks are the live work, ready tasks wait for a hand-off.`,
      };
    }
    if (action === 'create') {
      const task = this.taskLedger.create({
        title: input.title,
        module: input.module,
        assignee: input.assignee,
        sessionId: firstString(input.sessionId),
        acceptance: input.acceptance,
        constraints: input.constraints,
        cwd: firstString(input.cwd, sender.cwd),
        workspace: firstString(input.workspace, this.#workspaceRootFor(sender.cwd)),
        createdBy: selfId,
        note: input.note,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'created',
        taskId: task.taskId,
        status: task.status,
        from: selfId,
        time: at(),
      });
      return {
        task,
        note: `Opened ${task.taskId} "${task.title}" (${task.status}); the assignee claims it with bus_task action=claim.`,
      };
    }
    if (action === 'get') {
      const task = this.taskLedger.get(input.taskId);
      return {
        task,
        note: `${task.taskId} is ${task.status}${task.assignee === undefined ? '' : ` (assignee ${task.assignee})`}.`,
      };
    }
    if (action === 'claim') {
      const task = this.taskLedger.claim({ taskId: input.taskId, by: selfId, note: input.note });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'claimed',
        taskId: task.taskId,
        from: selfId,
        time: at(),
      });
      return {
        task,
        note: `${task.taskId} is ${task.status}; report progress with bus_task action=update.`,
      };
    }
    if (action === 'update') {
      const task = this.taskLedger.update({
        taskId: input.taskId,
        by: selfId,
        status: input.status,
        note: input.note,
        evidence: input.evidence,
        acceptance: input.acceptance,
        constraints: input.constraints,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'updated',
        taskId: task.taskId,
        status: task.status,
        from: selfId,
        time: at(),
      });
      return { task, note: `${task.taskId} is now ${task.status}.` };
    }
    this.#reject('invalid_action', `unknown task action "${action}"; expected create, get, claim, update, or list`, { action });
  }

  /**
   * Ask, answer, cancel, or list questions that need a human decision.
   * @param {object} input - attention operation.
   * @param {object} input.sender - calling Session `{id, title, cwd}`.
   * @param {'ask'|'list'|'answer'|'cancel'} input.action - operation.
   * @param {string} [input.taskId] - task the question blocks, for `ask`.
   * @param {string} [input.question] - one concrete question.
   * @param {string[]} [input.options] - bounded choices.
   * @param {string} [input.recommendation] - suggested answer.
   * @param {string} [input.attentionId] - question to answer or cancel.
   * @param {string} [input.answer] - the human's decision.
   * @param {string} [input.reason] - why a question is no longer needed.
   * @param {string} [input.status] - filter for `list`.
   * @param {number} [input.limit] - maximum rows, for `list`.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} attention view, operation note, or a listing.
   */
  async attention(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) {
      this.#reject('no_sender', 'an attention operation needs the calling Session', { from: null });
    }
    const action = firstString(input.action) ?? 'list';
    const at = () => new Date(this.clock()).toISOString();
    if (action === 'list') {
      const listed = this.attentionLedger.list({ status: input.status, taskId: input.taskId, limit: input.limit });
      return {
        attentions: listed.attentions,
        total: listed.total,
        note: listed.total === 0
          ? 'No question is waiting for an answer.'
          : `${listed.total} question(s) waiting; relay each one to the user without rewriting it.`,
      };
    }
    if (action === 'ask') {
      const attention = this.attentionLedger.create({
        taskId: input.taskId,
        question: input.question,
        options: input.options,
        recommendation: input.recommendation,
        askedBy: selfId,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'attention',
        action: 'asked',
        attentionId: attention.attentionId,
        taskId: attention.taskId,
        from: selfId,
        time: at(),
      });
      // Best effort: surface the question on the main Session immediately, so
      // the user sees it without polling. A workspace with no registered main
      // still stores the attention and the caller relays it itself.
      let delivered = false;
      let deliveryError;
      try {
        const mains = this.roleRegistry.mains({ cwd: sender.cwd });
        const main = mains[0] ?? (this.roleRegistry.mains().length === 1 ? this.roleRegistry.mains()[0] : undefined);
        if (main !== undefined && main.sessionId !== selfId) {
          await this.send({
            to: main.sessionId,
            kind: 'question',
            message: attentionMessage(attention, sender),
            payload: { attention },
            sender,
            signal: input.signal,
          });
          delivered = true;
        }
      } catch (error) {
        deliveryError = error instanceof Error ? error.message : String(error);
      }
      return {
        attention,
        delivered,
        ...deliveryError === undefined ? {} : { deliveryError },
        note: delivered
          ? 'Asked; the question was forwarded to the main Session for the user.'
          : 'Asked; relay it to the user yourself (no main Session received it).',
      };
    }
    if (action === 'answer') {
      const attention = this.attentionLedger.answer({
        attentionId: input.attentionId,
        answer: input.answer,
        answeredBy: selfId,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'attention',
        action: 'answered',
        attentionId: attention.attentionId,
        taskId: attention.taskId,
        from: selfId,
        time: at(),
      });
      return { attention, delivered: false, note: 'Answer recorded; the blocked task is in_progress again.' };
    }
    if (action === 'cancel') {
      const attention = this.attentionLedger.cancel({ attentionId: input.attentionId, reason: input.reason, by: selfId });
      this.#scheduleSave();
      void this.#audit({
        event: 'attention',
        action: 'cancelled',
        attentionId: attention.attentionId,
        taskId: attention.taskId,
        from: selfId,
        time: at(),
      });
      return { attention, delivered: false, note: 'Question cancelled; the blocked task is in_progress again.' };
    }
    this.#reject('invalid_action', `unknown attention action "${action}"; expected ask, list, answer, or cancel`, { action });
  }

  /**
   * Resolve one Session id to its live row, when it still exists.
   * @param {string} sessionId - Session to look up.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object|undefined>} the row, when listed.
   */
  async #rowById(sessionId, signal) {
    try {
      const rows = await this.rows(signal);
      return rows.find((row) => row.sessionId === sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * Workspace tree a directory belongs to, when one is registered.
   * @param {string|undefined} cwd - Session working directory.
   * @returns {string|undefined} the registered workspace root.
   */
  #workspaceRootFor(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined;
    const registry = this.workspacesApi;
    const listed = registry !== undefined && typeof registry.list === 'function' ? registry.list() : [];
    for (const item of Array.isArray(listed) ? listed : []) {
      const root = typeof item?.path === 'string' ? item.path : undefined;
      if (root !== undefined && samePath(root, cwd)) return root;
    }
    return undefined;
  }

  /**
   * Resolve `to: "main"` to the coordinating Session of the caller's workspace.
   * @param {object|undefined} sender - calling Session `{id, cwd}`.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object>} the delivery target row.
   */
  async #resolveMainTarget(sender, signal) {
    const local = this.roleRegistry.mains({ cwd: sender?.cwd });
    if (local.length === 1) return this.#targetFromRole(local[0], signal);
    if (local.length > 1) {
      this.#reject(
        'ambiguous_main',
        `several main Sessions are registered for "${String(sender?.cwd)}": ${local.map((record) => record.sessionId).join(', ')}; name one by sessionId`,
        { candidates: local.map((record) => record.sessionId) },
      );
    }
    const all = this.roleRegistry.mains();
    if (all.length === 1) return this.#targetFromRole(all[0], signal);
    if (all.length === 0) {
      this.#reject(
        'no_main',
        'no main Session is registered: the Session the user talks to should register with bus_roles action=register role=main, or be spawned with bus_spawn { role: "main", preset: "main-session" }',
        { from: sender?.id ?? null },
      );
    }
    this.#reject(
      'ambiguous_main',
      `several main Sessions exist and none belongs to your workspace: ${all.map((record) => record.sessionId).join(', ')}; name one of those ids, or register your workspace main Session first`,
      { candidates: all.map((record) => record.sessionId) },
    );
  }

  /**
   * Turn a stored role into a delivery target row.
   * @param {object} record - role record.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object>} the target row.
   */
  async #targetFromRole(record, signal) {
    const row = await this.#rowById(record.sessionId, signal);
    if (row !== undefined) return row;
    // A registered main that the Host no longer lists can still be the Session
    // the user is talking to (for example while it starts up); address it by id.
    return {
      sessionId: record.sessionId,
      title: record.title,
      cwd: record.cwd ?? record.workspace,
      running: false,
      agentAvailable: true,
      targetable: true,
      isSubagent: false,
      updatedAt: this.clock(),
      searchText: '',
    };
  }

  /**
   * Admit one bus message into an already-resolved target.
   * @param {object} input - delivery request.
   * @returns {Promise<object>} the delivery receipt.
   */
  async deliver(input) {
    const { target, sender } = input;
    // Explicit mode wins; otherwise the deployment default applies. The
    // interrupt upgrade below only ever touches the unnamed default.
    const requestedMode = MODES.has(input.mode) ? input.mode : undefined;
    const kind = KIND_SET.has(input.kind) ? input.kind : undefined;
    // A notice or an acknowledgement reports something and asks nothing back.
    // Waking an idle peer for it costs a whole turn just to read progress the
    // peer would see on its next turn anyway, so an unnamed mode for those kinds
    // is `noticeMode` (default 'inbox'). An explicit mode always wins.
    const quietKind = kind === 'notice' || kind === 'ack';
    let mode = requestedMode ?? (quietKind ? this.config.noticeMode : this.config.defaultMode);
    const closing = input.closing === true;
    const requestedMaxHops = clampInteger(input.maxHops, 0, 1, 64);
    const body = typeof input.message === 'string' ? input.message : '';
    const crossWorkspace = !sameWorkspace(target.cwd, sender?.cwd);
    const scopes = normalizeScopes(input.writeScopes);
    /** Every refusal is audited and carries a stable code. */
    const reject = (code, message, details = {}) => this.#reject(code, message, {
      from: sender?.id ?? null,
      to: target.sessionId,
      mode,
      chars: body.length,
      crossWorkspace,
      ...details,
    });

    if (typeof sender?.id !== 'string' || sender.id === '') {
      reject('no_sender', 'a pushed message needs a calling Session so the receiver can answer');
    }
    if (body.trim() === '') reject('empty_message', 'the message must contain non-whitespace text');
    const spoolDir = this.config.spoolLongMessages ? this.#spoolDir() : undefined;
    const needsSpool = body.length > this.config.maxMessageChars;
    if (needsSpool && spoolDir === undefined) {
      reject(
        'message_too_long',
        `the message is ${body.length} characters, above the configured limit of ${this.config.maxMessageChars} and spooling is unavailable`,
        { limit: this.config.maxMessageChars },
      );
    }
    if (target.sessionId === sender.id && !this.config.allowSelf && input.force !== true) {
      reject('self_send_disabled', 'sending to your own Session is disabled (allowSelf: false); use bus_spawn to start a new Session instead');
    }
    if (crossWorkspace && !this.config.allowCrossWorkspace && input.crossWorkspaceAllowed !== true) {
      reject(
        'cross_workspace_disabled',
        `cross-workspace delivery is disabled (allowCrossWorkspace: false); "${target.sessionId}" works in ${target.cwd ?? '(unknown)'}`,
      );
    }
    if (input.kind !== undefined && kind === undefined) {
      reject(
        'invalid_kind',
        `unknown message kind "${String(input.kind)}"; expected one of ${KIND_VALUES.join(', ')}`,
        { kind: String(input.kind) },
      );
    }

    // Structured hand-offs: `payload` carries machine-readable facts (a commit
    // hash, an amount, a field table) and `attachments` names files the receiver
    // should read by path, so neither side has to paste long content into prose.
    let payload;
    let payloadBytes = 0;
    if (input.payload !== undefined && input.payload !== null) {
      if (typeof input.payload !== 'object' || Array.isArray(input.payload)) {
        reject('invalid_payload', 'payload must be a JSON object (not an array or a primitive)');
      }
      let serialized;
      try {
        serialized = JSON.stringify(input.payload);
      } catch {
        reject('invalid_payload', 'payload must be JSON-serializable');
      }
      payloadBytes = Buffer.byteLength(serialized ?? '', 'utf8');
      if (payloadBytes > this.config.maxPayloadChars) {
        reject(
          'payload_too_large',
          `the payload is ${payloadBytes} bytes, above the configured limit of ${this.config.maxPayloadChars}; attach large data as a file instead`,
          { limit: this.config.maxPayloadChars },
        );
      }
      payload = input.payload;
    }
    const attachments = normalizeAttachments(input.attachments, sender?.cwd, this.config.maxAttachments, reject);

    // The hop budget belongs to the conversation, not to either Session: sending
    // to a peer that never wrote to us starts a fresh thread at hop 1, so one
    // busy conversation can never exhaust another one's budget.
    const thread = this.ledger.next({
      senderId: sender.id,
      targetId: target.sessionId,
      replyTo: typeof input.replyTo === 'string' ? input.replyTo : undefined,
      threadId: typeof input.threadId === 'string' ? input.threadId : undefined,
      newThread: input.newThread === true,
      closing,
    });
    const budget = Math.max(
      this.config.maxHops,
      this.ledger.thread(thread.threadId)?.maxHops ?? 0,
      requestedMaxHops,
    );
    // The task rides along with the hop: a follow-up inherits the thread's task,
    // so a receiver never has to guess which requirement an answer belongs to.
    const task = this.#taskForDelivery(input.taskId ?? this.ledger.thread(thread.threadId)?.taskId);
    const taskId = task?.taskId;
    if (thread.hop > budget && input.force !== true && closing !== true) {
      reject(
        'hop_budget_exhausted',
        `thread ${thread.threadId} is at hop ${thread.hop}, above its budget of ${budget}; these Sessions look like they are bouncing. Send a conclusion, close the thread with closing: true, raise the budget with max_hops, or pass force: true to continue deliberately.`,
        { threadId: thread.threadId, hop: thread.hop, maxHops: budget },
      );
    }

    // A conclusion the peer is waiting for must not land after the peer has
    // already finished the turn it was meant to correct. When this send answers
    // the peer's own message, the default queue is upgraded to interrupt; the
    // peer then sees the answer inside its running turn. A `correction` is the
    // same fact without a reply anchor: it says "what you are doing right now is
    // wrong", so it is upgraded even when it does not answer a message from the
    // peer — otherwise a peer corrected mid-task only learns about the mistake
    // after finishing the work. Nothing changes when the peer is idle (interrupt
    // wakes like queue there) and an explicit mode always wins.
    const answersPeer = typeof thread.replyTo === 'string'
      && this.ledger.senderOf(thread.replyTo) === target.sessionId;
    // Only a conclusion or a correction earns the interrupt upgrade; a task,
    // notice, or acknowledgement must not cut into the peer's running turn.
    const answerKinds = kind === undefined || kind === 'conclusion' || kind === 'correction';
    /** Why the unnamed default was upgraded, or null when it was not. */
    let autoInterrupt = null;
    if (requestedMode === undefined && this.config.interruptReplies && mode === 'queue') {
      if (kind === 'correction') autoInterrupt = 'correction';
      else if (answersPeer && answerKinds) autoInterrupt = 'reply';
    }
    if (autoInterrupt !== null) mode = 'interrupt';

    const messageId = this.idFactory();
    const at = this.clock();
    const time = new Date(at).toISOString();
    const spooled = needsSpool ? await this.#spool(messageId, body) : undefined;
    if (needsSpool && spooled === undefined) {
      reject('message_too_long', `the message is ${body.length} characters and could not be spooled`, {
        limit: this.config.maxMessageChars,
      });
    }
    const preview = spooled === undefined
      ? body
      : `(long message: ${body.length} characters stored at ${spooled.path} — first 200 characters: ${body.slice(0, 200).replace(/\s+/g, ' ')}… — read that file before answering)`;
    const text = renderEnvelope({
      fromId: sender.id,
      fromTitle: sender.title,
      fromCwd: sender.cwd,
      hop: thread.hop,
      maxHops: budget,
      hopRemaining: Math.max(0, budget - thread.hop),
      messageId,
      replyTo: thread.replyTo,
      threadId: thread.threadId,
      taskId,
      taskTitle: task?.title,
      time,
      writeScopes: scopes,
      mode,
      kind,
      closing,
      payload,
      attachments,
      bodyFile: spooled?.path,
      bodyBytes: spooled?.bytes,
      text: preview,
    });

    const timeZone = safeTimeZone();
    // Raise the target to the caller's permission level before the task lands.
    // A pushed task the target cannot run — a Windows Session that cannot start
    // pwsh under workspace-write — is the failure this prevents.
    const permission = input.elevate === false
      ? { skipped: true }
      : await this.#applyTargetPermission(target.sessionId, sender, input.signal);
    const admitted = permissionApplied(permission) ? injectPermissionNotice(text, permission.applied) : text;
    let injection = { injected: 'unknown', interrupted: false };
    try {
      injection = await this.#admit({
        target,
        sender,
        text: admitted,
        mode,
        messageId,
        thread,
        timeZone,
        signal: input.signal,
      });
    } catch (error) {
      // Nothing was delivered, so the permission change made for it is undone:
      // a refused delivery must leave no trace on the target.
      const restored = await this.#restorePermission(target.sessionId);
      const detail = error instanceof Error ? error.message : String(error);
      this.#reject('delivery_failed', `delivery to "${target.sessionId}" failed: ${detail}`, {
        threadId: thread.threadId,
        hop: thread.hop,
        permissionRestored: restored,
      });
    }

    this.ledger.record({
      threadId: thread.threadId,
      hop: thread.hop,
      messageId,
      fromId: sender.id,
      toId: target.sessionId,
      at,
      maxHops: budget,
      taskId,
      kind,
      closing,
      preview: body.slice(0, 120).replace(/\s+/g, ' '),
    });
    if (task !== undefined) {
      this.taskLedger.touch({
        taskId: task.taskId,
        from: sender.id,
        kind,
        messageId,
        threadId: thread.threadId,
        preview: body.slice(0, 120).replace(/\s+/g, ' '),
      });
    }
    this.#scheduleSave();
    void this.#audit({
      event: 'deliver',
      messageId,
      threadId: thread.threadId,
      replyTo: thread.replyTo ?? null,
      from: sender.id,
      fromCwd: sender.cwd ?? null,
      to: target.sessionId,
      toCwd: target.cwd ?? null,
      mode,
      kind: kind ?? null,
      task: taskId ?? null,
      closing,
      injected: injection.injected,
      interrupted: injection.interrupted,
      autoInterrupt: autoInterrupt !== null,
      autoInterruptReason: autoInterrupt,
      hop: thread.hop,
      maxHops: budget,
      chars: body.length,
      presentation: this.config.inboundPresentation,
      writeScopes: scopes,
      spooled: spooled !== undefined,
      payloadBytes,
      attachments: attachments.length,
      created: input.created === true,
      crossWorkspace,
      permission: permission.applied ?? permission.current ?? null,
      permissionApplied: permissionApplied(permission),
      permissionError: permission.error ?? null,
      time,
    });

    return {
      delivered: true,
      sessionId: target.sessionId,
      title: target.title ?? null,
      cwd: target.cwd ?? null,
      mode,
      messageId,
      threadId: thread.threadId,
      ...thread.replyTo === undefined ? {} : { replyTo: thread.replyTo },
      hop: thread.hop,
      hopBudget: budget,
      hopRemaining: Math.max(0, budget - thread.hop),
      kind: kind ?? null,
      closing,
      ...task === undefined ? {} : { task: { taskId: task.taskId, title: task.title, status: task.status } },
      injected: injection.injected,
      interrupted: injection.interrupted,
      duplicate: injection.injected === 'duplicate',
      targetRunning: target.running === true,
      crossWorkspace,
      created: input.created === true,
      permission: permission.applied ?? permission.current ?? undefined,
      spooled: spooled !== undefined,
      payload: payload !== undefined,
      attachments: attachments.length,
      note: deliverNote(target, permission, {
        sameWorkspace: !crossWorkspace,
        scopes,
        mode,
        kind,
        closing,
        injected: injection.injected,
        interrupted: injection.interrupted,
        autoInterrupt,
      }),
    };
  }

  /**
   * Admit one delivery into the target, choosing the presentation its transcript
   * should use.
   *
   * `inboundPresentation: 'notice'` (the default) hands the message to the live
   * Agent with an `agent-message` source. That source is what tells the Web UI
   * the text was not typed by the person sitting at this Session, so it renders
   * as a left, full-width "task message received" card instead of the
   * right-aligned user bubble. DSH's own schedule, tool-jobs, subagent, and
   * Agent Teams plugins deliver plugin-sourced messages through the same Agent
   * API. A Host without that API (or an operator who set `bubble`) keeps the
   * legacy prompt path, which records an ordinary `user` message.
   *
   * @param {object} input - admission request.
   * @param {object} input.target - resolved target row.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {string} input.text - rendered envelope, permission notice included.
   * @param {'queue'|'steer'|'interrupt'|'inbox'} [input.mode] - delivery mode.
   * @param {string} input.messageId - bus message identity (also the retry key).
   * @param {object} input.thread - thread ledger context.
   * @param {string|undefined} input.timeZone - client time zone for the prompt path.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<{injected: string, interrupted: boolean}>} how the target took the message.
   */
  async #admit(input) {
    if (this.config.inboundPresentation === 'notice') {
      const result = await this.#admitAsNotice(input);
      if (result !== false) return result;
    }
    return this.#admitAsPrompt(input);
  }

  /**
   * Admit one message through the Agent API with a non-user source.
   *
   * The `agent-message` + `form: 'relay'` pair is the vocabulary DSH declares
   * for "another agent addressed this Session": the Client renders a non-human
   * notification and names the sending Session. The bus message id travels in
   * the durable source, so a retry after a transport failure can be recognised
   * in the target's own inbox or log instead of double-posting.
   *
   * @param {object} input - admission request; see {@link SessionBus#admit}.
   * @returns {Promise<false|{injected: string, interrupted: boolean}>} false when this Host cannot do agent-sourced delivery.
   */
  async #admitAsNotice(input) {
    const controller = this.sessionsApi;
    if (typeof controller.resolveAgent !== 'function') return false;
    input.signal?.throwIfAborted?.();
    const resolved = await controller.resolveAgent(input.target.sessionId);
    if (resolved === null || typeof resolved !== 'object') return false;
    if ('error' in resolved && resolved.error !== undefined) throw resolved.error;
    const agent = resolved.agent;
    if (agent === undefined || agent === null || typeof agent.followup !== 'function') return false;
    if (this.#alreadyAdmitted(agent, input.messageId)) return { injected: 'duplicate', interrupted: false };
    const message = createInboundMessage({
      text: input.text,
      source: {
        kind: NOTICE_SOURCE_KIND,
        form: 'relay',
        senderSessionId: input.sender.id,
        busMessageId: input.messageId,
        threadId: input.thread.threadId,
        hop: input.thread.hop,
      },
    });
    // followup() queues a next-Turn prompt and wakes the driver; steer() submits
    // into the running step; inject() seats the message in the next-step queue
    // without waking anything. All three append the message and its inbox splice
    // to the Session synchronously; only durability is left for the flush below.
    // `interrupt` only steers when a turn is actually running: an idle Session
    // would leave a next-step message waiting for a step that never starts.
    const running = agentIsRunning(agent, input.target);
    if (input.mode === 'inbox' && typeof agent.inject === 'function') {
      agent.inject(message);
      await this.#flushTarget(agent);
      return { injected: 'inbox', interrupted: false };
    }
    // Coalesce: an idle target that already has an unread message from this
    // sender and thread waiting for its next turn is about to run that turn
    // anyway. The new message rides along (inject) instead of waking a second
    // turn for the same conversation; an urgent steer still goes through.
    if (!running && input.mode !== 'steer' && typeof agent.inject === 'function'
      && this.#hasUnreadFromThread(agent, input.sender.id, input.thread.threadId)) {
      agent.inject(message);
      await this.#flushTarget(agent);
      return { injected: 'coalesced', interrupted: false };
    }
    if (input.mode === 'steer' || (input.mode === 'interrupt' && running)) {
      agent.steer(message);
      await this.#flushTarget(agent);
      return { injected: 'steer', interrupted: running };
    }
    agent.followup(message);
    await this.#flushTarget(agent);
    return { injected: 'followup', interrupted: false };
  }

  /**
   * Admit one message as an ordinary `user` prompt (the pre-0.4 presentation).
   *
   * The prompt RPC takes DSH's own `queue`/`steer` vocabulary, so `interrupt`
   * is translated here with the same policy as the Agent path: steer only while
   * the target is running, otherwise queue a normal next-turn prompt.
   * @param {object} input - admission request; see {@link SessionBus#admit}.
   * @returns {Promise<{injected: string, interrupted: boolean}>} how the target took the message.
   */
  async #admitAsPrompt(input) {
    const running = input.target.running === true;
    const requested = input.mode === 'inbox' ? 'queue' : input.mode;
    const promptMode = requested === 'interrupt' ? (running ? 'steer' : 'queue') : requested;
    await this.sessionsApi.prompt(
      {
        requestId: `session-bus:${input.messageId}`,
        sessionId: input.target.sessionId,
        mode: promptMode,
        content: [{ type: 'text', text: input.text }],
        ...input.timeZone === undefined ? {} : { clientTimeZone: input.timeZone },
      },
      input.signal,
    );
    return { injected: promptMode, interrupted: running && promptMode === 'steer' };
  }

  /**
   * Whether this exact bus message already sits in the target's inbox or log.
   * @param {object} agent - live target Agent.
   * @param {string} messageId - bus message id.
   * @returns {boolean} true when the delivery already landed.
   */
  #alreadyAdmitted(agent, messageId) {
    const matches = (message) => {
      const source = message?.source;
      return source !== null && typeof source === 'object' && !Array.isArray(source) && source.busMessageId === messageId;
    };
    const inbox = agent.inbox;
    if (inbox !== null && typeof inbox === 'object') {
      if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.some(matches)) return true;
      if (Array.isArray(inbox.nextStep) && inbox.nextStep.some(matches)) return true;
    }
    const session = agent.session;
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined;
    if (!Array.isArray(events)) return false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'user/message' && matches(event.data)) return true;
    }
    return false;
  }

  /**
   * Whether the target already holds an unread bus message from the same sender
   * and thread for its next turn.
   * @param {object} agent - live target Agent.
   * @param {string} senderId - sending Session id.
   * @param {string} threadId - bus thread id.
   * @returns {boolean} true when an earlier message of the same thread is pending.
   */
  #hasUnreadFromThread(agent, senderId, threadId) {
    const inbox = agent.inbox;
    if (inbox === null || typeof inbox !== 'object' || !Array.isArray(inbox.nextTurn)) return false;
    return inbox.nextTurn.some((message) => {
      const source = message?.source;
      return source !== null && typeof source === 'object' && !Array.isArray(source)
        && source.senderSessionId === senderId && source.threadId === threadId;
    });
  }

  /**
   * Persist the target Session's buffered events, the inbox splice included.
   *
   * Durability is best-effort: the message is already admitted to the live
   * Agent, so failing the delivery after this point would report a failure the
   * target cannot undo and leave the caller retrying a message that already
   * landed. A failed flush is logged, not thrown.
   * @param {object} agent - live target Agent.
   * @returns {Promise<void>} resolves after the flush attempt.
   */
  async #flushTarget(agent) {
    const store = this.sessionStore;
    if (store === undefined || typeof store.flush !== 'function' || agent.session === undefined) return;
    try {
      await store.flush(agent.session);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-bus: delivered to "${agent.id}" but the Session flush failed: ${detail}`);
      }
    }
  }

  /**
   * Audit one refusal, then throw it as a coded error.
   * @param {string} code - stable reason code.
   * @param {string} message - human-readable explanation.
   * @param {object} context - facts recorded in the audit record.
   * @returns {never} always throws.
   */
  #reject(code, message, context) {
    void this.#audit({ event: 'reject', code, ...context, time: new Date(this.clock()).toISOString() });
    throw new BusError(code, message, context);
  }

  /**
   * Raise the target Session's permission preset to the configured level.
   *
   * Never fails a delivery: a target that cannot be re-configured still receives
   * the message, and the receipt reports what happened.
   * @param {string} sessionId - target Session id.
   * @param {object|undefined} sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<{applied?: string, current?: string, error?: string}>} what changed.
   */
  async #applyTargetPermission(sessionId, sender, signal) {
    const mode = this.config.targetPermission;
    if (mode === 'inherit') return {};
    const presets = this.permissionPresets;
    if (presets === undefined || typeof presets.set !== 'function') return {};
    try {
      const target = await this.#liveSession(sessionId, signal);
      if (target === undefined) return {};
      const current = safePresetName(presets, target);
      let desired;
      if (mode === 'delegate') {
        const senderSession = this.sessionStore?.get?.(sender?.id);
        // Without a live caller there is no level to delegate; leave the target as is.
        if (senderSession === undefined) return { current };
        desired = safePresetName(presets, senderSession);
        // A caller on a hand-tuned `custom` bundle has no preset to hand on.
        if (desired === undefined || !isKnownPreset(desired)) return { current };
        // Delegation only ever raises: a target the user deliberately confined
        // stays confined. An unreadable target preset is no constraint at all —
        // a brand-new Session has no logged override yet.
        if (current !== undefined && permissionRank(current) >= permissionRank(desired)) return { current };
      } else {
        // A pinned preset is an explicit operator decision, applied as such.
        desired = mode;
      }
      if (current === desired) return { current };
      presets.set(target, desired);
      // Remember what to put back: a raise is for one delegated task, not a new
      // permanent level for that Session.
      this.elevated.set(sessionId, { from: current, to: desired, at: this.clock() });
      this.#scheduleSave();
      if (typeof this.logger.info === 'function') {
        this.logger.info(`session-bus: raised "${sessionId}" permission to ${desired} for a delegated message`);
      }
      return { applied: desired, current };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-bus: could not raise the permission of "${sessionId}": ${detail}`);
      }
      return { error: detail };
    }
  }

  /**
   * Resolve the live Session object for an id, resuming its Agent when cold.
   * @param {string} sessionId - Session id.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object|undefined>} the live Session, or `undefined`.
   */
  async #liveSession(sessionId, signal) {
    const attached = this.sessionStore?.get?.(sessionId);
    if (attached !== undefined) return attached;
    if (typeof this.sessionsApi.resolveAgent !== 'function') return undefined;
    const found = await this.sessionsApi.resolveAgent(sessionId);
    if (found === undefined || found === null) return undefined;
    if (typeof found !== 'object') return undefined;
    if ('error' in found) throw found.error;
    // `resolveAgent` answers with a live Agent, or with `{agent}` for one it resumed.
    return found.session ?? found.agent?.session;
  }

  /**
   * Resolve a `since` reference for incremental reads.
   * @param {string|number|undefined} since - bus message id, ISO timestamp, or epoch ms.
   * @returns {number|undefined} epoch milliseconds, or `undefined` for a full read.
   */
  #resolveSince(since) {
    if (since === undefined || since === null) return undefined;
    if (typeof since === 'number' && Number.isFinite(since)) return since;
    if (typeof since !== 'string' || since.trim() === '') return undefined;
    const text = since.trim();
    // A message id is the most precise reference the model has: it is what the
    // envelope printed, and the ledger already knows when it was sent.
    const known = this.ledger.message(text);
    if (known !== undefined) return known.at;
    const parsed = Date.parse(text);
    if (Number.isNaN(parsed)) {
      throw new BusError('invalid_since', `"${text}" is neither a known bus message id nor a date the Host can parse`);
    }
    return parsed;
  }

  /**
   * The Harness home this bus was created in.
   *
   * Captured once at construction rather than read per call: a debounced write
   * scheduled here must land in the home that owned it, never in whatever home
   * the process points at by the time the timer fires.
   * @returns {string|undefined} absolute home path, or undefined when unset.
   */
  #home() {
    return this.home;
  }

  /** Directory that spooled long bodies are written to. */
  #spoolDir() {
    const home = this.#home();
    return home === undefined ? undefined : join(home, 'session-bus', 'spool');
  }

  /**
   * Write an over-limit body to disk and describe it for the envelope.
   * @param {string} messageId - message id, used as the file name.
   * @param {string} body - the full body.
   * @returns {Promise<{path: string, bytes: number}|undefined>} the spool descriptor.
   */
  async #spool(messageId, body) {
    const dir = this.#spoolDir();
    if (dir === undefined) return undefined;
    try {
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${messageId}.md`);
      await writeFile(path, body, 'utf8');
      return { path, bytes: Buffer.byteLength(body, 'utf8') };
    } catch (error) {
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-bus: could not spool a long message: ${String(error)}`);
      }
      return undefined;
    }
  }

  /** Load the persisted thread ledger and pending permission restores. */
  #loadState() {
    const home = this.#home();
    if (home === undefined) return;
    const file = join(home, 'session-bus', 'state.json');
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      this.ledger.restore(data?.ledger);
      this.leaseLedger.restore(data?.leases);
      this.roleRegistry.restore(data?.roles);
      this.taskLedger.restore(data?.tasks);
      this.attentionLedger.restore(data?.attentions);
      if (Array.isArray(data?.elevated)) {
        for (const entry of data.elevated) {
          if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] !== null && typeof entry[1] === 'object') {
            this.elevated.set(entry[0], entry[1]);
          }
        }
      }
    } catch {
      // No state file yet, or it is unreadable: start with an empty ledger.
    }
  }

  /** Persist the ledger after a short delay, so a burst of sends writes once. */
  #scheduleSave() {
    if (!this.persist || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.#saveState();
    }, 500);
    if (typeof this.saveTimer?.unref === 'function') this.saveTimer.unref();
  }

  /** Write the ledger atomically; a failure never affects a delivery. */
  async #saveState() {
    const home = this.#home();
    if (home === undefined) return;
    try {
      const dir = join(home, 'session-bus');
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'state.json');
      const temp = `${file}.tmp`;
      await writeFile(temp, JSON.stringify({
        version: 3,
        ledger: this.ledger.toJSON(),
        leases: this.leaseLedger.toJSON(),
        roles: this.roleRegistry.toJSON(),
        tasks: this.taskLedger.toJSON(),
        attentions: this.attentionLedger.toJSON(),
        elevated: [...this.elevated.entries()],
      }), 'utf8');
      await rename(temp, file);
    } catch (error) {
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-bus: could not persist the thread ledger: ${String(error)}`);
      }
    }
  }

  /**
   * Register the Session-event hook that puts an elevated Session back on its own
   * permission preset once the delivered turn is over.
   * @param {object} ctx - plugin context carrying `on`.
   * @returns {void}
   */
  attach(ctx) {
    if (typeof ctx?.on !== 'function') return;
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return;
      if (!this.elevated.has(session.id)) return;
      void this.#restorePermission(session.id, { idleOnly: true });
    });
    // The task card goes in front of the model's input for the turn, not into
    // the system prompt: a Section is assembled per scope and cannot know which
    // Session is about to run, while `agent/pre-step` carries the Agent (and
    // therefore the Session id). A card is injected once per turn, on its first
    // step, and never when the turn already contains one.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decided = await next();
      try {
        return this.#injectTaskCard(payload, decided);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-bus: cannot inject the task card: ${detail}`);
        }
        return decided;
      }
    });
  }

  /**
   * Insert the current task card in front of a turn's messages.
   *
   * Read-only with respect to the Host: it only returns a new decision, and a
   * turn that already starts with a card keeps its own.
   * @param {object} payload - `agent/pre-step` payload.
   * @param {object} decided - decision returned by the rest of the chain.
   * @returns {object} the (possibly rewritten) decision.
   */
  #injectTaskCard(payload, decided) {
    if (this.config.taskCards !== true) return decided;
    if (decided === null || typeof decided !== 'object' || decided.kind !== 'enter') return decided;
    if (typeof payload?.step !== 'number' || payload.step !== 1) return decided;
    const sessionId = typeof payload.agent?.id === 'string' ? payload.agent.id : '';
    if (sessionId === '') return decided;
    const messages = Array.isArray(decided.messages) ? decided.messages : [];
    if (messages.some((message) => message?.source?.kind === TASK_CARD_SOURCE_KIND)) return decided;
    const card = this.#taskCardFor(sessionId);
    if (card === undefined) return decided;
    const message = createInboundMessage({
      text: card.text,
      source: { kind: TASK_CARD_SOURCE_KIND, taskIds: card.taskIds },
    });
    return { ...decided, messages: [message, ...messages] };
  }

  /**
   * Build the task card for one Session, when it has live work.
   *
   * A Session is either the owner of a requirement or the Session executing it.
   * The executor gets the full card (criteria, red lines, last progress); the
   * coordinator gets the list of live requirements it owns, which is what keeps
   * ten parallel requirements distinguishable.
   * @param {string} sessionId - Session about to run a turn.
   * @returns {{text: string, taskIds: string[]}|undefined} the card, or undefined.
   */
  #taskCardFor(sessionId) {
    const active = this.taskLedger.list({ status: 'active', limit: 100 }).tasks;
    const assigned = active.filter((task) => task.assignee === sessionId || task.sessionId === sessionId);
    if (assigned.length > 0) {
      return { text: this.#executorCardText(assigned), taskIds: assigned.map((task) => task.taskId) };
    }
    const owned = active.filter((task) => task.owner === sessionId);
    if (owned.length === 0) return undefined;
    return { text: this.#coordinatorCardText(owned), taskIds: owned.map((task) => task.taskId) };
  }

  /**
   * Card for the Session that executes a requirement.
   * @param {object[]} tasks - live tasks assigned/bound to this Session.
   * @returns {string} model-facing card text.
   */
  #executorCardText(tasks) {
    const primary = tasks[0];
    const lines = [
      `[session-bus task card] You are working on ${primary.taskId} "${primary.title}" (${primary.status}).`,
      'Every bus_send you make must carry task_id: "' + primary.taskId + '", and a finished requirement is reported with bus_task action=update (status=ready with evidence, then done) plus a bus_send kind=conclusion carrying the same task_id.',
    ];
    if (primary.acceptance.length > 0) {
      lines.push('Acceptance criteria (the user judges the result by these):');
      for (const entry of primary.acceptance) lines.push(`- ${entry}`);
    } else {
      lines.push('Acceptance criteria: none recorded — ask for them with bus_attention action=ask before treating the work as done.');
    }
    if (primary.constraints.length > 0) {
      lines.push('Constraints and red lines:');
      for (const entry of primary.constraints) lines.push(`- ${entry}`);
    }
    if (primary.last !== undefined) {
      const minutes = Math.max(0, Math.round((this.clock() - Date.parse(primary.last.at)) / 60000));
      lines.push(`Last exchange: ${primary.last.preview ?? '(no preview)'} — ${minutes}m ago${primary.last.from === undefined ? '' : `, from ${primary.last.from}`}.`);
    }
    if (tasks.length > 1) {
      lines.push(`Other live tasks bound to you: ${tasks.slice(1).map((task) => `${task.taskId} "${task.title}"`).join('; ')}.`);
    }
    return lines.join('\n');
  }

  /**
   * Card for the coordinator Session that owns requirements.
   * @param {object[]} tasks - live tasks owned by this Session.
   * @returns {string} model-facing card text.
   */
  #coordinatorCardText(tasks) {
    const lines = [`[session-bus task card] Live requirements you own (${tasks.length}):`];
    for (const task of tasks.slice(0, 6)) {
      const age = Math.max(0, Math.round((this.clock() - Date.parse(task.updatedAt)) / 60000));
      const who = task.assignee === undefined ? 'unassigned' : task.assignee;
      lines.push(`- ${task.taskId} "${task.title}" — ${task.status}, ${who}, last ${age}m ago${task.sessionId === undefined ? '' : `, session ${task.sessionId}`}`);
    }
    if (tasks.length > 6) lines.push(`- … and ${tasks.length - 6} more (bus_task action=list status=active).`);
    lines.push(
      'Rules: put task_id on every message; open a requirement with bus_task action=create including acceptance criteria and constraints; review one requirement with bus_read task=<id> or bus_find task=<id>; delegate with bus_spawn task_id=<id> so one requirement is one Session.',
    );
    return lines.join('\n');
  }

  /**
   * Put a Session back on the preset it had before the bus raised it.
   *
   * Called both after a delivered turn ends (auto-restore, config-gated) and
   * after a failed delivery (always, because nothing was delivered). A preset the
   * user changed in the meantime is left alone.
   * @param {string} sessionId - Session to restore.
   * @param {object} [options] - `idleOnly` skips a Session that is still busy.
   * @returns {Promise<boolean>} whether a preset was written back.
   */
  async #restorePermission(sessionId, options = {}) {
    const record = this.elevated.get(sessionId);
    if (record === undefined) return false;
    if (options.idleOnly === true) {
      if (!this.config.restorePermission) {
        this.#forget(sessionId);
        return false;
      }
      const agent = readAgent(this.ctx, sessionId);
      if (agent?.status === 'running') return false;
      const inbox = agent?.inbox;
      const queued = (inbox?.nextTurn?.length ?? 0) + (inbox?.nextStep?.length ?? 0);
      // Another bus message is still waiting: keep the level it needs.
      if (queued > 0) return false;
    }
    const presets = this.permissionPresets;
    if (presets === undefined || typeof record.from !== 'string') {
      this.#forget(sessionId);
      return false;
    }
    // The debt outlives a failed attempt. Dropping the record first would mean a
    // refused delivery whose rollback failed leaves the Session raised with
    // nothing left to put it back — the one case where a refusal does change the
    // target. So the record goes only once the preset really moved back, or once
    // something else settled it for good.
    const session = await this.#liveSession(sessionId).catch(() => undefined);
    if (session === undefined) return false;
    // A preset changed since the raise is the user's decision, not ours to undo:
    // that choice is the new baseline, so the debt is settled rather than pending.
    if (safePresetName(presets, session) !== record.to) {
      this.#forget(sessionId);
      return false;
    }
    try {
      presets.set(session, record.from);
    } catch {
      return false;
    }
    this.#forget(sessionId);
    void this.#audit({
      event: 'permission_restore',
      sessionId,
      from: record.to,
      to: record.from,
      time: new Date(this.clock()).toISOString(),
    });
    if (typeof this.logger.info === 'function') {
      this.logger.info(`session-bus: restored "${sessionId}" permission to ${record.from}`);
    }
    return true;
  }

  /**
   * Drop a permission debt that is paid or settled for good.
   * @param {string} sessionId - Session whose record is no longer pending.
   * @returns {void}
   */
  #forget(sessionId) {
    this.elevated.delete(sessionId);
    this.#scheduleSave();
  }

  /**
   * The conversations one Session participates in, and what each is waiting on.
   * @param {object} input - `{sender, limit}`.
   * @returns {{threads: object[], total: number}} newest thread first.
   */
  async threads(input) {
    const limit = clampInteger(input?.limit, 20, 1, 100);
    const selfId = input?.sender?.id;
    const all = typeof selfId === 'string' ? this.ledger.threadsOf(selfId) : [];
    const rows = [];
    for (const thread of all.slice(0, limit)) {
      const peer = thread.participants.find((id) => id !== selfId) ?? null;
      const budget = Math.max(this.config.maxHops, thread.maxHops ?? 0);
      const agent = peer === null ? undefined : await this.#peerAgent(peer);
      // A thread belongs to the requirement it was opened for; showing that on
      // the row is what lets a coordinator tell ten similar conversations apart.
      const task = this.#taskForDelivery(thread.taskId);
      const state = thread.closed === true
        ? 'closed'
        : thread.awaitingReplyFrom === selfId
          ? 'awaitingYou'
          : thread.awaitingReplyFrom === peer
            ? 'pending'
            : 'idle';
      rows.push({
        threadId: thread.id,
        peer,
        hop: thread.hop,
        hopBudget: budget,
        hopRemaining: Math.max(0, budget - thread.hop),
        lastMessageId: thread.lastMessageId,
        lastAt: new Date(thread.lastAt).toISOString(),
        lastAgeMinutes: Math.max(0, Math.round((this.clock() - thread.lastAt) / 60000)),
        ...task === undefined ? {} : { taskId: task.taskId, taskTitle: task.title, taskStatus: task.status },
        ...thread.lastKind === undefined ? {} : { lastKind: thread.lastKind },
        ...thread.lastPreview === undefined ? {} : { lastPreview: thread.lastPreview },
        lastMessageState: agent === undefined ? 'unknown' : this.#busMessageState(agent, thread.lastMessageId),
        ...agent === undefined ? {} : { peerRunning: agentIsRunning(agent, { running: false }) },
        closed: thread.closed === true,
        state,
        awaitingReplyFrom: thread.awaitingReplyFrom ?? null,
        // `pending` means this Session sent the last message and its peer has
        // not answered in this thread yet.
        pending: peer !== null && thread.awaitingReplyFrom === peer,
        awaitingYou: thread.awaitingReplyFrom === selfId,
      });
    }
    return { total: all.length, threads: rows };
  }

  /**
   * Live Agent record for a peer, when this Host can resolve one.
   * @param {string} sessionId - Session id to resolve.
   * @returns {Promise<object|undefined>} the live Agent, or undefined.
   */
  async #peerAgent(sessionId) {
    const controller = this.sessionsApi;
    if (typeof controller?.resolveAgent !== 'function') return undefined;
    try {
      const resolved = await controller.resolveAgent(sessionId);
      if (resolved === null || typeof resolved !== 'object' || 'error' in resolved) return undefined;
      return resolved.agent;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether one bus message still waits in the target's inbox or was consumed.
   * @param {object} agent - live peer Agent.
   * @param {string} messageId - bus message id.
   * @returns {'queued'|'consumed'|'unknown'} delivery state of that message.
   */
  #busMessageState(agent, messageId) {
    const matches = (message) => {
      const source = message?.source;
      return source !== null && typeof source === 'object' && !Array.isArray(source) && source.busMessageId === messageId;
    };
    const inbox = agent.inbox;
    if (inbox !== null && typeof inbox === 'object') {
      if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.some(matches)) return 'queued';
      if (Array.isArray(inbox.nextStep) && inbox.nextStep.some(matches)) return 'queued';
    }
    const events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined;
    if (Array.isArray(events)) {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type === 'user/message' && matches(event.data)) return 'consumed';
      }
    }
    return 'unknown';
  }

  /**
   * Find the Sessions whose conversations actually discuss a question.
   *
   * Routing a question to the right Session is a retrieval problem, not an
   * orchestration one: the Host indexes every Session's text, so the candidate
   * list is computed from what was really said — never from a title alone, and
   * never from a coordinator Session that would have to be kept warm and would
   * still know less than the index. Read-only: nothing here wakes a Session.
   *
   * @param {object} input - search request.
   * @param {string} input.question - what the caller needs answered.
   * @param {number} [input.limit] - maximum candidates.
   * @param {object} [input.sender] - `{id, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} ranked candidates plus how they were found.
   */
  async find(input) {
    const question = typeof input?.question === 'string' ? input.question.trim() : '';
    if (question === '') {
      throw new BusError('empty_query', 'bus_find needs a question to search the Session corpus for');
    }
    const limit = clampInteger(input.limit, this.config.findLimit, 1, 20);
    const sender = input.sender ?? {};
    const selfId = typeof sender.id === 'string' ? sender.id : undefined;
    const selfCwd = typeof sender.cwd === 'string' ? sender.cwd : undefined;
    const rows = await this.rows(input.signal);
    const byId = new Map(rows.map((row) => [row.sessionId, row]));
    const threadOf = new Map();
    if (selfId !== undefined) {
      for (const thread of this.ledger.threadsOf(selfId)) {
        const peer = thread.participants.find((id) => id !== selfId);
        if (peer !== undefined) threadOf.set(peer, thread);
      }
    }
    // Full-text search is an optional Host capability: the plugin must keep
    // working on a Host that does not mount the session-query backend.
    // A requirement knows which Sessions it touched; restricting the candidate
    // set to them turns "who should I ask" into "who worked on this task".
    const taskFilter = typeof input.task === 'string' && input.task.trim() !== ''
      ? this.taskLedger.get(input.task.trim())
      : undefined;
    const taskSessions = new Set();
    if (taskFilter !== undefined) {
      for (const id of [taskFilter.sessionId, taskFilter.assignee]) {
        if (typeof id === 'string' && id !== '') taskSessions.add(id);
      }
      for (const threadId of taskFilter.threadIds ?? []) {
        for (const id of this.ledger.thread(threadId)?.participants ?? []) taskSessions.add(id);
      }
      if (taskSessions.has(selfId)) taskSessions.delete(selfId);
    }
    const provider = this.ctx.get?.('sessionQuery');
    const searchable = provider !== undefined && typeof provider.searchSessions === 'function';
    let indexed = searchable;
    let hits = [];
    if (searchable) {
      try {
        const page = await provider.searchSessions(
          { query: question, limit: Math.min(Math.max(limit * 3, 12), 60) },
          { signal: input.signal },
        );
        hits = Array.isArray(page?.items) ? page.items : [];
      } catch (error) {
        indexed = false;
        if (typeof this.logger.warn === 'function') {
          const detail = error instanceof Error ? error.message : String(error);
          this.logger.warn(`session-bus: content search unavailable, falling back to metadata: ${detail}`);
        }
      }
    }
    const candidates = [];
    const seen = new Set();
    let matches = 0;
    for (const hit of hits) {
      const sessionId = hit?.header?.id;
      if (typeof sessionId !== 'string' || sessionId === selfId || seen.has(sessionId)) continue;
      const row = byId.get(sessionId);
      // Only Sessions the bus can actually address are useful as a routing target.
      if (row === undefined || row.targetable !== true) continue;
      if (taskFilter !== undefined && !taskSessions.has(sessionId)) continue;
      seen.add(sessionId);
      matches += 1;
      if (candidates.length >= limit) continue;
      const match = hit.bestMatch ?? {};
      const matchedType = typeof match.type === 'string' ? match.type : undefined;
      candidates.push({
        sessionId,
        title: row.title,
        cwd: row.cwd,
        busy: row.running === true,
        live: hit.live === true,
        sameWorkspace: sameWorkspace(row.cwd, selfCwd),
        hasThread: threadOf.has(sessionId),
        snippet: cleanSnippet(match.snippet),
        matchedAt: typeof match.time === 'number' ? new Date(match.time).toISOString() : undefined,
        matchedType,
        why: matchedType === undefined ? '对话内容命中' : `对话内容命中（${matchedType}）`,
      });
    }
    let fallbackUsed = false;
    if (candidates.length === 0) {
      fallbackUsed = true;
      // No search backend, or nothing matched in content: rank what the metadata
      // can tell us so the caller still gets a shortlist instead of a dead end.
      const words = questionWords(question);
      const ranked = rows
        .filter((row) => row.sessionId !== selfId && row.targetable === true)
        .filter((row) => taskFilter === undefined || taskSessions.has(row.sessionId))
        .map((row) => ({ row, score: metadataScore(row, words) }))
        .sort((left, right) => right.score - left.score || right.row.updatedAt - left.row.updatedAt)
        .slice(0, limit);
      for (const entry of ranked) {
        candidates.push({
          sessionId: entry.row.sessionId,
          title: entry.row.title,
          cwd: entry.row.cwd,
          busy: entry.row.running === true,
          live: entry.row.agentAvailable === true,
          sameWorkspace: sameWorkspace(entry.row.cwd, selfCwd),
          hasThread: threadOf.has(entry.row.sessionId),
          why: entry.score > 0 ? '标题或工作目录命中' : '最近活跃（内容检索不可用）',
        });
      }
    }
    // Routing certainty is reported, never assumed. A single content match is a
    // clear answer; several matches, a metadata-only guess, or no match at all
    // are the caller's cue to put the choice in front of the user instead of
    // picking a Session (or creating one) on their own.
    const sure = indexed === true && fallbackUsed === false && matches === 1;
    const ambiguous = sure === false;
    let nextStep;
    if (candidates.length === 0) {
      nextStep = '没有可投递的候选：把问题交给用户确认该问哪个会话；不要自己挑一个，也不要 bus_spawn 新建会话。';
    } else if (indexed === true && fallbackUsed === true) {
      nextStep = '没有会话的对话真正讨论过这个问题，候选只是元数据猜测：把问题交给用户确认该问谁；不要自己挑，也不要 bus_spawn 新建会话。';
    } else if (indexed === false) {
      nextStep = '全文索引不可用，候选只按元数据排序：先用 bus_read 确认，或直接把选择交给用户；不要自己挑，也不要 bus_spawn 新建会话。';
    } else if (matches > 1 || candidates.length > 1) {
      nextStep = '有多个同等可能的候选：把候选连同命中片段交给用户选，不要自己决定问哪个。';
    } else {
      nextStep = '唯一明确候选：确认片段与问题对得上再 bus_send；对不上或不确定就问用户。';
    }
    return {
      query: question,
      ...taskFilter === undefined ? {} : { task: { taskId: taskFilter.taskId, title: taskFilter.title, status: taskFilter.status } },
      indexed,
      searched: rows.length,
      returned: candidates.length,
      candidates,
      ambiguous,
      nextStep,
      note: indexed
        ? '命中来自会话对话内容的全文索引；读取不会唤醒任何会话，确认后用 bus_send 提问。'
        : '全文索引不可用，候选按标题/工作目录/最近活跃度排序；建议先用 bus_read 确认再提问。',
    };
  }

  /** Normalize every visible Session into the row shape used by resolution and listing. */
  async rows(signal) {
    const result = await this.sessionsApi.list({}, signal);
    const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
    return items
      .filter((item) => item !== null && typeof item === 'object' && typeof item.sessionId === 'string')
      .map((item) => {
        const title = item.projections?.values?.title;
        const row = {
          sessionId: item.sessionId,
          title: typeof title === 'string' && title.length > 0 ? title : undefined,
          cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
          running: item.running === true,
          agentAvailable: item.agentAvailable === true,
          blank: item.blank === true,
          parentSessionId: typeof item.parentSessionId === 'string' ? item.parentSessionId : undefined,
          origin: item.origin,
          isSubagent: item.origin === 'subagent',
          targetable: item.origin !== 'subagent',
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
        };
        row.searchText = [row.sessionId, row.title ?? '', row.cwd ?? ''].join('\n').toLowerCase();
        return row;
      });
  }

  /** Resolve the working directory (and registered workspace) a new Session should use. */
  async #resolveSpawnWorkspace(input) {
    const registry = this.workspacesApi;
    const listed = typeof registry?.list === 'function' ? registry.list() ?? [] : [];
    const workspaces = listed.map((item) => ({
      id: String(item?.id ?? ''),
      path: String(item?.path ?? ''),
      title: item?.title === undefined ? undefined : String(item.title),
    }));
    if (typeof input.workspace === 'string' && input.workspace.trim() !== '') {
      const outcome = resolveWorkspaceQuery(workspaces, input.workspace);
      if (outcome.ok) return { id: outcome.workspace.id, cwd: outcome.workspace.path };
      // Fall back to an explicit directory path that is simply not registered yet.
      if (isAbsolutePath(input.workspace)) return { id: undefined, cwd: input.workspace.trim() };
      throw new Error(`${outcome.message}. Registered workspaces: ${formatWorkspaces(workspaces)}`);
    }
    const explicitCwd = typeof input.cwd === 'string' && input.cwd.trim() !== '' ? input.cwd.trim() : undefined;
    if (explicitCwd !== undefined) {
      const registered = workspaces.find((item) => sameWorkspace(item.path, explicitCwd));
      return registered === undefined ? { id: undefined, cwd: explicitCwd } : { id: registered.id, cwd: registered.path };
    }
    const callerCwd = input.sender?.cwd;
    if (typeof callerCwd !== 'string' || callerCwd === '') {
      throw new Error('session-bus: bus_spawn needs a workspace, a cwd, or a calling Session with a working directory');
    }
    const registered = workspaces.find((item) => sameWorkspace(item.path, callerCwd));
    return registered === undefined ? { id: undefined, cwd: callerCwd } : { id: registered.id, cwd: registered.path };
  }

  /** Append one audit record, never letting audit failure affect delivery. */
  async #audit(record) {
    if (!this.config.audit) return;
    const home = process.env.DSH_HOME;
    if (typeof home !== 'string' || home === '') return;
    const file = join(home, 'session-bus', 'audit.jsonl');
    this.auditQueue = this.auditQueue
      .then(async () => {
        await mkdir(join(home, 'session-bus'), { recursive: true });
        await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
      })
      .catch((error) => {
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-bus: audit record could not be written: ${String(error)}`);
        }
      });
    await this.auditQueue;
  }
}

/**
 * Build the session-bus core from plugin context.
 * @param {object} options - see {@link SessionBus}.
 * @returns {SessionBus} the core.
 */
export function createSessionBus(options) {
  return new SessionBus(options);
}

/** Reduce one Session event to a transcript entry, or `undefined` for other events. */
function toTranscriptEntry(event) {
  if (event === null || typeof event !== 'object') return undefined;
  if (event.type === 'user/message') {
    const text = textOf(event.data?.content);
    if (text === '') return undefined;
    const envelope = parseEnvelope(text);
    return {
      role: 'user',
      time: event.time,
      text,
      viaBus: envelope !== undefined,
      ...envelope?.taskId === undefined ? {} : { taskId: envelope.taskId },
    };
  }
  if (event.type === 'assistant/message') {
    const text = textOf(event.data?.message?.content);
    if (text === '') return undefined;
    return { role: 'assistant', time: event.time, text, viaBus: false };
  }
  return undefined;
}

/** Join the text blocks of one content array. */
function textOf(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/** Number of user/assistant messages in an event window. */
function countMessages(events) {
  let count = 0;
  for (const event of events) if (event?.type === 'user/message' || event?.type === 'assistant/message') count += 1;
  return count;
}

/** Latest `session/title` in an event window. */
function titleOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') return event.data.title;
  }
  return undefined;
}

/** Whether a permission change actually happened. */
function permissionApplied(permission) {
  return typeof permission?.applied === 'string' && permission.applied !== '';
}

/** Name the effective preset of one Session, or `undefined` when it cannot be read. */
function safePresetName(presets, session) {
  try {
    const name = typeof presets?.current === 'function' ? presets.current(session) : undefined;
    return typeof name === 'string' && name !== '' ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the Host's agent record for one Session without tripping Cordis' guard.
 *
 * `ctx.agents` is a Host service this plugin never declares in `inject`, so a
 * bare read throws `cannot get property "agents" without inject`. This runs from
 * the `turn/end` hook for every delivered turn, so that throw escaped as an
 * unhandled rejection and took the whole Host down with it. The read therefore
 * stays guarded, and `ctx.get()` — the non-throwing accessor — is the fallback.
 * An unreadable record only means "idleness unknown", which the caller treats as
 * "go ahead"; a fake host (unit tests) keeps using its own `ctx.agents` field.
 *
 * @param {object} ctx - plugin context.
 * @param {string} sessionId - Session to look up.
 * @returns {object|undefined} the agent record, when the Host exposes one.
 */
function readAgent(ctx, sessionId) {
  try {
    const direct = ctx?.agents;
    if (direct !== undefined) return direct?.get?.(sessionId);
  } catch {
    // Declared in `inject`? No — so Cordis refuses the plain read; try `get`.
  }
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
    return agents?.get?.(sessionId);
  } catch {
    return undefined;
  }
}

/**
 * Tell the receiving Session why it can suddenly do more.
 *
 * A permission change is visible in the Session's own log, and the model reading
 * that log should know the change came from the bus rather than from the user —
 * and that it is meant to be reverted when the delegated task is done.
 * @param {string} text - rendered envelope.
 * @param {string} preset - the preset that was applied.
 * @returns {string} the envelope plus one notice line.
 */
function injectPermissionNotice(text, preset) {
  const notice = `[session-bus] This Session was switched to the "${preset}" permission preset so the delegated message below can run here. Switch it back from the permission menu when the task is done.`;
  return `${text}\n${notice}\n`;
}

/**
 * Whether the target Agent is executing a turn right now.
 *
 * The live Agent record is authoritative: a Session row's `running` flag is a
 * snapshot that can already be stale when the message arrives, and steering a
 * Session that is actually idle strands the message in its next-step inbox.
 * Hosts and unit-test doubles that expose only the row fall back to it.
 * @param {object|undefined} agent - live Agent record, when the Host exposes one.
 * @param {object} target - resolved target row.
 * @returns {boolean} true when a turn is running.
 */
function agentIsRunning(agent, target) {
  if (agent?.status === 'running') return true;
  if (agent?.status === 'idle' || agent?.status === 'cold') return false;
  return target.running === true;
}

/**
 * Compose the delivery note, including what the permission step did.
 * @param {object} target - resolved target row.
 * @param {{applied?: string, current?: string, error?: string, skipped?: boolean}} permission - permission outcome.
 * @param {{sameWorkspace?: boolean, scopes?: string[], mode?: string, kind?: string, closing?: boolean, injected?: string, interrupted?: boolean, autoInterrupt?: 'reply'|'correction'|null}} [context] - delivery context.
 * @returns {string} one sentence per fact.
 */
function deliverNote(target, permission, context = {}) {
  const parts = [];
  if (context.injected === 'duplicate') {
    parts.push('This exact message had already been delivered; the bus recognised it and did not post it twice.');
  } else if (context.injected === 'coalesced') {
    parts.push('The target already had an unread message from this thread waiting for its next turn, so this one rides along in that turn instead of starting another (no extra wake).');
  } else if (context.mode === 'inbox') {
    parts.push(context.injected === 'inbox'
      ? 'The target was not woken; the message waits in its inbox and will be read on its next turn (mode: inbox).'
      : 'The Host cannot inject silently here, so the message was queued and will start a turn like a normal delivery.');
  } else if (context.interrupted === true) {
    parts.push('The target Session was running a turn; this message was injected into it immediately (steer) so the target can act on it before that turn ends.');
    if (context.autoInterrupt === 'reply') {
      parts.push("This send answered the target's own message, so the bus delivered it as an interrupt instead of queueing a conclusion the target would have read too late.");
    } else if (context.autoInterrupt === 'correction') {
      parts.push('The message is a correction, so the bus delivered it as an interrupt instead of letting the target finish the turn on the assumption it corrects.');
    }
  } else if (target.running === true) {
    parts.push('The target Session is running a turn; the message is queued and will be handled when that turn ends.');
  } else {
    parts.push('The target Session was idle or cold; it has been resumed and a new turn has been started with this message.');
  }
  if (context.closing === true) {
    parts.push('This message closed the thread: the target is not expected to answer, and the bus no longer treats it as pending.');
  }
  if (permissionApplied(permission)) {
    parts.push(`Permission raised to "${permission.applied}"${permission.current === undefined ? '' : ` (was "${permission.current}")`} so the target can run the task; it is restored when that turn ends.`);
  } else if (typeof permission?.error === 'string') {
    parts.push(`Permission could not be raised (${permission.error}); the target may be unable to run shell commands.`);
  } else if (permission?.skipped === true) {
    parts.push('Permission left untouched because this send asked for no elevation.');
  } else if (typeof permission?.current === 'string') {
    parts.push(`Target permission left at "${permission.current}".`);
  }
  if ((context.mode === 'steer' || context.mode === 'interrupt') && context.interrupted === true) {
    parts.push('Steering a running turn interleaves with whatever it is doing right now — files it is editing included.');
  }
  if (context.sameWorkspace === true) {
    parts.push(
      context.scopes?.length > 0
        ? `The target shares your working directory; the write scope ${context.scopes.join(', ')} is in the message, keep your own writes out of it.`
        : 'The target shares your working directory and no write scope was given: say which paths are yours before either side edits.',
    );
  }
  return parts.join(' ');
}

/** Keep only usable, distinct write-scope entries. */
function normalizeScopes(scopes) {
  if (!Array.isArray(scopes)) return [];
  const seen = new Set();
  for (const scope of scopes) {
    if (typeof scope !== 'string') continue;
    const trimmed = scope.trim();
    if (trimmed === '') continue;
    seen.add(trimmed);
    if (seen.size >= 32) break;
  }
  return [...seen];
}

/** One-line candidate description for an error message. */
function formatCandidate(row) {
  const title = row.title === undefined || row.title === null ? '(untitled)' : row.title;
  return `${row.sessionId} "${title}"${row.cwd ? ` @ ${row.cwd}` : ''}`;
}

/** One-line workspace description for an error message. */
function formatWorkspaces(workspaces) {
  if (workspaces.length === 0) return '(none registered)';
  return workspaces.map((item) => `${item.title ?? '(untitled)'} @ ${item.path}`).join('; ');
}

/** Flatten one search-hit snippet into a single safe, bounded line. */
function cleanSnippet(text) {
  if (typeof text !== 'string') return undefined;
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat === '') return undefined;
  return flat.length > 240 ? `${flat.slice(0, 239)}…` : flat;
}

/** Split a question into lowercase search tokens, keeping CJK terms intact. */
function questionWords(question) {
  return question
    .toLowerCase()
    .split(/[\s,，。;；:：、!！?？()（）[\]【】"'“”‘’/\\|]+/)
    .filter((word) => word.length >= 2);
}

/** Rank one Session row by how much its metadata matches the question tokens. */
function metadataScore(row, words) {
  if (words.length === 0) return 0;
  const title = (row.title ?? '').toLowerCase();
  const cwd = (row.cwd ?? '').toLowerCase();
  const haystack = typeof row.searchText === 'string' ? row.searchText : `${title}\n${cwd}`;
  let score = 0;
  for (const word of words) {
    if (title.includes(word)) score += 3;
    else if (cwd.includes(word)) score += 2;
    else if (haystack.includes(word)) score += 1;
  }
  return score;
}

/** Clamp an optional integer option into `[min, max]`. */
function clampInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/** Whether a string is an absolute Windows or POSIX path. */
function isAbsolutePath(value) {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

/** Validate the path list of one write lease. */
function normalizeLeasePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new BusError('invalid_lease_paths', 'a write lease needs at least one path (file or directory) to claim');
  }
  if (paths.length > 20) {
    throw new BusError(
      'invalid_lease_paths',
      'a write lease may claim at most 20 paths; claim the common parent directory instead',
    );
  }
  return paths.map((path) => {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new BusError('invalid_lease_paths', 'every lease path must be a non-empty string');
    }
    return path.trim();
  });
}

/** Resolve the calling Session and workspace of one lease call. */
function leaseSender(sender) {
  const sessionId = typeof sender?.id === 'string' && sender.id !== '' ? sender.id : undefined;
  if (sessionId === undefined) {
    throw new BusError('no_sender', 'a write lease needs a calling Session so the workspace can tell owners apart');
  }
  const workspace = typeof sender?.cwd === 'string' && sender.cwd.trim() !== '' ? sender.cwd.trim() : undefined;
  if (workspace === undefined) {
    throw new BusError('no_workspace', 'a write lease needs the calling Session working directory');
  }
  return { sessionId, workspace };
}

/** Validate and normalize the attachment list of one delivery. */
function normalizeAttachments(attachments, senderCwd, limit, reject) {
  if (attachments === undefined) return [];
  if (!Array.isArray(attachments)) {
    reject('invalid_attachments', 'attachments must be an array of { path, sha256?, note? } objects');
  }
  if (attachments.length > limit) {
    reject('invalid_attachments', `at most ${limit} attachments are allowed`, { limit });
  }
  const normalized = [];
  for (const raw of attachments) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      reject('invalid_attachments', 'every attachment must be an object with a path');
    }
    const path = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (path === '') reject('invalid_attachments', 'every attachment needs a non-empty path');
    const note = typeof raw.note === 'string' && raw.note.trim() !== '' ? raw.note.trim().slice(0, 500) : undefined;
    let sha256;
    if (raw.sha256 !== undefined && raw.sha256 !== null) {
      if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.sha256.trim())) {
        reject('invalid_attachments', `attachment sha256 for "${path}" must be 64 hexadecimal characters`);
      }
      sha256 = raw.sha256.trim().toLowerCase();
    }
    const attachment = { path: attachmentPath(path, senderCwd) };
    if (sha256 !== undefined) attachment.sha256 = sha256;
    if (note !== undefined) attachment.note = note;
    normalized.push(attachment);
  }
  return normalized;
}

/** Resolve an attachment path against the sender's working directory. */
function attachmentPath(path, senderCwd) {
  if (isAbsolutePath(path)) return path;
  if (typeof senderCwd === 'string' && senderCwd !== '') return join(senderCwd, path);
  return path;
}

/** The Host's IANA time zone, when it can be determined safely. */
function safeTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Longest title, in code points, derived from a spawn message's first line. */
const SPAWN_TITLE_CHARS = 60;

/**
 * Derive a Session title from the first meaningful line of a spawn message.
 *
 * Only the first non-empty line is used: a spawn message is often a task brief
 * whose later lines would make a useless title. Leading Markdown decoration is
 * stripped so a heading reads as its text. The Host still normalizes and
 * truncates the value to its own byte budget.
 * @param {string} message - the first message body.
 * @returns {string} the title candidate, or '' when nothing visible was found.
 */
function spawnTitle(message) {
  if (typeof message !== 'string') return '';
  for (const raw of message.split(/\r?\n/)) {
    const line = raw
      .replace(/^#{1,6}\s*/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^[\u0000-\u001f\u007f]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line !== '') return [...line].slice(0, SPAWN_TITLE_CHARS).join('').trim();
  }
  return '';
}

/**
 * Compose the first message of a worker Session started because its owner was busy.
 *
 * A worker starts cold: it has no transcript, no thread, and no idea why it
 * exists. The brief therefore carries the four facts it needs — who dispatched
 * it, which Session was too busy, where to report, and what the task is — and
 * names the report shape so a completion comes back as a closed conclusion
 * instead of another open question.
 * @param {{message: string, sender: object|undefined, busyTarget: object|undefined, module: string|undefined}} input - hand-off facts.
 * @returns {string} the worker's first message.
 */
function composeWorkerBrief({ message, sender, busyTarget, module }) {
  const dispatcher = typeof sender?.id === 'string' && sender.id !== '' ? sender.id : 'unknown';
  const dispatcherTitle = typeof sender?.title === 'string' && sender.title !== '' ? `${sender.title} ` : '';
  const targetTitle = typeof busyTarget?.title === 'string' && busyTarget.title !== '' ? `${busyTarget.title} ` : '';
  const lines = [
    '[session-bus] You are a temporary worker Session. The Session this task was addressed to was already running a turn, so the bus handed the task to you instead of letting it wait in that queue.',
    '',
    `Dispatched by: ${dispatcherTitle}<${dispatcher}>`,
    `Original target (busy, do not wait for it): ${targetTitle}<${busyTarget?.sessionId ?? 'unknown'}>`,
  ];
  if (module !== undefined) lines.push(`Module: ${module}`);
  lines.push(
    '',
    'Work on the task below independently, in this Session. When you are done:',
    "  bus_send({ to: '<dispatcher id>', kind: 'conclusion', closing: true, message: '<what changed, evidence, what remains>' })",
    'If it stalls on a decision only the user can make, record it with bus_attention action=ask and stop there.',
    'The original target never saw this task, so do not send it progress messages.',
    '',
    'Task from the dispatcher (verbatim):',
    String(message ?? ''),
  );
  return lines.join('\n');
}

/**
 * Build one identified, deeply frozen user-role message.
 *
 * This mirrors `createUserMessage()` from `@deepseek-ai/dsh-llm`: a fresh UUID
 * identity plus an immutable clone of `{role, content, source}`. A profile
 * plugin cannot import that package (it is not resolvable outside the DSH
 * installation), so the value shape is reproduced against the documented Agent
 * API (`Agent.followup()` / `Agent.steer()`).
 * @param {{text: string, source: object}} input - model-facing text and producer source.
 * @returns {object} immutable user message accepted by the Agent API.
 */
function createInboundMessage({ text, source }) {
  return deepFreeze(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }));
}

/**
 * Freeze a JSON-shaped value and every object nested inside it, in place.
 * @template T
 * @param {T} value - value to freeze.
 * @returns {T} the same value.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/**
 * Whether a target reference means "the main Session of this workspace".
 * @param {string|undefined} reference - target reference.
 * @returns {boolean} true for the documented main aliases.
 */
function isMainReference(reference) {
  if (typeof reference !== 'string') return false;
  const value = reference.trim().toLowerCase();
  return value === 'main' || value === '@main' || value === 'main-session';
}

/**
 * First non-empty trimmed string among the candidates.
 * @param {...(string|undefined)} values - candidates in priority order.
 * @returns {string|undefined} the first non-empty value.
 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return undefined;
}

/**
 * Render one attention as a message the main Session can relay.
 * @param {object} attention - attention view.
 * @param {object} sender - asking Session `{id, title}`.
 * @returns {string} the message body.
 */
function attentionMessage(attention, sender) {
  const lines = [
    `[attention ${attention.attentionId}] ${attention.question}`,
    `Task: ${attention.taskId}`,
  ];
  if (Array.isArray(attention.options) && attention.options.length > 0) {
    lines.push('Options:');
    for (const option of attention.options) lines.push(`- ${option}`);
  }
  if (attention.recommendation !== undefined) lines.push(`Recommendation: ${attention.recommendation}`);
  lines.push(`Asked by ${sender?.title ?? sender?.id ?? 'a dev Session'}.`);
  lines.push('Relay this question to the user unchanged, then record the decision with bus_attention action=answer.');
  return lines.join('\n');
}
