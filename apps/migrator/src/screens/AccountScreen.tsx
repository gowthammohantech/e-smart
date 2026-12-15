import { useEffect, useState } from 'react';
import { api, errorMessage, tokenStore } from '../lib/api';
import type { Account } from '../types';
import { Icon } from '../components/Icon';
import { BrandMark } from '../components/Brand';
import { PasswordInput } from '../components/PasswordInput';
import { openExternal } from '../lib/links';

/** Links out open in the person's browser, since the desktop window can't follow them. */
const openLink = (e: React.MouseEvent<HTMLAnchorElement>) => {
  e.preventDefault();
  void openExternal(e.currentTarget.href);
};
import { BusinessForm } from './BusinessForm';

type Mode = 'checking' | 'signin' | 'signup' | 'business' | 'resume' | 'code';

/** The version of the terms and privacy policy shown at sign-up (the same date the web and mobile apps send). */
const TERMS_VERSION = '2026-11-02';
const SITE = 'https://elixirbooks.smart';

/**
 * Signing in comes before anything else: the data has to land in somebody's business, so we need to
 * know whose. Sign in and sign up are tabs on one card; someone new sets up their business right here.
 */
export function AccountScreen({ onBack, onSignedIn }: { onBack: () => void; onSignedIn: (account: Account, businessId?: string) => void }) {
  const [mode, setMode] = useState<Mode>('checking');
  const [account, setAccount] = useState<Account | null>(null);

  // A session from last time: offer to carry on with it.
  useEffect(() => {
    if (!tokenStore.get()) {
      setMode('signin');
      return;
    }
    api()
      .GET('/me')
      .then((res) => {
        const u = res.data?.user;
        if (u) {
          setAccount({ name: u.name ?? '', email: u.email ?? '' });
          setMode('resume');
        } else setMode('signin');
      })
      .catch(() => {
        tokenStore.set(null);
        setMode('signin');
      });
  }, []);

  if (mode === 'checking')
    return (
      <p className="muted row" role="status">
        <span className="spinner" /> Checking your session…
      </p>
    );

  return (
    <div className="stack">
      {mode === 'resume' && account && (
        <>
          <div className="hero">
            <h1>Welcome back</h1>
            <p className="lead">You are signed in as {account.name || account.email}.</p>
          </div>
          <div className="row">
            <button
              className="btn primary"
              onClick={async () => {
                if (await needsCode()) setMode('code');
                else onSignedIn(account);
              }}
            >
              Continue as {account.name || account.email}
            </button>
            <button
              className="btn"
              onClick={() => {
                tokenStore.set(null);
                setMode('signin');
              }}
            >
              Use a different account
            </button>
          </div>
        </>
      )}

      {mode === 'code' && account && <CodeStep account={account} onBack={() => setMode('resume')} onDone={(a) => onSignedIn(a)} />}
      {(mode === 'signin' || mode === 'signup') && (
        <AuthPanel
          tab={mode}
          onTab={setMode}
          onBack={onBack}
          onSignedIn={(a) => onSignedIn(a)}
          onSignedUp={(a) => {
            setAccount(a);
            setMode('business');
          }}
        />
      )}
      {mode === 'business' && account && (
        <BusinessForm step="Step 2 of 2" title="Now set up your business" subtitle={`Hi ${account.name || 'there'}. Just the basics to get started.`} onCreated={(id) => onSignedIn(account, id)} />
      )}
    </div>
  );
}

/** An account with an authenticator set up has to pass it before the server lets this session do anything else. */
async function needsCode(): Promise<boolean> {
  try {
    const { data } = await api().GET('/me/mfa');
    return !!data?.enrolled && !data.verified;
  } catch {
    return false;
  }
}

