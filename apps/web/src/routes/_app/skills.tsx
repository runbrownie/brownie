import { createFileRoute } from "@tanstack/react-router";
import { loadSkillsLibrary } from "@/features/skills/load-library";

// The layout of the skill pages. The Skills list itself is a tab of the Library page (`_library-page/skills.index.tsx`).
export const Route = createFileRoute("/_app/skills")({ loader: loadSkillsLibrary });
