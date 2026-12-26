CREATE TABLE "invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"school_id" uuid NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"invited_by" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invitations_role_known" CHECK ("invitations"."role" IN ('admin', 'bursar', 'teacher')),
	CONSTRAINT "invitations_status_known" CHECK ("invitations"."status" IN ('pending', 'accepted', 'revoked')),
	CONSTRAINT "invitations_email_lowercase" CHECK ("invitations"."email" = lower("invitations"."email")),
	CONSTRAINT "invitations_accepted_by_someone" CHECK (("invitations"."status" = 'accepted') = ("invitations"."accepted_at" IS NOT NULL AND "invitations"."accepted_user_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "audit_log" DROP CONSTRAINT "audit_log_action_known";--> statement-breakpoint
ALTER TABLE "outbox" DROP CONSTRAINT "outbox_operation_known";--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_invited_by_user_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_accepted_user_id_user_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_one_pending_per_email" ON "invitations" USING btree ("school_id","email") WHERE "invitations"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "invitations_school_id_created_at_index" ON "invitations" USING btree ("school_id","created_at");--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_action_known" CHECK ("audit_log"."action" IN ('allocation.recorded', 'allocation.reversed', 'assessment.published', 'assessment.unpublished', 'certificate.issued', 'fees.changed', 'guardian.linked', 'invitation.revoked', 'invitation.sent', 'invoice.adjusted', 'invoice.voided', 'invoices.generated', 'marks.saved', 'membership.granted', 'membership.revoked', 'mpesa.allocated', 'mpesa.rejected', 'mpesa.settings_changed', 'payment.recorded', 'payment.reversed', 'report_card.finalised', 'report_card.released', 'sms.queued'));--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_operation_known" CHECK ("outbox"."operation" IN ('sms.send', 'mpesa.register_urls', 'mpesa.match', 'invitation.send'));--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Isolation and grants, on the same terms as every other tenant table
-- (CLAUDE.md §4): USING and WITH CHECK both, ENABLE and FORCE both.
-- ---------------------------------------------------------------------------

ALTER TABLE "invitations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "invitations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invitations"
  FOR ALL USING ("school_id" = app_current_school())
  WITH CHECK ("school_id" = app_current_school());
--> statement-breakpoint

-- Who was invited, as what and by whom is history. Only what became of it moves.
GRANT SELECT, INSERT, UPDATE ("status", "expires_at", "accepted_at", "accepted_user_id")
  ON "invitations" TO school_app;
