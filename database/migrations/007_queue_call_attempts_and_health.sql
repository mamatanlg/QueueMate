-- Execution order: apply after 005 and 006, then apply 008.
BEGIN;

-- Add call-notification variants and bounded, non-sensitive system health data.
-- Existing queue, ticket, counter, account, and notification rows are preserved.
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS notifications_alert_type_check;

ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_alert_type_check
  CHECK (alert_type IN (
    'near_turn',
    'called',
    'called_repeat',
    'called_final',
    'completed',
    'skipped'
  ));

CREATE TABLE public.system_health_heartbeats (
  component varchar(32) NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (component),
  CONSTRAINT system_health_heartbeats_component_check
    CHECK (component IN ('public_display', 'push_worker'))
);

CREATE TABLE public.system_health_errors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  component varchar(40) NOT NULL,
  error_code varchar(100) NOT NULL,
  http_status integer NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT system_health_errors_component_check
    CHECK (component = 'api'),
  CONSTRAINT system_health_errors_http_status_check
    CHECK (http_status BETWEEN 500 AND 599)
);

CREATE INDEX system_health_errors_recent_idx
  ON public.system_health_errors (occurred_at DESC, id DESC);

ALTER TABLE public.system_health_heartbeats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_health_errors ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.deactivate_ticket_push_subscriptions_on_terminal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF NEW.status IN ('completed', 'skipped', 'expired')
    AND OLD.status IS DISTINCT FROM NEW.status THEN
    UPDATE public.ticket_push_subscriptions
    SET is_active = false, updated_at = now()
    WHERE ticket_id = NEW.id
      AND is_active = true
      AND NOT EXISTS (
        SELECT 1
        FROM public.notifications AS terminal_notification
        WHERE terminal_notification.ticket_id = NEW.id
          AND terminal_notification.alert_type IN ('completed', 'skipped')
          AND terminal_notification.delivery_status = 'pending'
      );

    UPDATE public.notification_push_deliveries AS delivery
    SET delivery_status = 'cancelled', updated_at = now()
    FROM public.notifications AS notification
    WHERE delivery.notification_id = notification.id
      AND notification.ticket_id = NEW.id
      AND notification.alert_type NOT IN ('completed', 'skipped')
      AND delivery.delivery_status IN ('pending', 'sending');
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
