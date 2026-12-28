mod assessment;
mod coach;

use askama::Template;
use assessment::{GradeError, Grader};
use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::get,
    Json, Router,
};
use coach::{Action, Lesson, Practice, Review};
use serde::{Deserialize, Serialize};
use sqlx::{postgres::PgPoolOptions, types::Json as DbJson, PgPool};
use std::{
    collections::HashSet,
    env,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

const LESSON_SLUG: &str = "band-6-8-writing";
const LESSON_TITLE: &str = "IELTS Writing Coach · Band 6–8";
const SESSION_COOKIE: &str = "writing_coach_session";

#[derive(Clone)]
struct App {
    pool: PgPool,
    secure_cookie: bool,
    grader: Option<Grader>,
    assessments: AssessmentGuards,
}

type AssessmentKey = (Uuid, String);

#[derive(Clone, Default)]
struct AssessmentGuards(Arc<Mutex<HashSet<AssessmentKey>>>);

struct AssessmentGuard {
    guards: AssessmentGuards,
    key: AssessmentKey,
}

impl AssessmentGuards {
    fn claim(&self, id: Uuid, slug: &str) -> Result<AssessmentGuard, ApiError> {
        let key = (id, slug.to_owned());
        if !self
            .0
            .lock()
            .expect("assessment guards")
            .insert(key.clone())
        {
            return Err(ApiError(StatusCode::CONFLICT, "An assessment is already in progress for this session. Try again when it finishes.".into()));
        }
        Ok(AssessmentGuard {
            guards: self.clone(),
            key,
        })
    }
}

impl Drop for AssessmentGuard {
    fn drop(&mut self) {
        self.guards
            .0
            .lock()
            .expect("assessment guards")
            .remove(&self.key);
    }
}

#[derive(Template)]
#[template(path = "coach.html")]
struct CoachPage<'a> {
    title: &'a str,
    slug: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionView {
    version: i64,
    state: Practice,
    review_due_on: Option<String>,
    live_feedback: bool,
}

#[derive(Deserialize)]
struct SessionAction {
    version: i64,
    #[serde(flatten)]
    action: Action,
}

#[derive(Debug)]
struct ApiError(StatusCode, String);

impl ApiError {
    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("Writing Coach request failed: {error}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The Writing Coach could not complete the request.".into(),
        )
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
    }
}

impl From<GradeError> for ApiError {
    fn from(error: GradeError) -> Self {
        eprintln!("Essay feedback request failed: {error:?}");
        let (status, message) = match error {
            GradeError::Busy | GradeError::Provider(StatusCode::TOO_MANY_REQUESTS) => (StatusCode::TOO_MANY_REQUESTS, "Essay feedback is busy. Try again shortly."),
            GradeError::Timeout => (StatusCode::GATEWAY_TIMEOUT, "Essay feedback timed out. Try again."),
            GradeError::Refused => (StatusCode::UNPROCESSABLE_ENTITY, "The feedback service could not assess this essay. Review the submitted prompt and text before trying again."),
            GradeError::InvalidResponse | GradeError::UnmatchedQuote => (StatusCode::BAD_GATEWAY, "The feedback service did not return a usable assessment. Try again."),
            GradeError::Provider(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => (StatusCode::SERVICE_UNAVAILABLE, "Essay feedback is unavailable. Check the server's OpenAI credentials and model access."),
            GradeError::Unavailable | GradeError::Provider(_) => (StatusCode::BAD_GATEWAY, "The essay feedback service is unavailable. Try again shortly."),
        };
        Self(status, message.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({ "message": self.1 }))).into_response()
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let database_url =
        env::var("DATABASE_URL").map_err(|_| "Set DATABASE_URL to a PostgreSQL connection URL.")?;
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .connect(&database_url)
        .await?;
    sqlx::migrate!().run(&pool).await?;

    let lesson: Lesson = serde_json::from_str(include_str!("../content/writing-coach.json"))?;
    upsert_lesson(&pool, LESSON_SLUG, LESSON_TITLE, &lesson).await?;

    let app = Router::new()
        .route("/", get(home))
        .route("/lessons/{slug}", get(lesson_page))
        .route("/api/lessons/{slug}", get(lesson_content))
        .route(
            "/api/lessons/{slug}/session",
            get(get_session).post(update_session),
        )
        .route("/static/coach.css", get(stylesheet))
        .route("/static/coach.mjs", get(coach_script))
        .route("/static/api.mjs", get(api_script))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .with_state(App {
            pool,
            secure_cookie: env::var("COACH_SECURE_COOKIE").is_ok_and(|value| value == "true"),
            grader: Grader::from_env()?,
            assessments: AssessmentGuards::default(),
        });

    let address = env::var("COACH_ADDR").unwrap_or_else(|_| "127.0.0.1:3000".into());
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!(
        "Writing Coach listening on http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, app).await?;
    Ok(())
}

async fn upsert_lesson(
    pool: &PgPool,
    slug: &str,
    title: &str,
    lesson: &Lesson,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO lessons (slug, title, content) VALUES ($1, $2, $3) ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title, content = EXCLUDED.content")
        .bind(slug)
        .bind(title)
        .bind(DbJson(lesson))
        .execute(pool)
        .await?;
    Ok(())
}

async fn home(State(app): State<App>) -> Result<Html<String>, ApiError> {
    render_lesson(&app.pool, LESSON_SLUG).await
}

async fn lesson_page(
    State(app): State<App>,
    Path(slug): Path<String>,
) -> Result<Html<String>, ApiError> {
    render_lesson(&app.pool, &slug).await
}

async fn render_lesson(pool: &PgPool, slug: &str) -> Result<Html<String>, ApiError> {
    let title: String = sqlx::query_scalar("SELECT title FROM lessons WHERE slug = $1")
        .bind(slug)
        .fetch_optional(pool)
        .await?
        .ok_or_else(unknown_lesson)?;
    let html = CoachPage {
        title: &title,
        slug,
    }
    .render()
    .map_err(ApiError::internal)?;
    Ok(Html(html))
}

async fn stylesheet() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("../static/coach.css"),
    )
}

