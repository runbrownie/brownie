import { FieldShell } from "@/components/field-shell";
import { Textarea } from "@/components/ui/textarea";
import { StaticValue } from "@/features/agents/identity";
import { useChiefLock } from "./chief-lock";
import { CONFIG_COPY } from "./messages";
import { useConfigScope } from "./scope";
import { Section } from "./section";

/**
 * Spec §8.4, §13.3: the persona is the agent's `persona.md`, edited here as the same draft its file tab edits. The
 * workspace's AGENTS.md is the agent's own notes: never shown here.
 */
export function PersonaSection() {
  const s = useConfigScope();
  const text = s.state.files["persona.md"];
  const { setFile } = s.actions;
  const { readOnly, asText } = s.meta;
  const chief = useChiefLock();
  // A Chief of Staff's role is not a file (CoS spec §3.4): rendered into its instructions at every start.
  if (chief)
    return (
      <Section id="persona" title="Persona">
        <p className="text-sm text-muted-foreground">{CONFIG_COPY.chiefPersona}</p>
      </Section>
    );
  if (asText)
    return (
      <Section id="persona" title="Persona">
        <StaticValue label="Persona" name="persona" mono pre={Boolean(text)} muted={!text}>
          {text || CONFIG_COPY.none}
        </StaticValue>
      </Section>
    );
  return (
    <Section id="persona" title="Persona">
      <FieldShell name="persona" label="Persona" hideLabel help={CONFIG_COPY.personaHelp}>
        {({ id, describedBy }) => (
          <Textarea
            id={id}
            value={text}
            readOnly={readOnly}
            spellCheck
            className="min-h-32 font-mono text-[0.8125rem]"
            aria-describedby={describedBy}
            onChange={(e) => {
              const next = e.target.value;
              setFile("persona.md", () => next);
            }}
          />
        )}
      </FieldShell>
    </Section>
  );
}
