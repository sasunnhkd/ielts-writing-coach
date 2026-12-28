import { openCoach, originalDiscardMessage, revisionDiscardMessage, confirmDiscard, draftValues, createDraftRecovery, restoreDrafts } from './api.mjs';

const screens = [
  { nav: 'Write essay', title: 'Write your essay', intro: 'Respond to the Task 2 prompt below or explore with the sample essay.' },
  { nav: 'Get feedback', title: 'Get feedback', intro: 'Review your essay and choose one improvement to make.' },
  { nav: 'Revise', title: 'Revise a paragraph', intro: 'Apply the feedback in your own words, then compare the two versions.' },
  { nav: 'New prompt', title: 'Try a new prompt', intro: 'Use the same skill on a different topic under timed conditions.' },
  { nav: 'Progress', title: 'Review your progress', intro: 'See how the skill changed across your original essay, revision, and fresh attempt.' },
];
const criteria = {
  task_response: 'Task Response',
  coherence_and_cohesion: 'Coherence and Cohesion',
  lexical_resource: 'Lexical Resource',
  grammatical_range_and_accuracy: 'Grammatical Range and Accuracy',
};
const fortyMinutes = 40 * 60 * 1000;
const lessonSlug = document.body.dataset.lesson;
const storageKey = `writing-coach-interface:${lessonSlug}`;
const workspace = document.getElementById('workspace');
const navigation = document.getElementById('steps');
const resetDialog = document.getElementById('reset-dialog');
const discardDialog = document.getElementById('discard-dialog');
const recoveryDialog = document.getElementById('recovery-dialog');
const requestError = document.getElementById('request-error');
const requestStatus = document.getElementById('request-status');
let state;
let lesson;
let sendAction;
let busy = false;
let draftStatus = 'Saved to your session';
let draftTimeout;
let draftGeneration = 0;
let savedDrafts;
let recovery;


function newTimer() {
  return { remaining: fortyMinutes, deadline: null };
}

function newTimers() {
  return { original: newTimer(), fresh: newTimer() };
}

function availableScreen(value) {
  if (value.freshSubmission) return 4;
  if (value.checkedRevision) return 3;
  if (value.revisionStarted) return 2;
  return value.submission ? 1 : 0;
}

function loadInterface(session) {
  const maxScreen = availableScreen(session.state);
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Number.isInteger(saved?.screen) && saved.timers?.original && saved.timers?.fresh) {
      return { screen: Math.min(Math.max(saved.screen, 0), maxScreen), timers: saved.timers };
    }
  } catch {
    // Browser storage is optional for the timer and current screen.
  }
  return { screen: maxScreen, timers: newTimers() };
}

function saveInterface() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ screen: state.screen, timers: state.timers }));
  } catch {
    // The database still holds the learner's drafts and progress.
  }
}

function setDraftStatus(message) {
  draftStatus = message;
  const status = document.getElementById('save-status');
  if (status && status.textContent !== message) {
    status.textContent = message;
    status.toggleAttribute('data-unsaved', message !== 'Saved to your session');
  }
}

function saveDrafts() {
  clearTimeout(draftTimeout);
  const generation = ++draftGeneration;
  setDraftStatus('Saving…');
  draftTimeout = setTimeout(sendDrafts, 350, generation);
}

async function sendDrafts(generation) {
  draftTimeout = undefined;
  const drafts = draftValues(state);
  try {
    const session = await sendAction('save_drafts', { drafts });
    savedDrafts = draftValues(session.state);
    if (generation === draftGeneration) {
      recovery.clearOwned();
      setDraftStatus('Saved to your session');
    }
  } catch (error) {
    // The state may have newer keystrokes than this request.
    const kept = recovery.remember(draftValues(state), savedDrafts);
    if (generation === draftGeneration) {
      setDraftStatus(kept ? 'Draft kept on this device' : 'Draft save failed');
      displayError(kept ? `${error.message} Your unsaved text is kept on this device for recovery.` : error.message);
    }
  }
}

