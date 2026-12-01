import { useEffect, useState } from 'react';
import { api, errorMessage, tokenStore } from '../lib/api';
import type { Account } from '../types';
import { Icon } from '../components/Icon';
import { BusinessForm } from './BusinessForm';

type Mode = 'checking' | 'ask' | 'signin' | 'signup' | 'business' | 'resume' | 'code';

/** The version of the terms and privacy policy shown at sign-up (the same date the web and mobile apps send). */
const TERMS_VERSION = '2026-11-02';
const SITE = 'https://elixirbooks.smart';

/**
 * "Do you already have an account?" comes before anything else: the data has to land in somebody's
 * business, so we need to know whose. Someone new signs up and sets up their business right here.
 */
export function AccountScreen({ onBack, onSignedIn }: { onBack: () => void; onSignedIn: (account: Account, businessId?: string) => void }) {
  const [mode, setMode] = useState<Mode>('checking');
  const [account, setAccount] = useState<Account | null>(null);

  // A session from last time: offer to carry on with it.
  useEffect(() => {
    if (!tokenStore.get()) {
      setMode('ask');
      return;
    }
    api()
      .GET('/me')
      .then((res) => {
        const u = res.data?.user;
        if (u) {
          setAccount({ name: u.name ?? '', email: u.email ?? '' });
          setMode('resume');
        } else setMode('ask');
      })
      .catch(() => {
        tokenStore.set(null);
        setMode('ask');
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
                setMode('ask');
              }}
            >
              Use a different account
            </button>
          </div>
        </>
      )}

      {mode === 'ask' && (
        <>
          <div className="hero">
            <h1>Do you already have an Elixir Books Smart account?</h1>
            <p className="lead">We bring your data into your business, so we need to know which one. It takes a minute either way.</p>
          </div>
          <div className="choices">
            <button className="choice" onClick={() => setMode('signin')}>
              <span className="mark">
                <Icon name="user" size={22} />
              </span>
              <strong>Yes, I have an account</strong>
              <span className="muted">Sign in, then choose the business to bring your data into.</span>
            </button>
            <button className="choice" onClick={() => setMode('signup')}>
              <span className="mark">
                <Icon name="building" size={22} />
              </span>
              <strong>No, I’m new</strong>
              <span className="muted">Create your account and set up your business. Then bring your data in.</span>
            </button>
          </div>
          <div>
            <button className="btn link" onClick={onBack}>
              ← Back
            </button>
          </div>
        </>
      )}

      {mode === 'code' && account && <CodeStep account={account} onBack={() => setMode('resume')} onDone={(a) => onSignedIn(a)} />}
      {mode === 'signin' && <SignIn onBack={() => setMode('ask')} onDone={(a) => onSignedIn(a)} />}
      {mode === 'signup' && (
        <SignUp
          onBack={() => setMode('ask')}
          onDone={(a) => {
            setAccount(a);
            setMode('business');
          }}
        />
      )}
      {mode === 'business' && account && (
        <>
          <div className="hero">
            <h1>Now set up your business</h1>
            <p className="lead">Hi {account.name}. Tell us about your business. You can change all of this later in Elixir Books Smart.</p>
          </div>
          <BusinessForm onCreated={(id) => onSignedIn(account, id)} />
        </>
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
        {error && <div className="notice bad" role="alert">{error}</div>}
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

function SignIn({ onBack, onDone }: { onBack: () => void; onDone: (a: Account) => void }) {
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
      const { data } = await api().POST('/auth/sign-in', { body: { email: email.trim(), password } });
      if (!data?.accessToken || !data.refreshToken) throw new Error('Sign-in did not return a session.');
      tokenStore.set({ accessToken: data.accessToken, refreshToken: data.refreshToken });
      const account = { name: data.user?.name ?? '', email: data.user?.email ?? email };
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
    <div className="stack">
      <div className="hero">
        <h1>Sign in</h1>
        <p className="lead">Use the email and password you use for Elixir Books Smart.</p>
      </div>
      <form className="form card" onSubmit={submit}>
        <label className="field">
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
        </label>
        <label className="field">
          Password
          <PasswordInput value={password} onChange={setPassword} autoComplete="current-password" />
        </label>
        {error && <div className="notice bad" role="alert">{error}</div>}
        <div className="row">
          <button className="btn primary" disabled={busy} type="submit">
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <button className="btn link" type="button" onClick={onBack}>
            ← Back
          </button>
        </div>
      </form>
    </div>
  );
}

function SignUp({ onBack, onDone }: { onBack: () => void; onDone: (a: Account) => void }) {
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
      const { data } = await api().POST('/auth/sign-up', { body: { name: name.trim(), email: email.trim(), password, termsVersion: TERMS_VERSION } });
      if (!data?.accessToken || !data.refreshToken) throw new Error('Sign-up did not return a session.');
      tokenStore.set({ accessToken: data.accessToken, refreshToken: data.refreshToken });
      onDone({ name: name.trim(), email: email.trim() });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="hero">
        <h1>Create your account</h1>
        <p className="lead">Step 1 of 2. Next you set up your business.</p>
      </div>
      <form className="form card" onSubmit={submit}>
        <label className="field">
          Your name
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required autoFocus />
        </label>
        <label className="field">
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        </label>
        <label className="field">
          Password <span className="opt">(at least 8 characters)</span>
          <PasswordInput value={password} onChange={setPassword} autoComplete="new-password" minLength={8} />
          <Strength password={password} />
        </label>
        <label className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 3 }} />
          <span className="small">
            I agree to the{' '}
            <a href={`${SITE}/terms`} target="_blank" rel="noreferrer">
              Terms
            </a>{' '}
            and{' '}
            <a href={`${SITE}/privacy`} target="_blank" rel="noreferrer">
              Privacy Policy
            </a>
            .
          </span>
        </label>
        {error && <div className="notice bad" role="alert">{error}</div>}
        <div className="row">
          <button className="btn primary" disabled={busy} type="submit">
            {busy ? 'Creating…' : 'Create account'}
          </button>
          <button className="btn link" type="button" onClick={onBack}>
            ← Back
          </button>
        </div>
      </form>
    </div>
  );
}

/** A password box with a button to show what was typed. */
function PasswordInput({ value, onChange, autoComplete, minLength }: { value: string; onChange: (v: string) => void; autoComplete: string; minLength?: number }) {
  const [shown, setShown] = useState(false);
  return (
    <span className="pw">
      <input type={shown ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} minLength={minLength} required />
      <button type="button" onClick={() => setShown((v) => !v)} aria-label={shown ? 'Hide password' : 'Show password'} title={shown ? 'Hide password' : 'Show password'}>
        <Icon name={shown ? 'eyeoff' : 'eye'} size={18} />
      </button>
    </span>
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
