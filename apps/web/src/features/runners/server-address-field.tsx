import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { FieldShell } from "@/components/field-shell";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SERVER_ADDRESS_COPY as COPY } from "./messages";

export type ServerAddressValue = { mode: "tunnel" | "address"; address: string };

/** Anything typed that is not an https URL goes over http: a bare "host:port" does too. */
export const usesHttp = (address: string): boolean => {
  const a = address.trim();
  return a !== "" && !/^https:\/\//i.test(a);
};

/** The plain-http warning as a standing line (the runner page's read-only address): the field's note, same icon and tone. */
export function HttpNote() {
  return (
    <p className="flex items-start gap-1.5 text-[0.8125rem] leading-[1.125rem] text-foreground">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {COPY.httpTitle} {COPY.httpBody}
      </span>
    </p>
  );
}

/**
 * How agents on the runner's machine reach Brownie (design C5): "Tunnel over SSH" (the default) or an address, which
 * opens a field behind the left rule. The plain-http warning sits in the field's note once the field is left, never
 * while typing, and never blocks Save.
 */
export function ServerAddressField({
  runnerLabel,
  value,
  error,
  onChange,
}: {
  runnerLabel: string;
  value: ServerAddressValue;
  error?: string | undefined;
  onChange(next: ServerAddressValue): void;
}) {
  const [left, setLeft] = useState(false);
  const warning =
    value.mode === "address" && left && usesHttp(value.address)
      ? `${COPY.httpTitle} ${COPY.httpBody}`
      : undefined;
  return (
    <div className="grid min-w-0 gap-2">
      <SegmentedControl
        legend={COPY.label}
        legendVisible
        name="server-address-mode"
        value={value.mode}
        options={[
          { value: "tunnel", label: COPY.tunnel },
          { value: "address", label: COPY.address },
        ]}
        onChange={(mode) => onChange({ ...value, mode })}
      />
      {value.mode === "address" && (
        <div className="min-w-0 border-l border-border pl-3">
          <FieldShell
            name="server-address"
            label={COPY.field}
            hideLabel
            help={COPY.help(runnerLabel)}
            error={error}
            warning={warning}
          >
            {(a) => (
              <Input
                id={a.id}
                name="server-address"
                aria-describedby={a.describedBy}
                aria-invalid={a.invalid || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className="h-9 font-mono"
                value={value.address}
                onChange={(e) => {
                  setLeft(false);
                  onChange({ ...value, address: e.target.value });
                }}
                onBlur={() => setLeft(true)}
              />
            )}
          </FieldShell>
        </div>
      )}
    </div>
  );
}
