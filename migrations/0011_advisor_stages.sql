-- Pesat Advisor follows the pesat.ai/advisor flow: opening, research and
-- diagnosis, interview, recap validation, solution report, qualification.

-- Which of those stages the interview is in. Held in code rather than left to
-- the model, so a stage cannot be skipped and the question limit holds.
ALTER TABLE advisor_sessions ADD COLUMN stage TEXT NOT NULL DEFAULT 'opening';

-- Counts every reply the bot sends. Button ids carry it, so a tap on an older
-- message maps to nothing instead of answering the current question.
ALTER TABLE advisor_sessions ADD COLUMN turn INTEGER NOT NULL DEFAULT 0;

-- Answers to the three closing questions (seriousness, team size, revenue).
ALTER TABLE advisor_sessions ADD COLUMN qualification TEXT NOT NULL DEFAULT '{}';
