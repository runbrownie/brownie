import { CircleAlert, ExternalLink, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { CodeText } from "@/components/code-text";
import { cn } from "@/lib/utils";

type Note = { help?: ReactNode; error?: ReactNode; warning?: string };
/** A link at the end of the help line: a page outside the app opens in a new tab, with the external glyph. */
export type HelpLink = { href: string; label: string };

/** The id a control's aria-describedby names: the visible note, or nothing for an empty line. */
export function noteDescribedBy(id: string, n: Note): string | undefined {
  if (n.error || n.warning) return `${id}-error`;
  return n.help ? `${id}-help` : undefined;
}

/** A phrase inside the warning that is an in-app link: `render` makes the link from the phrase. */
export type InlineLink = { label: string; render: (label: string) => ReactNode };

function WarningText({ text, inline }: { text: ReactNode; inline?: InlineLink | undefined }) {
  if (typeof text !== "string") return text;
  const at = inline ? text.indexOf(inline.label) : -1;
  if (!inline || at < 0) return <CodeText text={text} />;
  return (
    <>
      <CodeText text={text.slice(0, at)} />
      {inline.render(inline.label)}
      <CodeText text={text.slice(at + inline.label.length)} />
    </>
  );
}

/** One reserved note line (spec §5.1): help and error stacked in one cell, swapped by opacity. */
export function FieldNote({
  id,
  help,
  error,
  warning,
  helpLink,
  warningLink,
  errorAction,
}: {
  id: string;
  helpLink?: HelpLink;
  warningLink?: InlineLink;
  /** A control right after the error or warning, on its line ("Restore it"); drawn only while a message shows. */
  errorAction?: ReactNode;
} & Note) {
  const message = error ?? warning;
  const tone = error ? "error" : "warning";
  // The hidden layer keeps the last message, so a fixed two-line error keeps the slot's height (D2).
  const [last, setLast] = useState<{ text: ReactNode; tone: string }>({
    text: message ?? "",
    tone,
  });
  if (message && (message !== last.text || tone !== last.tone)) setLast({ text: message, tone });
  const Icon = last.tone === "error" ? CircleAlert : TriangleAlert;
  return (
    <div className="field-note -mt-0.5">
      <p
        id={`${id}-help`}
        data-shown={!message && help ? "" : undefined}
        className="text-muted-foreground"
      >
        {typeof help === "string" ? <CodeText text={help} /> : help}
        {help && helpLink ? (
          <>
            {" "}
            <a
              href={helpLink.href}
              target="_blank"
              rel="noreferrer"
              className="text-foreground underline decoration-foreground/40 underline-offset-2 hover:decoration-signal pointer-coarse:inline-block pointer-coarse:min-h-6"
            >
              {helpLink.label}
              <ExternalLink aria-hidden="true" className="ml-0.5 inline size-3" />
              <span className="sr-only">(opens in new tab)</span>
            </a>
          </>
        ) : null}
      </p>
      <p
        id={`${id}-error`}
        data-shown={message ? "" : undefined}
        data-tone={last.tone}
        className={cn(
          "flex items-start gap-1.5",
          last.tone === "error" ? "text-destructive" : "text-foreground",
        )}
      >
        {last.text ? (
          <Icon
            aria-hidden="true"
            className={cn("mt-0.5 size-3.5 shrink-0", last.tone === "warning" && "text-warning")}
          />
        ) : null}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <WarningText
            text={last.text}
            inline={last.tone === "warning" ? warningLink : undefined}
          />
          {message && errorAction ? <> {errorAction}</> : null}
        </span>
      </p>
    </div>
  );
}
