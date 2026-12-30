import { useEffect, useState } from 'react';
import { ENTITY_ICON, Icon, type IconName } from '../components/Icon';
import { errorMessage } from '../lib/api';
import type { Dataset, Findings, ReadProgress } from '../lib/connect';
import { canBring, defaultPicks, plansFromFindings, recordsChosen, targetOf, type Picks } from '../lib/findings';
import type { Business, SheetPlan } from '../types';

/** The icon for a kind of record: its own, else the kind of data it becomes, else a plain page. */
const ICONS: Record<string, IconName> = { customers: 'users', suppliers: 'users', items: 'box', invoices: 'receipt', purchaseBills: 'cart', salesReturns: 'receipt', quotations: 'receipt', purchaseOrders: 'cart', paymentsMade: 'wallet', receipts: 'wallet', bankAccounts: 'scale', transporters: 'users' };
const iconOf = (d: Dataset): IconName => ICONS[d.id] ?? ENTITY_ICON[d.targets[0]?.entity ?? ''] ?? 'file';

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/**
 * The step after connecting, for any platform that is read by signing in: what was found there, laid out the same
 * whichever platform it is. The person ticks what to bring, and for anything that could be saved in more than one
 * way (an old invoice as an opening balance or as a normal invoice) chooses where it goes. Every record can be
 * looked over here. Continuing hands the review step the same sheet plans a spreadsheet would.
 */
export function FindingsScreen({
  title,
  who,
  loadKey,
  load,
  readingNote = 'This takes a few seconds. We only read; nothing in your old account is changed.',
  emptyHint = 'If you expected some, go back and check you connected the right account.',
  business,
  onBack,
  onReady,
}: {
  /** The platform, in a sentence: "Elixir Books". */
  title: string;
  /** What was read there: the connected account's business, or the files brought. */
  who: string;
  /** Changes when what is read changes (another account, other files), so it is read again. */
  loadKey: string;
  /** Reads what was found: a connected platform asks the server, a file's converter reads the files. */
  load: (onProgress: (p: ReadProgress) => void) => Promise<Findings>;
  readingNote?: string;
  emptyHint?: string;
  business: Business;
  onBack: () => void;
  onReady: (plans: SheetPlan[]) => void;
}) {
  const [findings, setFindings] = useState<Findings | null>(null);
  const [picks, setPicks] = useState<Picks>({});
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  // A big business is read a page at a time: how far that has got.
  const [reading, setReading] = useState<ReadProgress | null>(null);

  useEffect(() => {
    let live = true;
    setFindings(null);
    setError('');
    setReading(null);
    load((p) => live && setReading(p))
      .then((f) => {
        if (!live) return;
        setFindings(f);
        setPicks(defaultPicks(f.datasets));
      })
      .catch((err) => live && setError(errorMessage(err)));
    return () => {
      live = false;
    };
    // `load` is made afresh on every render by whoever shows this screen; what is read is named by `loadKey`.
  }, [business.id, loadKey, attempt]);

  const header = (
    <header className="data-head">
      <div className="stack tight">
        <h1>{findings ? 'Here’s what we found' : `Reading your ${title} data`}</h1>
        <p className="lead">
          {findings
            ? `This is what ${who.toLowerCase().includes(title.toLowerCase()) ? who : `${who} in ${title}`} has that ${business.name} can use. Choose what to bring over. Nothing is saved until you have reviewed it.`
            : readingNote}
        </p>
      </div>
      <div className="bizchip">
        <span className="bsec-ico">
          <Icon name="building" size={18} />
        </span>
        <span className="who">
          <small>Reading from</small>
          <strong title={`${title} · ${who}`}>
            {title} · {who}
          </strong>
        </span>
        <button className="btn link small" onClick={onBack}>
          Change
        </button>
      </div>
    </header>
  );

  if (error)
    return (
      <div className="stack">
        {header}
        <div className="notice bad" role="alert">
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
        <div className="row">
          <button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
          <button className="btn" onClick={onBack}>
            Back
          </button>
        </div>
      </div>
    );

  if (!findings)
    return (
      <div className="stack" aria-busy="true">
        {header}
        <p className="muted row" role="status">
          <span className="spinner" /> {reading ? `Reading ${reading.title.toLowerCase()}: ${reading.done.toLocaleString('en-IN')} of ${reading.total.toLocaleString('en-IN')}…` : `Reading your ${title} data…`}
        </p>
        <div className="kpis">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton" style={{ minHeight: 70 }} />
          ))}
        </div>
        <div className="skeleton" style={{ minHeight: 150 }} />
      </div>
    );

  const chosen = recordsChosen(findings.datasets, picks);
  const nothing = findings.datasets.every((d) => d.count === 0);
  const change = (id: string, patch: Partial<Picks[string]>) => setPicks((p) => ({ ...p, [id]: { ...p[id], ...patch } }));

  return (
    <div className="stack">
      {header}

      <div className="kpis">
        {findings.datasets.map((d) => (
          <div key={d.id} className={`kpi ${d.count && canBring(d) ? 'good' : ''}`}>
            <span className="kico">
              <Icon name={iconOf(d)} size={20} />
            </span>
            <strong>{d.count.toLocaleString('en-IN')}</strong>
            <small>{d.title}</small>
          </div>
        ))}
      </div>

      {nothing && (
        <div className="notice info" role="status">
          <Icon name="info" size={18} />
          <span>
            We didn’t find any customers, items or invoices in {who}. {emptyHint}
          </span>
        </div>
      )}

      <section className="card stack datacard">
        <div className="steptitle">
          <span className="stepno">1</span>
          <div>
            <h2>Choose what to bring over</h2>
            <p className="muted small" style={{ margin: '4px 0 0' }}>
              Everything in your account is listed. What {business.name}’s plan includes can be ticked; what it doesn’t include is shown, but can’t be selected until the plan does.
            </p>
          </div>
        </div>
        {[
          { key: 'available', title: null, list: findings.datasets.filter((d) => canBring(d)) },
          { key: 'locked', title: 'Not in your plan', list: findings.datasets.filter((d) => d.access?.state === 'locked') },
        ]
          .filter((g) => g.list.length > 0)
          .map((g) => (
            <div key={g.key} className="stack tight">
              {g.title && <h3 className="group-title">{g.title}</h3>}
              {g.list.map((d) => (
                <Found key={d.id} dataset={d} pick={picks[d.id] ?? { include: false, target: 0 }} business={business} onChange={(patch) => change(d.id, patch)} picks={picks} />
              ))}
            </div>
          ))}
      </section>

      {findings.skipped.map((s) => (
        <div key={s.label} className="notice warn" role="status">
          <Icon name="info" size={18} />
          <span>
            <strong>
              {s.label}: {s.count.toLocaleString('en-IN')}.
            </strong>{' '}
            {s.reason}
          </span>
        </div>
      ))}

      <div className="sticky-actions">
        <button className="btn" onClick={onBack}>
          <Icon name="back" size={16} /> Back
        </button>
        <button className="btn primary big" disabled={chosen === 0} onClick={() => onReady(plansFromFindings(title, findings.datasets, picks, business.ctx))}>
          Review {chosen ? count(chosen, 'record') : 'what you chose'} <Icon name="next" size={16} />
        </button>
        <span className="muted small">You see every problem before anything is saved.</span>
      </div>
    </div>
  );
}

