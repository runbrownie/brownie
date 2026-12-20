import { createFileRoute, Link } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/settings/runners/$name")({
  component: RunnerPage,
});

/** The runner page's place until its sections land (PR8 Task 3). */
function RunnerPage() {
  const { name } = Route.useParams();
  return (
    <div className="grid gap-3">
      <Link to="/settings/runners" className="text-sm text-muted-foreground">
        ← Runners
      </Link>
      <h2 className="text-sm font-medium">{name}</h2>
    </div>
  );
}
