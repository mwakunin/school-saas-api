"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";

import { PageTitle, Stale, TD, TextLink, TH, Waiting } from "@/components/ui";
import { answer } from "@/lib/api/answer";
import { api } from "@/lib/api/client";
import { counted } from "@/lib/counted";
import { atTime } from "@/lib/dates";
import { kes } from "@/lib/money";
import { phone } from "@/lib/phone";
import { TEXT_STATUS } from "@/lib/reminders";

/** What became of one batch of texts. It keeps itself up to date until they have all gone. */
export default function Batch() {
  const { batchId } = useParams<{ batchId: string }>();
  const batch = useQuery({
    queryKey: ["texts", batchId],
    queryFn: () => answer(api.GET("/sms", { params: { query: { batchId, limit: 200 } } })),
    refetchInterval: ({ state }) => state.data && onTheirWay(state.data.byStatus) > 0 ? 3_000 : false,
  });

  if (!batch.data) {
    return (
      <>
        <PageTitle>Reminders sent</PageTitle>
        <Waiting query={batch} />
      </>
    );
  }

  const { messages, total, totalCostCents, byStatus } = batch.data;
  const left = onTheirWay(byStatus);
  const lost = Object.entries(byStatus).reduce((sum, [status, n]) => sum + (BAD.has(status) ? n : 0), 0);

  return (
    <>
      <Stale query={batch} />
      <div className="space-y-1">
        <p><TextLink href="/reminders">Fee reminders</TextLink></p>
        <PageTitle tab="Reminders sent">
          {total === 0
            ? "No texts here"
            : left > 0
              ? `${counted(left, "text", "texts")} still to go`
              : lost === total
                ? "None of these texts was sent"
                : `${total - lost} of ${counted(total, "text", "texts")} sent`}
        </PageTitle>
        {total > 0 && <p>{`${messages[0] ? `${atTime(messages[0].queuedAt)}. ` : ""}Cost so far: ${kes(totalCostCents)}.`}</p>}
      </div>

      <ul>
        {Object.entries(byStatus).map(([status, n]) => (
          <li key={status} className={BAD.has(status) ? "font-semibold text-owed" : ""}>{`${n}: ${TEXT_STATUS[status] ?? status}`}</li>
        ))}
      </ul>

      {messages.length > 0 && (
        <table className="w-full border-collapse">
          <caption className="sr-only">Each text</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>To</th>
              <th scope="col" className={`${TH} hidden md:table-cell`}>Text</th>
              <th scope="col" className={TH}>What became of it</th>
            </tr>
          </thead>
          <tbody>
            {messages.map(message => (
              <tr key={message.id}>
                <th scope="row" className={`${TD} whitespace-nowrap text-left font-normal`}>{phone(message.toPhone)}</th>
                <td className={`${TD} hidden md:table-cell`}>{message.body}</td>
                <td className={TD}>
                  <span className={BAD.has(message.status) ? "font-semibold text-owed" : ""}>{TEXT_STATUS[message.status] ?? message.status}</span>
                  {BAD.has(message.status) && message.statusReason && <span className="block text-base">{message.statusReason}</span>}
                  {message.studentId && (
                    <span className="block"><TextLink href={`/pupils/${message.studentId}`} className="whitespace-nowrap">Open the account</TextLink></span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {total > messages.length && <p>{`These are the first ${messages.length} of ${total}.`}</p>}
    </>
  );
}

const BAD = new Set(["failed", "rejected", "unknown"]);

function onTheirWay(byStatus: Partial<Record<string, number>>): number {
  return (byStatus.queued ?? 0) + (byStatus.sending ?? 0);
}
