import { createFileRoute } from "@tanstack/react-router";
import { RunnersSection } from "@/features/runners/runners-section";

export const Route = createFileRoute("/_app/settings/runners/")({ component: RunnersSection });
