-- Execution order: apply after migrations 005, 006, and 007.
BEGIN;

-- Store admin-approved public TV sessions and single-use signed heartbeat challenges.
CREATE TABLE public.public_display_sessions (
  id uuid PRIMARY KEY,
  status varchar(12) NOT NULL,
  pairing_code_hash char(64),
  public_key jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  pairing_expires_at timestamptz,
  paired_at timestamptz,
  last_seen_at timestamptz,
  heartbeat_nonce_hash char(64),
  heartbeat_nonce_expires_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT public_display_sessions_status_check
    CHECK (status IN ('pending', 'active', 'revoked')),
  CONSTRAINT public_display_sessions_public_key_check
    CHECK (
      jsonb_typeof(public_key) = 'object'
      AND public_key->>'kty' = 'EC'
      AND public_key->>'crv' = 'P-256'
    ),
  CONSTRAINT public_display_sessions_state_check
    CHECK (
      (status = 'pending'
        AND pairing_code_hash IS NOT NULL
        AND pairing_expires_at IS NOT NULL
        AND paired_at IS NULL)
      OR (status = 'active'
        AND pairing_code_hash IS NULL
        AND pairing_expires_at IS NULL
        AND paired_at IS NOT NULL
        AND revoked_at IS NULL)
      OR (status = 'revoked'
        AND pairing_code_hash IS NULL
        AND pairing_expires_at IS NULL
        AND revoked_at IS NOT NULL)
    ),
  CONSTRAINT public_display_sessions_heartbeat_nonce_check
    CHECK (
      (heartbeat_nonce_hash IS NULL)
      = (heartbeat_nonce_expires_at IS NULL)
    )
);

CREATE UNIQUE INDEX public_display_sessions_pending_pairing_code_idx
  ON public.public_display_sessions (pairing_code_hash)
  WHERE status = 'pending';

CREATE INDEX public_display_sessions_active_heartbeat_idx
  ON public.public_display_sessions (last_seen_at DESC)
  WHERE status = 'active' AND revoked_at IS NULL;

ALTER TABLE public.public_display_sessions ENABLE ROW LEVEL SECURITY;

COMMIT;
