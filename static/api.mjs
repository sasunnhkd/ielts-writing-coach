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
