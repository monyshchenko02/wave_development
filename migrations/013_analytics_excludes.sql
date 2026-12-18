-- Test purchases and passes the team made: emails, order numbers or ticket codes left out of the door analytics
-- (the door log, its totals and chart, and the "came" step of the funnel). Entered in the admin, never in the code.
CREATE TABLE analytics_excludes (
  event_id int NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  value text NOT NULL,              -- lower case: an email, an order number, a ticket code (WFPT… for WayForPay)
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, value)
);
