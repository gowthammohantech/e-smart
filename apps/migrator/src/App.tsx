import { useState } from 'react';
import { api, errorMessage, serverUrl, tokenStore } from './lib/api';
import { loadBusiness } from './lib/business';
import { useTheme } from './lib/theme';
import { Icon } from './components/Icon';
import { DoodleScatter } from './components/Doodles';
import { BrandWordmark } from './components/Brand';
import { CONNECTORS } from './lib/connectors';
import { SOURCES, type Source } from './lib/sources';
import type { Account, Business, Connection, PlanResult, SheetPlan, Step } from './types';
import { SourceScreen } from './screens/SourceScreen';
import { AccountScreen } from './screens/AccountScreen';
import { CompanyScreen } from './screens/CompanyScreen';
import { ConnectScreen } from './screens/ConnectScreen';
import { DataScreen } from './screens/DataScreen';
import { FindingsScreen } from './screens/FindingsScreen';
import { ReviewScreen } from './screens/ReviewScreen';
import { DoneScreen } from './screens/DoneScreen';
import { countSource, extractSource } from './lib/connect';
import { fileProviderFor } from './providers/registry';
import type { ProviderFile } from './providers/types';
import { ProviderFileScreen } from './screens/ProviderFileScreen';
import { retryFailed, type Reconciliation } from './lib/reconcile';

type StepInfo = { id: Step; label: string; hint: string };

const STEPS: StepInfo[] = [
  { id: 'source', label: 'Where from', hint: 'Pick your source' },
  { id: 'account', label: 'Your account', hint: 'Sign in or sign up' },
  { id: 'company', label: 'Business', hint: 'Where data goes' },
  { id: 'data', label: 'Your data', hint: 'Bring your data' },
  { id: 'review', label: 'Review', hint: 'Check before import' },
  { id: 'done', label: 'Done', hint: 'See the result' },
];

/**
 * The steps for the chosen source. Before one is chosen they are the same for everyone, and say nothing about any
 * source. A file has its template and file; a platform read by signing in has one more step, to connect, and then
 * what was found there.
 */
function stepsFor(source: Source | undefined): StepInfo[] {
  if (!source) return STEPS;
  // A platform whose exported files have a converter: its files, then what was found in them.
  if (source.kind === 'file' && fileProviderFor(source.id)) return STEPS.map((s) => (s.id === 'data' ? { ...s, hint: `Your ${source.name} files` } : s));
  if (source.kind === 'connector') {
    return STEPS.flatMap((s) => (s.id === 'data' ? [{ id: 'connect' as const, label: 'Connect', hint: `Link your ${source.name} account` }, { ...s, hint: 'Choose what to bring' }] : [s]));
  }
  return STEPS.map((s) => (s.id === 'data' ? { ...s, hint: 'Template and file' } : s));
}

