-- Physical appearance of the pill (color / shape / imprint) from the openFDA
-- label `description` field, so "which pill is the furosemide?" can be answered
-- from data rather than guessed.
--
-- Appearance is frequently absent and varies by manufacturer. A NULL here means
-- "not on file" and the voice path must say so and point at the bottle label or
-- pharmacist — never invent a color or shape.
ALTER TABLE medicine_reference ADD COLUMN IF NOT EXISTS appearance text;
