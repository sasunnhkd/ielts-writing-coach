# IELTS Writing Coach

The Writing Coach takes learners through a Task 2 essay, targeted feedback, a paragraph revision, a new prompt, and a progress review. Start with the preloaded public transport essay and select **Get feedback**. Use **Load example revision** and **Load sample essay** on the later screens to complete the demonstration.

## Run locally

Use Rust 1.85 or later and a PostgreSQL database the app can migrate. Set `DATABASE_URL` and run the server.

```sh
export DATABASE_URL='postgresql://coach_user:your_password@localhost/writing_coach'
cargo run --locked
```

If PostgreSQL uses peer authentication in Debian WSL and your Linux user owns the database, use its local socket.

```sh
export DATABASE_URL="postgresql://$(id -un)@localhost/writing_coach?host=/var/run/postgresql"
cargo run --locked
```

Open [http://localhost:3000](http://localhost:3000). The server applies the SQLx migration and seeds the lesson on first startup. `COACH_ADDR` overrides the default bind address, `127.0.0.1:3000`. If serving behind HTTPS, set `COACH_SECURE_COOKIE=true`.

## Enable AI feedback for custom essays

Create an [OpenAI project API key](https://platform.openai.com/api-keys) and set `OPENAI_API_KEY` in the server environment before starting the app. In Bash, this prompts for the key without echoing it or putting it in the command history.

```bash
read -rsp 'OpenAI API key: ' OPENAI_API_KEY; echo
export OPENAI_API_KEY
cargo run --locked
```

`OPENAI_MODEL` optionally overrides the default `gpt-5.4-mini`. Choose a model that supports Structured Outputs on the Responses API. API usage is billed separately from ChatGPT. Keep the key on the server.

Clicking **Get feedback** for a custom essay sends its prompt and text to the OpenAI Responses API with `store: false`. The app saves the assessment to the learner's PostgreSQL session. The two sample essays use built-in feedback and require no key. If feedback is unavailable, the essay stays in the editor and can be submitted again.

## How it works

- Axum serves the Askama page, lesson content, and practice-session API. The HTML uses vanilla JavaScript modules and CSS.
- PostgreSQL stores lesson content, anonymous practice sessions, saved drafts, submitted attempts, and review dates. The browser cookie reconnects the learner to their session. The active screen and timers use browser storage.
- The backend checks the 250-word minimum and returns a practice estimate and an explanation for each of the four [IELTS Task 2 criteria](https://ielts.org/take-a-test/preparation-resources/writing-test-resources/). It validates the priority quote against the essay and opens that paragraph in the revision editor. The revision itself uses the suggested success check for guided self-review.
- The review date is one day after a checked revision or a custom fresh attempt, and seven days after the successful sample transfer attempt.

The earlier `index.html` remains available as the offline walkthrough. Use the Axum URL for server-backed practice and persistence.
