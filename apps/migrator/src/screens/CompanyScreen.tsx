import { useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { loadBusiness, markSetUp } from '../lib/business';
import { Icon } from '../components/Icon';
import type { Business } from '../types';
import { BusinessForm } from './BusinessForm';

type Listed = { id: string; name: string; role?: string; plan?: string };

/** Which business gets the data. A person with one business sees it already chosen. */
export function CompanyScreen({ preselect, onBack, onPicked }: { preselect?: string; onBack: () => void; onPicked: (b: Business) => void }) {
  const [list, setList] = useState<Listed[] | null>(null);
  const [picked, setPicked] = useState<string>(preselect ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');

  const load = () =>
    api()
      .GET('/companies')
      .then((res) => {
        const rows = ((res.data?.data ?? []) as unknown as Listed[]).map((c) => ({ id: c.id, name: c.name, role: c.role, plan: c.plan }));
        setList(rows);
        setPicked((p) => p || rows[0]?.id || '');
      })
      .catch((err) => setError(errorMessage(err)));

  useEffect(() => {
    void load();
  }, []);

  const open = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      const business = await loadBusiness(id, { withChart: false });
      // A business made here before this step existed is still marked as not set up on the server; this settles it.
      await markSetUp();
      onPicked(business);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  if (!list && !error)
    return (
      <div className="stack tight" style={{ maxWidth: 560 }} role="status" aria-label="Loading your businesses">
        <div className="skeleton" />
        <div className="skeleton" />
        <div className="skeleton" />
      </div>
    );

  if (list && (list.length === 0 || creating)) {
    return (
      <div className="stack">
        {creating && (
          <button className="btn link backlink" onClick={() => setCreating(false)}>
            <Icon name="back" size={16} /> Choose an existing business
          </button>
        )}
        <BusinessForm
          title={list.length === 0 ? 'Set up your business' : 'Add a business'}
          subtitle={list.length === 0 ? 'This account has no business yet. Add one to bring your data into.' : 'Create a new business to bring your data into.'}
          onCreated={(id) => void open(id)}
        />
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="hero">
        <h1>Which business is this data for?</h1>
        <p className="lead">Everything you import goes into the business you pick. Check the name before you continue.</p>
      </div>
      {(list ?? []).length > 5 && (
        <label className="search">
          <Icon name="search" size={16} />
          <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search your businesses" aria-label="Search your businesses" />
        </label>
      )}
      <div className="stack tight" style={{ maxWidth: 560 }}>
        {(list ?? [])
          .filter((c) => !q.trim() || c.name.toLowerCase().includes(q.trim().toLowerCase()) || c.id === picked)
          .map((c) => (
            <label key={c.id} className={`pick ${picked === c.id ? 'on' : ''}`}>
              <input type="radio" name="company" checked={picked === c.id} onChange={() => setPicked(c.id)} />
              <span className="avatar" aria-hidden>
                {initials(c.name)}
              </span>
              <span className="who">
                <strong>{c.name}</strong>
                {(c.role || c.plan) && <span className="muted small">{[c.role, c.plan && `${c.plan[0].toUpperCase()}${c.plan.slice(1)} plan`].filter(Boolean).join(' · ')}</span>}
              </span>
            </label>
          ))}
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      <div className="row">
        <button className="btn primary" disabled={!picked || busy} onClick={() => void open(picked)}>
          {busy ? 'Opening…' : 'Continue'}
        </button>
        <button className="btn" onClick={() => setCreating(true)}>
          Add a new business
        </button>
        <button className="btn link" onClick={onBack}>
          ← Back
        </button>
      </div>
    </div>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';
