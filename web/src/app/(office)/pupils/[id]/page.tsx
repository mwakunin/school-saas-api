"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useState } from "react";

import { Bills } from "@/components/account/bills";
import { Payments } from "@/components/account/payments";
import { RecordPayment } from "@/components/account/record-payment";
import { Balance, Button, PageTitle, Stale, Waiting } from "@/components/ui";
import { accountOf } from "@/lib/account";
import { kes } from "@/lib/money";
import { phone } from "@/lib/phone";
import { placeOf } from "@/lib/pupil";

export default function PupilAccount() {
  const { id } = useParams<{ id: string }>();
  const account = useQuery(accountOf(id));
  const [recording, setRecording] = useState(false);
  /** The payment just recorded, whose split opens by itself. */
  const [placing, setPlacing] = useState<string | null>(null);

  if (!account.data) {
    return (
      <>
        <PageTitle>Pupil</PageTitle>
        <Waiting query={account} />
      </>
    );
  }

  const { student, contacts, balanceCents, billedCents, paidCents, invoices, payments } = account.data;
  const className = student.gradeLevelName && `${student.gradeLevelName} ${student.streamName}`;

  return (
    <>
      <Stale query={account} />
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="space-y-1">
          <PageTitle>{student.name}</PageTitle>
          <p>{`${placeOf(student.status, className)}, admission number ${student.admissionNumber}`}</p>
          {contacts.length > 0 && (
            <ul>
              {contacts.map(contact => (
                <li key={contact.phone + contact.name}>
                  {`${contact.name}${contact.relationship ? ` (${contact.relationship})` : ""}: `}
                  <a href={`tel:${contact.phone}`} className="font-semibold text-carbon underline underline-offset-2">{phone(contact.phone)}</a>
                </li>
              ))}
            </ul>
          )}
        </div>
        <dl className="grid grid-cols-[auto_auto] gap-x-6 gap-y-1 text-right">
          <dt className="text-left">Billed</dt>
          <dd>{kes(billedCents)}</dd>
          <dt className="text-left">Paid</dt>
          <dd>{kes(paidCents)}</dd>
          <dt className="border-t border-ink pt-1 text-left font-semibold">Balance</dt>
          <dd className="border-t border-ink pt-1 text-xl"><Balance cents={balanceCents} /></dd>
        </dl>
      </div>

      {recording
        ? (
            <RecordPayment
              student={student}
              onDone={(paymentId) => {
                setRecording(false);
                setPlacing(paymentId);
              }}
              onCancel={() => setRecording(false)}
            />
          )
        : <Button onClick={() => setRecording(true)}>Record a payment</Button>}

      <Bills invoices={invoices} />
      <Payments payments={payments} invoices={invoices} placing={placing} onPlaced={() => setPlacing(null)} />
    </>
  );
}
