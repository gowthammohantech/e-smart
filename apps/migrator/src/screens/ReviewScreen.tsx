import { useEffect, useMemo, useRef, useState } from 'react';
import { ENTITY_ICON, Icon } from '../components/Icon';
import { Confirm, RunPanel, type Paused } from '../components/Motion';
import { errorMessage, serverUrl } from '../lib/api';
import { ensureChart } from '../lib/business';
import { ENTITIES, type Parsed, type SendResult } from '../lib/entities';
import { defaultOptions } from '../lib/options';
import { activeOf, parsePlans, runPlans } from '../lib/run';
import { reconcile, verifyImport, type Reconciliation } from '../lib/reconcile';
import type { Business, PlanResult, SheetPlan } from '../types';

const entityOf = (id: SheetPlan['entity']) => ENTITIES.find((e) => e.id === id);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Problem = { line: number; message: string; kind: 'fix' | 'duplicate' | 'invalid' | 'plan' };

/**
 * Problems with a sheet's rows: the ones we found reading it, then the ones the server found checking
 * it. With `expand`, a document made of several rows lists each of them (for the file of rows to fix).
 */
export function problemsOf(parsed: Parsed, sent?: SendResult, expand = false): Problem[] {
  const out: Problem[] = parsed.errors.map((e) => ({ line: e.line, message: e.message, kind: e.kind ?? ('fix' as const) }));
  for (const r of sent?.results ?? []) {
    const record = parsed.records[r.index];
    if (!record) continue;
    if (r.status === 'created') continue;
    const message = r.status === 'duplicate' ? r.message || 'Already in your business, so it is skipped.' : r.message || 'The server could not accept this row.';
    const kind = r.status === 'duplicate' ? 'duplicate' : 'invalid';
    for (const line of expand ? (record.rows ?? [record.line]) : [record.line]) out.push({ line, kind, message });
  }
  return out.sort((a, b) => a.line - b.line);
}

/**
 * Review in three calm steps. First what we found in the file, one plain line per sheet. Then the check,
 * with a short wait. Then one clear answer: how many go in, and which rows are left out and why. Nothing
 * moves or opens by itself; the details of a sheet open only when asked for.
 */
