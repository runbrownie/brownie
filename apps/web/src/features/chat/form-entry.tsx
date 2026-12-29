import { type ChatEntry, capabilityName, secretsAsked } from "@brownie/shared";
import { memo } from "react";
import { useHandle } from "@/features/agents/use-agent-index";
import { FormRequest } from "@/features/forms/form-request";
import { formatClockTime } from "@/features/session/format";
import { SpeakerLine } from "@/features/session/speaker-line";
import { ROW_GUTTER } from "@/features/session/timeline-item";

type FormEntryData = Extract<ChatEntry, { kind: "form_request" }>;

/**
 * A form request in the chat (Chief of Staff design §10.1, §10.2): the chat's own speaker line, "[av] Dev agent @dev
 * asked for some details 11:51", then the `FormRequest` card aligned with message bodies; once resolved, the same
 * line over its history entry, the request's only entry. The card never takes focus here. It is not one of the
 * log's arrow-key rows: it holds its own controls.
 */
export const FormEntry = memo(function FormEntry({
  entry,
  agentRef,
  live,
  gap,
}: {
  entry: FormEntryData;
  agentRef: string;
  /** Arrived by a live frame: the card fades in once. */
  live: boolean;
  gap: string;
}) {
  const handle = useHandle(agentRef);
  // The Inbox row's and the push's rule (design §10.4, call 5): every field a secret is counted, else "some details".
  const secrets = entry.fields.filter((f) => f.type === "secret").length;
  const asked =
    entry.requestKind === "delete_project"
      ? "asked to delete a project"
      : `asked for ${
          entry.requestKind === "access" && entry.capability
            ? capabilityName(entry.capability)
            : (secretsAsked(entry.fields.length, secrets) ?? "some details")
        }`;
  return (
    <div data-form-entry className={`min-w-0 ${ROW_GUTTER} ${gap}`}>
      <SpeakerLine
        from={handle}
        fromKind="agent"
        self
        status={
          <time
            dateTime={entry.createdAt}
            title={new Date(entry.createdAt).toLocaleString()}
            className="shrink-0 text-muted-foreground tabular-nums"
          >
            {formatClockTime(entry.createdAt, new Date())}
          </time>
        }
      >
        <span className="shrink-0 text-muted-foreground">{asked}</span>
      </SpeakerLine>
      {/* design §10.6: form cards break out of the speaker column at 390px (the chat column's full width inside its
          16px gutters); do not align them with message text there. The resolved entry, unboxed, keeps the column. */}
      <div className="pl-8 max-sm:[&_[data-form-card]]:-mx-8">
        <FormRequest
          request={{ ...entry, kind: entry.requestKind }}
          agentRef={agentRef}
          place="chat"
          live={live}
        />
      </div>
    </div>
  );
});
