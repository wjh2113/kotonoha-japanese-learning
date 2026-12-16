-- Run only in the transaction that creates the original administrator.
INSERT INTO user_settings SELECT $1,jsonb_build_object('avatar',avatar,'displayName',display_name,
 'voiceGender',voice_gender,'theme',theme,'streakDays',streak_days,'lastStudyDate',last_study_date) FROM app_settings WHERE id=1;
INSERT INTO user_word_progress SELECT $1,id,jsonb_strip_nulls(jsonb_build_object(
 'notes',notes,'mastered',mastered,'starred',starred,'wrongBook',wrong_book,'errorReviewed',error_reviewed,
 'dictationMisses',dictation_misses,'memory',fsrs_memory,'reviewStage',review_stage,
 'lastReviewedAt',floor(extract(epoch from last_reviewed_at)*1000),
 'nextReviewAt',floor(extract(epoch from next_review_at)*1000),
 'listeningWrong',listening_wrong,'meaningWrong',meaning_wrong,
 'listeningCorrect',listening_correct,'meaningCorrect',meaning_correct)) FROM words;
INSERT INTO user_word_reviews SELECT $1,word_id,reviewed_at,remembered,memory FROM word_reviews;
INSERT INTO user_passage_progress SELECT $1,id,analysis->'progress' FROM passages WHERE jsonb_typeof(analysis->'progress')='object';
INSERT INTO user_grammar_progress SELECT $1,id,progress FROM grammar_lessons WHERE progress IS NOT NULL;