/** The six digits from the authenticator app (or a recovery code). */
function CodeStep({ account, onBack, onDone }: { account: Account; onBack: () => void; onDone: (a: Account) => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return setError('Enter the code from your authenticator app.');
    setBusy(true);
    setError('');
    try {
      await api().POST('/me/mfa/verify', { body: { code: code.trim() } });
      onDone(account);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack">
      <div className="hero">
        <h1>Enter your code</h1>
        <p className="lead">Your account is protected with an authenticator app. Type the 6-digit code it shows, or one of your recovery codes.</p>
      </div>
      <form className="form card" onSubmit={submit}>
        <label className="field">
          Code
          <input type="text" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" autoFocus />
        </label>
        {error && (
          <div className="notice bad" role="alert">
            {error}
          </div>
        )}
        <div className="row">
          <button className="btn primary" disabled={busy} type="submit">
            {busy ? 'Checking…' : 'Continue'}
          </button>
          <button className="btn link" type="button" onClick={onBack}>
            ← Back
          </button>
        </div>
      </form>
    </div>
  );
}

/** Sign in and sign up share one card: tabs and the form on the left, why we ask on the right. */
function AuthPanel({
  tab,
  onTab,
  onBack,
  onSignedIn,
  onSignedUp,
}: {
  tab: 'signin' | 'signup';
  onTab: (t: 'signin' | 'signup') => void;
  onBack: () => void;
  onSignedIn: (a: Account) => void;
  onSignedUp: (a: Account) => void;
}) {
  const signin = tab === 'signin';
  return (
    <div className="stack">
      <button className="btn link backlink" type="button" onClick={onBack}>
        <Icon name="back" size={16} /> Back
      </button>
      <div className="auth">
        <section className="auth-main">
          <div className="auth-tabs" role="tablist" aria-label="Account">
            <button type="button" role="tab" aria-selected={signin} onClick={() => onTab('signin')}>
              Sign in
            </button>
            <button type="button" role="tab" aria-selected={!signin} onClick={() => onTab('signup')}>
              Create account
            </button>
          </div>
          <header className="auth-head">
            <h1>{signin ? 'Welcome back' : 'Create your account'}</h1>
            <p className="muted">{signin ? 'Use the email and password you use for Elixir Books Smart.' : 'Step 1 of 2. Next you set up your business.'}</p>
          </header>
          {signin ? <SignIn key="in" onDone={onSignedIn} /> : <SignUp key="up" onDone={onSignedUp} />}
          <p className="auth-switch small muted">
            {signin ? 'New to Elixir Books Smart?' : 'Already have an account?'}{' '}
            <button type="button" className="btn link inline" onClick={() => onTab(signin ? 'signup' : 'signin')}>
              {signin ? 'Create an account' : 'Sign in instead'}
            </button>
          </p>
        </section>
        <aside className="auth-side" aria-label="Why we ask">
          <BrandMark size={40} tile className="xl" />
          <h2>Your data needs a home</h2>
          <p>We bring your records into one of your businesses, so we need to know whose it is.</p>
          <ul>
            <li>
              <Icon name="lock" size={18} /> Nothing is saved until you review it
            </li>
            <li>
              <Icon name="layers" size={18} /> Pick the business it goes into
            </li>
            <li>
              <Icon name="clock" size={18} /> Takes about five minutes
            </li>
          </ul>
        </aside>
      </div>
    </div>
  );
}

function SignIn({ onDone }: { onDone: (a: Account) => void }) {
  const [ask, setAsk] = useState<Account | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { data } = await api().POST('/auth/sign-in', {
        body: { email: email.trim(), password },
      });
      if (!data?.accessToken || !data.refreshToken) throw new Error('Sign-in did not return a session.');
      tokenStore.set({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
      });
      const account = {
        name: data.user?.name ?? '',
        email: data.user?.email ?? email,
      };
      if (await needsCode()) setAsk(account);
      else onDone(account);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (ask)
    return (
      <CodeStep
        account={ask}
        onBack={() => {
          tokenStore.set(null);
          setAsk(null);
        }}
        onDone={onDone}
      />
    );

  return (
    <form className="form" onSubmit={submit}>
      <label className="field">
        Email
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
      </label>
      <label className="field">
        Password
        <PasswordInput value={password} onChange={setPassword} autoComplete="current-password" />
      </label>
      {error && (
        <div className="notice bad" role="alert">
          {error}
        </div>
      )}
      <button className="btn primary big block" disabled={busy} type="submit">
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}

function SignUp({ onDone }: { onDone: (a: Account) => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agreed) return setError('Please agree to the Terms and Privacy Policy to create an account.');
    setBusy(true);
    setError('');
    try {
      const { data } = await api().POST('/auth/sign-up', {
        body: {
          name: name.trim(),
          email: email.trim(),
          password,
          termsVersion: TERMS_VERSION,
        },
      });
      if (!data?.accessToken || !data.refreshToken) throw new Error('Sign-up did not return a session.');
      tokenStore.set({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
      });
      onDone({ name: name.trim(), email: email.trim() });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={submit}>
      <label className="field">
        Your name
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required autoFocus />
      </label>
      <label className="field">
        Email
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
      </label>
      <label className="field">
        <span>
          Password <span className="opt">(at least 8 characters)</span>
        </span>
        <PasswordInput value={password} onChange={setPassword} autoComplete="new-password" minLength={8} />
        <Strength password={password} />
      </label>
      <label className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
        <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 3 }} />
        <span className="small">
          I agree to the{' '}
          <a href={`${SITE}/terms`} target="_blank" rel="noreferrer" onClick={openLink}>
            Terms
          </a>{' '}
          and{' '}
          <a href={`${SITE}/privacy`} target="_blank" rel="noreferrer" onClick={openLink}>
            Privacy Policy
          </a>
          .
        </span>
      </label>
      {error && (
        <div className="notice bad" role="alert">
          {error}
        </div>
      )}
      <button className="btn primary big block" disabled={busy} type="submit">
        {busy ? 'Creating…' : 'Create account'}
      </button>
    </form>
  );
}

/** A quiet hint on how strong the password is. It never blocks anything; the server's rule still applies. */
function Strength({ password }: { password: string }) {
  if (!password) return null;
  let score = 0;
  if (password.length >= 8) score++;
  if (password.length >= 12) score++;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score++;
  if (/\d/.test(password) && /[^A-Za-z0-9]/.test(password)) score++;
  const level = Math.max(1, score);
  const label = ['', 'Weak', 'Fair', 'Good', 'Strong'][level];
  return (
    <span className="meter" aria-live="polite">
      {[1, 2, 3, 4].map((n) => (
        <i key={n} className={n <= level ? `on s${level}` : ''} />
      ))}
      <span>{label}</span>
    </span>
  );
}
