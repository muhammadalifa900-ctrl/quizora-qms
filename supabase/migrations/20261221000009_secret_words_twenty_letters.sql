-- =============================================================================
-- RecliumQuiz — Secret Words: limit secret sentences to 20 hidden characters
--
-- Letters and digits are hidden in the participant view, so count both toward
-- the limit while spaces, punctuation and symbols remain visible and uncounted.
-- Existing groups are unaffected because the pre-launch table is empty; the
-- constraint keeps direct service-role writes aligned with the API handler.
-- =============================================================================

alter table public.secret_groups
  add constraint secret_groups_sentence_max_hidden_chars
  check (
    char_length(regexp_replace(secret_sentence, '[^[:alpha:][:digit:]]', '', 'g')) <= 20
  );
