import { useState } from 'react';
import { Icon, type IconName } from '../components/Icon';
import { serverUrl, setServerUrl } from '../lib/api';
import { SOURCES } from '../lib/sources';

const HOW: { t: string; d: string; icon: IconName }[] = [
  { t: 'Sign in', d: 'Use your Elixir Books Smart account, or create one here.', icon: 'user' },
  { t: 'Pick a business', d: 'Choose where the data should land.', icon: 'layers' },
  { t: 'Add your file', d: 'Use our template or your own Excel or CSV.', icon: 'upload' },
  { t: 'Review and import', d: 'We check it with you before anything is saved.', icon: 'checkcircle' },
];

export function SourceScreen({ onPick, onServerChange }: { onPick: (id: string) => void; onServerChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(serverUrl());

  return (
    <div className="welcome">
      <div className="welcome-hero">
        <span className="logo xl">EB</span>
        <div className="hero" style={{ marginBottom: 0, flex: 1, minWidth: 260 }}>
          <h1>Where is your data coming from?</h1>
          <p className="lead">Bring your customers, items, invoices and more into Elixir Books Smart without typing them in again. Pick where you are starting from.</p>
        </div>
      </div>

      <div className="sources">
        {SOURCES.map((s) => (
          <button key={s.id} className="source" disabled={s.status !== 'available'} onClick={() => onPick(s.id)}>
            <span className="mark">
              <Icon name={s.icon} size={26} />
            </span>
            <h2>
              {s.name}
              {s.status === 'soon' && <span className="badge">Coming soon</span>}
            </h2>
            <p>{s.blurb}</p>
            {s.status === 'available' && (
              <>
                <span className="tickmark" aria-hidden>
                  <Icon name="check" size={14} />
                </span>
                <span className="go">
                  Start importing <Icon name="next" size={16} />
                </span>
              </>
            )}
          </button>
        ))}
      </div>

      <div className="stack tight">
        <h3>How it works</h3>
        <ol className="howto">
          {HOW.map((h, i) => (
            <li key={h.t}>
              <span className="hi">
                <Icon name={h.icon} size={18} />
              </span>
              <strong>
                {i + 1}. {h.t}
              </strong>
              <span>{h.d}</span>
            </li>
          ))}
        </ol>
      </div>

      <div className="needs" aria-label="What you need">
        <span>
          <Icon name="check" size={16} /> An Excel (.xlsx) or CSV file
        </span>
        <span>
          <Icon name="check" size={16} /> Your Elixir Books Smart sign-in
        </span>
        <span>
          <Icon name="check" size={16} /> About five minutes
        </span>
      </div>

      <div className="card server-bar">
        <div className="row spread">
          <span className="row muted small" style={{ gap: 12 }}>
            <span className="sico">
              <Icon name="server" size={18} />
            </span>
            Connected to <strong style={{ color: 'var(--text)', fontSize: 15 }}>{serverUrl()}</strong>
          </span>
          <button className="btn link small" onClick={() => setEditing((v) => !v)}>
            <Icon name="settings" size={15} />
            {editing ? 'Cancel' : 'Change server'}
          </button>
        </div>
        {editing && (
          <form
            className="row"
            style={{ marginTop: 14 }}
            onSubmit={(e) => {
              e.preventDefault();
              setServerUrl(url);
              setEditing(false);
              onServerChange();
            }}
          >
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://api.example.com" style={{ maxWidth: 400 }} required />
            <button className="btn primary" type="submit">
              Save
            </button>
            <span className="muted small">Paste the server’s address, with or without /v1. Changing it signs you out.</span>
          </form>
        )}
      </div>
    </div>
  );
}
