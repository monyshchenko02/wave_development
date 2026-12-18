-- Tickets sold outside the site (WayForPay), so one scanner works for everyone at the door.
-- The numbers are pasted in the admin and never live in the repository: knowing a number is enough to enter.
CREATE TABLE external_tickets (
  id serial PRIMARY KEY,
  event_id int NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  code text NOT NULL,                   -- as in the QR: WFPT00000000-0000
  type text NOT NULL DEFAULT '',
  people int NOT NULL DEFAULT 1 CHECK (people BETWEEN 1 AND 10), -- one QR lets in this many people
  used int NOT NULL DEFAULT 0 CHECK (used >= 0),
  void boolean NOT NULL DEFAULT false,  -- refunded
  last_at timestamptz,
  last_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, code)
);
CREATE INDEX external_tickets_code_idx ON external_tickets (code);

-- Id of one pass, made by the phone: a pass resent after a lost answer must not count twice.
ALTER TABLE scans ADD COLUMN pass text;
CREATE INDEX scans_pass_idx ON scans (pass) WHERE pass IS NOT NULL;
