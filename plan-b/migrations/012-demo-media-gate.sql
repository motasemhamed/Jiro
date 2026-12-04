-- PR #59 — migration 012: demo listings are exempt from the media gate.
--
-- The gate (check_listing_media_gate, schema.sql) refuses ANY active row
-- without >= 1 photo AND a video. Demo products (migration 013) carry one
-- photo and NO video by design — they are showcase products, never sold —
-- so the gate must not block them. This migration relaxes the function
-- ONLY for rows where is_demo is TRUE; a REAL active row without
-- photo+video is still rejected exactly as before.
--
-- Idempotent: CREATE OR REPLACE FUNCTION + DROP/CREATE trigger, so
-- re-applying is safe. The trigger references the function by name, so
-- replacing the function alone would suffice; the trigger is re-created
-- too so the migration is self-contained.
--
-- Apply to NEON FIRST, before migration 013 and before the PR #59 deploy
-- goes live (the seed inserts active demo rows without video).

CREATE OR REPLACE FUNCTION check_listing_media_gate() RETURNS TRIGGER AS $$
DECLARE
  v_photo  INT;
  v_video  BOOLEAN;
  v_status TEXT;
  v_demo   BOOLEAN;
BEGIN
  SELECT photo_count, has_video, status, is_demo INTO v_photo, v_video, v_status, v_demo
    FROM listings WHERE id = NEW.id;
  -- PR #59: demo rows are showcase products, never sold — exempt.
  IF v_demo THEN
    RETURN NEW;
  END IF;
  IF v_status = 'active' AND (v_photo < 1 OR NOT v_video) THEN
    RAISE EXCEPTION 'missing_listing_media: an active listing needs >= 1 photo and a video'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_listings_media_gate ON listings;
CREATE CONSTRAINT TRIGGER trg_listings_media_gate
  AFTER INSERT OR UPDATE ON listings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_listing_media_gate();
