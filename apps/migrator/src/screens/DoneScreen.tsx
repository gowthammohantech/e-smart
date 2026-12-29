import { useState } from 'react';
import { ENTITY_ICON, Icon } from '../components/Icon';
import { Confetti, useCountUp } from '../components/Motion';
import { BrandMark } from '../components/Brand';
import { buildProblemsFile } from '../lib/sheets';
import { saveFile } from '../lib/save';
import { WEB_APP_URL, openExternal } from '../lib/links';
import { BUCKET_LABEL, IN_SMART, RETRYABLE, reconciliationSheets, retryCount, sourceFromText, type Bucket, type ReconRow, type Reconciliation } from '../lib/reconcile';
import type { Business, PlanResult } from '../types';
import { problemsOf } from './ReviewScreen';

const n = (x: number) => x.toLocaleString('en-IN');
const records = (x: number) => `${n(x)} ${x === 1 ? 'record' : 'records'}`;

/** The reasons a record is not in Smart, in the order they are shown, each with what the person does about it. */
const NOT_IN_SMART: { bucket: Bucket; tone: 'bad' | 'warn' | 'muted'; chip: string; todo: string }[] = [
  { bucket: 'unexplained', tone: 'bad', chip: 'not found in Smart', todo: 'The import said these went in, but Smart does not have them. Try again; if any stay, they need a look.' },
  { bucket: 'retry', tone: 'bad', chip: 'to try again', todo: 'These never got an answer (no connection, or the import was stopped). Their data is fine: try again.' },
  { bucket: 'dataIssue', tone: 'warn', chip: 'need a fix', todo: 'Each needs something fixed in the source. Download the rows to fix, correct them, and import that file again.' },
  { bucket: 'planLimit', tone: 'muted', chip: 'not in your plan', todo: 'Your plan does not include these. Upgrade the plan to bring them.' },
  { bucket: 'notRead', tone: 'muted', chip: 'not readable in the source', todo: 'The source counts these, but they could not be read as records of their own.' },
];

