-- Additive migration for the existing PixelOracle `images` table.
-- Safe to run on the live ai-images-catalog database. Does not drop or rewrite rows.

ALTER TABLE images ADD COLUMN short_caption TEXT;
ALTER TABLE images ADD COLUMN outfit TEXT;
ALTER TABLE images ADD COLUMN pose TEXT;
ALTER TABLE images ADD COLUMN expression TEXT;
ALTER TABLE images ADD COLUMN setting TEXT;
ALTER TABLE images ADD COLUMN lighting TEXT;
ALTER TABLE images ADD COLUMN mood TEXT;
ALTER TABLE images ADD COLUMN nsfw_level TEXT;
ALTER TABLE images ADD COLUMN schema_version INTEGER DEFAULT 1;
ALTER TABLE images ADD COLUMN visual_embedding_id TEXT;
ALTER TABLE images ADD COLUMN metadata_text TEXT;

CREATE INDEX IF NOT EXISTS idx_images_status ON images(status);
CREATE INDEX IF NOT EXISTS idx_images_nsfw ON images(nsfw_level);
CREATE INDEX IF NOT EXISTS idx_images_schema ON images(schema_version);
