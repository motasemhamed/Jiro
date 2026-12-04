-- Jiro — migration 015: server-side verification storage (PR #64, F4).
--
-- F4 (v6 audit, owner decision (a) 2026-12-04): identity verification
-- documents must live on the server, not only on the submitter's device.
-- The verifications table ALREADY had id_photo_ref / selfie_ref columns
-- (schema.sql §15) — designed for this, never populated: the client kept
-- the photos as data URLs in localStorage and the sync stripped them
-- (PR #46 X5-01), so an admin on another device could never see the
-- documents they were judging. The verification-submit action now writes
-- Vercel Blob URLs (same pattern as dispute evidence, PR #47) into those
-- columns, and the admin review queue reads them back.
--
-- This migration adds only the three columns the submit needs that the
-- table did not have yet:
--   id_name     — full name as written on the national ID (the admin
--                 queue shows it; the users table only holds the Pi
--                 display name, which is not the ID name).
--   video_ref   — optional verification video (Blob URL), same folder.
--   consent_at  — when the submitter gave explicit consent to server
--                 storage + admin review (PR #56 shape: submit without
--                 consent is 409 verification_consent_required).
-- Idempotent (IF NOT EXISTS). No data is touched. Apply in the Neon SQL
-- editor BEFORE the PR #64 publish (a push does not apply migrations).
-- Folded into plan-b/schema.sql (PR #61 fold pattern) so a fresh DB built
-- from schema.sql alone has the same columns.
ALTER TABLE IF EXISTS verifications
  ADD COLUMN IF NOT EXISTS id_name TEXT,
  ADD COLUMN IF NOT EXISTS video_ref TEXT,
  ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;

COMMENT ON COLUMN verifications.id_photo_ref IS
  'Vercel Blob URL of the national-ID photo in verifications/<uid>/ — set by verification-submit (PR #64, F4). Returned only to the owning user and to admins via the verification queue.';
COMMENT ON COLUMN verifications.selfie_ref IS
  'Vercel Blob URL of the selfie holding the ID in verifications/<uid>/ — set by verification-submit (PR #64, F4). Returned only to the owning user and to admins via the verification queue.';
COMMENT ON COLUMN verifications.video_ref IS
  'Vercel Blob URL of the optional verification video in verifications/<uid>/ — set by verification-submit (PR #64, F4).';
COMMENT ON COLUMN verifications.consent_at IS
  'When the submitter explicitly consented to server storage + admin review of the documents (PR #64, F4). A submit without consent is refused with 409 verification_consent_required.';