/**
 * After the import: reconciliation. What the source holds, counted again; what Smart holds of it, found again record by
 * record; and every record that is not in Smart, with the one reason why. The difference always adds up to those reasons.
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
    t.difference === 0
      ? { tone: 'good', title: 'Every record is in Smart', text: `All ${records(t.source)} from the source are in ${business.name}: ${n(t.counts.added)} added now, ${n(t.counts.alreadyThere)} already there. Nothing is missing.` }
      : again > 0
        ? { tone: 'bad', title: `${records(again)} should be in Smart but are not yet`, text: `Their data is fine; they did not get through. Try again: only these are sent, and nothing can be saved twice. ${n(t.inSmart)} of ${n(t.source)} are in Smart now.` }
        : { tone: 'warn', title: 'Reconciled: every record is accounted for', text: `${n(t.inSmart)} of ${n(t.source)} records are in Smart. The other ${n(t.difference)} each have a reason below, and none of them would go in by trying again.` };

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
            <small>{t.counts.added === 1 ? 'record added' : 'records added'}</small>
          </div>
        )}
        {verdict.tone === 'good' && t.counts.added > 0 && <Confetti />}
      </section>

      {t.unverified > 0 && (
        <div className="notice warn" role="status">
          <Icon name="info" size={18} />
          <span>
            Smart could not be checked again for {records(t.unverified)} (the server could not be reached while counting). For those, this shows what the import said. Open this business again later and import the same file: what is in is skipped, and the count is checked again.
          </span>
        </div>
      )}

      <div className="recon-kpis">
        <div className="recon-kpi">
          <small>In the source</small>
          <strong>{n(t.source)}</strong>
          <span className="muted small">{from ? `counted again in ${from} after the import` : 'records in your file'}</span>
        </div>
        <div className="recon-kpi good">
          <small>In Smart</small>
          <strong>{n(t.inSmart)}</strong>
          <span className="muted small">
            {n(t.counts.added)} added now · {n(t.counts.alreadyThere)} already there
          </span>
        </div>
        <div className={`recon-kpi ${t.difference === 0 ? 'good' : again > 0 ? 'bad' : 'warn'}`}>
          <small>Not in Smart</small>
          <strong>{n(t.difference)}</strong>
          <span className="muted small">{t.difference === 0 ? 'nothing missing' : NOT_IN_SMART.filter((b) => t.counts[b.bucket]).map((b) => `${n(t.counts[b.bucket])} ${b.chip}`).join(' · ')}</span>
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

      <div className="listhead row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Reconciliation, by kind of data</h3>
        <button className="btn small" onClick={() => void save('Reconciliation.xlsx', reconciliationSheets(recon, business.name))}>
          <Icon name="download" size={16} /> Download the reconciliation
        </button>
      </div>
      <div className="recon-wrap">
        <table className="recon">
          <thead>
            <tr>
              <th>Data</th>
              <th className="num">In the source</th>
              <th className="num">In Smart</th>
              <th className="num">Added now</th>
              <th className="num">Already there</th>
              <th className="num">Not in Smart</th>
              <th>Why not</th>
              <th>Result</th>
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
              <td className="num">{n(t.source)}</td>
              <td className="num">{n(t.inSmart)}</td>
              <td className="num">{n(t.counts.added)}</td>
              <td className="num">{n(t.counts.alreadyThere)}</td>
              <td className="num">{n(t.difference)}</td>
              <td colSpan={2} className="muted small">
                {n(t.source)} = {n(t.inSmart)} in Smart + {n(t.difference)} not, each with its reason. Checked {new Date(recon.at).toLocaleString('en-IN')}.
              </td>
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
  const status = r.difference === 0 ? { tone: 'good', text: 'All in Smart' } : retry > 0 ? { tone: 'bad', text: `${n(retry)} to try again` } : { tone: 'warn', text: 'All accounted for' };
  const missing = r.items.filter((i) => !IN_SMART.includes(i.bucket));
  return (
    <>
      <tr className={`recon-row ${missing.length ? 'can-open' : ''}`} onClick={missing.length ? toggle : undefined} aria-expanded={missing.length ? open : undefined}>
        <td>
          <span className="recon-who">
            <Icon name={ENTITY_ICON[r.entity] ?? 'file'} size={16} />
            <span>
              <strong>{r.title}</strong>
              <small className="muted" title={sourceFromText(r.sourceFrom)}>
                “{r.sheetName}” · {sourceFromText(r.sourceFrom).toLowerCase()}
              </small>
            </span>
          </span>
        </td>
        <td className="num">{n(r.source)}</td>
        <td className="num strong">{n(r.inSmart)}</td>
        <td className="num">{n(r.counts.added)}</td>
        <td className="num">{n(r.counts.alreadyThere)}</td>
        <td className={`num ${r.difference ? 'strong' : ''}`}>{n(r.difference)}</td>
        <td>
          <span className="recon-chips">
            {r.difference === 0 && <span className="muted small">nothing missing</span>}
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
          <td colSpan={8}>
            {NOT_IN_SMART.filter((b) => r.counts[b.bucket]).map((b) => {
              const list = missing.filter((i) => i.bucket === b.bucket);
              return (
                <div key={b.bucket} className="recon-group">
                  <strong>
                    {BUCKET_LABEL[b.bucket]} ({n(r.counts[b.bucket])})
                  </strong>
                  <span className="muted small">{b.todo}</span>
                  <ul>
                    {list.slice(0, 100).map((i, k) => (
                      <li key={k}>
                        {i.line ? <span className="muted">Line {i.line}</span> : null} <strong>{i.label}</strong> {i.reason && <span>· {i.reason}</span>}
                      </li>
                    ))}
                    {list.length > 100 && <li className="muted">and {n(list.length - 100)} more, all in the downloaded reconciliation.</li>}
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
