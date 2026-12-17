import { useState } from 'react';
import { ENTITY_ICON, Icon } from '../components/Icon';
import { Confetti, useCountUp } from '../components/Motion';
import { BrandMark } from '../components/Brand';
import { ENTITIES, STOPPED_MESSAGE } from '../lib/entities';
import { buildProblemsFile } from '../lib/sheets';
import { saveFile } from '../lib/save';
import { WEB_APP_URL, openExternal } from '../lib/links';
import type { Business, PlanResult } from '../types';
import { problemsOf } from './ReviewScreen';

export function DoneScreen({ business, results, from, onAnother }: { business: Business; results: PlanResult[]; /** The platform the data was read from, when it was not a file the person brought. */ from?: string; onAnother: () => void }) {
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const created = results.reduce((n, r) => n + r.sent.created, 0);
  const shown = useCountUp(created);
  const rows = results.map((r) => ({ r, problems: problemsOf(r.parsed, r.sent) }));
  const skipped = rows.reduce((n, x) => n + x.problems.length, 0);
  // Rows that were never sent because the person stopped the import.
  const stopped = rows.reduce((n, x) => n + x.problems.filter((p) => p.message === STOPPED_MESSAGE).length, 0);

  const download = async () => {
    setError('');
    setSaved('');
    try {
      const sheets = results
        .map((r) => ({ r, problems: problemsOf(r.parsed, r.sent, true) }))
        .filter((x) => x.problems.length)
        .map(({ r, problems }) => {
          const header = r.plan.sheet.rows[0] ?? [];
          return {
            name: `${r.plan.sheet.name} - to fix`,
            header: [...header, 'Problem'],
            rows: problems.map((p) => [...(r.plan.sheet.rows[p.line - 1] ?? []), p.message]),
          };
        });
      const out = await saveFile('Rows-to-fix.xlsx', await buildProblemsFile(sheets));
      if (out.path) setSaved(out.path);
    } catch (err) {
      setError(`The file could not be saved. ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="stack">
      <section className={`celebrate ${created > 0 ? '' : 'none'}`}>
        <div className="cel-main">
          {created > 0 ? (
            <BrandMark size={34} tile />
          ) : (
            <span className="tick none" aria-hidden>
              <Icon name="info" size={28} />
            </span>
          )}
          <div className="stack tight">
            <h1>{created > 0 ? 'Your data is in' : 'Nothing new was imported'}</h1>
            <p className="lead">
              {created > 0 ? (
                <>
                  Everything that passed the check is now in <strong>{business.name}</strong>. Open it to see your records.
                </>
              ) : (
                <>Every row was already in {business.name} or needs fixing. See below.</>
              )}
            </p>
          </div>
        </div>
        {created > 0 && (
          <div className="cel-num" aria-label={`${created} ${created === 1 ? 'record' : 'records'} added`}>
            <strong>{shown}</strong>
            <small>{created === 1 ? 'record added' : 'records added'}</small>
          </div>
        )}
        {created > 0 && <Confetti />}
      </section>

      {stopped > 0 && (
        <div className="notice warn" role="status">
          <Icon name="info" size={18} />
          <span>
            You stopped the import. {stopped.toLocaleString('en-IN')} {stopped === 1 ? 'row was' : 'rows were'} not sent. Import the same file again and it carries on from here; what is already in is skipped.
          </span>
        </div>
      )}
      {skipped > 0 && (
        <section className="fixcard">
          <span className="bsec-ico warn">
            <Icon name="alert" size={20} />
          </span>
          <div className="stack tight">
            <strong>
              {skipped} {skipped === 1 ? 'row was' : 'rows were'} left out
            </strong>
            <span className="muted small">Download them with the reason beside each, fix them, and import that file again. What is already in is skipped, so nothing is doubled.</span>
          </div>
          <button className="btn primary" onClick={() => void download()}>
            <Icon name="download" size={18} /> Download rows to fix
          </button>
        </section>
      )}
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

      <h3 className="listhead">What came across</h3>
      <div className="results">
        {rows.map(({ r, problems }, i) => {
          const entity = ENTITIES.find((e) => e.id === r.plan.entity);
          const total = r.sent.created + problems.length;
          const pct = total ? Math.round((r.sent.created / total) * 100) : 0;
          return (
            <div key={r.plan.id} className={`result staggered ${r.sent.created === 0 ? 'zero' : ''}`} style={{ animationDelay: `${150 + i * 70}ms` }}>
              <div className="result-top">
                <span className="ico">
                  <Icon name={ENTITY_ICON[r.plan.entity] ?? 'file'} size={18} />
                </span>
                <div className="who">
                  <strong>{entity?.title}</strong>
                  <small title={r.plan.sheet.name}>From “{r.plan.sheet.name}”</small>
                </div>
              </div>
              <div className="result-num">
                <strong>{r.sent.created}</strong>
                <span>added</span>
                {problems.length > 0 && <span className="stat warn">{problems.length} left out</span>}
              </div>
              <div className="bar" role="img" aria-label={`${pct}% added`}>
                <i style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>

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
