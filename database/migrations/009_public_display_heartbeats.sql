-- Execution order: apply after migration 008.
BEGIN;

-- Store server-validated heartbeat credentials for independently opened displays.
CREATE TABLE public.public_display_heartbeats (
  display_id uuid PRIMARY KEY,
  token_hash char(64) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz
);

CREATE INDEX public_display_heartbeats_last_seen_at_idx
  ON public.public_display_heartbeats (last_seen_at DESC)
  WHERE last_seen_at IS NOT NULL;

ALTER TABLE public.public_display_heartbeats ENABLE ROW LEVEL SECURITY;

COMMIT;