export function App() {
  const { theme, toggle } = useTheme();
  const [step, setStep] = useState<Step>('source');
  const [account, setAccount] = useState<Account | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [plans, setPlans] = useState<SheetPlan[]>([]);
  const [results, setResults] = useState<PlanResult[]>([]);
  // What the import did, reconciled against the source and Smart afterwards.
  const [recon, setRecon] = useState<Reconciliation | null>(null);
  // Nothing is chosen until the person picks a source, and picking again starts clean.
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection | null>(null);
  // The files brought for a platform read through its converter, once chosen.
  const [providerFiles, setProviderFiles] = useState<ProviderFile[] | null>(null);
  const [, bump] = useState(0);

  const source = SOURCES.find((s) => s.id === sourceId);
  const connector = source?.kind === 'connector' ? CONNECTORS[source.id] : undefined;
  const fileProvider = source?.kind === 'file' ? fileProviderFor(source.id) : undefined;
  const steps = stepsFor(step === 'source' ? undefined : source);
  // Where the person goes once a business is chosen: to connect their old account, or to bring a file.
  const afterBusiness: Step = connector ? 'connect' : 'data';
  const at = steps.findIndex((s) => s.id === step);
  // A connected platform is asked again for its counts after an import, to reconcile against; a file needs no asking.
  const recount = business && connection ? () => countSource(business.id, connection.source, connection.id) : undefined;

  const signOut = async () => {
    try {
      await api().POST('/auth/sign-out');
    } catch (err) {
      console.warn('sign-out', errorMessage(err));
    }
    tokenStore.set(null);
    setAccount(null);
    setBusiness(null);
    setConnection(null);
    setProviderFiles(null);
    setPlans([]);
    setResults([]);
    setRecon(null);
    setStep('account');
  };

  return (
    <div className="app">
      <DoodleScatter />
      <aside className="rail">
        <div className="brand">
          <BrandWordmark height={36} />
          <small className="brand-sub">Smart · Migrator</small>
        </div>
        <nav className="progress" aria-label="Progress">
          <ol className="steps">
            {steps.map((s, i) => (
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
        {connection && source && (
          <div className="railcard">
            <span className="k">Moving from</span>
            <strong title={`${source.name} · ${connection.name}`}>
              {source.name} · {connection.name}
            </strong>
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
            Step {at + 1} of {steps.length}: {steps[at]?.label}
          </div>
          <div className="screen" key={step}>
        {step === 'source' && (
          <SourceScreen
            onPick={(id) => {
              setSourceId(id);
              setConnection(null);
              setProviderFiles(null);
              setPlans([]);
              setStep('account');
            }}
            onServerChange={() => {
              setAccount(null);
              setBusiness(null);
              setConnection(null);
              setProviderFiles(null);
              bump((n) => n + 1);
            }}
          />
        )}
        {step === 'account' && (
          <AccountScreen
            onBack={() => {
              setSourceId(null);
              setConnection(null);
              setProviderFiles(null);
              setPlans([]);
              setStep('source');
            }}
            onSignedIn={(a, businessId) => {
              setAccount(a);
              setBusiness(null);
              setConnection(null);
              setProviderFiles(null);
              // A business just created here is already the one to use; anyone else picks theirs.
              if (!businessId) return setStep('company');
              loadBusiness(businessId, { withChart: false })
                .then((b) => {
                  setBusiness(b);
                  setStep(afterBusiness);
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
              // What an old account was read for is read for one business, so another business reads it again.
              if (b.id !== business?.id) {
                setConnection(null);
                setProviderFiles(null);
              }
              setBusiness(b);
              setStep(afterBusiness);
            }}
          />
        )}
        {step === 'connect' && business && connector && (
          <ConnectScreen
            def={connector}
            business={business}
            onBack={() => setStep('company')}
            onConnected={(c) => {
              setConnection(c);
              setPlans([]);
              setStep('data');
            }}
          />
        )}
        {step === 'data' && business && connector && connection && (
          <FindingsScreen
            title={connector.title}
            who={connection.name}
            loadKey={connection.id}
            load={(onProgress) => extractSource(business.id, connector.source, connection.id, onProgress)}
            business={business}
            onBack={() => setStep('connect')}
            onReady={(p) => {
              setPlans(p);
              setStep('review');
            }}
          />
        )}
        {step === 'data' && business && fileProvider && !providerFiles && (
          <ProviderFileScreen provider={fileProvider} business={business} onBack={() => setStep('company')} onFiles={setProviderFiles} />
        )}
        {step === 'data' && business && fileProvider && providerFiles && (
          <FindingsScreen
            title={fileProvider.title}
            who={providerFiles.map((f) => f.name).join(', ')}
            loadKey={providerFiles.map((f) => `${f.name}:${f.data.length}`).join('|')}
            load={() => fileProvider.convert(providerFiles, { businessName: business.name })}
            readingNote="This takes a few seconds. Your files are only read; nothing in them is changed."
            emptyHint="If you expected some, go back and check you chose the right files."
            business={business}
            onBack={() => setProviderFiles(null)}
            onReady={(p) => {
              setPlans(p);
              setStep('review');
            }}
          />
        )}
        {step === 'data' && business && !connector && !fileProvider && (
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
            from={connector || fileProvider ? source?.name : undefined}
            onBack={() => setStep('data')}
            recount={recount}
            onDone={(r, rec) => {
              setResults(r);
              setRecon(rec);
              setStep('done');
            }}
          />
        )}
        {step === 'done' && business && recon && (
          <DoneScreen
            business={business}
            results={results}
            recon={recon}
            onRetry={async () => {
              const again = await retryFailed({ business, plans, imported: results, recon, recount });
              setResults(again.imported);
              setRecon(again.recon);
            }}
            from={connector || fileProvider ? source?.name : undefined}
            onAnother={() => {
              setPlans([]);
              setResults([]);
              setRecon(null);
              setProviderFiles(null);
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
