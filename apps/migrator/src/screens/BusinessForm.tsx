import { useEffect, useState } from 'react';
import { BUSINESS_TYPES, INDIAN_STATES } from '@esmart/core/data/masters';
import { citiesForState } from '@esmart/core/data/cities';
import { isValidGstin, normalizeGstin, stateCodeOfGstin } from '@esmart/core/domain/gstin';
import { pincodeContradictsState, statesForPincode } from '@esmart/core/domain/pincodeStates';
import { api, errorMessage } from '../lib/api';
import { markSetUp } from '../lib/business';
import { Icon } from '../components/Icon';

const TYPE_LABEL: Record<string, string> = {
  retail: 'Retail shop',
  wholesale: 'Wholesale / trading',
  services: 'Services',
  freelancer: 'Freelancer / professional',
  distributor: 'Distributor',
  manufacturer: 'Manufacturer',
  restaurant: 'Restaurant / café',
  other: 'Other',
};

/** What each of a GSTIN's 15 places takes: state digits, PAN (5 letters, 4 digits, a letter), entity, then two more. */
const GSTIN_PLACES = [/\d/, /\d/, /[A-Z]/, /[A-Z]/, /[A-Z]/, /[A-Z]/, /[A-Z]/, /\d/, /\d/, /\d/, /\d/, /[A-Z]/, /[1-9A-Z]/, /[0-9A-Z]/, /[0-9A-Z]/];

const stateNameOf = (code?: string) => INDIAN_STATES.find((s) => s.code === code)?.name ?? '';

/** A GSTIN as it is typed: a character that can't be in its place says so at once, and the whole 15 are checked. */
function gstinProblem(raw: string): string | undefined {
  const v = normalizeGstin(raw);
  if (!v) return undefined;
  const bad = [...v].findIndex((ch, i) => !GSTIN_PLACES[i]?.test(ch));
  if (bad >= 0) return `Character ${bad + 1} (“${v[bad]}”) isn’t right. A GSTIN looks like 27AABCV1234F1ZO.`;
  if (v.length < 15) return undefined;
  return isValidGstin(v) ? undefined : 'This GSTIN doesn’t pass its check digit. Compare it with your registration certificate.';
}

/** A PIN: six digits, never starting with 0, and one the chosen state can have. `done` once the person has left the box. */
function pinProblem(pin: string, stateCode: string | undefined, done: boolean): string | undefined {
  if (!pin) return undefined;
  if (!/^[1-9][0-9]{5}$/.test(pin)) return pin.length === 6 || done ? 'A PIN code has 6 digits and doesn’t start with 0.' : undefined;
  if (pincodeContradictsState(pin, stateCode)) {
    const names = (statesForPincode(pin) ?? []).map(stateNameOf).join(' / ');
    return `PIN ${pin} belongs to ${names}, not ${stateNameOf(stateCode)}. Check the PIN or the state.`;
  }
  return undefined;
}

const Problem = ({ children }: { children?: string }) =>
  children ? (
    <span className="hint no" role="alert">
      <Icon name="alert" size={14} /> {children}
    </span>
  ) : null;

/**
 * The few things a business needs to start; the rest is set up inside Elixir Books Smart. India only for now.
 * It checks what Elixir Books Smart checks when a business is set up there: a GSTIN fixes the state, the city
 * comes from the state's list, and the PIN has to be one that state can have.
 */
