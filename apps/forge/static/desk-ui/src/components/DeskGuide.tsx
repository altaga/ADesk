import { useState } from "react";

export type DeskView = "chat" | "shell" | "telemetry" | "fleet" | "approvals";

interface GuideStep {
  title: string;
  view: DeskView;
  body: string;
}

const TOUR_STEPS: GuideStep[] = [
  {
    title: "1. Jira + Confluence Context",
    view: "chat",
    body: "ADesk reads the active Jira ticket and searches matching Confluence runbooks automatically before calling any model.",
  },
  {
    title: "2. Hybrid AI Ladder",
    view: "chat",
    body: "Short turns stay free on local Ollama; complex incident diagnosis routes to Cloudflare Workers AI with live Jetson telemetry.",
  },
  {
    title: "3. Machine Shell & Telemetry",
    view: "shell",
    body: "Read-only checks execute immediately on the paired board; mutating commands pause in the HITL Approvals queue.",
  },
  {
    title: "4. Fleet & Outbound Pairing",
    view: "fleet",
    body: "Boards dial out over WebSocket to Cloudflare Relay using one-time ADK-XXXX pairing codes — zero open inbound ports.",
  },
  {
    title: "5. HITL Governance & Jira Audit",
    view: "approvals",
    body: "Every approval/rejection executes only after human sign-off and writes an automatic audit comment back to Jira.",
  },
];

interface DeskGuideProps {
  onNavigate: (view: DeskView) => void;
}

export function DeskGuide({ onNavigate }: DeskGuideProps) {
  const [open, setOpen] = useState(false);
  const [stepIdx, setStepIdx] = useState(0);
  const [reply, setReply] = useState(
    "Hi, I'm the ADesk Guide. Type /tour or ask me to open shell, telemetry, fleet, or approvals.",
  );
  const [input, setInput] = useState("");

  const startTour = () => {
    setStepIdx(0);
    onNavigate(TOUR_STEPS[0].view);
    setReply(`${TOUR_STEPS[0].title}: ${TOUR_STEPS[0].body}`);
  };

  const nextStep = () => {
    const next = (stepIdx + 1) % TOUR_STEPS.length;
    setStepIdx(next);
    onNavigate(TOUR_STEPS[next].view);
    setReply(`${TOUR_STEPS[next].title}: ${TOUR_STEPS[next].body}`);
  };

  const handleAsk = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = input.trim();
    const q = raw.toLowerCase();
    if (!q) return;
    setInput("");

    if (q.includes("/tour") || q.includes("tour") || q.includes("introduce")) {
      startTour();
      return;
    }
    if (q.includes("shell") || q.includes("terminal") || q.includes("command")) {
      onNavigate("shell");
      setReply("Opened Machine Shell: read-only checks run immediately; mutations enter HITL approval.");
      return;
    }
    if (q.includes("telemetry") || q.includes("board") || q.includes("gpu") || q.includes("ollama")) {
      onNavigate("telemetry");
      setReply("Opened Board Telemetry & Ollama models view.");
      return;
    }
    if (q.includes("fleet") || q.includes("pair")) {
      onNavigate("fleet");
      setReply("Opened Fleet view. Use Pair Edge Board to issue a one-time ADK-XXXX code.");
      return;
    }
    if (q.includes("approv") || q.includes("audit") || q.includes("confluence")) {
      onNavigate("approvals");
      setReply("Opened HITL Approvals & Audit: decisions post structured comments directly to Jira.");
      return;
    }
    onNavigate("chat");
    setReply(
      "Corporate flow: Jira Ticket → Confluence + Live Telemetry → AI Diagnosis → HITL Approval → Jira Audit Comment.",
    );
  };

  return (
    <aside className="guide-dock" aria-label="ADesk Guide">
      {open ? (
        <section className="guide-card">
          <div className="guide-header">
            <span className="guide-title">ADesk Guide</span>
            <div className="guide-actions">
              <button type="button" className="btn btn-sm" onClick={startTour}>
                /tour
              </button>
              <button type="button" className="btn btn-sm" onClick={nextStep}>
                Next
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setOpen(false)}>
                Hide
              </button>
            </div>
          </div>
          <p className="guide-body">{reply}</p>
          <form className="form-row" onSubmit={handleAsk}>
            <input
              aria-label="Ask ADesk Guide"
              className="field-input grow"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="/tour, open shell, telemetry…"
            />
            <button type="submit" className="btn btn-primary btn-sm">
              Go
            </button>
          </form>
        </section>
      ) : (
        <button type="button" className="btn btn-primary guide-fab" onClick={() => setOpen(true)}>
          ADesk Guide
        </button>
      )}
    </aside>
  );
}
