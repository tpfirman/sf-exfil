import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api } from './api.js';
import { DataStep } from './components/DataStep.js';
import { DestinationStep } from './components/DestinationStep.js';
import { OptionsStep } from './components/OptionsStep.js';
import { OrgStep } from './components/OrgStep.js';
import { ProgressStep } from './components/ProgressStep.js';
import { ReportStep } from './components/ReportStep.js';
import { ReviewStep } from './components/ReviewStep.js';
import { Stepper } from './components/Stepper.js';
import { errorText } from './components/ui.js';
import { EMPTY_PROGRESS, type ProgressModel, reduceEvent } from './progress.js';
import { selectionFromProfile } from './selection.js';
import type { OrgObject, Profile, RunSnapshot, Session } from './types.js';
import { DEFAULT_DESTINATION, DEFAULT_OPTIONS, fromProfile, type Step, toProfile } from './wizard.js';

type Selection = Pick<Profile, 'preset' | 'objects' | 'exclude' | 'history'>;
const ACTIVE = new Set(['running', 'pausing']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function App({ api, initialOrg = null }: { api: Api; initialOrg?: string | null }) {
  const [session, setSession] = useState<Session | null>(null);
  const [step, setStep] = useState<Step>('org');
  const [org, setOrg] = useState<string | null>(initialOrg);
  const [objects, setObjects] = useState<OrgObject[] | null>(null);
  const [objectsError, setObjectsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Exact counts fetched on request (Choose data); null = Salesforce couldn't count it. */
  const [exact, setExact] = useState<Map<string, number | null>>(new Map());
  const pendingSelection = useRef<Selection | null>(null);
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  const [destination, setDestination] = useState(DEFAULT_DESTINATION);
  const [password, setPassword] = useState('');

  const [run, setRun] = useState<RunSnapshot | null>(null);
  const [model, setModel] = useState<ProgressModel>(EMPTY_PROGRESS);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const lastSeq = useRef(0);
  const following = useRef<AbortController | null>(null);

  useEffect(() => {
    api.session().then(setSession, () => {});
  }, [api]);

  // Objects for the chosen org; a loaded profile's selection is applied once they arrive.
  useEffect(() => {
    if (!org) return;
    let live = true;
    setObjects(null);
    setObjectsError(null);
    setExact(new Map());
    api.objects(org).then(
      (r) => {
        if (!live) return;
        setObjects(r.objects);
        setSelected(selectionFromProfile(r.objects, pendingSelection.current ?? { preset: 'business' }));
        pendingSelection.current = null;
      },
      (e: unknown) => live && setObjectsError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [api, org]);

  /** Follow the run's events until it stops; reconnects if the stream drops while it's still running. */
  const follow = useCallback(async () => {
    following.current?.abort();
    const ac = new AbortController();
    following.current = ac;
    for (;;) {
      try {
        await api.events(lastSeq.current, (seq, e) => {
          lastSeq.current = Math.max(lastSeq.current, seq);
          setModel((m) => reduceEvent(m, e));
        }, ac.signal);
      } catch {
        if (ac.signal.aborted) return;
      }
      if (ac.signal.aborted) return;
      const cur = await api.currentRun().catch(() => null);
      if (cur?.run) setRun(cur.run);
      if (!cur?.run || !ACTIVE.has(cur.run.state)) {
        if (cur?.run && (cur.run.state === 'complete' || cur.run.state === 'partial')) setStep('report');
        return;
      }
      await sleep(1000);
    }
  }, [api]);

  // Rejoin an export that is already running (or finished) in this server session, e.g. after a reload.
  useEffect(() => {
    let live = true;
    api.currentRun().then(
      (r) => {
        if (!live || !r.run) return;
        setRun(r.run);
        setOrg((o) => o ?? r.run!.org);
        setStep(ACTIVE.has(r.run.state) || r.run.state === 'paused' ? 'progress' : 'report');
        lastSeq.current = 0;
        setModel(EMPTY_PROGRESS);
        void follow();
      },
      () => {},
    );
    return () => {
      live = false;
      following.current?.abort();
    };
  }, [api, follow]);

  const countObjects = async (names: string[]): Promise<number> => {
    if (!org || names.length === 0) return 0;
    const r = await api.counts(org, names, options.includeDeleted);
    setExact((m) => {
      const next = new Map(m);
      for (const [n, c] of Object.entries(r.counts)) next.set(n, c);
      return next;
    });
    return r.apiCalls;
  };

  const profile = useMemo(() => (org && objects ? toProfile(org, objects, selected, options, destination) : null), [org, objects, selected, options, destination]);
  const runActive = run !== null && ACTIVE.has(run.state);

  const start = async (fresh: boolean, folder?: { outDir: string; password?: string }) => {
    if (!org || !profile) return;
    setStarting(true);
    setStartError(null);
    try {
      const r = folder
        ? await api.resumeFolder(org, folder.outDir, folder.password)
        : await api.startRun(org, profile, destination.encrypt ? password : undefined, fresh);
      lastSeq.current = 0;
      setModel(EMPTY_PROGRESS);
      setRun(r.run);
      setStep('progress');
      void follow();
    } catch (e) {
      setStartError(errorText(e));
    } finally {
      setStarting(false);
    }
  };

  const control = async (fn: () => Promise<{ run: RunSnapshot }>, thenFollow: boolean) => {
    setRunBusy(true);
    setRunError(null);
    try {
      const r = await fn();
      setRun(r.run);
      if (thenFollow) void follow();
    } catch (e) {
      setRunError(errorText(e));
    } finally {
      setRunBusy(false);
    }
  };

  const loadProfile = async (name: string) => {
    const { profile: p } = await api.loadProfile(name);
    const w = fromProfile(p);
    setOptions(w.options);
    setDestination(w.destination);
    if (w.org && w.org !== org) {
      pendingSelection.current = w.selection;
      setOrg(w.org);
    } else if (objects) {
      setSelected(selectionFromProfile(objects, w.selection));
    } else {
      pendingSelection.current = w.selection;
    }
  };

  const enabled = (s: Step): boolean => {
    if (runActive) return s === 'progress' || s === 'report';
    switch (s) {
      case 'org':
        return true;
      case 'data':
        return org !== null;
      case 'options':
      case 'destination':
      case 'review':
        return org !== null && selected.size > 0;
      case 'progress':
      case 'report':
        return run !== null;
    }
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden="true">
            ⇣
          </span>
          sf-exfil
          <span className="muted"> read-only Salesforce export</span>
        </div>
        <div className="muted small">{session ? `v${session.version} · ${org ?? 'no org selected'}` : ''}</div>
      </header>
      <Stepper current={step} enabled={enabled} onSelect={setStep} />
      <main>
        {step === 'org' ? (
          <OrgStep
            api={api}
            org={org}
            onOrg={(o) => {
              if (o !== org) setOrg(o);
            }}
            onLoadProfile={loadProfile}
            onNext={() => setStep('data')}
          />
        ) : null}
        {step === 'data' ? (
          <DataStep
            objects={objects}
            error={objectsError}
            selected={selected}
            onChange={setSelected}
            history={options.history}
            onHistory={(history) => setOptions((o) => ({ ...o, history }))}
            exact={exact}
            onCount={countObjects}
            onBack={() => setStep('org')}
            onNext={() => setStep('options')}
          />
        ) : null}
        {step === 'options' ? <OptionsStep value={options} onChange={setOptions} onBack={() => setStep('data')} onNext={() => setStep('destination')} /> : null}
        {step === 'destination' && org ? (
          <DestinationStep
            api={api}
            org={org}
            value={destination}
            onChange={setDestination}
            password={password}
            onPassword={setPassword}
            onBack={() => setStep('options')}
            onNext={() => setStep('review')}
          />
        ) : null}
        {step === 'review' && org && profile ? (
          <ReviewStep api={api} org={org} profile={profile} starting={starting} startError={startError} onBack={() => setStep('destination')} onEditOptions={() => setStep('options')} onExclude={(names) => setSelected((s) => new Set([...s].filter((n) => !names.includes(n))))} onStart={(f) => void start(f)} onResumeFolder={(outDir, pw) => void start(false, { outDir, ...(pw ? { password: pw } : {}) })} />
        ) : null}
        {step === 'progress' && run ? (
          <ProgressStep
            run={run}
            model={model}
            busy={runBusy}
            error={runError}
            onPause={() => void control(api.pause, false)}
            onResume={() => void control(api.resume, true)}
            onReport={() => setStep('report')}
          />
        ) : null}
        {step === 'report' && run ? (
          <ReportStep
            api={api}
            run={run}
            onNew={() => setStep('org')}
            busy={runBusy}
            error={runError}
            onRetry={() => {
              lastSeq.current = 0;
              setModel(EMPTY_PROGRESS);
              setStep('progress');
              void control(api.resume, true);
            }}
          />
        ) : null}
      </main>
    </div>
  );
}
