'use client';

import { useEffect, useState } from 'react';

const MODELS_KEY = 'macx-agent-models-v1';
const ASSIGNMENTS_KEY = 'macx-agent-assignments-v1';
const AGENTS = [
  ['volatility', 'Volatility & rate desk'],
  ['spike', 'Spike observer'],
  ['indicators', 'Momentum & indicator desk'],
  ['ticks', 'Tick statistician'],
  ['barrier', 'Barrier monitor'],
  ['entry', 'Entry / exit reviewer'],
  ['master', 'Master agent'],
] as const;

type Model = { provider: string; model: string };

/** Small always-available status card showing which external model is assigned
 * to each workstation specialist. It polls because settings are saved in the
 * same tab's localStorage, which does not emit a storage event there. */
export function AgentModelStatus() {
  const [visible, setVisible] = useState(false);
  const [open, setOpen] = useState(false);
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [models, setModels] = useState<Model[]>([]);

  useEffect(() => {
    const sync = () => {
      setVisible(window.location.pathname === '/');
      try {
        const rawAssignments = localStorage.getItem(ASSIGNMENTS_KEY);
        const rawModels = localStorage.getItem(MODELS_KEY);
        const parsedAssignments = rawAssignments ? JSON.parse(rawAssignments) : {};
        const parsedModels = rawModels ? JSON.parse(rawModels) : [];
        setAssignments(parsedAssignments && typeof parsedAssignments === 'object' && !Array.isArray(parsedAssignments) ? parsedAssignments : {});
        setModels(Array.isArray(parsedModels) ? parsedModels : []);
      } catch {
        setAssignments({});
        setModels([]);
      }
    };
    sync();
    const timer = window.setInterval(sync, 750);
    window.addEventListener('storage', sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('storage', sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  if (!visible) return null;
  const assignedCount = AGENTS.filter(([id]) => Boolean(assignments[id])).length;

  return (
    <aside className="fixed bottom-14 right-3 z-[105] w-64 font-mono text-[10px] text-slate-100 sm:bottom-4 sm:right-4" aria-label="Agent model assignments">
      {open && (
        <section className="mb-2 rounded-xl border border-cyan-300/25 bg-[#08111b]/95 p-3 shadow-2xl backdrop-blur">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <h2 className="font-bold tracking-wider text-cyan-200">MODEL CONNECTIONS</h2>
              <p className="mt-0.5 text-[9px] text-slate-400">Assignments used by the swarm when RUN AUTO is active.</p>
            </div>
            <button type="button" className="px-2 py-1 text-slate-400 hover:text-white" onClick={() => setOpen(false)} aria-label="Close model status">×</button>
          </div>
          <div className="max-h-64 space-y-1 overflow-y-auto">
            {AGENTS.map(([id, title]) => {
              const assignment = assignments[id];
              const model = models.find(item => `${item.provider} / ${item.model}` === assignment);
              return (
                <div key={id} className="flex items-start justify-between gap-2 rounded-md border border-slate-800 bg-black/20 px-2 py-1.5">
                  <span className="text-slate-300">{title}</span>
                  <span className={`max-w-32 truncate text-right ${model ? 'text-emerald-300' : 'text-slate-500'}`} title={model ? `${model.provider} / ${model.model}` : 'Local analysis only'}>
                    {model ? `${model.provider} / ${model.model}` : 'LOCAL ONLY'}
                  </span>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-[9px] text-slate-500">Assigned external models: {assignedCount}/{AGENTS.length}. Local specialists remain active regardless.</p>
        </section>
      )}
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        className="ml-auto flex items-center gap-2 rounded-full border border-cyan-300/25 bg-[#08111b]/95 px-3 py-2 text-cyan-100 shadow-lg backdrop-blur hover:border-cyan-200/50"
        aria-expanded={open}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${assignedCount ? 'bg-emerald-400' : 'bg-slate-500'}`} />
        AGENT MODELS {assignedCount}/{AGENTS.length}
      </button>
    </aside>
  );
}