async fn coach_script() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../static/coach.mjs"),
    )
}

async fn api_script() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../static/api.mjs"),
    )
}

fn unknown_lesson() -> ApiError {
    ApiError(
        StatusCode::NOT_FOUND,
        "This lesson could not be found.".into(),
    )
}

async fn read_lesson(pool: &PgPool, slug: &str) -> Result<Lesson, ApiError> {
    let DbJson(lesson) =
        sqlx::query_scalar::<_, DbJson<Lesson>>("SELECT content FROM lessons WHERE slug = $1")
            .bind(slug)
            .fetch_optional(pool)
            .await?
            .ok_or_else(unknown_lesson)?;
    Ok(lesson)
}

async fn lesson_content(
    State(app): State<App>,
    Path(slug): Path<String>,
) -> Result<Json<Lesson>, ApiError> {
    Ok(Json(read_lesson(&app.pool, &slug).await?))
}

fn session_id(headers: &HeaderMap) -> Option<Uuid> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|cookie| {
            let (name, value) = cookie.trim().split_once('=')?;
            if name == SESSION_COOKIE {
                Uuid::parse_str(value).ok()
            } else {
                None
            }
        })
}

async fn get_session(
    State(app): State<App>,
    Path(slug): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let existing_id = session_id(&headers);
    let id = existing_id.unwrap_or_else(Uuid::new_v4);
    let select = "SELECT ps.version, ps.state, rs.due_on::text FROM practice_sessions ps
        LEFT JOIN review_schedules rs ON (rs.session_id, rs.lesson_slug) = (ps.id, ps.lesson_slug)
        WHERE ps.id = $1 AND ps.lesson_slug = $2";
    let mut row = sqlx::query_as::<_, (i64, DbJson<Practice>, Option<String>)>(select)
        .bind(id)
        .bind(&slug)
        .fetch_optional(&app.pool)
        .await?;
    if row.is_none() {
        let lesson = read_lesson(&app.pool, &slug).await?;
        sqlx::query("INSERT INTO practice_sessions (id, lesson_slug, state) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
            .bind(id)
            .bind(&slug)
            .bind(DbJson(Practice::new(&lesson)))
            .execute(&app.pool)
            .await?;
        row = sqlx::query_as(select)
            .bind(id)
            .bind(&slug)
            .fetch_optional(&app.pool)
            .await?;
    }

    let (version, DbJson(state), review_due_on) =
        row.ok_or_else(|| ApiError::internal("practice session disappeared"))?;
    let mut response = session_response(SessionView {
        version,
        state,
        review_due_on,
        live_feedback: app.grader.is_some(),
    });
    if existing_id.is_none() {
        let secure = if app.secure_cookie { "; Secure" } else { "" };
        let cookie = format!(
            "{SESSION_COOKIE}={id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000{secure}"
        );
        let value = HeaderValue::from_str(&cookie).map_err(ApiError::internal)?;
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    Ok(response)
}

fn session_response(view: SessionView) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(view)).into_response()
}

