import { useState, type CSSProperties } from 'react';
import { Icon, type IconName } from '../components/Icon';
import { BrandMark } from '../components/Brand';
import { serverUrl, setServerUrl } from '../lib/api';
import { isAvailable, SOURCES } from '../lib/sources';

const HOW: { t: string; d: string; icon: IconName }[] = [
  { t: 'Sign in', d: 'Use your Elixir Books Smart account, or create one here.', icon: 'user' },
  { t: 'Pick a business', d: 'Choose where the data should land.', icon: 'layers' },
  { t: 'Add your data', d: 'Use our template or your own file, or connect your old account.', icon: 'upload' },
  { t: 'Review and import', d: 'We check it with you before anything is saved.', icon: 'checkcircle' },
];

export function SourceScreen({ onPick, onServerChange }: { onPick: (id: string) => void; onServerChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(serverUrl());
  const featured = SOURCES.filter((s) => s.featured);
  const others = SOURCES.filter((s) => !s.featured);

  return (
    <div className="welcome">
      <div className="welcome-hero">
        <BrandMark size={44} tile className="xl" />
        <div className="hero" style={{ marginBottom: 0, flex: 1, minWidth: 260 }}>
          <h1>Where is your data coming from?</h1>
          <p className="lead">Bring your customers, items, invoices and more into Elixir Books Smart without typing them in again. Pick where you are starting from.</p>
        </div>
      </div>

      <div className="stack tight">
        {featured.map((s) => (
          <button key={s.id} className="source" onClick={() => onPick(s.id)}>
            <span className="mark">
              <Icon name={s.icon ?? 'sheet'} size={26} />
            </span>
            <span className="body">
              <h2>
                {s.name}
                <span className="badge good">Available now</span>
              </h2>
              <p>{s.blurb}</p>
            </span>
            <span className="go">
              Start importing <Icon name="next" size={16} />
            </span>
          </button>
        ))}
      </div>

      <div className="stack tight">
        <div className="row spread">
          <h3>Switching from other software</h3>
          <span className="muted small">For a platform marked Coming soon, export to Excel and use the option above.</span>
        </div>
        <div className="sources">
          {others.map((s) => {
            const open = isAvailable(s);
            const body = (
              <>
                {s.id === 'elixir-books' ? (
                  <span className="mark sm brandtile">
                    <BrandMark size={24} />
                  </span>
                ) : s.logo ? (
                  <span className="mark sm brandtile">
                    <img src={s.logo} alt="" width={26} height={26} />
                  </span>
                ) : s.icon ? (
                  <span className="mark sm">
                    <Icon name={s.icon} size={20} />
                  </span>
                ) : (
                  <span className="mark sm mono" style={{ '--hue': s.hue ?? 220 } as CSSProperties}>
                    {s.mono}
                  </span>
                )}
                <span className="body">
                  <strong>{s.name}</strong>
                  <small>{s.blurb}</small>
                </span>
                <span className={`badge ${open ? 'good' : 'soon'}`}>{open ? 'Available now' : 'Coming soon'}</span>
              </>
            );
            // A platform that is ready is a button like the spreadsheet card; one that is not is only shown.
            return open ? (
              <button key={s.id} type="button" className="srcmini ready" onClick={() => onPick(s.id)}>
                {body}
              </button>
            ) : (
              <div key={s.id} className="srcmini" aria-disabled="true">
                {body}
              </div>
            );
          })}
        </div>
        <p className="muted small trademark">Product names and logos belong to their owners. They are shown only to say where your data can come from.</p>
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
          <Icon name="check" size={16} /> An Excel (.xlsx) or CSV file, or your old account’s sign-in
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
