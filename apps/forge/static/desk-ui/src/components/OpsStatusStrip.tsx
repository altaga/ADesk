type Tone = "ok" | "warn" | "danger" | "idle";

export interface OpsCell {
  index: string;
  label: string;
  value: string;
  detail?: string;
  tone: Tone;
}

export function OpsStatusStrip({ cells }: { cells: OpsCell[] }) {
  return (
    <section className="ops-strip" aria-label="Edge board posture">
      {cells.map((cell) => (
        <article key={cell.index} className={`ops-cell tone-${cell.tone}`}>
          <div className="ops-cell-meta">
            <span className="ops-index">{cell.index}</span>
            <span className="ops-label">{cell.label}</span>
          </div>
          <strong className="ops-value">{cell.value}</strong>
          {cell.detail ? <p className="ops-detail">{cell.detail}</p> : null}
        </article>
      ))}
    </section>
  );
}