export function BusinessForm({ title, subtitle, step, onCreated }: { title: React.ReactNode; subtitle: React.ReactNode; step?: string; onCreated: (businessId: string) => void }) {
  const [name, setName] = useState('');
  const [type, setType] = useState('retail');
  const [gstin, setGstin] = useState('');
  const [line1, setLine1] = useState('');
  const [picked, setPicked] = useState('');
  const [city, setCity] = useState('');
  const [pin, setPin] = useState('');
  const [pinDone, setPinDone] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // One key per form, so pressing Create twice returns the same business.
  const [key] = useState(() => crypto.randomUUID());

  const typed = gstin.trim() ? normalizeGstin(gstin) : '';
  const gstinError = gstinProblem(gstin);
  const gstinValid = typed.length === 15 && isValidGstin(typed);
  // A valid GSTIN already says which state the business is in (its first two digits), so that can't be changed here.
  const locked = gstinValid ? INDIAN_STATES.find((s) => s.code === stateCodeOfGstin(typed)) : undefined;
  const stateCode = locked?.code ?? picked;
  const state = INDIAN_STATES.find((s) => s.code === stateCode);
  const cities = citiesForState(stateCode);

  // A city picked for another state no longer belongs.
  useEffect(() => {
    const list = citiesForState(stateCode);
    if (city && list.length && !list.includes(city)) setCity('');
  }, [stateCode, city]);

  const pinError = pinProblem(pin, stateCode, pinDone);
  const missing = (value: string, message: string) => (submitted && !value.trim() ? message : undefined);
  const errors = {
    name: missing(name, 'Enter the business name.'),
    line1: missing(line1, 'Enter the address. It prints on your invoices.'),
    state: submitted && !state ? 'Choose the state your business is in.' : undefined,
    city: missing(city, 'Choose the city.'),
    pin: missing(pin, 'Enter the PIN code.') ?? pinError,
  };
  const blocked = !!gstinError || !!pinError;
  // Said once Create was pressed, and only while something is still wrong, so it goes as the fields are put right.
  const incomplete = blocked || !name.trim() || !line1.trim() || !state || !city.trim() || !pin.trim();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitted(true);
    // The first field to put right, top to bottom.
    const first = !name.trim() ? 'name' : gstinError ? 'gstin' : !line1.trim() ? 'line1' : !state ? 'state' : !city.trim() ? 'city' : !pin.trim() || pinError ? 'pin' : undefined;
    if (first) {
      document.getElementById(`bf-${first}`)?.focus();
      return;
    }
    const tax = typed || undefined;
    if (tax && !isValidGstin(tax)) return setError('That GSTIN isn’t valid. It has 15 characters, like 27AABCV1234F1ZO. Leave it blank if you are not registered.');
    if (!state) return setError('Choose the state your business is in.');
    setBusy(true);
    try {
      const { data } = await api().POST('/companies', {
        headers: { 'Idempotency-Key': key },
        body: {
          name: name.trim(),
          businessType: type,
          country: 'IN',
          baseCurrency: 'INR',
          address: { line1: line1.trim(), city: city.trim(), state: state.name, stateCode: state.code, postalCode: pin.trim(), country: 'IN' },
          fiscalYearStartMonth: 4,
          taxRegistration: { regime: 'GST', identifierLabel: 'GSTIN', registered: !!tax, ...(tax && { identifier: tax }), placeOfSupplyStateCode: state.code },
          seedDefaults: true,
        } as never,
      });
      const id = (data as { id?: string } | undefined)?.id;
      if (!id) throw new Error('The business was not created.');
      // Finish setup on the server too, so the web and mobile apps open this business and don't ask to set it up again.
      await markSetUp();
      onCreated(id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth biz">
      <section className="auth-main">
        <header className="auth-head">
          {step && <span className="badge brand">{step}</span>}
          <h1>{title}</h1>
          <p className="muted">{subtitle}</p>
        </header>
        <form className="form wide" onSubmit={submit} noValidate>
          <div className="full bsec">
            <span className="bsec-ico">
              <Icon name="building" size={18} />
            </span>
            <span>
              <strong>About the business</strong>
              <small>The name and GSTIN print on your invoices.</small>
            </span>
          </div>
          <label className="field full">
            <span>
              Business name <span className="req">*</span>
            </span>
            <input id="bf-name" type="text" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!errors.name} autoFocus />
            <Problem>{errors.name}</Problem>
          </label>
          <label className="field">
            Type of business
            <select value={type} onChange={(e) => setType(e.target.value)}>
              {BUSINESS_TYPES.map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABEL[t] ?? t}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>
              GSTIN <span className="opt">(optional)</span>
            </span>
            <input
              id="bf-gstin"
              type="text"
              value={gstin}
              onChange={(e) => setGstin(e.target.value.toUpperCase().replace(/\s/g, ''))}
              maxLength={15}
              placeholder="27AABCV1234F1ZO"
              aria-invalid={!!gstinError}
              autoComplete="off"
              spellCheck={false}
            />
            {gstinError ? (
              <Problem>{gstinError}</Problem>
            ) : gstinValid && locked ? (
              <span className="hint ok">
                <Icon name="check" size={14} /> Valid GSTIN · {locked.name}
              </span>
            ) : (
              <span className="hint">Leave blank if you are not registered for GST.</span>
            )}
          </label>

          <div className="full bsec">
            <span className="bsec-ico">
              <Icon name="tag" size={18} />
            </span>
            <span>
              <strong>Address</strong>
              <small>Decides where you charge CGST and SGST, or IGST.</small>
            </span>
          </div>
          <label className="field full">
            <span>
              Address <span className="req">*</span>
            </span>
            <input id="bf-line1" type="text" value={line1} onChange={(e) => setLine1(e.target.value)} aria-invalid={!!errors.line1} autoComplete="street-address" />
            <Problem>{errors.line1}</Problem>
          </label>
          <label className="field">
            <span>
              State <span className="req">*</span>
            </span>
            <select id="bf-state" value={stateCode} onChange={(e) => setPicked(e.target.value)} disabled={!!locked} aria-invalid={!!errors.state}>
              <option value="">Choose a state…</option>
              {INDIAN_STATES.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.name}
                </option>
              ))}
            </select>
            {errors.state ? (
              <Problem>{errors.state}</Problem>
            ) : locked ? (
              <span className="hint">
                <Icon name="lock" size={14} /> Set from your GSTIN
              </span>
            ) : (
              <span className="hint">Choose this first. The city and PIN are checked against it.</span>
            )}
          </label>
          <label className="field">
            <span>
              City <span className="req">*</span>
            </span>
            {stateCode && cities.length === 0 ? (
              // A state with no city list can still be typed, so nobody is stuck.
              <input id="bf-city" type="text" value={city} onChange={(e) => setCity(e.target.value)} aria-invalid={!!errors.city} autoComplete="address-level2" />
            ) : (
              <select id="bf-city" value={city} onChange={(e) => setCity(e.target.value)} disabled={!stateCode} aria-invalid={!!errors.city}>
                <option value="">{stateCode ? 'Choose a city…' : 'Choose a state first'}</option>
                {cities.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}
            <Problem>{errors.city}</Problem>
          </label>
          <label className="field">
            <span>
              PIN code <span className="req">*</span>
            </span>
            <input
              id="bf-pin"
              type="text"
              inputMode="numeric"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onBlur={() => setPinDone(true)}
              placeholder="400001"
              maxLength={6}
              aria-invalid={!!errors.pin}
              autoComplete="postal-code"
            />
            <Problem>{errors.pin}</Problem>
          </label>

          {(error || (submitted && incomplete)) && (
            <div className="notice bad full" role="alert">
              <Icon name="alert" size={18} />
              <span>{error || 'Please fix the fields marked below.'}</span>
            </div>
          )}
          <div className="full row">
            <button className="btn primary big" disabled={busy || blocked} type="submit">
              {busy ? 'Creating…' : 'Create business'} {!busy && <Icon name="next" size={16} />}
            </button>
            <span className="muted small">You can change all of this later.</span>
          </div>
        </form>
      </section>
      <aside className="auth-side biz-side" aria-label="Preview">
        <h2>How it prints</h2>
        <p>The top of your invoices, as you type.</p>
        <div className="inv" aria-hidden>
          <div className="inv-top">
            <span className="inv-logo">{(name.trim() || 'B').charAt(0).toUpperCase()}</span>
            <span className="inv-tag">TAX INVOICE</span>
          </div>
          <strong className={name.trim() ? '' : 'ph'}>{name.trim() || 'Your business name'}</strong>
          <span className={line1.trim() ? '' : 'ph'}>{line1.trim() || 'Street address'}</span>
          <span className={city || state ? '' : 'ph'}>
            {[city, state?.name].filter(Boolean).join(', ') || 'City, State'}
            {pin ? ` – ${pin}` : ''}
          </span>
          <span className={gstinValid ? 'gst' : 'ph'}>GSTIN: {gstinValid ? typed : typed ? `${typed}…` : 'Not registered'}</span>
          <i className="inv-rule" />
          <i className="inv-line" />
          <i className="inv-line short" />
          <i className="inv-line" />
        </div>
        <ul>
          <li>
            <Icon name="clock" size={18} /> Financial year April to March
          </li>
          <li>
            <Icon name="wallet" size={18} /> Currency: Indian Rupee (₹)
          </li>
          <li>
            <Icon name="checkcircle" size={18} /> Ledgers and GST rates ready to use
          </li>
        </ul>
      </aside>
    </div>
  );
}
