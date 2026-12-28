use crate::assessment::Assessment;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lesson {
    pub original_prompt: String,
    pub transfer_prompt: String,
    pub alternate_prompt: String,
    pub original_paragraph: String,
    pub original_essay: String,
    pub example_revision: String,
    pub model_paragraph: String,
    pub transfer_paragraph: String,
    pub transfer_essay: String,
    pub original_evidence: String,
    pub original_feedback: String,
    pub revision_task: String,
    pub revision_feedback: String,
    pub revision_evidence: String,
    pub transfer_feedback: String,
    pub transfer_evidence: String,
    pub original_bands: [u8; 4],
    pub transfer_bands: [u8; 4],
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Drafts {
    pub prompt: String,
    pub essay: String,
    pub revision: String,
    pub fresh_draft: String,
}

#[derive(Deserialize, Serialize)]
pub struct Submission {
    pub prompt: String,
    pub essay: String,
    pub paragraph: String,
    pub sample: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assessment: Option<Assessment>,
}

#[derive(Deserialize, Serialize)]
pub struct CheckedRevision {
    pub text: String,
    pub sample: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Practice {
    #[serde(flatten)]
    pub drafts: Drafts,
    pub submission: Option<Submission>,
    pub revision_started: bool,
    pub checked_revision: Option<CheckedRevision>,
    pub fresh_submission: Option<Submission>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Action {
    SaveDrafts { drafts: Drafts },
    SubmitOriginal { prompt: String, essay: String },
    StartRevision,
    CheckRevision { revision: String },
    SubmitFresh { essay: String },
    AssessSaved { fresh: bool },
    Reset,
}

pub struct Attempt {
    pub stage: &'static str,
    pub prompt: String,
    pub response: String,
    pub sample: bool,
}

pub enum Review {
    Unchanged,
    Clear,
    InDays(i32),
}

pub struct Change {
    pub attempt: Option<Attempt>,
    pub review: Review,
    pub clear_attempts: bool,
}

impl Default for Change {
    fn default() -> Self {
        Self {
            attempt: None,
            review: Review::Unchanged,
            clear_attempts: false,
        }
    }
}

impl Practice {
    pub fn new(lesson: &Lesson) -> Self {
        Self {
            drafts: Drafts {
                prompt: lesson.original_prompt.clone(),
                essay: lesson.original_essay.clone(),
                revision: String::new(),
                fresh_draft: String::new(),
            },
            submission: None,
            revision_started: false,
            checked_revision: None,
            fresh_submission: None,
        }
    }

    pub fn apply(&mut self, action: Action, lesson: &Lesson) -> Result<Change, String> {
        match action {
            Action::SaveDrafts { drafts } => self.save_drafts(drafts),
            Action::SubmitOriginal { prompt, essay } => self.submit_original(prompt, essay, lesson),
            Action::StartRevision => {
                let original = self
                    .submission
                    .as_ref()
                    .ok_or("Submit the original essay first.")?;
                if !self.revision_started {
                    self.drafts.revision = original.paragraph.clone();
                    self.revision_started = true;
                }
                Ok(Change::default())
            }
            Action::CheckRevision { revision } => self.check_revision(revision, lesson),
            Action::SubmitFresh { essay } => self.submit_fresh(essay, lesson),
            Action::AssessSaved { fresh } => {
                let submission = if fresh {
                    &self.fresh_submission
                } else {
                    &self.submission
                };
                submission.as_ref().ok_or("Submit the essay first.")?;
                Ok(Change::default())
            }
            Action::Reset => {
                *self = Self::new(lesson);
                Ok(Change {
                    review: Review::Clear,
                    clear_attempts: true,
                    ..Change::default()
                })
            }
        }
    }

    fn save_drafts(&mut self, drafts: Drafts) -> Result<Change, String> {
        check_length(&drafts.prompt, 2_000, "prompt")?;
        check_length(&drafts.essay, 16_000, "essay")?;
        check_length(&drafts.revision, 16_000, "revision")?;
        check_length(&drafts.fresh_draft, 16_000, "fresh essay")?;
        if drafts.prompt.trim().is_empty() {
            return Err("Enter a Task 2 prompt.".into());
        }
        self.drafts = drafts;
        Ok(Change::default())
    }

    fn submit_original(
        &mut self,
        prompt: String,
        essay: String,
        lesson: &Lesson,
    ) -> Result<Change, String> {
        let prompt = normalized(&prompt);
        if prompt.is_empty() {
            return Err("Enter a Task 2 prompt.".into());
        }
        check_length(&prompt, 2_000, "prompt")?;
        let essay = checked_essay(&essay)?;
        self.drafts.prompt.clone_from(&prompt);
        self.drafts.essay.clone_from(&essay);
        if self
            .submission
            .as_ref()
            .is_some_and(|original| original.essay == essay && original.prompt == prompt)
        {
            return Ok(Change::default());
        }

        let sample = prompt == lesson.original_prompt && essay == lesson.original_essay;
        self.revision_started = false;
        self.drafts.revision.clear();
        let previous_fresh_prompt = self
            .fresh_submission
            .as_ref()
            .map(|fresh| fresh.prompt.as_str())
            .or_else(|| {
                self.submission
                    .as_ref()
                    .map(|original| fresh_prompt(&original.prompt, lesson))
            });
        if previous_fresh_prompt.is_some_and(|previous| previous != fresh_prompt(&prompt, lesson)) {
            self.drafts.fresh_draft.clear();
        }
        self.checked_revision = None;
        self.fresh_submission = None;
        self.submission = Some(Submission {
            paragraph: first_body_paragraph(&essay).into(),
            prompt: prompt.clone(),
            essay: essay.clone(),
            sample,
            assessment: None,
        });
        Ok(Change {
            attempt: Some(Attempt {
                stage: "original",
                prompt,
                response: essay,
                sample,
            }),
            review: Review::Clear,
            clear_attempts: false,
        })
    }

    fn check_revision(&mut self, revision: String, lesson: &Lesson) -> Result<Change, String> {
        let original = self
            .submission
            .as_ref()
            .filter(|_| self.revision_started)
            .ok_or("Start a revision first.")?;
        let revision = normalized(&revision);
        check_length(&revision, 16_000, "revision")?;
        if revision.is_empty() || revision == original.paragraph {
            return Err("Change the paragraph before checking your revision.".into());
        }
        self.drafts.revision.clone_from(&revision);
        if self
            .checked_revision
            .as_ref()
            .is_some_and(|checked| checked.text == revision)
        {
            return Ok(Change::default());
        }

        let sample = original.sample && revision == lesson.example_revision;
        self.checked_revision = Some(CheckedRevision {
            text: revision.clone(),
            sample,
        });
        self.fresh_submission = None;
        Ok(Change {
            attempt: Some(Attempt {
                stage: "revision",
                prompt: original.prompt.clone(),
                response: revision,
                sample,
            }),
            review: Review::InDays(1),
            clear_attempts: false,
        })
    }

    fn submit_fresh(&mut self, essay: String, lesson: &Lesson) -> Result<Change, String> {
        let original = self
            .submission
            .as_ref()
            .filter(|_| self.checked_revision.is_some())
            .ok_or("Check your revision first.")?;
        let essay = checked_essay(&essay)?;
        let prompt = fresh_prompt(&original.prompt, lesson);
        self.drafts.fresh_draft.clone_from(&essay);
        if self
            .fresh_submission
            .as_ref()
            .is_some_and(|fresh| fresh.essay == essay)
        {
            return Ok(Change::default());
        }

        let sample = prompt == lesson.transfer_prompt && essay == lesson.transfer_essay;
        self.fresh_submission = Some(Submission {
            paragraph: first_body_paragraph(&essay).into(),
            prompt: prompt.into(),
            essay: essay.clone(),
            sample,
            assessment: None,
        });
        Ok(Change {
            attempt: Some(Attempt {
                stage: "fresh",
                prompt: prompt.into(),
                response: essay,
                sample,
            }),
            review: Review::InDays(if sample { 7 } else { 1 }),
            clear_attempts: false,
        })
    }
}

fn fresh_prompt<'a>(original_prompt: &str, lesson: &'a Lesson) -> &'a str {
    if original_prompt.eq_ignore_ascii_case(&lesson.transfer_prompt) {
        &lesson.alternate_prompt
    } else {
        &lesson.transfer_prompt
    }
}

fn normalized(value: &str) -> String {
    value.trim().replace("\r\n", "\n")
}

fn check_length(value: &str, limit: usize, field: &str) -> Result<(), String> {
    if value.encode_utf16().count() > limit {
        return Err(format!(
            "The {field} must contain at most {limit} characters."
        ));
    }
    Ok(())
}

fn checked_essay(essay: &str) -> Result<String, String> {
    static WORDS: OnceLock<Regex> = OnceLock::new();
    let essay = normalized(essay);
    check_length(&essay, 16_000, "essay")?;
    let count = WORDS
        .get_or_init(|| Regex::new(r"[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*").expect("word pattern"))
        .find_iter(&essay)
        .count();
    if count < 250 {
        let needed = 250 - count;
        let unit = if needed == 1 { "word" } else { "words" };
        return Err(format!(
            "Add {needed} more {unit} to reach the 250-word minimum."
        ));
    }
    Ok(essay)
}

pub fn essay_paragraphs(essay: &str) -> impl Iterator<Item = &str> {
    static PARAGRAPHS: OnceLock<Regex> = OnceLock::new();
    static LINES: OnceLock<Regex> = OnceLock::new();
    let blank_lines =
        PARAGRAPHS.get_or_init(|| Regex::new(r"\n[^\S\n]*\n").expect("paragraph pattern"));
    let separator = if blank_lines.is_match(essay) {
        blank_lines
    } else {
        LINES.get_or_init(|| Regex::new(r"\n").expect("line pattern"))
    };
    separator
        .split(essay)
        .map(str::trim)
        .filter(|paragraph| !paragraph.is_empty())
}

fn first_body_paragraph(essay: &str) -> &str {
    let mut paragraphs = essay_paragraphs(essay);
    let first = paragraphs.next().unwrap_or_default();
    paragraphs.next().unwrap_or(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lesson() -> Lesson {
        serde_json::from_str(include_str!("../content/writing-coach.json")).unwrap()
    }

    #[test]
    fn paragraph_splitting_handles_single_and_blank_lines() {
        let lesson = lesson();
        let paragraphs: Vec<_> = essay_paragraphs(&lesson.original_essay).collect();
        assert_eq!(paragraphs.len(), 5);
        let single_lines = paragraphs.join("\n");
        let blank_lines = paragraphs.join("\n\n");
        assert_eq!(
            essay_paragraphs(&single_lines).collect::<Vec<_>>(),
            paragraphs
        );
        assert_eq!(
            essay_paragraphs(&blank_lines).collect::<Vec<_>>(),
            paragraphs
        );
        assert_eq!(first_body_paragraph(&single_lines), paragraphs[1]);
        assert_eq!(
            essay_paragraphs("Opening.\nStill opening.\n \nBody.").collect::<Vec<_>>(),
            ["Opening.\nStill opening.", "Body."]
        );
        assert_eq!(
            essay_paragraphs("One paragraph.").collect::<Vec<_>>(),
            ["One paragraph."]
        );
    }
    #[test]
    fn resubmission_keeps_fresh_draft_unless_prompt_changes() {
        let lesson = lesson();
        let mut practice = Practice::new(&lesson);
        practice
            .submit_original(
                lesson.original_prompt.clone(),
                lesson.original_essay.clone(),
                &lesson,
            )
            .unwrap();
        practice.revision_started = true;
        practice.drafts.revision = lesson.example_revision.clone();
        practice
            .check_revision(lesson.example_revision.clone(), &lesson)
            .unwrap();
        practice
            .submit_fresh(lesson.transfer_essay.clone(), &lesson)
            .unwrap();
        let draft = practice.drafts.fresh_draft.clone();

        practice
            .submit_original(
                lesson.original_prompt.clone(),
                format!("{} Indeed.", lesson.original_essay),
                &lesson,
            )
            .unwrap();
        assert_eq!(practice.drafts.fresh_draft, draft);
        assert!(!practice.revision_started);
        assert!(practice.drafts.revision.is_empty());
        assert!(practice.checked_revision.is_none());
        assert!(practice.fresh_submission.is_none());

        practice
            .submit_original(
                lesson.transfer_prompt.clone(),
                lesson.original_essay.clone(),
                &lesson,
            )
            .unwrap();
        assert!(practice.drafts.fresh_draft.is_empty());
    }

    #[test]
    fn changed_revision_preserves_fresh_draft_but_invalidates_submission() {
        let lesson = lesson();
        let mut practice = Practice::new(&lesson);
        practice
            .submit_original(
                lesson.original_prompt.clone(),
                lesson.original_essay.clone(),
                &lesson,
            )
            .unwrap();
        practice.revision_started = true;
        practice
            .check_revision(lesson.example_revision.clone(), &lesson)
            .unwrap();
        practice
            .submit_fresh(lesson.transfer_essay.clone(), &lesson)
            .unwrap();
        practice
            .check_revision(lesson.example_revision.clone(), &lesson)
            .unwrap();
        assert!(practice.fresh_submission.is_some());
        practice
            .check_revision(format!("{} More.", lesson.example_revision), &lesson)
            .unwrap();
        assert!(practice.fresh_submission.is_none());
        assert_eq!(practice.drafts.fresh_draft, lesson.transfer_essay);
    }
}
