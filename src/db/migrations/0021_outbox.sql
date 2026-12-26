CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"school_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" uuid,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "outbox_operation_known" CHECK ("outbox"."operation" IN ('sms.send', 'mpesa.register_urls', 'mpesa.match')),
	CONSTRAINT "outbox_status_known" CHECK ("outbox"."status" IN ('pending', 'done', 'skipped', 'failed')),
	CONSTRAINT "outbox_attempts_nonnegative" CHECK ("outbox"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "sms_messages" DROP CONSTRAINT "sms_messages_status_known";--> statement-breakpoint
ALTER TABLE "schools" ADD COLUMN "mpesa_urls_registered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_pending_index" ON "outbox" USING btree ("available_at") WHERE "outbox"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "outbox_school_id_operation_subject_id_index" ON "outbox" USING btree ("school_id","operation","subject_id");--> statement-breakpoint
ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_status_known" CHECK ("sms_messages"."status" IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'rejected', 'unknown'));--> statement-breakpoint

-- A message still `queued` from before the outbox has no job to send it, and
-- the old sender left a row that way when it could not tell whether the text
-- had gone. That is what `unknown` now says.
UPDATE "sms_messages"
SET "status" = 'unknown',
    "status_reason" = 'The outcome was never recorded. It may have been sent.'
WHERE "status" = 'queued';
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Isolation and grants, on the same terms as every other tenant table
-- (CLAUDE.md §4): USING and WITH CHECK both, ENABLE and FORCE both.
-- ---------------------------------------------------------------------------

ALTER TABLE "outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbox" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outbox"
  FOR ALL USING ("school_id" = app_current_school())
  WITH CHECK ("school_id" = app_current_school());
--> statement-breakpoint

-- No UPDATE. Only the worker claims a job or records what became of it, on
-- the owner connection: a handler that could finish a job could also suppress
-- one.
GRANT SELECT, INSERT ON "outbox" TO school_app;
