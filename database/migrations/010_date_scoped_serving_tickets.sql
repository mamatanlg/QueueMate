-- Keep serving-ticket uniqueness scoped to a window and Manila business date.
BEGIN;

DROP INDEX IF EXISTS public.one_serving_ticket_per_window;

CREATE UNIQUE INDEX public.one_serving_ticket_per_window_business_date
  ON public.queue_tickets (window_id, business_date)
  WHERE status = 'serving';

COMMIT;