function displayError(message) {
  requestError.textContent = message;
  requestError.hidden = !message;
}

async function changeSession(action, payload, onSuccess, errorId) {
  if (busy) return;
  busy = true;
  displayError('');
  if (draftTimeout !== undefined) {
    clearTimeout(draftTimeout);
    sendDrafts(draftGeneration);
  }
  ++draftGeneration;
  workspace.setAttribute('aria-busy', 'true');
  for (const input of workspace.querySelectorAll('textarea')) input.readOnly = true;
  const assessing = ['submit_original', 'submit_fresh', 'assess_saved'].includes(action);
  if (assessing) {
    requestStatus.textContent = 'Preparing essay feedback…';
    requestStatus.hidden = false;
  }
  setDraftStatus(assessing ? 'Preparing feedback…' : 'Saving…');
  try {
    const session = await sendAction(action, payload);
    Object.assign(state, session.state, { reviewDueOn: session.reviewDueOn, liveFeedback: session.liveFeedback });
    savedDrafts = draftValues(session.state);
    if (action === 'reset') recovery.reset();
    else recovery.clearOwned();
    setDraftStatus('Saved to your session');
    onSuccess();
  } catch (error) {
    if (action === 'save_drafts') recovery.remember(draftValues(state), savedDrafts);
    setDraftStatus(assessing ? 'Feedback unavailable' : 'Could not save');
    if (errorId) showError(errorId, error.message);
    else displayError(error.message);
  } finally {
    busy = false;
    requestStatus.hidden = true;
    workspace.removeAttribute('aria-busy');
    for (const input of workspace.querySelectorAll('textarea')) input.readOnly = false;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function wordCount(value) {
  return (value.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || []).length;
}

function sampleSubmission() {
  return state.submission?.sample;
}

function freshPrompt() {
  return state.freshSubmission?.prompt || (state.submission?.prompt.toLowerCase() === lesson.transferPrompt.toLowerCase() ? lesson.alternatePrompt : lesson.transferPrompt);
}

function isSampleDraft(isFresh) {
  return isFresh
    ? freshPrompt() === lesson.transferPrompt && state.freshDraft.trim() === lesson.transferEssay
    : state.prompt.trim() === lesson.originalPrompt && state.essay.trim() === lesson.originalEssay;
}

function refreshFeedbackNotice() {
  const notice = document.getElementById('feedback-notice');
  if (notice) notice.hidden = !state.liveFeedback && isSampleDraft(state.screen === 3);
}

function actionButton(label, action, options = {}) {
  const className = ['button', options.primary ? 'primary' : '', options.className].filter(Boolean).join(' ');
  return `<button class="${className}" type="button" data-action="${action}" ${options.attributes || ''}>${label}${options.arrow ? '<span class="arrow" aria-hidden="true">→</span>' : ''}</button>`;
}

function saveStatus() {
  return `<span class="save-status" id="save-status" ${draftStatus === 'Saved to your session' ? '' : 'data-unsaved'}>${escapeHtml(draftStatus)}</span>`;
}

function markedQuote(text, phrase, positive = false) {
  const start = text.indexOf(phrase);
  const rendered = start < 0 || !phrase
    ? escapeHtml(text)
    : `${escapeHtml(text.slice(0, start))}<mark>${escapeHtml(phrase)}</mark>${escapeHtml(text.slice(start + phrase.length))}`;
  return `<blockquote class="quote${positive ? ' positive' : ''}">${rendered}</blockquote>`;
}

function promptCard(isFresh) {
  return `<section class="card padded prompt" aria-labelledby="prompt-title">
    <div class="card-heading"><h2 id="prompt-title">Task 2 prompt</h2>${isFresh ? '' : '<button class="link-button" type="button" data-action="edit-prompt" aria-expanded="false" aria-controls="prompt-editor">Change prompt</button>'}</div>
    <p id="prompt-text">${escapeHtml(isFresh ? freshPrompt() : state.prompt)}</p>
    ${isFresh ? '' : `<div id="prompt-editor" class="prompt-editor" hidden>
      <label class="sr-only" for="prompt-input">Custom Task 2 prompt</label>
      <textarea id="prompt-input" maxlength="2000">\n${escapeHtml(state.prompt)}</textarea>
      <p id="prompt-error" class="error" role="alert" hidden></p>
      <div class="button-row end">${actionButton('Use public transport prompt', 'restore-prompt')}${actionButton('Save prompt', 'save-prompt', { primary: true })}</div>
    </div>`}
  </section>`;
}

function timerCard(type) {
  const timer = state.timers[type];
  return `<section class="card padded timer-card" aria-labelledby="timer-heading">
    <h2 id="timer-heading">Writing timer</h2>
    <p class="timer-value" id="timer-value" role="timer" aria-label="Time remaining">${timerText(timer)}</p>
    <p class="subtle" id="timer-hint">${timerHint(timer)}</p>
    ${actionButton(timerButtonLabel(timer), 'timer', { className: 'timer-button', attributes: 'id="timer-button"' })}
  </section>`;
}

function writingScreen(isFresh = false) {
  const draft = isFresh ? state.freshDraft : state.essay;
  const demoAvailable = !isFresh || freshPrompt() === lesson.transferPrompt;
  const tip = state.submission?.assessment?.revision.transfer_tip;
  return `<div class="layout work-layout">
    <div class="stack">
      ${promptCard(isFresh)}
      <section class="card" aria-labelledby="essay-heading">
        <div class="card-heading editor-head"><h2 id="essay-heading"><label for="essay-input">Your essay</label></h2>${saveStatus()}</div>
        <textarea id="essay-input" class="essay-input" placeholder="Write your response here…" spellcheck="true" maxlength="16000" aria-describedby="word-min feedback-notice">\n${escapeHtml(draft)}</textarea>
        <div class="editor-foot">
          <div class="word-info"><span id="word-min">Minimum · <strong>250 words</strong></span><span><strong id="word-count">${wordCount(draft)}</strong> words</span></div>
          <div class="editor-actions">
            ${demoAvailable ? '<button class="link-button" type="button" data-action="load-essay">Load sample essay</button>' : ''}
            ${actionButton(isFresh ? 'Submit fresh attempt' : 'Get feedback', 'submit-essay', { primary: true, arrow: true })}
          </div>
        </div>
        <p id="feedback-notice" class="subtle feedback-notice" ${!state.liveFeedback && isSampleDraft(isFresh) ? 'hidden' : ''}>${state.liveFeedback ? 'Custom prompts and essays are sent to OpenAI when you request AI feedback.' : 'AI feedback for custom essays is currently unavailable. Your draft can still be saved.'}</p>
        <p id="essay-error" role="alert" class="error submission-error" hidden></p>
      </section>
    </div>
    <aside class="stack workspace-side" aria-label="Writing tools">
      ${timerCard(isFresh ? 'fresh' : 'original')}
      <section class="card padded guidance">
        <h2>${isFresh ? 'Skill to carry forward' : 'Before you submit'}</h2>
        ${isFresh && tip ? `<p class="subtle">${escapeHtml(tip)}</p>` : isFresh ? '<ol><li>Make a claim that answers the prompt.</li><li>Explain how or why it holds.</li><li>Support it with a specific example.</li></ol>' : '<ul><li>Address every part of the prompt.</li><li>State your position clearly.</li><li>Develop each main idea with a reason and an example.</li></ul>'}
      </section>
    </aside>
  </div>`;
}

function scoreCard(submission, isFresh = false) {
  const sampleBands = isFresh ? lesson.transferBands : lesson.originalBands;
  const scores = Object.entries(criteria).map(([key, name], index) => ({
    name,
    ...(submission.sample ? { band: sampleBands[index] } : submission.assessment[key]),
  }));
  const overall = Math.round(scores.reduce((sum, { band }) => sum + band, 0) / 2) / 2;
  return `<section class="card padded" aria-labelledby="score-heading">
    <div class="score-label"><h2 id="score-heading">${submission.sample ? 'Sample band' : 'Estimated Task 2 band'}</h2><strong class="overall">${overall.toFixed(1)}</strong></div>
    <dl class="score-list">${scores.map(({name, band, explanation}) => `<div><dt>${name}</dt><dd>${band.toFixed(1)}</dd>${explanation ? `<dd class="score-explanation">${escapeHtml(explanation)}</dd>` : ''}</div>`).join('')}</dl>
    <p class="subtle">${submission.sample ? 'Illustrative scores for this demo essay.' : 'AI practice estimates for this Task 2 essay.'}</p>
  </section>`;
}

function priorityCard(submission, headingId) {
  const target = submission.assessment.revision;
  return `<section class="card padded feedback-card" aria-labelledby="${headingId}">
    <span class="chip">${criteria[target.criterion]} · Paragraph ${target.paragraph}</span>
    <h2 class="feedback-title" id="${headingId}">${escapeHtml(target.title)}</h2>
    ${markedQuote(target.quote, target.quote)}
    <p>${escapeHtml(target.why)}</p>
    <div class="drill revision-target"><h3>Revision task</h3><p>${escapeHtml(target.task)}</p><p><strong>What to check</strong> ${escapeHtml(target.success_check)}</p></div>
  </section>`;
}

function savedFeedbackOffer(isFresh = false) {
  return `<section class="card padded guidance"><h2>AI feedback</h2>
    <p class="subtle">${state.liveFeedback ? 'Request estimates for this saved essay. The prompt and essay will be sent to OpenAI.' : 'Custom essay feedback is currently unavailable.'}</p>
    ${state.liveFeedback ? `<div class="button-row start drill">${actionButton('Assess saved essay', isFresh ? 'assess-fresh' : 'assess-original')}</div>` : ''}
  </section>`;
}

function feedbackScreen() {
  const { submission } = state;
  return `<div class="layout">
    <div class="stack">
      ${submission.assessment ? priorityCard(submission, 'feedback-title') : `<section class="card padded feedback-card" aria-labelledby="feedback-title">
        <span class="chip">Task Response</span>
        <h2 class="feedback-title" id="feedback-title">Develop one of your main ideas</h2>
        ${sampleSubmission()
          ? `${markedQuote(state.submission.paragraph, lesson.originalEvidence)}<p>${escapeHtml(lesson.originalFeedback)}</p>`
          : `${markedQuote(state.submission.paragraph, '')}<p>Read this paragraph as a self-review. Identify its main claim, then check whether the explanation and example support it.</p>`}
        <div class="drill"><h3>Revision task</h3><p>${sampleSubmission() ? escapeHtml(lesson.revisionTask) : 'State one claim, explain how or why it holds, and add a specific example that supports it.'}</p></div>
      </section>`}
      <div class="button-row">${actionButton('Back to essay', 'back')}${actionButton('Revise paragraph', 'start-revision', { primary: true, arrow: true })}</div>
    </div>
    <aside class="stack" aria-label="Assessment">
      ${submission.sample || submission.assessment ? scoreCard(submission) : savedFeedbackOffer()}
    </aside>
  </div>`;
}

function revisionScreen() {
  const checked = state.checkedRevision?.text === state.revision.trim();
  const exampleChecked = state.checkedRevision?.sample;
  const target = state.submission.assessment?.revision;
  return `<div class="layout">
    <div class="stack">
      <div class="compare">
        <section class="card padded"><h2>${target ? `Paragraph ${target.paragraph}` : 'Original paragraph'}</h2>${markedQuote(state.submission.paragraph, target?.quote || (sampleSubmission() ? lesson.originalEvidence : ''))}</section>
        <section class="card padded"><h2><label for="revision-input">Your revision</label></h2><textarea id="revision-input" spellcheck="true" maxlength="16000">\n${escapeHtml(state.revision)}</textarea>${saveStatus()}</section>
      </div>
      <div>
        <div class="button-row">
          ${sampleSubmission() ? actionButton('Load example revision', 'load-revision') : actionButton('Back to feedback', 'back')}
          ${actionButton('Check revision', 'check-revision', { primary: !checked })}
        </div>
        <p id="revision-error" role="alert" class="error" hidden></p>
      </div>
      <div class="stack" id="revision-results" ${checked ? '' : 'hidden'}>
        <section class="card padded revision-result" aria-labelledby="revision-result-title">
          <h2 id="revision-result-title" tabindex="-1">${exampleChecked ? 'Your example supports the claim' : 'Revision saved for self-review'}</h2>
          <p>${exampleChecked ? escapeHtml(lesson.revisionFeedback) : target ? escapeHtml(target.success_check) : 'Check your revision for a clear claim, a reason, and a specific example. Use those three moves again on the fresh prompt.'}</p>
          ${exampleChecked ? markedQuote(state.checkedRevision.text, lesson.revisionEvidence, true) : ''}
          ${sampleSubmission() ? `<details><summary>View model paragraph</summary>${markedQuote(lesson.modelParagraph, '')}</details>` : ''}
        </section>
        <div class="button-row end">${actionButton('Try a new prompt', 'open-transfer', { primary: true, arrow: true })}</div>
      </div>
    </div>
    <aside class="card padded guidance revision-target">
      <h2>${target ? 'Revision task' : 'Revision checklist'}</h2>
      ${target ? `<p class="subtle">${escapeHtml(target.task)}</p><p class="subtle"><strong>What to check</strong> ${escapeHtml(target.success_check)}</p>` : `<ol><li>Make one clear, relevant claim.</li><li>${sampleSubmission() ? 'Explain who would switch and why.' : 'Explain how or why your claim holds.'}</li><li>Use a specific example that supports the claim.</li></ol>`}
    </aside>
  </div>`;
}

function progressScreen() {
  const fresh = state.freshSubmission;
  const sample = fresh.sample;
  const coached = state.submission.assessment;
  const freshCoached = fresh.assessment;
  const exampleRevised = state.checkedRevision.sample;
  const reviewDate = state.reviewDueOn ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${state.reviewDueOn}T00:00:00Z`)) : null;
  return `<div class="layout">
    <div class="stack">
      <section class="card padded feedback-card" aria-labelledby="progress-heading">
        <span class="chip${sample || freshCoached ? '' : ' neutral'}">${sample ? (sampleSubmission() ? 'Demonstrated on a new prompt' : 'Sample fresh attempt') : freshCoached ? 'Fresh attempt assessed' : 'Fresh attempt ready for self-review'}</span>
        <h2 class="feedback-title" id="progress-heading">${coached ? escapeHtml(coached.revision.title) : 'Supporting a claim with an example'}</h2>
        <dl class="review-list">
          <div><dt class="review-number" aria-hidden="true">1</dt><dt>Original essay</dt><dd>${sampleSubmission() ? 'Needs practice · The pollution claim needed a clearer explanation.' : coached ? escapeHtml(coached.revision.why) : 'Submitted for self-review.'}</dd></div>
          <div><dt class="review-number" aria-hidden="true">2</dt><dt>Revision</dt><dd>${exampleRevised ? 'Improved in revision · The commuter example explains why traffic could fall.' : coached ? escapeHtml(coached.revision.success_check) : 'Saved · Compare your revision with the original.'}</dd></div>
          <div><dt class="review-number" aria-hidden="true">3</dt><dt>Fresh attempt</dt><dd>${sample ? escapeHtml(lesson.transferFeedback) : freshCoached ? 'Review the four estimates and the priority revision below.' : 'Review how well you applied your revision task to the new topic.'}</dd></div>
        </dl>
        ${sample ? markedQuote(state.freshSubmission.paragraph, lesson.transferEvidence, true) : ''}
      </section>
      ${freshCoached ? priorityCard(fresh, 'fresh-feedback-title') : ''}
      <div class="button-row">${actionButton('Back to fresh attempt', 'back')}${actionButton('Restart demo', 'open-reset', { primary: true })}</div>
    </div>
    <aside class="stack" aria-label="Writing history">
      ${sample || freshCoached ? scoreCard(fresh, true) : savedFeedbackOffer(true)}
      ${reviewDate ? `<section class="card padded"><h2>Next review</h2><time datetime="${escapeHtml(state.reviewDueOn)}">${escapeHtml(reviewDate)}</time></section>` : ''}
      <section class="card padded record"><h2>Writing history</h2>
        <details><summary>Original essay</summary><p class="record-text">${escapeHtml(state.submission.essay)}</p></details>
        <details><summary>Revised paragraph</summary><p class="record-text">${escapeHtml(state.checkedRevision.text)}</p></details>
        <details><summary>Fresh essay</summary><p class="record-text">${escapeHtml(state.freshSubmission.essay)}</p></details>
      </section>
    </aside>
  </div>`;
}

function render({ focus = false } = {}) {
  const { screen } = state;
  const mode = document.getElementById('feedback-mode');
  mode.textContent = state.liveFeedback ? 'AI feedback enabled' : 'Sample feedback';
  mode.hidden = false;
  const lastAvailable = availableScreen(state);
  navigation.innerHTML = screens.map(({ nav }, index) => {
    const done = index < lastAvailable || (index === 4 && state.freshSubmission);
    return `<li><button class="step${done ? ' is-done' : ''}" type="button" data-step="${index}" ${screen === index ? 'aria-current="step"' : ''} ${index > lastAvailable ? 'disabled' : ''}><span class="step-number" aria-hidden="true">${done && index !== screen ? '✓' : index + 1}</span><span>${nav}</span></button></li>`;
  }).join('');
  const complete = state.freshSubmission ? 5 : lastAvailable;
  document.getElementById('rail-progress').innerHTML = `<p class="rail-progress-label"><strong>Session progress</strong><span>${complete} of 5</span></p><div class="rail-progress-line" role="progressbar" aria-label="Session progress" aria-valuemin="0" aria-valuemax="5" aria-valuenow="${complete}">${screens.map((_, index) => `<span class="${index < complete ? 'filled' : ''}"></span>`).join('')}</div>`;
  const { title, intro } = screens[screen];
  const content = [writingScreen, feedbackScreen, revisionScreen, () => writingScreen(true), progressScreen][screen];
  workspace.innerHTML = `<div class="page-heading">
    <div><p class="eyebrow">Step ${screen + 1} of ${screens.length}</p><h1 tabindex="-1">${title}</h1><p class="intro">${intro}</p></div>
    <div class="paper-motif" aria-hidden="true"><span class="motif-sheet"></span><span class="motif-sheet motif-front"><i></i><i></i><i></i></span><span class="motif-star">✦</span><span class="motif-dot"></span></div>
  </div>${content()}`;
  if (focus) {
    window.scrollTo(0, 0);
    workspace.querySelector('h1').focus({ preventScroll: true });
  }
}

function goTo(index) {
  if (index < 0 || index > availableScreen(state) || state.screen === index) return;
  state.screen = index;
  saveInterface();
  render({ focus: true });
}

function timeRemaining(timer) {
  return timer.deadline ? Math.max(0, timer.deadline - Date.now()) : timer.remaining;
}

function timerText(timer) {
  const seconds = Math.ceil(timeRemaining(timer) / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function timerHint(timer) {
  if (!timeRemaining(timer)) return 'Time is up. You can still submit.';
  if (timer.deadline) return 'Timer running';
  return timer.remaining === fortyMinutes ? '40 minutes for Task 2' : 'Timer paused';
}

function timerButtonLabel(timer) {
  if (timer.deadline && timeRemaining(timer)) return 'Pause timer';
  if (timer.remaining === fortyMinutes) return 'Start timer';
  return timeRemaining(timer) ? 'Resume timer' : 'Restart timer';
}

function activeTimer() {
  return state.timers[state.screen === 3 ? 'fresh' : 'original'];
}

function pauseTimer(timer) {
  timer.remaining = timeRemaining(timer);
  timer.deadline = null;
}

function refreshTimers() {
  let expired = false;
  for (const timer of Object.values(state.timers)) {
    if (timer.deadline && timeRemaining(timer) === 0) {
      pauseTimer(timer);
      expired = true;
    }
  }
  if (expired) saveInterface();
  const label = document.getElementById('timer-value');
  if (!label) return;
  label.textContent = timerText(activeTimer());
  document.getElementById('timer-hint').textContent = timerHint(activeTimer());
  document.getElementById('timer-button').textContent = timerButtonLabel(activeTimer());
}

function toggleTimer() {
  const timer = activeTimer();
  if (timer.deadline && timeRemaining(timer)) {
    pauseTimer(timer);
  } else {
    timer.remaining = timeRemaining(timer) || fortyMinutes;
    timer.deadline = Date.now() + timer.remaining;
  }
  saveInterface();
  refreshTimers();
}

function showError(id, text) {
  const error = document.getElementById(id);
  error.textContent = text;
  error.hidden = !text;
}

function updateDraft(value) {
  state[state.screen === 3 ? 'freshDraft' : 'essay'] = value;
  document.getElementById('word-count').textContent = wordCount(value);
  showError('essay-error', '');
  refreshFeedbackNotice();
  saveDrafts();
}

async function submitEssay() {
  const editingPrompt = state.screen === 0 && !document.getElementById('prompt-editor').hidden;
  const prompt = (editingPrompt ? document.getElementById('prompt-input').value : state.prompt).trim();
  if (editingPrompt && !prompt) {
    commitPrompt(prompt);
    return;
  }
  const isFresh = state.screen === 3;
  const essay = (isFresh ? state.freshDraft : state.essay).trim();
  const count = wordCount(essay);
  if (count < 250) {
    const needed = 250 - count;
    showError('essay-error', `Add ${needed} more ${needed === 1 ? 'word' : 'words'} to reach the 250-word minimum.`);
    return;
  }
  if (isFresh) {
    changeSession('submit_fresh', { essay }, () => {
      pauseTimer(state.timers.fresh);
      goTo(4);
    }, 'essay-error');
    return;
  }
  const changed = state.submission?.essay !== essay || state.submission?.prompt !== prompt;
  if (!await confirmDiscard(discardDialog, originalDiscardMessage(state, lesson, prompt, essay))) return;
  if (editingPrompt) commitPrompt(prompt);
  changeSession('submit_original', { prompt, essay }, () => {
    pauseTimer(state.timers.original);
    if (changed) state.timers.fresh = newTimer();
    goTo(1);
  }, 'essay-error');
}

function commitPrompt(value) {
  const prompt = value.trim();
  if (!prompt) {
    showError('prompt-error', 'Enter a Task 2 prompt.');
    document.getElementById('prompt-input').focus();
    return false;
  }
  state.prompt = prompt;
  saveDrafts();
  refreshFeedbackNotice();
  document.getElementById('prompt-text').textContent = prompt;
  document.getElementById('prompt-text').hidden = false;
  document.getElementById('prompt-editor').hidden = true;
  const toggle = workspace.querySelector('[data-action="edit-prompt"]');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = 'Change prompt';
  return true;
}

function togglePrompt() {
  const editor = document.getElementById('prompt-editor');
  const opening = editor.hidden;
  editor.hidden = !opening;
  document.getElementById('prompt-text').hidden = opening;
  const toggle = workspace.querySelector('[data-action="edit-prompt"]');
  toggle.setAttribute('aria-expanded', String(opening));
  toggle.textContent = opening ? 'Cancel change' : 'Change prompt';
  if (opening) {
    const input = document.getElementById('prompt-input');
    input.value = state.prompt;
    showError('prompt-error', '');
    input.focus();
  }
}

function startRevision() {
  if (state.revisionStarted) goTo(2);
  else changeSession('start_revision', {}, () => goTo(2));
}

function updateRevision(value) {
  state.revision = value;
  document.getElementById('revision-results').hidden = state.checkedRevision?.text !== value.trim();
  showError('revision-error', '');
  saveDrafts();
}

async function checkRevision() {
  const revision = state.revision.trim();
  if (!revision || revision === state.submission.paragraph.trim()) {
    showError('revision-error', 'Change the paragraph before checking your revision.');
    return;
  }
  if (!await confirmDiscard(discardDialog, revisionDiscardMessage(state, revision))) return;
  changeSession('check_revision', { revision }, () => {
    render();
    document.getElementById('revision-result-title').focus();
  }, 'revision-error');
}

const handlers = {
  'open-reset': () => resetDialog.showModal(),
  reset: () => {
    resetDialog.close();
    changeSession('reset', {}, () => {
      state.screen = 0;
      state.timers = newTimers();
      saveInterface();
      render({ focus: true });
    });
  },
  back: () => goTo(state.screen - 1),
  timer: toggleTimer,
  'edit-prompt': togglePrompt,
  'save-prompt': () => {
    if (commitPrompt(document.getElementById('prompt-input').value)) workspace.querySelector('[data-action="edit-prompt"]').focus();
  },
  'restore-prompt': () => {
    commitPrompt(lesson.originalPrompt);
    workspace.querySelector('[data-action="edit-prompt"]').focus();
  },
  'load-essay': () => {
    if (state.screen === 0) commitPrompt(lesson.originalPrompt);
    const input = document.getElementById('essay-input');
    input.value = state.screen === 3 ? lesson.transferEssay : lesson.originalEssay;
    input.scrollTop = 0;
    updateDraft(input.value);
  },
  'submit-essay': submitEssay,
  'assess-original': () => changeSession('assess_saved', { fresh: false }, () => render({ focus: true })),
  'assess-fresh': () => changeSession('assess_saved', { fresh: true }, () => render({ focus: true })),
  'start-revision': startRevision,
  'load-revision': () => {
    document.getElementById('revision-input').value = lesson.exampleRevision;
    updateRevision(lesson.exampleRevision);
  },
  'check-revision': checkRevision,
  'open-transfer': () => goTo(3),
};

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled || busy || !state) return;
  if (button.hasAttribute('data-step')) goTo(Number(button.dataset.step));
  handlers[button.dataset.action]?.();
});

workspace.addEventListener('input', event => {
  if (event.target.id === 'essay-input') updateDraft(event.target.value);
  if (event.target.id === 'revision-input') updateRevision(event.target.value);
});

try {
  const connection = await openCoach(lessonSlug);
  lesson = connection.lesson;
  sendAction = connection.send;
  state = { ...connection.session.state, ...loadInterface(connection.session), reviewDueOn: connection.session.reviewDueOn, liveFeedback: connection.session.liveFeedback };
  savedDrafts = draftValues(connection.session.state);
  let storage;
  try { storage = localStorage; } catch { /* Storage is optional. */ }
  recovery = createDraftRecovery(storage, `writing-coach-unsaved:${lessonSlug}`, `${Date.now()}:${Math.random()}`);
  render();
  const names = { prompt: 'prompt', essay: 'original essay', revision: 'revision', freshDraft: 'fresh draft' };
  const restored = await restoreDrafts(recovery, savedDrafts, edits => confirmDiscard(
    recoveryDialog,
    `This device has unsaved text for: ${Object.keys(edits).map(field => names[field]).join(', ')}. Restore it in place of the corresponding saved text?`
  ));
  if (restored) {
    Object.assign(state, restored.drafts);
    render();
    // Saving is explicitly approved. A second conflict must retain the restored text.
    await changeSession('save_drafts', { drafts: restored.drafts }, () => {
      recovery.clear(restored.record);
      render();
    });
  }
  refreshTimers();
  setInterval(refreshTimers, 250);
} catch (error) {
  workspace.innerHTML = '<h1>Unable to load the Writing Coach</h1><p><a href="">Reload the lesson</a></p>';
  displayError(error.message);
}