export function ReviewScreen({
  business,
  plans,
  setPlans,
  from,
  onBack,
  onDone,
  recount,
}: {
  business: Business;
  plans: SheetPlan[];
  setPlans: (plans: SheetPlan[]) => void;
  /** The platform the data was read from, when it was not a file the person brought. */
  from?: string;
  onBack: () => void;
  /** The import's answers, and the reconciliation worked out after it. */
  onDone: (results: PlanResult[], recon: Reconciliation) => void;
  /** For a connected platform: its counts asked again after the import, by dataset id. */
  recount?: () => Promise<Record<string, number>>;
}) {
  const [checked, setChecked] = useState<Record<string, SendResult>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<{ mode: 'check' | 'import' | 'verify'; index: number } | null>(null);
  const [rows, setRows] = useState<{ done: number; total: number } | undefined>();
  const [stopping, setStopping] = useState(false);
  const stop = useRef<AbortController | null>(null);
  // The server cannot be reached: the run waits for the person to try again or stop.
  const [paused, setPaused] = useState<Paused | null>(null);
  const [asking, setAsking] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [allProblems, setAllProblems] = useState(false);

  // The chart of accounts is read only when a journals sheet needs it (it is slow on a business with many contacts).
  const needsChart = plans.some((p) => p.entity === 'journals' || p.entity === 'budgets');
  const [chartTick, setChartTick] = useState(0);
  const waitingForChart = needsChart && !business.ctx.chartLoaded;
  useEffect(() => {
    if (!waitingForChart) return;
    let live = true;
    void ensureChart(business).then(() => live && setChartTick((n) => n + 1));
    return () => {
      live = false;
    };
  }, [waitingForChart, business]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const parsed = useMemo(() => parsePlans(plans, business), [plans, business, chartTick]);
  const active = useMemo(() => activeOf(plans, parsed), [plans, parsed]);
  const sendable = active.filter((a) => a.parsed.records.length > 0);
  const isChecked = sendable.length > 0 && sendable.every((a) => checked[a.plan.id]);
  const willCreate = sendable.reduce((n, a) => n + (checked[a.plan.id]?.created ?? 0), 0);
  const totalRows = active.reduce((n, a) => n + Math.max(0, a.plan.sheet.rows.length - 1), 0);

  // Every sheet, in the order of the file, with what we know of it.
  const sheets = plans.map((plan, i) => {
    const entity = entityOf(plan.entity);
    const p = parsed[i];
    const sent = checked[plan.id];
    const missing = entity ? entity.fields.filter((f) => f.required && plan.mapping[f.key] === undefined) : [];
    // Rows the plan can't hold were set aside when the file was read; this is the one sentence about them.
    const needs = p?.blocked?.message;
    const problems = p ? problemsOf(p, sent) : [];
    const rows = Math.max(0, plan.sheet.rows.length - 1);
    // Only what the person can act on asks for a look: a row the plan cannot hold, or one already there, is not a mistake.
    const fixes = p ? p.errors.filter((e) => e.kind !== 'plan').length : 0;
    const notInPlan = p ? p.errors.filter((e) => e.kind === 'plan').length : 0;
    const attention = !!entity && !!p && (missing.length > 0 || fixes > 0 || (!!sent && sent.invalid > 0));
    return { plan, entity, p, sent, missing, needs, problems, rows, attention, fixes, notInPlan };
  });
  const leftOut = sheets.reduce((n, s) => n + s.problems.length, 0);
  const attentionSheets = sheets.filter((s) => s.attention).length;
  const everyProblem = sheets.flatMap((s) => s.problems.map((x) => ({ ...x, sheet: s.plan.sheet.name })));
  const steps = sendable.map((a) => ({ id: a.plan.id, title: a.entity.title, count: a.parsed.records.length }));

  const change = (id: string, patch: Partial<SheetPlan>) => {
    setPlans(plans.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    setChecked({});
    setError('');
  };

  const run = async (dryRun: boolean) => {
    setError('');
    setAsking(false);
    setProgress({ mode: dryRun ? 'check' : 'import', index: -1 });
    setRows(undefined);
    setStopping(false);
    stop.current = new AbortController();
    try {
      // Each sheet announces itself as it starts, so the number of announcements is how far along it is.
      const { results, answers } = await runPlans({
        business,
        active,
        dryRun,
        prior: dryRun ? undefined : checked,
        signal: stop.current.signal,
        onPause: (message) =>
          new Promise<boolean>((resolve) => {
            setPaused({
              message,
              onResume: () => {
                setPaused(null);
                resolve(true);
              },
              onStop: () => {
                setPaused(null);
                setStopping(true);
                stop.current?.abort();
                resolve(false);
              },
            });
          }),
        onProgress: (p) => setRows({ done: p.done, total: p.total }),
        onStep: (message) => {
          setBusy(message);
          setProgress((p) => (p ? { ...p, index: p.index + 1 } : p));
        },
      });
      setProgress((p) => (p ? { ...p, index: steps.length } : p));
      if (dryRun && stop.current?.signal.aborted) {
        // A check stopped part way says nothing reliable about the rows: nothing is kept, and it can be run again.
        setError('The check was stopped because the server could not be reached. Nothing was saved. Check again when the server is back.');
      } else if (dryRun) {
        // A moment on the finished wait, so a quick check still reads as done.
        await new Promise((r) => setTimeout(r, 450));
        setChecked(answers);
        setAllProblems(false);
      } else {
        // Before anything is said: the source and Smart counted again, record by record, and put side by side.
        setProgress({ mode: 'verify', index: -1 });
        let recon: Reconciliation;
        try {
          recon = await verifyImport({ business, active, imported: results, recount });
        } catch {
          // Smart could not be checked again: the reconciliation goes by what the import said, and says it is not verified.
          recon = reconcile({ imported: results });
        }
        onDone(results, recon);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
      setPaused(null);
      setProgress(null);
      setRows(undefined);
      stop.current = null;
    }
  };

  // Every row left out is one that is already there: nothing is wrong, there is just nothing new.
  const onlyThere = everyProblem.length > 0 && everyProblem.every((x) => x.kind === 'duplicate');

  // The one answer after the check, in plain words.
  const verdict =
    isChecked &&
    (willCreate === 0
      ? onlyThere
        ? { tone: 'good', title: 'Everything is already in your business', text: 'There is nothing new to add, so you are done.' }
        : { tone: 'bad', title: leftOut > 0 ? 'Nothing can be added yet' : 'Everything is already in your business', text: leftOut > 0 ? 'No row can go in as it is. The reasons are listed below.' : 'There is nothing new to add, so you are done.' }
      : leftOut > 0
        ? { tone: 'warn', title: `${count(willCreate, 'record')} will be added`, text: `${count(leftOut, 'row')} will be left out. You can add the rest now and fix those later.` }
        : { tone: 'good', title: `All good. ${count(willCreate, 'record')} will be added`, text: from ? `Everything from ${from} passed the check.` : 'Everything in your file passed the check.' });

  return (
    <div className="stack">
      <header className="data-head">
        <div className="stack tight">
          <h1>{isChecked ? 'Here is the result' : 'Review your data'}</h1>
          <p className="lead">{isChecked ? 'Nothing is imported until you press Import.' : 'Nothing is imported yet. First we check your data with the server. It only takes a few seconds.'}</p>
        </div>
        <div className="bizchip">
          <span className="bsec-ico">
            <Icon name="building" size={18} />
          </span>
          <span className="who">
            <small>Importing into</small>
            <strong title={business.name}>{business.name}</strong>
          </span>
        </div>
      </header>

      {active.length > 0 && (
        <div className="kpis" aria-label="Summary">
          <div className="kpi">
            <span className="kico">
              <Icon name="layers" size={18} />
            </span>
            <strong>{active.length}</strong>
            <small>{active.length === 1 ? 'Sheet' : 'Sheets'}</small>
          </div>
          <div className="kpi">
            <span className="kico">
              <Icon name="file" size={18} />
            </span>
            <strong>{totalRows}</strong>
            <small>Rows found</small>
          </div>
          {isChecked ? (
            <>
              <div className="kpi good">
                <span className="kico">
                  <Icon name="checkcircle" size={18} />
                </span>
                <strong>{willCreate}</strong>
                <small>Will be added</small>
              </div>
              <div className={`kpi ${leftOut > 0 ? 'warn' : ''}`}>
                <span className="kico">
                  <Icon name="alert" size={18} />
                </span>
                <strong>{leftOut}</strong>
                <small>Left out</small>
              </div>
            </>
          ) : (
            <div className={`kpi ${attentionSheets > 0 ? 'warn' : 'good'}`}>
              <span className="kico">
                <Icon name={attentionSheets > 0 ? 'alert' : 'checkcircle'} size={18} />
              </span>
              <strong>{attentionSheets}</strong>
              <small>{attentionSheets === 1 ? 'Sheet to look at' : 'Sheets to look at'}</small>
            </div>
          )}
        </div>
      )}

      {plans.some((p) => p.demo) && (
        <div className="notice warn">
          <Icon name="alert" size={18} />
          <span>
            <strong>Sample data.</strong> These are made-up records. Importing adds them to <strong>{business.name}</strong> on <strong>{serverUrl()}</strong>, so use a test business, or delete them afterwards (they are tagged “Demo”).
          </span>
        </div>
      )}

      {verdict ? (
        <div className={`verdict ${verdict.tone}`} role="status">
          <span className="vtick" aria-hidden>
            <Icon name={verdict.tone === 'good' ? 'check' : 'alert'} size={22} />
          </span>
          <div>
            <strong>{verdict.title}</strong>
            <span>{verdict.text}</span>
          </div>
        </div>
      ) : (
        active.length > 0 && (
          <div className={`verdict ${attentionSheets > 0 ? 'warn' : 'info'}`}>
            <span className="vtick" aria-hidden>
              <Icon name={attentionSheets > 0 ? 'alert' : 'file'} size={22} />
            </span>
            <div>
              <strong>
                We found {count(active.length, 'sheet')} and {count(totalRows, 'row')}
              </strong>
              <span>{attentionSheets > 0 ? `${count(attentionSheets, 'sheet')} below ${attentionSheets === 1 ? 'needs' : 'need'} a quick look. Rows with a problem are simply left out.` : 'Everything was read correctly.'}</span>
            </div>
          </div>
        )
      )}

      {isChecked && everyProblem.length > 0 && (
        <section className="card stack leftout">
          <div className="steptitle">
            <span className="bsec-ico warn">
              <Icon name="alert" size={18} />
            </span>
            <div>
              <h2>What was left out</h2>
              <p className="muted small" style={{ margin: '2px 0 0' }}>
                {count(everyProblem.length, 'row')}. You can import the rest now and fix these later.
              </p>
            </div>
          </div>
          <ul className="issues">
            {everyProblem.slice(0, allProblems ? 200 : 5).map((x, i) => (
              <li key={`${x.sheet}-${x.line}-${i}`}>
                <span className={`badge ${x.kind === 'duplicate' || x.kind === 'plan' ? 'warn' : 'bad'}`}>{x.kind === 'duplicate' ? 'Already there' : x.kind === 'plan' ? 'Not in your plan' : 'Needs a fix'}</span>
                <span>
                  <strong>
                    {x.sheet}, row {x.line}
                  </strong>
                  <span className="muted">{x.message}</span>
                </span>
              </li>
            ))}
          </ul>
          {everyProblem.length > 5 && (
            <button type="button" className="linkbtn" onClick={() => setAllProblems(!allProblems)}>
              {allProblems ? 'Show fewer' : `Show all ${everyProblem.length}`}
            </button>
          )}
        </section>
      )}

      <div className="sheetlist">
        <h3 className="listhead">{from ? `What we found in ${from}` : 'Sheets in your file'}</h3>
        {sheets.map(({ plan, entity, p, sent, missing, needs, problems, rows, attention, fixes, notInPlan }) => {
          const header = plan.sheet.rows[0] ?? [];
          const isOpen = !!open[plan.id];
          const mapped = entity ? entity.fields.filter((f) => plan.mapping[f.key] !== undefined).length : 0;
          const nothingToImport = !!entity && rows === 0;
          const allThere = !!sent && sent.created === 0 && sent.skipped > 0 && !attention;
          const state = !entity || nothingToImport ? 'skip' : attention ? 'check' : notInPlan > 0 && !(p?.records.length) ? 'skip' : 'good';
          const stateText = !entity ? 'Skipped' : nothingToImport ? 'Empty' : state === 'check' ? '! Check' : state === 'skip' ? 'Not in plan' : allThere ? '✓ Already there' : '✓ Good';
          const line = !entity
            ? 'Skipped. Open the details to choose what it holds.'
            : missing.length > 0
              ? `Choose the column for ${missing.map((f) => f.label).join(', ')}.`
              : sent
                ? [`${count(sent.created, 'record')} will be added`, sent.skipped > 0 && `${sent.skipped} already there`, sent.invalid > 0 && `${sent.invalid} can’t be added`, fixes > 0 && `${count(fixes, 'row')} ${fixes === 1 ? 'needs' : 'need'} a fix`, notInPlan > 0 && `${count(notInPlan, 'row')} not in your plan`].filter(Boolean).join(' · ')
                : nothingToImport
                  ? 'This sheet has no rows to import.'
                  : fixes > 0
                    ? `${count(fixes, 'row')} ${fixes === 1 ? 'needs' : 'need'} a fix and will be left out${notInPlan > 0 ? ` · ${count(notInPlan, 'row')} not in your plan` : ''}`
                    : needs
                      ? needs
                      : `All ${count(rows, 'row')} read correctly`;
          return (
            <section key={plan.id} className={`srow ${state}`}>
              <div className="srow-main">
                <span className="shico">
                  <Icon name={ENTITY_ICON[plan.entity] ?? 'file'} size={20} />
                </span>
                <div className="stitle">
                  <span className="sname">
                    <strong>{plan.sheet.name}</strong>
                    {entity && entity.title.toLowerCase() !== plan.sheet.name.trim().toLowerCase() && <span className="kindtag">{entity.title}</span>}
                    <span className="rowchip">{count(rows, 'row')}</span>
                  </span>
                  <span className="muted small">{line}</span>
                </div>
                <span className={`state ${state}`}>{stateText}</span>
                <button type="button" className={`btn sm ${missing.length > 0 ? 'primary' : ''}`} aria-expanded={isOpen} onClick={() => setOpen({ ...open, [plan.id]: !isOpen })}>
                  {isOpen ? 'Hide details' : missing.length > 0 ? 'Choose columns' : 'Details'}
                  <span className={`chev2 ${isOpen ? 'up' : ''}`} aria-hidden>
                    <Icon name="next" size={14} />
                  </span>
                </button>
              </div>

              {isOpen && (
                <div className="sheet-body stack">
                  <label className="field" style={{ maxWidth: 320 }}>
                    This sheet has
                    <select
                      value={plan.entity}
                      onChange={(e) => {
                        const id = e.target.value as SheetPlan['entity'];
                        const next = entityOf(id);
                        change(plan.id, { entity: id, mapping: next ? next.guess(header) : {}, options: defaultOptions(next, business.ctx) });
                      }}
                    >
                      {ENTITIES.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.title}
                        </option>
                      ))}
                      <option value="skip">Skip this sheet</option>
                    </select>
                  </label>

                  {!entity && (
                    <div className="notice info">
                      <Icon name="info" size={18} />
                      <span>This sheet is skipped. Choose what it holds above if you want to bring it in.</span>
                    </div>
                  )}

                  {entity && p && (
                    <>
                      {needs && (
                        <div className="notice warn">
                          <Icon name="alert" size={18} />
                          <span>{needs}</span>
                        </div>
                      )}
                      {missing.length > 0 && (
                        <div className="notice bad">
                          <Icon name="alert" size={18} />
                          <span>We couldn’t find a column for: {missing.map((f) => f.label).join(', ')}. Choose {missing.length === 1 ? 'it' : 'them'} under “Match columns” below.</span>
                        </div>
                      )}
                      {sent?.warnings.map((w) => (
                        <div key={w} className="notice warn">
                          <Icon name="alert" size={18} />
                          <span>{w}</span>
                        </div>
                      ))}

                      {entity.options?.map((o) => (
                        <div key={o.key} className="options">
                          <strong style={{ fontSize: 13.5 }}>{o.label}</strong>
                          {o.type === 'date' ? (
                            <input
                              type="date"
                              value={plan.options[o.key] ?? ''}
                              max={new Date().toISOString().slice(0, 10)}
                              onChange={(e) => change(plan.id, { options: { ...plan.options, [o.key]: e.target.value } })}
                              style={{ maxWidth: 220 }}
                              aria-label={o.label}
                            />
                          ) : (
                            <div className="seg" role="group" aria-label={o.label}>
                              {(o.choices ?? []).map((c) => (
                                <button key={c.value} type="button" aria-pressed={plan.options[o.key] === c.value} onClick={() => change(plan.id, { options: { ...plan.options, [o.key]: c.value } })}>
                                  {c.label}
                                </button>
                              ))}
                            </div>
                          )}
                          <span className="muted small">{o.hint}</span>
                        </div>
                      ))}

                      <details open={missing.length > 0}>
                        <summary>
                          Match columns <span className={`matched ${missing.length ? 'no' : ''}`}>{missing.length ? `${missing.length} to choose` : `✓ ${mapped} of ${entity.fields.length} matched`}</span>
                        </summary>
                        <div className="map">
                          {entity.fields.map((f) => (
                            <FieldRow key={f.key} label={f.label} required={f.required} header={header} sample={plan.sheet.rows.slice(1).map((r) => r[plan.mapping[f.key] ?? -1]).find((v) => v !== undefined && String(v).trim() !== '')} value={plan.mapping[f.key]} onChange={(v) => change(plan.id, { mapping: { ...plan.mapping, [f.key]: v } })} />
                          ))}
                        </div>
                      </details>

                      {p.records.length > 0 && (
                        <details>
                          <summary>
                            Preview ({Math.min(6, p.records.length)} of {p.records.length})
                          </summary>
                          <div className="scroll">
                            <table>
                              <thead>
                                <tr>
                                  <th>Row</th>
                                  {entity.preview.map((c) => (
                                    <th key={c.label}>{c.label}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {p.records.slice(0, 6).map((r) => (
                                  <tr key={r.line}>
                                    <td>{r.line}</td>
                                    {entity.preview.map((c) => (
                                      <td key={c.label}>{c.value(r.value as never)}</td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </details>
                      )}

                      {plan.entity === 'accounts' && p && p.errors.some((e) => e.kind !== 'plan') && (
                        <AccountFixer plan={plan} errors={p.errors.filter((e) => e.kind !== 'plan')} onChange={(rows) => change(plan.id, { sheet: { ...plan.sheet, rows } })} />
                      )}
                      {problems.length > 0 && <ProblemList problems={problems} />}
                    </>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>

      {error && (
        <div className="notice bad" role="alert">
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
      )}

      {progress && (
        <RunPanel
          mode={progress.mode}
          steps={steps}
          index={Math.max(0, progress.index)}
          rows={rows}
          stopping={stopping}
          paused={paused ?? undefined}
          onStop={
            progress.mode === 'import'
              ? () => {
                  setStopping(true);
                  stop.current?.abort();
                }
              : undefined
          }
          modal
        />
      )}
      {asking && (
        <Confirm title={`Add ${willCreate} ${plans.some((p) => p.demo) ? 'sample ' : ''}${willCreate === 1 ? 'record' : 'records'}?`} confirm={`Import ${willCreate} ${willCreate === 1 ? 'record' : 'records'}`} onConfirm={() => void run(false)} onCancel={() => setAsking(false)}>
          <p>
            They go into <strong>{business.name}</strong> on {serverUrl()}. Rows already there are skipped, so nothing is doubled.
          </p>
        </Confirm>
      )}

      <div className="sticky-actions">
        <button className="btn" onClick={onBack} disabled={!!busy}>
          <Icon name="back" size={16} /> {from ? 'Back to what we found' : 'Choose another file'}
        </button>
        {!isChecked ? (
          <button className="btn primary big" disabled={!sendable.length || !!busy || waitingForChart} onClick={() => void run(true)}>
            {busy || waitingForChart ? <span className="spinner" /> : <Icon name="check" size={18} />}
            {busy ? 'Checking…' : waitingForChart ? 'Reading your accounts…' : 'Check my data'}
          </button>
        ) : (
          <>
            <button className="btn primary big ready" disabled={!!busy || willCreate === 0} onClick={() => setAsking(true)}>
              {busy ? <span className="spinner" /> : <Icon name="upload" size={18} />}
              {busy ? 'Importing…' : willCreate === 0 ? 'Nothing new to import' : `Import ${willCreate} ${plans.some((p) => p.demo) ? 'sample ' : ''}${willCreate === 1 ? 'record' : 'records'}`}
            </button>
            <button className="btn" disabled={!!busy} onClick={() => setChecked({})}>
              Check again
            </button>
          </>
        )}
        {!sendable.length && <span className="muted small">There is nothing ready to import yet.</span>}
        {sendable.length > 0 && (
          <span className="phase" aria-label={isChecked ? 'Step 2 of 2: import' : 'Step 1 of 2: check'}>
            <span className={isChecked ? 'done' : 'on'}>
              <em>{isChecked ? <Icon name="check" size={11} /> : 1}</em> Check
            </span>
            <span className={isChecked ? 'on' : ''}>
              <em>2</em> Import
            </span>
          </span>
        )}
      </div>
    </div>
  );
}

/** The rows to look at, with a filter by kind once there is more than one kind. */
function ProblemList({ problems }: { problems: Problem[] }) {
  const [kind, setKind] = useState<Problem['kind'] | 'all'>('all');
  const label = { fix: 'Fix', duplicate: 'Exists', invalid: 'Rejected', plan: 'Not in plan' } as const;
  const kinds = (Object.keys(label) as Problem['kind'][]).filter((k) => problems.some((x) => x.kind === k));
  const shown = problems.filter((x) => kind === 'all' || x.kind === kind);
  return (
    <details open>
      <summary>Rows to look at ({problems.length})</summary>
      {kinds.length > 1 && (
        <div className="filters" role="group" aria-label="Filter rows">
          <button type="button" aria-pressed={kind === 'all'} onClick={() => setKind('all')}>
            All ({problems.length})
          </button>
          {kinds.map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>
              {label[k]} ({problems.filter((x) => x.kind === k).length})
            </button>
          ))}
        </div>
      )}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Row</th>
              <th>What to look at</th>
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, 100).map((x, i) => (
              <tr key={`${x.line}-${i}`}>
                <td>{x.line}</td>
                <td>
                  <span className={`badge ${x.kind === 'invalid' || x.kind === 'fix' ? 'bad' : 'warn'}`}>{label[x.kind]}</span> {x.message}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shown.length > 100 && <p className="muted small">Showing the first 100. The full list is in the file you can download after the import.</p>}
    </details>
  );
}

function FieldRow({ label, required, header, value, sample, onChange }: { label: string; required?: boolean; header: string[]; value: number | undefined; sample?: unknown; onChange: (v: number | undefined) => void }) {
  return (
    <>
      <label>
        {label}
        {required && <span style={{ color: 'var(--bad)' }}> *</span>}
      </label>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}>
        <option value="">{required ? 'Choose a column…' : 'Not in my file'}</option>
        {header.map((h, i) => (
          <option key={i} value={i}>
            {h || `Column ${i + 1}`}
          </option>
        ))}
      </select>
      <span className="sample" title={sample === undefined ? undefined : String(sample)}>
        {value === undefined ? (
          required ? <span className="miss">Needs a column</span> : <span>—</span>
        ) : (
          <>
            <span className="ok">
              <Icon name="check" size={14} />
            </span>
            {sample === undefined ? 'No values yet' : `e.g. ${String(sample)}`}
          </>
        )}
      </span>
    </>
  );
}

/**
 * A bank account is printed on invoices, so Smart needs its holder, bank, branch, number and IFSC. Elixir Books keeps
 * some of these only for some accounts: they are asked for here, for each account that lacks them, and the account is
 * read again as they are typed. What is typed goes into the account's row; nothing else is changed.
 */
function AccountFixer({ plan, errors, onChange }: { plan: SheetPlan; errors: { line: number; message: string }[]; onChange: (rows: string[][]) => void }) {
  const fields = [
    { key: 'holder', label: 'Account holder' },
    { key: 'bank', label: 'Bank name' },
    { key: 'branch', label: 'Branch' },
    { key: 'number', label: 'Account number' },
    { key: 'ifsc', label: 'IFSC' },
  ].filter((f) => plan.mapping[f.key] !== undefined);
  const nameAt = plan.mapping.name;
  const lines = [...new Set(errors.map((e) => e.line))].filter((n) => n > 1 && plan.sheet.rows[n - 1]);
  if (!fields.length || !lines.length) return null;
  const set = (line: number, key: string, value: string) => {
    const rows = plan.sheet.rows.map((r) => [...r]);
    rows[line - 1][plan.mapping[key] as number] = value;
    onChange(rows);
  };
  return (
    <div className="card stack tight" style={{ padding: 12 }}>
      <strong>Complete these bank accounts</strong>
      <span className="muted small">Smart prints a bank account on invoices, so it needs all of these. Fill in what you know, or leave an account out. Cash boxes need nothing.</span>
      {lines.slice(0, 40).map((line) => {
        const row = plan.sheet.rows[line - 1];
        return (
          <div key={line} className="stack tight" style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
            <strong>{nameAt !== undefined ? row[nameAt] : `Row ${line}`}</strong>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
              {fields.map((f) => (
                <label key={f.key} className="field">
                  {f.label}
                  <input type="text" defaultValue={row[plan.mapping[f.key] as number] ?? ''} onBlur={(e) => e.target.value !== (row[plan.mapping[f.key] as number] ?? '') && set(line, f.key, e.target.value)} />
                </label>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
