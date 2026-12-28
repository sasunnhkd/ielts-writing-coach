async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.message || `The server could not complete the request (${response.status}).`);
  }
  return data;
}

export async function openCoach(slug) {
  const lessonUrl = `/api/lessons/${encodeURIComponent(slug)}`;
  const sessionUrl = `${lessonUrl}/session`;
  const [lesson, session] = await Promise.all([request(lessonUrl), request(sessionUrl)]);
  let version = session.version;
  let pending = Promise.resolve();

  function send(action, payload = {}) {
    const result = pending.then(async () => {
      const next = await request(sessionUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version, action, ...payload }),
      });
      version = next.version;
      return next;
    });
    pending = result.catch(() => {});
    return result;
  }

  return { lesson, session, send };
}

// Match the server's choice of transfer prompt when an original essay changes.
function nextFreshPrompt(prompt, lesson) {
  return prompt.toLowerCase() === lesson.transferPrompt.toLowerCase()
    ? lesson.alternatePrompt : lesson.transferPrompt;
}

export function originalDiscardMessage(state, lesson, prompt, essay) {
  if (!state.submission || (state.submission.prompt === prompt && state.submission.essay === essay)) return '';
  const losses = [];
  if (state.revision || state.checkedRevision) losses.push('your revision and revision results');
  if (state.freshSubmission) losses.push('your submitted fresh essay and its feedback');
  const previous = state.freshSubmission?.prompt || nextFreshPrompt(state.submission.prompt, lesson);
  if (state.freshDraft && previous !== nextFreshPrompt(prompt, lesson)) losses.push('your fresh draft (the prompt will change)');
  return losses.length ? `Submitting the edited essay will discard ${losses.join('; ')}. Continue?` : '';
}

export function revisionDiscardMessage(state, revision) {
  return state.freshSubmission && state.checkedRevision?.text !== revision
    ? 'Checking the changed revision will discard your submitted fresh essay and its feedback. Your fresh draft will be kept. Continue?'
    : '';
}

export async function confirmDiscard(dialog, message) {
  if (!message) return true;
  dialog.querySelector('p').textContent = message;
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

const draftFields = ['prompt', 'essay', 'revision', 'freshDraft'];

export function draftValues(state) {
  return Object.fromEntries(draftFields.map(field => [field, state[field]]));
}

// Keep only edited fields, not unrelated values from a stale tab.
// A successful request in one tab must not erase another tab's recovery copy.
export function createDraftRecovery(storage, key, owner) {
  function read() {
    try {
      const raw = storage.getItem(key);
      const record = JSON.parse(raw);
      if (!record || typeof record.owner !== 'string' || !record.edits) return null;
      return { raw, owner: record.owner, edits: Object.fromEntries(
        draftFields.filter(field => typeof record.edits[field] === 'string').map(field => [field, record.edits[field]])
      ) };
    } catch {
      return null;
    }
  }

  function clear(record) {
    try {
      if (record && storage.getItem(key) === record.raw) storage.removeItem(key);
    } catch {
      // Browser storage may be disabled.
    }
  }

  return {
    remember(current, saved) {
      const edits = Object.fromEntries(draftFields
        .filter(field => typeof current[field] === 'string' && current[field] !== saved[field])
        .map(field => [field, current[field]]));
      if (!Object.keys(edits).length) return false;
      try {
        storage.setItem(key, JSON.stringify({ owner, edits }));
        return true;
      } catch {
        return false;
      }
    },
    pending(server) {
      const record = read();
      if (!record) return null;
      const edits = Object.fromEntries(Object.entries(record.edits).filter(([field, text]) => text !== server[field]));
      if (!Object.keys(edits).length) {
        clear(record);
        return null;
      }
      return { ...record, edits };
    },
    clear,
    clearOwned() {
      const record = read();
      if (record?.owner === owner) clear(record);
    },
    reset() {
      try { storage.removeItem(key); } catch { /* Storage is optional. */ }
    },
  };
}

export function restoreDrafts(recovery, server, confirm) {
  const record = recovery.pending(server);
  if (!record) return Promise.resolve(null);
  return Promise.resolve(confirm(record.edits)).then(accepted => {
    if (!accepted) {
      recovery.clear(record);
      return null;
    }
    return { record, drafts: { ...draftValues(server), ...record.edits } };
  });
}
