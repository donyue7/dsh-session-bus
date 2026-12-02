import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../lib/bus.js';

const CLOCK = 1760000000000;
const MAIN = { id: 'session-main0001', title: 'Main', cwd: 'C:\\work\\a' };
const BUSY = 'session-busy0002';
const IDLE = 'session-idle0003';
const WORKDIR = 'C:\\work\\a';

/**
 * Host double with one busy row, one idle row, and a cancel recorder.
 *
 * `cancel` is the only Host operation that actually ends a running turn, so the
 * double records every call instead of pretending to stop the Agent: a test can
 * then tell "the bus asked the Host" apart from "the bus reported success".
 * @param {object} [options] - host tweaks (`busyRunning`, `status`, `cancel`).
 * @returns {object} the host double.
 */
function createHost(options = {}) {
  const sessions = [
    { sessionId: MAIN.id, cwd: WORKDIR, updatedAt: CLOCK, running: false, agentAvailable: true, projections: { values: { title: MAIN.title } } },
    { sessionId: BUSY, cwd: WORKDIR, updatedAt: CLOCK - 1000, running: options.busyRunning ?? true, agentAvailable: true, projections: { values: { title: 'Busy module' } } },
    { sessionId: IDLE, cwd: WORKDIR, updatedAt: CLOCK - 2000, running: false, agentAvailable: true, projections: { values: { title: 'Idle module' } } },
  ];
  const boxes = new Map();
  const agents = new Map();
  const cancels = [];

  const addAgent = (sessionId, status) => {
    const box = { nextTurn: [], nextStep: [] };
    boxes.set(sessionId, box);
    agents.set(sessionId, {
      id: sessionId,
      status,
      inbox: box,
      session: { id: sessionId, snapshotEvents: () => [], flush: () => {} },
      followup(message) { box.nextTurn.push(message); },
      steer(message) { box.nextStep.push(message); },
      inject(message) { box.nextTurn.push(message); },
    });
  };
  addAgent(MAIN.id, 'idle');
  addAgent(BUSY, options.status ?? 'running');
  addAgent(IDLE, 'idle');

  const host = {
    created: [],
    renames: [],
    prompts: [],
    cancels,
    sessions,
    inboxOf: (sessionId) => boxes.get(sessionId),
    sessionsService: { flush: async () => true, get: () => undefined },
    sessionController: {
      async list() { return { items: sessions }; },
      async inspect() { return { meta: {}, inheritedEventCount: 0, events: [] }; },
      async prompt(request) { host.prompts.push(request); return { accepted: true }; },
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId);
        return agent === undefined ? { error: new Error(`unknown Session ${sessionId}`) } : { agent };
      },
      async create(request) {
        host.created.push(request);
        const sessionId = request.sessionId ?? `session-worker${String(host.created.length).padStart(3, '0')}`;
        sessions.push({ sessionId, cwd: request.cwd ?? WORKDIR, updatedAt: CLOCK, running: false, agentAvailable: true });
        addAgent(sessionId, 'idle');
        return { sessionId };
      },
      async rename(request) { host.renames.push(request); return { title: request.title, seq: 1 }; },
    },
    get(name) {
      if (name === 'sessions') return host.sessionsService;
      if (name !== 'workspaceRegistry') return undefined;
      return { list: () => [{ id: 'ws-a', path: WORKDIR, title: 'A' }] };
    },
  };
  if (options.cancel !== false) {
    host.sessionController.cancel = (request) => {
      cancels.push(request);
      return { accepted: true };
    };
  }
  return host;
}

/** Build a bus over a Host double. */
function createBus(host, config = {}) {
  let counter = 0;
  return new SessionBus({
    ctx: host,
    config: { audit: false, persistState: false, spoolLongMessages: false, ...config },
    persist: false,
    clock: () => CLOCK,
    idFactory: () => `msg${String(++counter).padStart(9, '0')}`,
  });
}

test('stop cancels the running turn and leaves the reason as a silent notice', async () => {
  const host = createHost();
  const bus = createBus(host);

  const receipt = await bus.stop({ to: 'Busy module', reason: 'the user withdrew this', sender: MAIN });

  assert.equal(receipt.cancelled, true);
  assert.equal(receipt.stopped, true);
  assert.equal(receipt.sessionId, BUSY);
  assert.equal(receipt.running, true);
  assert.match(receipt.note, /Cancelled the running turn/);
  assert.deepEqual(host.cancels, [{ sessionId: BUSY }]);

  // The reason arrived in the target inbox without waking it again.
  assert.equal(typeof receipt.messageId, 'string');
  const inbox = JSON.stringify(host.inboxOf(BUSY));
  assert.match(inbox, /\[session-bus\] stopped: the user withdrew this/);
});

test('stop is honest when the target is idle: nothing is cancelled', async () => {
  const host = createHost();
  const bus = createBus(host);

  const receipt = await bus.stop({ to: 'Idle module', reason: 'no longer needed', sender: MAIN });

  assert.equal(receipt.cancelled, false);
  assert.equal(receipt.stopped, false);
  assert.equal(receipt.running, false);
  assert.equal(host.cancels.length, 0);
  assert.match(receipt.note, /not running a turn/);
  assert.match(JSON.stringify(host.inboxOf(IDLE)), /\[session-bus\] stopped: no longer needed/);
});

test('stop without a reason leaves no notice', async () => {
  const host = createHost();
  const bus = createBus(host);

  const receipt = await bus.stop({ to: 'Busy module', sender: MAIN });

  assert.equal(receipt.cancelled, true);
  assert.equal(receipt.messageId, undefined);
  assert.equal(JSON.stringify(host.inboxOf(BUSY)).includes('[session-bus] stopped'), false);
});

test('drop_task closes the requirement as dropped', async () => {
  const host = createHost();
  const bus = createBus(host);
  const created = await bus.task({
    action: 'create',
    title: 'Fix the parser',
    acceptance: ['the failing test passes'],
    sender: MAIN,
  });
  const task = created.task;

  const receipt = await bus.stop({
    to: 'Busy module',
    taskId: task.taskId,
    dropTask: true,
    reason: 'a different fix shipped first',
    sender: MAIN,
  });

  assert.equal(receipt.task.taskId, task.taskId);
  assert.equal(receipt.task.status, 'dropped');
  assert.equal(bus.taskLedger.get(task.taskId).status, 'dropped');
});

test('stop reports a Host without cancel instead of claiming success', async () => {
  const host = createHost({ cancel: false });
  const bus = createBus(host);

  const receipt = await bus.stop({ to: 'Busy module', reason: 'withdrawn', sender: MAIN });

  assert.equal(receipt.cancelled, false);
  assert.equal(receipt.running, true);
  assert.match(receipt.note, /no Session cancel operation/);
});
