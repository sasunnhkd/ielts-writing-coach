import test from 'node:test';
import assert from 'node:assert/strict';
import { originalDiscardMessage, revisionDiscardMessage, confirmDiscard } from '../static/api.mjs';

const lesson = { transferPrompt: 'New prompt', alternatePrompt: 'Alternate' };
const state = {
  submission: { prompt: 'Original prompt', essay: 'Essay' },
  revision: 'Revision', checkedRevision: { text: 'Revision' },
  freshDraft: 'Fresh draft', freshSubmission: { prompt: 'New prompt' },
};

test('first and unchanged submissions need no confirmation', () => {
  assert.equal(originalDiscardMessage({}, lesson, 'Original prompt', 'Essay'), '');
  assert.equal(originalDiscardMessage(state, lesson, 'Original prompt', 'Essay'), '');
  assert.equal(revisionDiscardMessage(state, 'Revision'), '');
});

test('warning identifies only later work that will be discarded', () => {
  const message = originalDiscardMessage(state, lesson, 'Original prompt', 'Essay edited');
  assert.match(message, /revision/);
  assert.match(message, /feedback/);
  assert.doesNotMatch(message, /fresh draft/);
  assert.match(originalDiscardMessage(state, lesson, 'New prompt', 'Essay edited'), /fresh draft/);
  assert.match(revisionDiscardMessage(state, 'Edited revision'), /feedback.*draft will be kept/);
});

test('cancelling confirmation prevents the action from sending', async () => {
  const dialog = new EventTarget();
  dialog.querySelector = () => ({ textContent: '' });
  dialog.showModal = () => dialog.dispatchEvent(new Event('close'));
  let requests = 0;
  if (await confirmDiscard(dialog, 'Discard?')) requests++;
  assert.equal(requests, 0);
  dialog.showModal = () => { dialog.returnValue = 'confirm'; dialog.dispatchEvent(new Event('close')); };
  if (await confirmDiscard(dialog, 'Discard?')) requests++;
  assert.equal(requests, 1);
  assert.equal(await confirmDiscard(null, ''), true);
});
