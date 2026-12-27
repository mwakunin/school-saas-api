ALTER TABLE "audit_log" DROP CONSTRAINT "audit_log_action_known";--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_action_known" CHECK ("audit_log"."action" IN ('allocation.recorded', 'allocation.reversed', 'assessment.published', 'assessment.unpublished', 'certificate.issued', 'fees.changed', 'guardian.changed', 'guardian.linked', 'guardian.unlinked', 'invitation.revoked', 'invitation.sent', 'invoice.adjusted', 'invoice.voided', 'invoices.generated', 'mark.changed', 'marks.saved', 'membership.granted', 'membership.revoked', 'mpesa.allocated', 'mpesa.rejected', 'mpesa.settings_changed', 'payment.recorded', 'payment.reversed', 'report_card.finalised', 'report_card.released', 'report_card.remade', 'sms.queued', 'students.imported'));--> statement-breakpoint

-- A report card freezes when the parents get it, not when it is first made.
--
-- Between the two it is a draft: it prints with NOT RELEASED across it and its
-- code finds nothing. Freezing it that early meant that one wrong mark, found
-- while the head was still writing comments, stayed on the card for good.
--
-- From its release on nothing that is printed from the results can change, and
-- neither can the release itself, or taking that back would open the rest.
CREATE OR REPLACE FUNCTION report_cards_snapshot_frozen() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.finalised_at IS NOT NULL AND (
       NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
    OR NEW.term_id IS DISTINCT FROM OLD.term_id
    OR NEW.school_id IS DISTINCT FROM OLD.school_id
    OR NEW.finalised_at IS NULL
  ) THEN
    RAISE EXCEPTION
      'a report card stays with the child and the term it was made for'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.released_at IS NOT NULL AND (
       NEW.snapshot IS DISTINCT FROM OLD.snapshot
    OR NEW.finalised_at IS DISTINCT FROM OLD.finalised_at
    OR NEW.released_at IS DISTINCT FROM OLD.released_at
    OR NEW.verification_code IS DISTINCT FROM OLD.verification_code
  ) THEN
    RAISE EXCEPTION
      'a released report card is frozen: its snapshot cannot be rewritten'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;
