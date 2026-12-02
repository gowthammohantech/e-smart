import { useState } from 'react';
import { api, errorMessage, serverUrl, tokenStore } from './lib/api';
import { loadBusiness } from './lib/business';
import { useTheme } from './lib/theme';
import { Icon } from './components/Icon';
import { DoodleScatter } from './components/Doodles';
import type { Account, Business, PlanResult, SheetPlan, Step } from './types';
import { SourceScreen } from './screens/SourceScreen';
import { AccountScreen } from './screens/AccountScreen';
import { CompanyScreen } from './screens/CompanyScreen';
import { DataScreen } from './screens/DataScreen';
import { ReviewScreen } from './screens/ReviewScreen';
import { DoneScreen } from './screens/DoneScreen';

const STEPS: { id: Step; label: string; hint: string }[] = [
  { id: 'source', label: 'Where from', hint: 'Pick your source' },
  { id: 'account', label: 'Your account', hint: 'Sign in or sign up' },
  { id: 'company', label: 'Business', hint: 'Where data goes' },
  { id: 'data', label: 'Your data', hint: 'Template and file' },
  { id: 'review', label: 'Review', hint: 'Check before import' },
  { id: 'done', label: 'Done', hint: 'See the result' },
];

export function App() {
  const { theme, toggle } = useTheme();
  const [step, setStep] = useState<Step>('source');
  const [account, setAccount] = useState<Account | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [plans, setPlans] = useState<SheetPlan[]>([]);
  const [results, setResults] = useState<PlanResult[]>([]);
  const [, bump] = useState(0);

  const at = STEPS.findIndex((s) => s.id === step);

  const signOut = async () => {
    try {
      await api().POST('/auth/sign-out');
    } catch (err) {
      console.warn('sign-out', errorMessage(err));
    }
    tokenStore.set(null);
    setAccount(null);
    setBusiness(null);
    setPlans([]);
    setResults([]);
    setStep('account');
  };

  return (
    <div className="app">
      <DoodleScatter />
      <aside className="rail">
        <div className="brand">
          <span className="logo">EB</span>
          <div>
            Elixir Books Smart
            <small>Migrator</small>
          </div>
        </div>
        <nav className="progress" aria-label="Progress">
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s.id} className={`pstep ${i === at ? 'on' : ''} ${i < at ? 'done' : ''}`} aria-current={i === at ? 'step' : undefined}>
                <b>{i < at ? <Icon name="check" size={14} /> : i + 1}</b>
                <span className="pt">
                  <strong>{s.label}</strong>
                  <small>{s.hint}</small>
                </span>
              </li>
            ))}
          </ol>
        </nav>
        {business && (
          <div className="railcard">
            <span className="k">Importing into</span>
            <strong title={business.name}>{business.name}</strong>
          </div>
        )}
        <div className="railcard">
          <span className="k">Server</span>
          <strong title={serverUrl()} style={{ fontSize: 12.5, fontWeight: 600 }}>
            {serverUrl()}
          </strong>
        </div>
      </aside>

      <div className="content">
        <header className="topbar">
          <div className="actions">
            {account && (
              <>
                <span className="chip" title={business ? `${account.name || account.email} · ${business.name}` : account.email}>
                  <Icon name="user" size={16} />
                  <span>
                    {account.name || account.email}
                    {business ? ` · ${business.name}` : ''}
                  </span>
                </span>
                <button className="iconbtn" onClick={signOut} aria-label="Sign out" title="Sign out">
                  <Icon name="logout" size={18} />
                </button>
              </>
            )}
            <button className="iconbtn" onClick={toggle} aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} title={theme === 'dark' ? 'Light mode' : 'Dark mode'}>
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
            </button>
          </div>
        </header>

        <main className="stage">
          <div className="sr-only" role="status" aria-live="polite">
            Step {at + 1} of {STEPS.length}: {STEPS[at]?.label}
          </div>
          <div className="screen" key={step}>
        {step === 'source' && (
          <SourceScreen
            onPick={() => setStep('account')}
            onServerChange={() => {
              setAccount(null);
              setBusiness(null);
              bump((n) => n + 1);
            }}
          />
        )}
        {step === 'account' && (
          <AccountScreen
            onBack={() => setStep('source')}
            onSignedIn={(a, businessId) => {
              setAccount(a);
              setBusiness(null);
              // A business just created here is already the one to use; anyone else picks theirs.
              if (!businessId) return setStep('company');
              loadBusiness(businessId)
                .then((b) => {
                  setBusiness(b);
                  setStep('data');
                })
                .catch(() => setStep('company'));
            }}
          />
        )}
        {step === 'company' && (
          <CompanyScreen
            preselect={business?.id}
            onBack={() => setStep('account')}
            onPicked={(b) => {
              setBusiness(b);
              setStep('data');
            }}
          />
        )}
        {step === 'data' && business && (
          <DataScreen
            business={business}
            onBack={() => setStep('company')}
            onUploaded={(p) => {
              setPlans(p);
              setStep('review');
            }}
          />
        )}
        {step === 'review' && business && (
          <ReviewScreen
            business={business}
            plans={plans}
            setPlans={setPlans}
            onBack={() => setStep('data')}
            onDone={(r) => {
              setResults(r);
              setStep('done');
            }}
          />
        )}
        {step === 'done' && business && (
          <DoneScreen
            business={business}
            results={results}
            onAnother={() => {
              setPlans([]);
              setResults([]);
              setStep('data');
            }}
          />
        )}
          </div>
        </main>
      </div>
    </div>
  );
}
