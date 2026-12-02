-- Historical prompt_tokens rows mixed total and uncached inputs. Leave them
-- untouched; only new events may carry these provider-reported counters.
ALTER TABLE events ADD COLUMN total_tokens INTEGER;
ALTER TABLE events ADD COLUMN total_nano_aiu INTEGER;
