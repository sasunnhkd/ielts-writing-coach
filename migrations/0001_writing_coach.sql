CREATE TABLE lessons (
    slug TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    content JSONB NOT NULL
);

CREATE TABLE practice_sessions (
    id UUID NOT NULL,
    lesson_slug TEXT NOT NULL REFERENCES lessons (slug),
    version BIGINT NOT NULL DEFAULT 0,
    state JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, lesson_slug)
);

CREATE TABLE writing_attempts (
    session_id UUID NOT NULL,
    lesson_slug TEXT NOT NULL,
    session_version BIGINT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('original', 'revision', 'fresh')),
    prompt TEXT NOT NULL,
    response TEXT NOT NULL,
    sample BOOLEAN NOT NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, lesson_slug, session_version),
    FOREIGN KEY (session_id, lesson_slug) REFERENCES practice_sessions (id, lesson_slug) ON DELETE CASCADE
);

CREATE TABLE review_schedules (
    session_id UUID NOT NULL,
    lesson_slug TEXT NOT NULL,
    due_on DATE NOT NULL,
    PRIMARY KEY (session_id, lesson_slug),
    FOREIGN KEY (session_id, lesson_slug) REFERENCES practice_sessions (id, lesson_slug) ON DELETE CASCADE
);
