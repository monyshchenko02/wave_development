-- Buyer's email from the WayForPay export, so the door log shows who came on a WayForPay ticket too.
ALTER TABLE external_tickets ADD COLUMN email text;
