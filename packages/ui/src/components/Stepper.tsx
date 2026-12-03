import { STEPS, type Step } from '../wizard.js';

export function Stepper({ current, enabled, onSelect }: { current: Step; enabled: (s: Step) => boolean; onSelect: (s: Step) => void }) {
  const idx = STEPS.findIndex((s) => s.id === current);
  return (
    <nav className="stepper" aria-label="Export steps">
      <ol>
        {STEPS.map((s, i) => {
          const state = i < idx ? 'done' : i === idx ? 'current' : 'todo';
          return (
            <li key={s.id} className={`step step-${state}`}>
              <button type="button" disabled={!enabled(s.id) || s.id === current} aria-current={s.id === current ? 'step' : undefined} onClick={() => onSelect(s.id)}>
                <span className="step-num">{i + 1}</span>
                <span className="step-label">{s.label}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
