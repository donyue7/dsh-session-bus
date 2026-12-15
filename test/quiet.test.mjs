import test from 'node:test';
import assert from 'node:assert/strict';

import { SessionBus } from '../lib/bus.js';

const CLOCK = 1760000000000;

const senderA = { id: 'session-main0001', title: 'Main', cwd: 'C:\\work\\a' };

/**
 * Host double whose target Agent has all three Agent-API entry points
 * (`followup`, `steer`, `inject`), so the tests can tell a wake (nextTurn)
 * from a silent seat in the inbox (nextStep).
 */
function createHost(options = {}) {
  const sessions = [
    { sessionId: 'session-main0001', cwd: 'C:\\work\\a', updatedAt: CLOCK, running: false, agentAvailable: true, projections: { values: { title: 'Main' } } },
    { sessionId: 'session-other002', cwd: 'C:\\work\\b', updatedAt: CLOCK - 1000, running: false, agentAvailable: true, projections: { values: { title: 'Other' } } },
    { sessionId: 'session-third003', cwd: 'C:\\work\\b', updatedAt: CLOCK - 2000, running: false, agentAvailable: true, projections: { values: { title: 'Third' } } },
  ];
  const inbox = { nextTurn: [], nextStep: [] };
  const agent = {
    id: 'session-other002',
    status: 'idle',
    inbox,
    session: { id: 'session-other002', snapshotEvents: () => [], flush: () => {} },
    followup(message) { inbox.nextTurn.push(message); },
    steer(message) { inbox.nextStep.push(message); },
    inject(message) { inbox.nextStep.push(message); },
  };
  if (options.noInject === true) delete agent.inject;
  const host = {
    inbox,
    agent,
    sessions,
    sessionsService: { flush: async () => true, get: () => undefined },
    sessionController: {
      async list() { return { items: sessions }; },
      async inspect() { return { meta: { id: 'session-other002' }, inheritedEventCount: 0, events: [] }; },
      async prompt() { return { accepted: true }; },
      async resolveAgent() { return { agent }; },
    },
    get(name) {
      if (name === 'sessions') return host.sessionsService;
      if (name !== 'workspaceRegistry') return undefined;
      return { list: () => [{ id: 'ws-a', path: 'C:\\work\\a' }, { id: 'ws-b', path: 'C:\\work\\b' }] };
    },
  };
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

test('kind "notice" defaults to the inbox and does not wake an idle target', async () => {
  const host = createHost();
  const bus = createBus(host);
  const receipt = await bus.send({ to: 'Other', message: 'progress: half done', kind: 'notice', sender: senderA });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.mode, 'inbox');
  assert.equal(receipt.injected, 'inbox');
  assert.equal(host.inbox.nextTurn.length, 0, 'no followup turn was started');
  assert.equal(host.inbox.nextStep.length, 1, 'the notice was seated in the inbox');
  assert.match(host.inbox.nextStep[0].content[0].text, /progress: half done/);
});

test('kind "ack" is quiet too, while an unnamed message still wakes', async () => {
  const host = createHost();
  const bus = createBus(host);
  const ack = await bus.send({ to: 'Other', message: 'ok', kind: 'ack', sender: senderA });
  assert.equal(ack.mode, 'inbox');
  assert.equal(host.inbox.nextTurn.length, 0);
  assert.equal(host.inbox.nextStep.length, 1);
  const plain = await bus.send({ to: 'Other', message: 'do the work', sender: senderA });
  assert.equal(plain.mode, 'queue');
  assert.equal(host.inbox.nextTurn.length, 1);
});

test('an explicit mode on a notice still wakes the peer', async () => {
  const host = createHost();
  const bus = createBus(host);
  const receipt = await bus.send({ to: 'Other', message: 'look now', kind: 'notice', mode: 'queue', sender: senderA });
  assert.equal(receipt.mode, 'queue');
  assert.equal(receipt.injected, 'followup');
  assert.equal(host.inbox.nextTurn.length, 1);
  assert.equal(host.inbox.nextStep.length, 0);
});

test('noticeMode can be configured back to a normal wake', async () => {
  const host = createHost();
  const bus = createBus(host, { noticeMode: 'queue' });
  const receipt = await bus.send({ to: 'Other', message: 'progress', kind: 'notice', sender: senderA });
  assert.equal(receipt.mode, 'queue');
  assert.equal(receipt.injected, 'followup');
  assert.equal(host.inbox.nextTurn.length, 1);
});

test('without agent.inject a quiet kind falls back to a normal wake', async () => {
  const host = createHost({ noInject: true });
  const bus = createBus(host);
  const receipt = await bus.send({ to: 'Other', message: 'progress', kind: 'notice', sender: senderA });
  assert.equal(receipt.mode, 'inbox');
  assert.equal(receipt.injected, 'followup');
  assert.equal(host.inbox.nextTurn.length, 1);
});

test('a second message in the same thread rides along with the pending turn instead of waking again', async () => {
  const host = createHost();
  const bus = createBus(host);
  const first = await bus.send({ to: 'Other', message: 'first part', sender: senderA });
  assert.equal(first.injected, 'followup');
  assert.equal(host.inbox.nextTurn.length, 1);
  const thread = first.threadId;
  assert.ok(thread);
  const second = await bus.send({ to: 'Other', message: 'second part', thread, sender: senderA });
  assert.equal(second.injected, 'coalesced');
  assert.equal(second.threadId, thread);
  assert.equal(host.inbox.nextTurn.length, 1, 'no second wake for the same thread');
  assert.equal(host.inbox.nextStep.length, 1, 'the second message joins the already-pending turn');
  assert.match(second.note, /rides along/);
});

test('the coalescing is per thread: another thread still wakes the peer', async () => {
  const host = createHost();
  const bus = createBus(host);
  const first = await bus.send({ to: 'Other', message: 'first thread', sender: senderA });
  assert.equal(host.inbox.nextTurn.length, 1);
  const other = await bus.send({ to: 'Other', message: 'unrelated thread', newThread: true, sender: senderA });
  assert.notEqual(other.threadId, first.threadId);
  assert.equal(other.injected, 'followup');
  assert.equal(host.inbox.nextTurn.length, 2);
});

test('after the pending message is consumed the next message wakes again', async () => {
  const host = createHost();
  const bus = createBus(host);
  const first = await bus.send({ to: 'Other', message: 'first', sender: senderA });
  host.inbox.nextTurn.length = 0;
  host.inbox.nextStep.length = 0;
  const second = await bus.send({ to: 'Other', message: 'again', thread: first.threadId, sender: senderA });
  assert.equal(second.injected, 'followup');
  assert.equal(host.inbox.nextTurn.length, 1);
});