async fn update_session(
    State(app): State<App>,
    Path(slug): Path<String>,
    headers: HeaderMap,
    Json(request): Json<SessionAction>,
) -> Result<Response, ApiError> {
    let id = session_id(&headers).ok_or_else(|| {
        ApiError(
            StatusCode::UNAUTHORIZED,
            "Reload to start a writing session.".into(),
        )
    })?;
    let original = matches!(
        &request.action,
        Action::SubmitOriginal { .. } | Action::AssessSaved { fresh: false }
    );
    let fresh = matches!(
        &request.action,
        Action::SubmitFresh { .. } | Action::AssessSaved { fresh: true }
    );
    // Claim before reading the version; hold through commit, not inside a transaction.
    // Dropping the handler future (including cancellation) releases the claim.
    let _assessment_guard = if original || fresh {
        Some(app.assessments.claim(id, &slug)?)
    } else {
        None
    };
    let lesson = read_lesson(&app.pool, &slug).await?;
    let (version, DbJson(mut state)): (i64, DbJson<Practice>) = sqlx::query_as(
        "SELECT version, state FROM practice_sessions WHERE id = $1 AND lesson_slug = $2",
    )
    .bind(id)
    .bind(&slug)
    .fetch_optional(&app.pool)
    .await?
    .ok_or_else(|| {
        ApiError(
            StatusCode::UNAUTHORIZED,
            "Reload to start a writing session.".into(),
        )
    })?;

    if request.version != version {
        return Err(version_conflict());
    }
    let change = state
        .apply(request.action, &lesson)
        .map_err(|message| ApiError(StatusCode::UNPROCESSABLE_ENTITY, message))?;

    if original || fresh {
        let keep_revision_target = original && state.revision_started;
        let submission = if original {
            &mut state.submission
        } else {
            &mut state.fresh_submission
        };
        if let Some(submission) = submission
            .as_mut()
            .filter(|submitted| !submitted.sample && submitted.assessment.is_none())
        {
            let grader = app.grader.as_ref().ok_or_else(|| ApiError(StatusCode::SERVICE_UNAVAILABLE, "AI feedback for custom essays needs an OpenAI API key configured on the server.".into()))?;
            let paragraphs: Vec<_> = coach::essay_paragraphs(&submission.essay).collect();
            let fixed_paragraph = if keep_revision_target {
                paragraphs
                    .iter()
                    .position(|paragraph| *paragraph == submission.paragraph)
                    .map(|index| index + 1)
            } else {
                None
            };
            let assessment = grader
                .assess(&submission.prompt, &paragraphs, fixed_paragraph)
                .await?;
            submission.paragraph = paragraphs[assessment.revision.paragraph - 1].into();
            submission.assessment = Some(assessment);
        }
    }

    let mut tx = app.pool.begin().await?;
    let next_version = version + 1;
    let updated = sqlx::query("UPDATE practice_sessions SET version = $4, state = $5, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND lesson_slug = $2 AND version = $3")
        .bind(id).bind(&slug).bind(version).bind(next_version).bind(DbJson(&state)).execute(&mut *tx).await?;
    if updated.rows_affected() != 1 {
        return Err(version_conflict());
    }
    if change.clear_attempts {
        sqlx::query("DELETE FROM writing_attempts WHERE session_id = $1 AND lesson_slug = $2")
            .bind(id)
            .bind(&slug)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(attempt) = change.attempt {
        sqlx::query("INSERT INTO writing_attempts (session_id, lesson_slug, session_version, stage, prompt, response, sample) VALUES ($1, $2, $3, $4, $5, $6, $7)")
            .bind(id).bind(&slug).bind(next_version).bind(attempt.stage).bind(attempt.prompt)
            .bind(attempt.response).bind(attempt.sample).execute(&mut *tx).await?;
    }
    match change.review {
        Review::Unchanged => (),
        Review::Clear => {
            sqlx::query("DELETE FROM review_schedules WHERE session_id = $1 AND lesson_slug = $2")
                .bind(id)
                .bind(&slug)
                .execute(&mut *tx)
                .await?;
        }
        Review::InDays(days) => {
            sqlx::query("INSERT INTO review_schedules (session_id, lesson_slug, due_on) VALUES ($1, $2, CURRENT_DATE + $3::int) ON CONFLICT (session_id, lesson_slug) DO UPDATE SET due_on = EXCLUDED.due_on")
                .bind(id).bind(&slug).bind(days).execute(&mut *tx).await?;
        }
    }

    let review_due_on = sqlx::query_scalar::<_, String>(
        "SELECT due_on::text FROM review_schedules WHERE session_id = $1 AND lesson_slug = $2",
    )
    .bind(id)
    .bind(&slug)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(session_response(SessionView {
        version: next_version,
        state,
        review_due_on,
        live_feedback: app.grader.is_some(),
    }))
}

fn version_conflict() -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "This session changed in another tab. Reload it before saving again.".into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires the Writing Coach development database"]
    async fn persists_custom_feedback_and_opens_the_target_paragraph() {
        let pool = PgPoolOptions::new()
            .connect(&env::var("DATABASE_URL").unwrap())
            .await
            .unwrap();
        let lesson = read_lesson(&pool, LESSON_SLUG).await.unwrap();
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO practice_sessions (id, lesson_slug, state) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(LESSON_SLUG)
            .bind(DbJson(Practice::new(&lesson)))
            .execute(&pool)
            .await
            .unwrap();
        let app = App {
            pool: pool.clone(),
            secure_cookie: false,
            grader: Some(assessment::tests::mock_grader().await),
            assessments: AssessmentGuards::default(),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("{SESSION_COOKIE}={id}")).unwrap(),
        );
        let essay = lesson
            .original_essay
            .replace("I mostly agree", "I firmly agree");
        let expected = coach::essay_paragraphs(&essay).last().unwrap();
        let response = update_session(
            State(app.clone()),
            Path(LESSON_SLUG.into()),
            headers.clone(),
            Json(SessionAction {
                version: 0,
                action: Action::SubmitOriginal {
                    prompt: lesson.original_prompt.clone(),
                    essay: essay.clone(),
                },
            }),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        update_session(
            State(app.clone()),
            Path(LESSON_SLUG.into()),
            headers.clone(),
            Json(SessionAction {
                version: 1,
                action: Action::StartRevision,
            }),
        )
        .await
        .unwrap();
        let response = get_session(State(app), Path(LESSON_SLUG.into()), headers)
            .await
            .unwrap();
        let body = axum::body::to_bytes(response.into_body(), 256 * 1024)
            .await
            .unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(saved["state"]["revision"], expected);
        assert_eq!(
            saved["state"]["submission"]["assessment"]["task_response"]["band"],
            6
        );
        assert_eq!(
            saved["state"]["submission"]["assessment"]["revision"]["paragraph"],
            coach::essay_paragraphs(&essay).count()
        );
        sqlx::query("DELETE FROM practice_sessions WHERE id = $1 AND lesson_slug = $2")
            .bind(id)
            .bind(LESSON_SLUG)
            .execute(&pool)
            .await
            .unwrap();
    }
    #[tokio::test]
    async fn assessment_claims_are_scoped_and_released_on_cancellation() {
        let guards = AssessmentGuards::default();
        let id = Uuid::new_v4();
        let claim = guards.claim(id, "first").unwrap();
        assert!(matches!(
            guards.claim(id, "first"),
            Err(ApiError(StatusCode::CONFLICT, _))
        ));
        assert!(guards.claim(id, "second").is_ok());
        assert!(guards.claim(Uuid::new_v4(), "first").is_ok());
        drop(claim);
        let claim = guards.claim(id, "first").unwrap();
        let (entered, ready) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let _claim = claim;
            entered.send(()).unwrap();
            std::future::pending::<()>().await;
        });
        ready.await.unwrap();
        assert!(guards.claim(id, "first").is_err());
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(guards.claim(id, "first").is_ok());
    }

    #[tokio::test]
    #[ignore = "requires the Writing Coach development database"]
    async fn simultaneous_submissions_make_one_call_and_failed_or_cancelled_requests_can_retry() {
        let pool = PgPoolOptions::new()
            .connect(&env::var("DATABASE_URL").unwrap())
            .await
            .unwrap();
        let lesson = read_lesson(&pool, LESSON_SLUG).await.unwrap();
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO practice_sessions (id, lesson_slug, state) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(LESSON_SLUG)
            .bind(DbJson(Practice::new(&lesson)))
            .execute(&pool)
            .await
            .unwrap();
        let (grader, arrived, release, calls) = assessment::tests::gated_grader().await;
        let app = App {
            pool: pool.clone(),
            secure_cookie: false,
            grader: Some(grader),
            assessments: AssessmentGuards::default(),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("{SESSION_COOKIE}={id}")).unwrap(),
        );
        let request = || SessionAction {
            version: 0,
            action: Action::SubmitOriginal {
                prompt: lesson.original_prompt.clone(),
                essay: format!("{} Indeed.", lesson.original_essay),
            },
        };
        let submit = || {
            tokio::spawn(update_session(
                State(app.clone()),
                Path(LESSON_SLUG.into()),
                headers.clone(),
                Json(request()),
            ))
        };
        let first = submit();
        arrived.acquire().await.unwrap().forget();
        let (second, third) = tokio::join!(submit(), submit());
        for response in [second.unwrap(), third.unwrap()] {
            assert!(matches!(response, Err(ApiError(StatusCode::CONFLICT, _))));
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        // The first provider response fails. The next attempt is cancelled while grading.
        release.add_permits(1);
        assert!(first.await.unwrap().is_err());
        // Exercise actual HTTP disconnect, not just aborting a handler task.
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = Router::new()
            .route(
                "/api/lessons/{slug}/session",
                get(get_session).post(update_session),
            )
            .with_state(app.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let body = serde_json::json!({
            "version": 0, "action": "submit_original",
            "prompt": lesson.original_prompt, "essay": format!("{} Indeed.", lesson.original_essay)
        })
        .to_string();
        let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
        client.write_all(format!(
            "POST /api/lessons/{LESSON_SLUG}/session HTTP/1.1\r\nHost: {address}\r\nCookie: {SESSION_COOKIE}={id}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()
        ).as_bytes()).await.unwrap();
        arrived.acquire().await.unwrap().forget();
        drop(client);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while app.assessments.claim(id, LESSON_SLUG).is_err() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("disconnect must release assessment guard");
        server.abort();
        release.add_permits(1);
        let retry = submit();
        arrived.acquire().await.unwrap().forget();
        release.add_permits(1);
        assert_eq!(retry.await.unwrap().unwrap().status(), StatusCode::OK);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
        sqlx::query("DELETE FROM practice_sessions WHERE id = $1 AND lesson_slug = $2")
            .bind(id)
            .bind(LESSON_SLUG)
            .execute(&pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires the Writing Coach development database"]
    async fn upserting_lesson_updates_content_without_changing_session() {
        let pool = PgPoolOptions::new()
            .connect(&env::var("DATABASE_URL").unwrap())
            .await
            .unwrap();
        let slug = format!("test-{}", Uuid::new_v4());
        let mut lesson: Lesson =
            serde_json::from_str(include_str!("../content/writing-coach.json")).unwrap();
        upsert_lesson(&pool, &slug, "First title", &lesson)
            .await
            .unwrap();
        let id = Uuid::new_v4();
        let practice = Practice::new(&lesson);
        sqlx::query("INSERT INTO practice_sessions (id, lesson_slug, version, state) VALUES ($1, $2, 7, $3)")
            .bind(id).bind(&slug).bind(DbJson(&practice)).execute(&pool).await.unwrap();
        lesson.original_prompt = "Updated content".into();
        upsert_lesson(&pool, &slug, "New title", &lesson)
            .await
            .unwrap();
        let title: String = sqlx::query_scalar("SELECT title FROM lessons WHERE slug = $1")
            .bind(&slug)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(title, "New title");
        assert_eq!(
            read_lesson(&pool, &slug).await.unwrap().original_prompt,
            "Updated content"
        );
        let (version, DbJson(saved)): (i64, DbJson<Practice>) = sqlx::query_as(
            "SELECT version, state FROM practice_sessions WHERE id = $1 AND lesson_slug = $2",
        )
        .bind(id)
        .bind(&slug)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(version, 7);
        assert_eq!(
            serde_json::to_value(saved).unwrap(),
            serde_json::to_value(practice).unwrap()
        );
        sqlx::query("DELETE FROM practice_sessions WHERE id = $1 AND lesson_slug = $2")
            .bind(id)
            .bind(&slug)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM lessons WHERE slug = $1")
            .bind(&slug)
            .execute(&pool)
            .await
            .unwrap();
    }
}
