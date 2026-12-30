import { useState } from 'react';
import { ENTITY_ICON, Icon } from '../components/Icon';
import { Confetti, useCountUp } from '../components/Motion';
import { BrandMark } from '../components/Brand';
import { buildProblemsFile } from '../lib/sheets';
import { saveFile } from '../lib/save';
import { WEB_APP_URL, openExternal } from '../lib/links';
import { IN_SMART, RETRYABLE, reconciliationSheets, retryCount, type Bucket, type ReconRow, type Reconciliation } from '../lib/reconcile';
import type { Business, PlanResult } from '../types';
import { problemsOf } from './ReviewScreen';

const n = (x: number) => x.toLocaleString('en-IN');
const records = (x: number) => `${n(x)} ${x === 1 ? 'record' : 'records'}`;

/** The reasons a record is not in Smart, in the order they are shown, each with what the person does about it. */
const NOT_IN_SMART: { bucket: Bucket; tone: 'bad' | 'warn' | 'muted'; chip: string; todo: string }[] = [
  { bucket: 'unexplained', tone: 'bad', chip: 'not saved', todo: 'These did not get saved. Click Try again; if any are still left, they need a look.' },
  { bucket: 'retry', tone: 'bad', chip: 'didn’t go through', todo: 'The connection dropped or the import was stopped before these went in. Nothing is wrong with them: click Try again.' },
  { bucket: 'dataIssue', tone: 'warn', chip: 'need a fix', todo: 'Each has something to correct. Download the rows to fix, correct them, and import that file again.' },
  { bucket: 'planLimit', tone: 'muted', chip: 'not in your plan', todo: 'Your plan does not include these. Upgrade the plan to bring them.' },
  { bucket: 'notRead', tone: 'muted', chip: 'couldn’t be read', todo: 'These are listed in the source but could not be read as records, so they were left out.' },
];

/**
 * After the import: what was imported, what was already there, and what was left out, with the reason for each.
 * The numbers come from checking Smart again after the import (the reconciliation), but that check is our work, not
 * the person's: the screen says only what happened to their import and what to do next.
 */
