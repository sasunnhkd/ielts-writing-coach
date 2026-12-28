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
