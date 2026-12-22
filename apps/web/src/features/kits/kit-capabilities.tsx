import { FieldShell } from "@/components/field-shell";
import { Input } from "@/components/ui/input";
import { type ConfigFormProps, ConfigFormShell } from "@/features/config/config-form";
import { EnvironmentSection } from "@/features/config/environment-section";
import { McpSection } from "@/features/config/mcp-section";
import { CONFIG_COPY } from "@/features/config/messages";
import { useFieldNote } from "@/features/config/scope";
import { Section, WrongType } from "@/features/config/section";
import { SkillsSection } from "@/features/config/skills-section";
import { readString } from "@/features/config/tolerant";
import { useScalar } from "@/features/config/use-scalar";
import { PermanentName } from "@/features/profiles/profile-name";

/** kit.yaml's limits (shared `kitYamlSchema`). */
const DISPLAY_NAME_MAX = 80;
const DESCRIPTION_MAX = 200;

export const KIT_IDENTITY_COPY = {
  title: "Kit",
  displayName: "Display name",
  description: "Description",
} as const;

/**
 * A kit's Configuration form (spec §13.6): its identity, then the capability sections a kit holds (env and secrets,
 * MCP servers, skills), each over kit.yaml and mcp.json with "This kit" as the one group. A kit has no run
 * settings, credential, permissions, persona or spawning, and its rows have no source lines (every row is this kit).
 * An explicit variant beside `AgentConfigForm` and `ProfileConfigForm`, not a mode flag on either.
 */
export function KitCapabilities({ name, ...props }: ConfigFormProps & { name: string }) {
  return (
    <ConfigFormShell {...props} ownGroup={CONFIG_COPY.thisKit} scopeRef={{ kind: "kit", name }}>
      <KitIdentitySection name={name} />
      <EnvironmentSection />
      <McpSection />
      <SkillsSection />
    </ConfigFormShell>
  );
}

/** The display name (empty falls back to the folder name), the permanent folder line, then the optional description. */
function KitIdentitySection({ name }: { name: string }) {
  return (
    <Section title={KIT_IDENTITY_COPY.title}>
      <DisplayNameField name={name} />
      <DescriptionField />
    </Section>
  );
}

function DisplayNameField({ name }: { name: string }) {
  const { scope, own, set } = useScalar("displayName");
  const note = useFieldNote("displayName");
  const r = readString(own);
  if (!r.ok) return <WrongType field="displayName" label={KIT_IDENTITY_COPY.displayName} />;
  const folderId = "kit-folder-name";
  return (
    <FieldShell
      name="displayName"
      label={KIT_IDENTITY_COPY.displayName}
      error={note.error}
      warning={note.warning}
      describedBy={folderId}
      below={<PermanentName id={folderId} name={name} />}
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          value={r.value ?? ""}
          // Unset, the display name is the folder name.
          placeholder={name}
          maxLength={DISPLAY_NAME_MAX}
          autoComplete="off"
          readOnly={scope.meta.readOnly}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => set(e.target.value.trim() === "" ? undefined : e.target.value)}
        />
      )}
    </FieldShell>
  );
}

/** A kit's description is optional (unlike a profile's): emptied, the key goes. The server's rules (one line, 200
 *  characters) come back as the field's issue. */
function DescriptionField() {
  const { scope, own, set } = useScalar("description");
  const note = useFieldNote("description");
  const r = readString(own);
  if (!r.ok) return <WrongType field="description" label={KIT_IDENTITY_COPY.description} />;
  return (
    <FieldShell
      name="description"
      label={KIT_IDENTITY_COPY.description}
      error={note.error}
      warning={note.warning}
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          value={r.value ?? ""}
          maxLength={DESCRIPTION_MAX}
          autoComplete="off"
          readOnly={scope.meta.readOnly}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => set(e.target.value === "" ? undefined : e.target.value)}
        />
      )}
    </FieldShell>
  );
}
