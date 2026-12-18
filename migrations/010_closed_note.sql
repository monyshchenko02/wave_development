-- What the event page says when online sales are closed (e.g. tickets only at the door).
ALTER TABLE events ADD COLUMN closed_note text NOT NULL DEFAULT '';

-- Wave 18.12: online sales stop, tickets are sold at the entrance.
UPDATE events SET closed_note = 'Онлайн-продаж квитків закрито. Квиток можна купити на вході.',
                  status = CASE WHEN status = 'published' THEN 'closed' ELSE status END
 WHERE slug = 'wave-1812';
