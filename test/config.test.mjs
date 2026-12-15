import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, INBOUND_PRESENTATION_VALUES, KIND_VALUES, MODE_VALUES, TARGET_PERMISSION_VALUES, normalizeConfig, permissionRank } from '../lib/config.js';

test('an empty config yields every documented default', () => {
  assert.deepEqual(normalizeConfig(), DEFAULT_CONFIG);
  assert.deepEqual(normalizeConfig(null), DEFAULT_CONFIG);
  assert.deepEqual(normalizeConfig('nonsense'), DEFAULT_CONFIG);
  assert.deepEqual(normalizeConfig({}), DEFAULT_CONFIG);
});

test('the permission step defaults to delegating the caller level', () => {
  assert.equal(DEFAULT_CONFIG.targetPermission, 'delegate');
  assert.deepEqual(TARGET_PERMISSION_VALUES, ['delegate', 'inherit', 'read-only', 'workspace-write', 'danger-full-access']);
});

test('targetPermission accepts only known values', () => {
  for (const value of TARGET_PERMISSION_VALUES) assert.equal(normalizeConfig({ targetPermission: value }).targetPermission, value);
  assert.equal(normalizeConfig({ targetPermission: 'full' }).targetPermission, 'delegate');
  assert.equal(normalizeConfig({ targetPermission: true }).targetPermission, 'delegate');
});

test('permissionRank orders the presets and isolates unknown ones', () => {
  assert.ok(permissionRank('read-only') < permissionRank('workspace-write'));
  assert.ok(permissionRank('workspace-write') < permissionRank('danger-full-access'));
  // `custom` (and anything unrecognized) must never be re-configured away.
  assert.ok(permissionRank('danger-full-access') < permissionRank('custom'));
  assert.ok(permissionRank('danger-full-access') < permissionRank(undefined));
});

test('inbound messages are presented as non-human notices by default', () => {
  assert.equal(DEFAULT_CONFIG.inboundPresentation, 'notice');
  assert.deepEqual(INBOUND_PRESENTATION_VALUES, ['notice', 'bubble']);
  for (const value of INBOUND_PRESENTATION_VALUES) {
    assert.equal(normalizeConfig({ inboundPresentation: value }).inboundPresentation, value);
  }
  assert.equal(normalizeConfig({ inboundPresentation: 'chat' }).inboundPresentation, 'notice');
  assert.equal(normalizeConfig({ inboundPresentation: 1 }).inboundPresentation, 'notice');
});

test('delivery modes include the conclusion-safe interrupt and the silent inbox', () => {
  assert.deepEqual(MODE_VALUES, ['queue', 'steer', 'interrupt', 'inbox']);
  for (const value of MODE_VALUES) assert.equal(normalizeConfig({ defaultMode: value }).defaultMode, value);
  assert.equal(normalizeConfig({ defaultMode: 'parallel' }).defaultMode, 'queue');
  assert.equal(normalizeConfig({ defaultMode: true }).defaultMode, 'queue');
  assert.deepEqual(KIND_VALUES, ['task', 'conclusion', 'correction', 'question', 'notice', 'ack']);
});

test('notices and acknowledgements default to the quiet inbox mode', () => {
  assert.equal(DEFAULT_CONFIG.noticeMode, 'inbox');
  assert.equal(normalizeConfig({}).noticeMode, 'inbox');
  for (const value of MODE_VALUES) assert.equal(normalizeConfig({ noticeMode: value }).noticeMode, value);
  assert.equal(normalizeConfig({ noticeMode: 'parallel' }).noticeMode, 'inbox');
  assert.equal(normalizeConfig({ noticeMode: true }).noticeMode, 'inbox');
});

test('the default hop budget fits a real question and answer', () => {
  assert.equal(DEFAULT_CONFIG.maxHops, 16);
  assert.equal(normalizeConfig({}).maxHops, 16);
  assert.equal(normalizeConfig({ maxHops: 24 }).maxHops, 24);
});

test('replies to the peer are upgraded to interrupt unless disabled', () => {
  assert.equal(DEFAULT_CONFIG.interruptReplies, true);
  assert.equal(normalizeConfig({}).interruptReplies, true);
  assert.equal(normalizeConfig({ interruptReplies: false }).interruptReplies, false);
  assert.equal(normalizeConfig({ interruptReplies: 'no' }).interruptReplies, true);
});

test('malformed scalars fall back instead of reaching the core', () => {
  const config = normalizeConfig({
    enabled: 'yes',
    maxHops: 0,
    maxMessageChars: 10 ** 9,
    defaultMode: 'parallel',
    deliveryTimeoutMs: 1,
    listLimit: 3.5,
    audit: 'no',
  });
  assert.equal(config.enabled, true);
  assert.equal(config.maxHops, DEFAULT_CONFIG.maxHops);
  assert.equal(config.maxMessageChars, DEFAULT_CONFIG.maxMessageChars);
  assert.equal(config.defaultMode, 'queue');
  assert.equal(config.deliveryTimeoutMs, DEFAULT_CONFIG.deliveryTimeoutMs);
  assert.equal(config.listLimit, DEFAULT_CONFIG.listLimit);
  assert.equal(config.audit, true);
});

test('valid bounds are kept, including the edges', () => {
  const config = normalizeConfig({ maxHops: 1, maxMessageChars: 200000, deliveryTimeoutMs: 1000, listLimit: 200, defaultMode: 'steer', audit: false });
  assert.equal(config.maxHops, 1);
  assert.equal(config.maxMessageChars, 200000);
  assert.equal(config.deliveryTimeoutMs, 1000);
  assert.equal(config.listLimit, 200);
  assert.equal(config.defaultMode, 'steer');
  assert.equal(config.audit, false);
});

test('write leases and structured messages have documented defaults', () => {
  assert.equal(DEFAULT_CONFIG.leaseTtlMinutes, 30);
  assert.equal(DEFAULT_CONFIG.maxPayloadChars, 8000);
  assert.equal(DEFAULT_CONFIG.maxAttachments, 16);
  assert.equal(normalizeConfig({}).leaseTtlMinutes, 30);
  assert.equal(normalizeConfig({ leaseTtlMinutes: 2 }).leaseTtlMinutes, 2);
  assert.equal(normalizeConfig({ leaseTtlMinutes: 0 }).leaseTtlMinutes, 30);
  assert.equal(normalizeConfig({ leaseTtlMinutes: 10000 }).leaseTtlMinutes, 30);
  assert.equal(normalizeConfig({ maxPayloadChars: 100 }).maxPayloadChars, 100);
  assert.equal(normalizeConfig({ maxPayloadChars: 0 }).maxPayloadChars, 8000);
  assert.equal(normalizeConfig({ maxPayloadChars: 10 ** 9 }).maxPayloadChars, 8000);
  assert.equal(normalizeConfig({ maxAttachments: 0 }).maxAttachments, 0);
  assert.equal(normalizeConfig({ maxAttachments: 100 }).maxAttachments, 16);
  assert.equal(normalizeConfig({ maxAttachments: 'many' }).maxAttachments, 16);
});
