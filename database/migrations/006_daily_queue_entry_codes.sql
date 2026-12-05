CREATE TABLE public.daily_queue_entry_codes (
  business_date date NOT NULL,
  code varchar(6) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_date),
  CONSTRAINT daily_queue_entry_codes_code_unique UNIQUE (code),
  CONSTRAINT daily_queue_entry_codes_code_format_check
    CHECK (code ~ '^[A-Z0-9]{6}$')
);

ALTER TABLE public.daily_queue_entry_codes ENABLE ROW LEVEL SECURITY;
