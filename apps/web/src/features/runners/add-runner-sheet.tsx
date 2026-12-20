import { ApiError, RUNNER_NAME, runnerNameFromHost, THIS_MACHINE_HOST } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { FieldNote } from "@/components/field-note";
import { FormField } from "@/components/form-field";
import { useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { hostRunnerRiskCopy, SandboxRiskBlock } from "@/features/agents/sandbox-risk";
import { FormFrame } from "@/features/settings/forms/form-frame";
import { MoreOptions } from "@/features/sheets/more-options";
import type { BodyProps } from "@/features/sheets/sheet-bodies";
import { closeSheet, getSheetState } from "@/features/sheets/sheet-store";
import { FORM_MSG } from "@/lib/form-messages";
import { addRunner, runnersQueryOptions } from "./api";
import { ADD_RUNNER_COPY as COPY } from "./messages";
import { focusSetupOf, forgetSetupFocus } from "./pending-focus";
import { ServerAddressField, type ServerAddressValue } from "./server-address-field";

type Field = "host" | "user" | "name" | "port" | "address" | "risk";
const FIELDS: readonly Field[] = ["host", "user", "name", "port", "address", "risk"];
const ADD_RUNNER = { kind: "add-runner" } as const;

/**
 * Whether the sheet offers Host isolation (design C1, item 4), with its risk block. Off, there is no Host option, no
 * held state and no risk block.
 */
export const OFFER_HOST_ISOLATION = true;

const validPort = (port: string) =>
  /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;

/**
 * Whether Host runners are off on this server, read from the runner list: This machine (Host) is unavailable for that
 * reason and no other (the list carries no separate flag).
 */
function useHostRunnersOff(): boolean {
  const host = useQuery(runnersQueryOptions).data?.runners.find(
    (r) => r.name === THIS_MACHINE_HOST,
  );
  return host?.status === "unavailable" && host.reason === COPY.hostRunnersOff;
}

/**
 * Add SSH runner (design C1): Host, User, the Name line derived from the host (Change makes it editable; it can't
 * change later), Isolation, and More options (Port, Server address). A success opens the runner's page, where Setup
 * has the key to authorize and Connect.
 */
export default function AddRunnerSheet({
  sheetId,
  close,
  offerHost = OFFER_HOST_ISOLATION,
}: BodyProps<typeof ADD_RUNNER> & { offerHost?: boolean }) {
  const qc = useQueryClient();
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const o = useOutcome();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const hostOff = useHostRunnersOff();
  const isolationNoteId = useId();
  const holdNoteId = useId();
  const riskNoteId = useId();

  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("22");
  const [nameOverride, setNameOverride] = useState<string>();
  const [isolation, setIsolation] = useState<"docker" | "host">("docker");
  const [address, setAddress] = useState<ServerAddressValue>({ mode: "tunnel", address: "" });
  const [moreOpen, setMoreOpen] = useState(false);
  // What the tick consents to names the runner and user, so any edit to them (or to the isolation) clears it.
  const [acknowledged, setAcknowledged] = useState(false);

  const derived = runnerNameFromHost(host);
  const name = nameOverride ?? derived;
  const revealed = nameOverride !== undefined;
  // Host isolation's risk names the runner and the user, so it shows once both are typed.
  const riskIdentity = { runner: name || host.trim(), user: user.trim() };
  const riskShown = offerHost && isolation === "host" && host.trim() !== "" && user.trim() !== "";

  const f = useFieldErrors<Field>({
    form,
    fields: FIELDS,
    checks: {
      host: () => (host.trim() === "" ? COPY.enterHost : undefined),
      user: () => (user.trim() === "" ? COPY.enterUser : undefined),
      name: () => (RUNNER_NAME.test(name) ? undefined : COPY.nameSyntax),
      port: () => (validPort(port.trim()) ? undefined : COPY.portRange),
      risk: () => (riskShown && !acknowledged ? hostRunnerRiskCopy(riskIdentity).error : undefined),
      address: () =>
        address.mode === "address" && address.address.trim() === "" ? COPY.enterAddress : undefined,
    },
  });

  async function submit() {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      o.clear();
      // The Name line has no field until Change: a host that yields no name opens it.
      if (!revealed && !RUNNER_NAME.test(name) && host.trim() !== "") setNameOverride(name);
      // A failing port or address inside the fold opens it.
      if (!validPort(port.trim()) || (address.mode === "address" && address.address.trim() === ""))
        setMoreOpen(true);
      if (!f.submit()) return;
      setPending(true);
      try {
        const added = await addRunner({
          host: host.trim(),
          port: Number(port.trim()),
          user: user.trim(),
          name,
          isolation,
          // Checked above: Host can't be submitted unticked. The server asks for it too.
          ...(isolation === "host" && acknowledged ? { acknowledgedRisk: true } : {}),
          ...(address.mode === "address" ? { serverAddress: address.address.trim() } : {}),
        });
        await qc.invalidateQueries({ queryKey: runnersQueryOptions.queryKey, exact: true });
        focusSetupOf(added.name);
        if (getSheetState().parent?.id === sheetId) closeSheet();
        try {
          await router.navigate({ to: "/settings/runners/$name", params: { name: added.name } });
        } catch (navErr) {
          forgetSetupFocus();
          throw navErr;
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === "runner_exists") {
          if (!revealed) setNameOverride(name);
          f.set("name", err.message, { focus: true });
        } else if (err instanceof ApiError && err.code === "invalid_server_address") {
          setMoreOpen(true);
          f.set("address", err.message, { focus: true });
        } else o.fail(err instanceof ApiError ? err.message : FORM_MSG.unreachable);
      } finally {
        setPending(false);
      }
    } finally {
      inFlight.current = false;
    }
  }

  const label = name || host.trim() || COPY.name;
  return (
    <FormFrame
      frame="sheet"
      label={COPY.title}
      onSubmit={() => void submit()}
      onCancel={close}
      submitLabel={COPY.submit(name)}
      pendingLabel={COPY.pending}
      pending={pending}
      outcome={o.outcome}
      ref={form}
    >
      <FormField
        name="runner-host"
        label={COPY.host}
        error={f.errors.host}
        value={host}
        onChange={(e) => {
          setHost(e.target.value);
          setAcknowledged(false);
          f.change("host");
        }}
        onBlur={(e) => f.blur("host", e)}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        className="font-mono"
      />
      <FormField
        name="runner-user"
        label={COPY.user}
        error={f.errors.user}
        value={user}
        onChange={(e) => {
          setUser(e.target.value);
          setAcknowledged(false);
          f.change("user");
        }}
        onBlur={(e) => f.blur("user", e)}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        className="font-mono"
      />
      {revealed ? (
        <FormField
          name="runner-name"
          label={COPY.name}
          help={COPY.nameNote}
          error={f.errors.name}
          value={nameOverride}
          onChange={(e) => {
            setNameOverride(e.target.value);
            setAcknowledged(false);
            f.change("name");
          }}
          onBlur={(e) => f.blur("name", e)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="font-mono"
        />
      ) : (
        host.trim() !== "" && (
          <p className="text-[0.8125rem] leading-[1.125rem]">
            {COPY.name} · <span className="font-mono [overflow-wrap:anywhere]">{name || "…"}</span>{" "}
            ·{" "}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              inForm
              data-skip-validate
              className="-ml-1.5 px-1.5"
              onClick={() => setNameOverride(name)}
            >
              {COPY.change}
            </Button>
            <span className="block text-muted-foreground">{COPY.nameNote}</span>
          </p>
        )
      )}
      <div className="grid min-w-0 gap-2">
        {offerHost ? (
          <SegmentedControl<"docker" | "host">
            legend={COPY.isolation}
            legendVisible
            name="runner-isolation"
            value={isolation}
            describedBy={isolationNoteId}
            options={[
              { value: "docker" as const, label: COPY.docker },
              {
                value: "host" as const,
                label: COPY.hostIsolation,
                ...(hostOff ? { unavailable: true, describedBy: holdNoteId } : {}),
              },
            ]}
            onChange={(v) => {
              setIsolation(v);
              setAcknowledged(false);
            }}
          />
        ) : (
          // One possible value is never a control (DESIGN "Forms"): Docker reads as a line.
          <ReadOnlyLine label={COPY.isolation} describedBy={isolationNoteId}>
            {COPY.docker}
          </ReadOnlyLine>
        )}
        <p
          id={isolationNoteId}
          className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
        >
          {COPY.isolationNote}
        </p>
        {offerHost && hostOff && (
          <p id={holdNoteId} className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
            {COPY.hostRunnersOff}
          </p>
        )}
      </div>
      {riskShown ? (
        <div className="grid min-w-0 gap-1.5">
          <SandboxRiskBlock
            label=""
            variant="runner"
            ssh={riskIdentity}
            checked={acknowledged}
            onChange={(v) => {
              setAcknowledged(v);
              f.change("risk");
            }}
            invalid={Boolean(f.errors.risk)}
            describedBy={f.errors.risk ? `${riskNoteId}-error` : undefined}
          />
          <FieldNote id={riskNoteId} error={f.errors.risk} />
        </div>
      ) : null}
      <MoreOptions
        open={moreOpen}
        onOpenChange={setMoreOpen}
        summary={
          moreOpen
            ? undefined
            : COPY.optionsSummary(
                port.trim(),
                address.mode === "address" ? address.address.trim() : undefined,
              )
        }
      >
        <FormField
          name="runner-port"
          label={COPY.port}
          error={f.errors.port}
          value={port}
          inputMode="numeric"
          onChange={(e) => {
            setPort(e.target.value);
            f.change("port");
          }}
          onBlur={(e) => f.blur("port", e)}
          autoComplete="off"
          className="font-mono"
        />
        <ServerAddressField
          runnerLabel={label}
          value={address}
          error={f.errors.address}
          onChange={(next) => {
            setAddress(next);
            f.change("address");
          }}
        />
      </MoreOptions>
    </FormFrame>
  );
}
