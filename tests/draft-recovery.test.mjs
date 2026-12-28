import test from 'node:test';
import assert from 'node:assert/strict';
import { createDraftRecovery, restoreDrafts } from '../static/api.mjs';

function memoryStorage() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
}

const saved = { prompt: 'Prompt', essay: 'Essay', revision: 'Revision', freshDraft: 'Fresh' };
const stale = { ...saved, essay: 'Unsaved essay' };
const server = { ...saved, revision: 'Newer revision', essay: 'Newer essay' };

test('failed save is recoverable after reload but not applied before confirmation', async () => {
  const storage = memoryStorage();
  const oldTab = createDraftRecovery(storage, 'lesson', 'old');
  assert.equal(oldTab.remember(stale, saved), true);
  const newTab = createDraftRecovery(storage, 'lesson', 'new');
  newTab.clearOwned(); // A successful save in the other tab must not erase it.
  let decide;
  const restored = restoreDrafts(newTab, server, edits => {
    assert.deepEqual(edits, { essay: stale.essay });
    return new Promise(resolve => { decide = resolve; });
  });
  assert.equal(server.essay, 'Newer essay');
  decide(true);
  const result = await restored;
  assert.deepEqual(result.drafts, { ...server, essay: stale.essay });
  // Only after a successful restore save is the matching recovery copy removed.
  newTab.clear(result.record);
  assert.equal(newTab.pending(server), null);
});

test('decline, reset, successful retry and already saved text clear recovery', async () => {
  const storage = memoryStorage();
  const recovery = createDraftRecovery(storage, 'lesson', 'tab');
  recovery.remember(stale, saved);
  assert.equal(await restoreDrafts(recovery, server, () => false), null);
  assert.equal(recovery.pending(server), null);
  recovery.remember(stale, saved);
  recovery.clearOwned();
  assert.equal(recovery.pending(server), null);
  recovery.remember(stale, saved);
  recovery.reset();
  assert.equal(recovery.pending(server), null);
  recovery.remember(stale, saved);
  assert.equal(recovery.pending(stale), null);
  assert.equal(await restoreDrafts(recovery, server, () => assert.fail('unexpected prompt')), null);
});

test('a recovery entry cannot be cleared by a stale confirmation', () => {
  const storage = memoryStorage();
  const first = createDraftRecovery(storage, 'lesson', 'first');
  const second = createDraftRecovery(storage, 'lesson', 'second');
  first.remember(stale, saved);
  const record = first.pending(server);
  second.remember({ ...saved, essay: 'Other draft' }, saved);
  first.clear(record);
  assert.deepEqual(second.pending(server).edits, { essay: 'Other draft' });
});
