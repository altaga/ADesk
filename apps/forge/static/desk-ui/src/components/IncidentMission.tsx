export type MissionStepState = "done" | "active" | "blocked" | "pending";

export interface MissionStep {
  id: string;
  index: string;
  title: string;
  body: string;
  state: MissionStepState;
}

export function IncidentMission({
  steps,
  headline,
  subtitle,
}: {
  steps: MissionStep[];
  headline: string;
  subtitle: string;
}) {
  return (
    <section className="mission-panel" aria-label="Incident mission">
      <header className="mission-head">
        <div>
          <p className="mission-eyebrow">Incident mission</p>
          <h2 className="mission-title">{headline}</h2>
          <p className="brand-subtitle">{subtitle}</p>
        </div>
      </header>
      <ol className="mission-strip">
        {steps.map((step) => (
          <li key={step.id} className={`mission-step state-${step.state}`}>
            <span className="mission-index">{step.index}</span>
            <div className="mission-copy">
              <strong>{step.title}</strong>
              <p>{step.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