export function DoneScreen({
  business,
  results,
  recon,
  from,
  onAnother,
  onRetry,
}: {
  business: Business;
  results: PlanResult[];
  recon: Reconciliation;
  /** The platform the data was read from, when it was not a file the person brought. */
  from?: string;
  onAnother: () => void;
  /** Sends again only the records worth another try, then reconciles again. */
  onRetry?: () => Promise<void>;
}) {
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [retrying, setRetrying] = useState(false);
  const t = recon.totals;
  const again = retryCount(recon);
  const added = useCountUp(t.counts.added);
  const toFix = results.reduce((x, r) => x + problemsOf(r.parsed, r.sent).filter((p) => p.kind !== 'duplicate').length, 0);

  const save = async (name: string, sheets: { name: string; header: string[]; rows: string[][] }[]) => {
    setError('');
    setSaved('');
    try {
      const out = await saveFile(name, await buildProblemsFile(sheets));
      if (out.path) setSaved(out.path);
    } catch (err) {
      setError(`The file could not be saved. ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const rowsToFix = () =>
    save(
      'Rows-to-fix.xlsx',
      results
        .map((r) => ({ r, problems: problemsOf(r.parsed, r.sent, true).filter((p) => p.kind !== 'duplicate') }))
        .filter((x) => x.problems.length)
        .map(({ r, problems }) => ({ name: `${r.plan.sheet.name} - to fix`, header: [...(r.plan.sheet.rows[0] ?? []), 'Problem'], rows: problems.map((p) => [...(r.plan.sheet.rows[p.line - 1] ?? []), p.message]) })),
    );
  const retry = async () => {
    if (!onRetry) return;
    setError('');
    setRetrying(true);
    try {
      await onRetry();
    } catch (err) {
      setError(`Trying again did not finish. ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRetrying(false);
    }
  };

  // The one sentence that says what happened, in the order the person needs it.
  const verdict =
    again > 0
      ? { tone: 'bad', title: `Import not finished: ${records(again)} didn’t go through`, text: `Nothing is wrong with them. Click Try again; only these are sent, and nothing is added twice.${t.counts.added ? ` ${records(t.counts.added)} were imported.` : ''}` }
      : {
          tone: t.difference === 0 ? 'good' : 'warn',
          title: 'Import complete',
          text: [
            t.counts.added ? `${records(t.counts.added)} imported into ${business.name}.` : `Nothing new to add: everything was already in ${business.name}.`,
            t.counts.added && t.counts.alreadyThere ? `${n(t.counts.alreadyThere)} ${t.counts.alreadyThere === 1 ? 'was' : 'were'} already there, so ${t.counts.alreadyThere === 1 ? 'it was' : 'they were'} skipped.` : '',
            t.difference ? `${records(t.difference)} ${t.difference === 1 ? 'was' : 'were'} left out; see why below.` : '',
          ].filter(Boolean).join(' '),
        };

  return (
    <div className="stack">
      <section className={`celebrate ${verdict.tone === 'good' && t.counts.added > 0 ? '' : 'none'}`}>
        <div className="cel-main">
          {verdict.tone === 'good' ? (
            <BrandMark size={34} tile />
          ) : (
            <span className="tick none" aria-hidden>
              <Icon name={verdict.tone === 'bad' ? 'alert' : 'info'} size={28} />
            </span>
          )}
          <div className="stack tight">
            <h1>{verdict.title}</h1>
            <p className="lead">{verdict.text}</p>
          </div>
        </div>
        {t.counts.added > 0 && (
          <div className="cel-num" aria-label={`${records(t.counts.added)} added`}>
            <strong>{added}</strong>
            <small>{t.counts.added === 1 ? 'record imported' : 'records imported'}</small>
          </div>
        )}
        {verdict.tone === 'good' && t.counts.added > 0 && <Confetti />}
      </section>

      {t.unverified > 0 && (
        <div className="notice warn" role="status">
          <Icon name="info" size={18} />
          <span>
            The server could not be reached at the end, so {records(t.unverified)} could not be confirmed. Import the same data again later: anything already in is skipped.
          </span>
        </div>
      )}

      <div className="recon-kpis">
        <div className="recon-kpi good">
          <small>Imported</small>
          <strong>{n(t.counts.added)}</strong>
          <span className="muted small">added now</span>
        </div>
        <div className="recon-kpi">
          <small>Already there</small>
          <strong>{n(t.counts.alreadyThere)}</strong>
          <span className="muted small">skipped, nothing added twice</span>
        </div>
        <div className={`recon-kpi ${t.difference === 0 ? 'good' : again > 0 ? 'bad' : 'warn'}`}>
          <small>Left out</small>
          <strong>{n(t.difference)}</strong>
          <span className="muted small">{t.difference === 0 ? 'nothing left out' : NOT_IN_SMART.filter((b) => t.counts[b.bucket]).map((b) => `${n(t.counts[b.bucket])} ${b.chip}`).join(' · ')}</span>
        </div>
      </div>

      {(again > 0 || toFix > 0) && (
        <div className="row recon-actions">
          {again > 0 && onRetry && (
            <button className="btn primary" disabled={retrying} onClick={() => void retry()}>
              {retrying ? <span className="spinner" /> : <Icon name="upload" size={18} />} {retrying ? 'Trying again…' : `Try again for ${records(again)}`}
            </button>
          )}
          {toFix > 0 && (
            <button className="btn" onClick={() => void rowsToFix()}>
              <Icon name="download" size={18} /> Download rows to fix
            </button>
          )}
        </div>
      )}

      {t.difference > 0 && (
        <div className="recon-why">
          <h3 style={{ margin: 0 }}>Why some were left out</h3>
          <ul>
            {NOT_IN_SMART.filter((b) => t.counts[b.bucket]).map((b) => (
              <li key={b.bucket}>
                <span className={`badge ${b.tone}`}>
                  {n(t.counts[b.bucket])} {b.chip}
                </span>{' '}
                <span className="muted">{b.todo}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="listhead row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Details by type of data</h3>
        <button className="btn small" onClick={() => void save('Import-summary.xlsx', reconciliationSheets(recon, business.name))}>
          <Icon name="download" size={16} /> Download summary
        </button>
      </div>
      <div className="recon-wrap">
        <table className="recon">
          <thead>
            <tr>
              <th>Data</th>
              <th className="num">Imported</th>
              <th className="num">Already there</th>
              <th className="num">Left out</th>
              <th>Why</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {recon.rows.map((r) => (
              <ReconLine key={r.planId} r={r} open={!!open[r.planId]} toggle={() => setOpen((o) => ({ ...o, [r.planId]: !o[r.planId] }))} />
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>All</td>
              <td className="num">{n(t.counts.added)}</td>
              <td className="num">{n(t.counts.alreadyThere)}</td>
              <td className="num">{n(t.difference)}</td>
              <td colSpan={2} />
            </tr>
          </tfoot>
        </table>
      </div>

      {saved && (
        <div className="notice good" role="status">
          <Icon name="check" size={18} />
          <span>
            Saved to <strong>{saved}</strong>.
          </span>
        </div>
      )}
      {error && (
        <div className="notice bad" role="alert">
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
      )}

      <div className="row done-actions">
        <button className="btn primary big" onClick={() => void openExternal(WEB_APP_URL).catch((err) => setError(`Elixir Books Smart could not be opened. Go to ${WEB_APP_URL} in your browser. (${err instanceof Error ? err.message : String(err)})`))}>
          Open Elixir Books Smart <Icon name="next" size={18} />
        </button>
        <button className="btn big" onClick={onAnother}>
          <Icon name="upload" size={18} /> {from ? `Import more from ${from}` : 'Import another file'}
        </button>
        <span className="muted small">Records already in your business are skipped, so nothing is doubled.</span>
      </div>
    </div>
  );
}

/** One kind of data: its counts, why the rest is not in Smart, and (opened) every such record with its reason. */
function ReconLine({ r, open, toggle }: { r: ReconRow; open: boolean; toggle: () => void }) {
  const retry = RETRYABLE.reduce((x, b) => x + r.counts[b], 0);
  const status = r.difference === 0 ? { tone: 'good', text: 'All in' } : retry > 0 ? { tone: 'bad', text: `${n(retry)} to try again` } : { tone: 'warn', text: `${n(r.difference)} left out` };
  const missing = r.items.filter((i) => !IN_SMART.includes(i.bucket));
  return (
    <>
      <tr className={`recon-row ${missing.length ? 'can-open' : ''}`} onClick={missing.length ? toggle : undefined} aria-expanded={missing.length ? open : undefined}>
        <td>
          <span className="recon-who">
            <Icon name={ENTITY_ICON[r.entity] ?? 'file'} size={16} />
            <span>
              <strong>{r.title}</strong>
              <small className="muted">
                “{r.sheetName}”
                {r.seconds !== undefined && ` · ${r.seconds < 60 ? `${r.seconds}s` : `${Math.floor(r.seconds / 60)}m ${Math.round(r.seconds % 60)}s`}`}
              </small>
            </span>
          </span>
        </td>
        <td className="num strong">{n(r.counts.added)}</td>
        <td className="num">{n(r.counts.alreadyThere)}</td>
        <td className={`num ${r.difference ? 'strong' : ''}`}>{n(r.difference)}</td>
        <td>
          <span className="recon-chips">
            {r.difference === 0 && <span className="muted small">–</span>}
            {NOT_IN_SMART.filter((b) => r.counts[b.bucket]).map((b) => (
              <span key={b.bucket} className={`badge ${b.tone}`}>
                {n(r.counts[b.bucket])} {b.chip}
              </span>
            ))}
          </span>
        </td>
        <td>
          <span className={`badge ${status.tone}`}>{status.text}</span> {missing.length > 0 && <span className="muted" aria-hidden>{open ? '▴' : '▾'}</span>}
        </td>
      </tr>
      {open && missing.length > 0 && (
        <tr className="recon-detail">
          <td colSpan={6}>
            {NOT_IN_SMART.filter((b) => r.counts[b.bucket]).map((b) => {
              const list = missing.filter((i) => i.bucket === b.bucket);
              return (
                <div key={b.bucket} className="recon-group">
                  <strong>
                    {b.chip[0].toUpperCase() + b.chip.slice(1)} ({n(r.counts[b.bucket])})
                  </strong>
                  <span className="muted small">{b.todo}</span>
                  <ul>
                    {list.slice(0, 100).map((i, k) => (
                      <li key={k}>
                        {i.line ? <span className="muted">Line {i.line}</span> : null} <strong>{i.label}</strong> {i.reason && <span>· {i.reason}</span>}
                      </li>
                    ))}
                    {list.length > 100 && <li className="muted">and {n(list.length - 100)} more, all in the downloaded summary.</li>}
                  </ul>
                </div>
              );
            })}
          </td>
        </tr>
      )}
    </>
  );
}
