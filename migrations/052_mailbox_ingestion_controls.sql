ALTER TABLE mailboxes
 ADD COLUMN collector_only boolean NOT NULL DEFAULT false,
 ADD COLUMN admin_only boolean NOT NULL DEFAULT false,
 ADD COLUMN skip_classifiers boolean NOT NULL DEFAULT false,
 ADD COLUMN outbound_sender_domains text[] NOT NULL DEFAULT '{}',
 ADD COLUMN drop_automated_and_calendar boolean NOT NULL DEFAULT false,
 ADD COLUMN pre_ingest_gate_url text,
 ADD COLUMN pre_ingest_gate_secret text;

CREATE OR REPLACE FUNCTION classifier_thread_active(m text,t uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM mailboxes WHERE id=m AND NOT skip_classifiers)
  AND EXISTS(SELECT 1 FROM emails WHERE mailbox_id=m AND thread_id=t AND delivery_status='received' AND folder_id NOT IN ('archive','spam','trash'));
$$;
