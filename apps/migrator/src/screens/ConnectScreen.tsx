import { useState } from 'react';
import { BrandMark } from '../components/Brand';
import { Icon } from '../components/Icon';
import { PasswordInput } from '../components/PasswordInput';
import { errorMessage } from '../lib/api';
import { connectSource, type Connected } from '../lib/connect';
import type { ConnectorDef } from '../lib/connectors';
import type { Business, Connection } from '../types';

/**
 * Signing in to the platform the data is coming from, for any platform that is read by signing in: the words come
 * from its `ConnectorDef`, the rest is the same. It looks like the sign-in screen on purpose, since it is the same
 * kind of question. When the email opens more than one business there, the person picks which.
 */
export function ConnectScreen({ def, business, onBack, onConnected }: { def: ConnectorDef; business: Business; onBack: () => void; onConnected: (c: Connection) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [found, setFound] = useState<Connected | null>(null);

  const pick = (account: Connected['accounts'][number], from: Connected) => onConnected({ source: def.source, id: account.id, name: account.name, email: from.email });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await connectSource(business.id, def.source, email.trim(), password);
      // One business needs no question.
      if (result.accounts.length === 1) pick(result.accounts[0], result);
      else setFound(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <button className="btn link backlink" type="button" onClick={found ? () => setFound(null) : onBack}>
        <Icon name="back" size={16} /> Back
      </button>
      <div className="auth">
        <section className="auth-main">
          {found ? (
            <>
              <header className="auth-head">
                <h1>Which business?</h1>
                <p className="muted">
                  {found.email} has more than one business in {def.title}. Choose the one to bring over.
                </p>
              </header>
              <div className="stack tight">
                {found.accounts.map((a) => (
                  <button key={a.id} type="button" className="pick" onClick={() => pick(a, found)}>
                    <span className="bsec-ico">
                      <Icon name="building" size={18} />
                    </span>
                    <span className="who">
                      <strong>{a.name}</strong>
                      {a.detail && <small className="muted">{a.detail}</small>}
                    </span>
                    <Icon name="next" size={16} />
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              <header className="auth-head">
                <h1>{def.heading}</h1>
                <p className="muted">{def.lead}</p>
              </header>
              <form className="form" onSubmit={submit}>
                <label className="field">
                  {def.emailLabel}
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" required autoFocus />
                </label>
                <label className="field">
                  {def.passwordLabel}
                  <PasswordInput value={password} onChange={setPassword} autoComplete="off" />
                </label>
                {error && (
                  <div className="notice bad" role="alert">
                    <Icon name="alert" size={18} />
                    <span>{error}</span>
                  </div>
                )}
                <div className="notice info">
                  <Icon name="lock" size={18} />
                  <span>{def.note}</span>
                </div>
                <button className="btn primary big block" disabled={busy || !email.trim() || !password} type="submit">
                  {busy ? (
                    <>
                      <span className="spinner" /> Connecting…
                    </>
                  ) : (
                    `Connect ${def.title}`
                  )}
                </button>
              </form>
            </>
          )}
        </section>
        <aside className="auth-side" aria-label={`About ${def.title}`}>
          <BrandMark size={40} tile className="xl" />
          <h2>{def.side.title}</h2>
          <p>{def.side.text}</p>
          <ul>
            {def.side.points.map((p) => (
              <li key={p.text}>
                <Icon name={p.icon} size={18} /> {p.text}
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}