/** One kind of record: tick it, choose where it goes if there is a choice, and look it over. */
function Found({ dataset: d, pick, picks, business, onChange }: { dataset: Dataset; pick: Picks[string]; picks: Picks; business: Business; onChange: (patch: Partial<Picks[string]>) => void }) {
  const target = targetOf(d, picks);
  const rows = d.preview?.rows ?? [];
  const bring = canBring(d);
  const blocked = d.access && d.access.state !== 'available' ? d.access : undefined;
  // A long list is only drawn once it is opened, so a business with thousands of records opens quickly.
  const [listed, setListed] = useState(false);
  return (
    <div className="found">
      <label className={`entity ${pick.include && bring ? 'on' : ''} ${bring ? '' : 'locked'}`} aria-disabled={!bring || d.count === 0}>
        <input type="checkbox" checked={pick.include && bring} disabled={!bring || d.count === 0} onChange={() => onChange({ include: !pick.include })} />
        <span className="ico">
          <Icon name={pick.include && bring ? 'check' : iconOf(d)} size={18} />
        </span>
        <span>
          <strong>{d.title}</strong>
          {d.blurb && <span className="t">{d.blurb}</span>}
          {blocked && <span className="t lockmsg">{blocked.message}</span>}
        </span>
        <span className={`badge ${d.count && bring ? 'good' : ''}`} style={{ marginLeft: 'auto' }}>
          {blocked?.state === 'locked' ? `${d.count.toLocaleString('en-IN')} found · ${blocked.requires}` : d.count ? `${d.count.toLocaleString('en-IN')} found` : 'None found'}
        </span>
      </label>

      {pick.include && bring && d.targets.length > 1 && (
        <div className="options">
          <strong>Where should these go in {business.name}?</strong>
          <div className="seg" role="group" aria-label={`Where ${d.title.toLowerCase()} go`}>
            {d.targets.map((t, i) => (
              <button key={t.label} type="button" aria-pressed={pick.target === i} onClick={() => onChange({ target: i })}>
                {t.label}
              </button>
            ))}
          </div>
          {target.hint && (
            <p className="muted small" style={{ margin: 0 }}>
              {target.hint}
            </p>
          )}
        </div>
      )}

      {(pick.include || blocked?.state === 'locked') && d.preview && rows.length > 0 && (
        <details className="found-list" onToggle={(e) => setListed(e.currentTarget.open)}>
          <summary>{rows.length < d.count ? `See the first ${rows.length.toLocaleString('en-IN')} of ${d.count.toLocaleString('en-IN')}` : `See all ${count(d.count, 'record')}`}</summary>
          {listed && (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    {d.preview.columns.map((c) => (
                      <th key={c}>{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      {r.map((cell, j) => (
                        <td key={j}>{cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      )}
    </div>
  );
}
