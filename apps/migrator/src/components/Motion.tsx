import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';

const calm = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** A number that counts up to its value, so a result feels earned. Shows the value at once when motion is reduced. */
export function useCountUp(target: number, ms = 900): number {
  const [v, setV] = useState(() => (calm() ? target : 0));
  useEffect(() => {
    if (calm() || target === 0) return setV(target);
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      // A frame's time can be a touch before the start: never below nothing.
      const p = Math.max(0, Math.min(1, (t - t0) / ms));
      setV(Math.round(target * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

/** A short shower of confetti, gone by itself after a few seconds. */
export function Confetti() {
  const [on, setOn] = useState(() => !calm());
  useEffect(() => {
    const t = setTimeout(() => setOn(false), 4500);
    return () => clearTimeout(t);
  }, []);
  if (!on) return null;
  const colours = ['var(--brand)', 'var(--good)', 'var(--accent)', 'var(--warn)'];
  return (
    <div className="confetti" aria-hidden>
      {Array.from({ length: 36 }, (_, i) => {
        const style = {
          '--x': `${(i * 37) % 100}%`,
          '--dx': `${((i * 53) % 160) - 80}px`,
          '--r': `${360 + ((i * 71) % 540)}deg`,
          '--d': `${2.4 + ((i * 13) % 14) / 10}s`,
          '--delay': `${((i * 7) % 12) / 10}s`,
          '--c': colours[i % colours.length],
        } as React.CSSProperties;
        return <i key={i} style={style} />;
      })}
    </div>
  );
}

/**
 * A full-window layer for dialogs. It is drawn on the page body, so a screen's entrance animation can't
 * pin it to the scrolling content, and it stops the page scrolling behind it while it is open.
 */
function Overlay({ children, onMouseDown }: { children: React.ReactNode; onMouseDown?: React.MouseEventHandler<HTMLDivElement> }) {
  useEffect(() => {
    const html = document.documentElement;
    const before = html.style.overflow;
    const bodyBefore = document.body.style.overflow;
    html.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    return () => {
      html.style.overflow = before;
      document.body.style.overflow = bodyBefore;
    };
  }, []);
  return createPortal(
    <div className="overlay" onMouseDown={onMouseDown} onWheel={(e) => e.preventDefault()}>
      {children}
    </div>,
    document.body,
  );
}

export type RunStep = { id: string; title: string; count: number };

/**
 * What the check or the import is doing: a ring for how far along it is, and each sheet ticked off as
 * it is done. `index` is the sheet being worked on. As a modal it holds the window while an import runs.
 */
export type Paused = { message: string; onResume: () => void; onStop: () => void };

/** The server cannot be reached: nothing is lost, and the person chooses to try again or stop. */
function PauseBox({ paused, importing }: { paused: Paused; importing: boolean }) {
  return (
    <div className="runpause" role="alert">
      <strong>Can’t reach the server. Nothing is lost.</strong>
      <span className="small">{paused.message}</span>
      <span className="muted small">
        {importing
          ? 'What is already saved stays saved. Try again when the server is back: it carries on from the same rows, and nothing is saved twice.'
          : 'Nothing is saved while checking. Try again when the server is back.'}
      </span>
      <div className="actions">
        <button className="btn primary" type="button" onClick={paused.onResume}>
          Try again
        </button>
        <button className="btn" type="button" onClick={paused.onStop}>
          {importing ? 'Stop the import' : 'Stop checking'}
        </button>
      </div>
    </div>
  );
}

export function RunPanel({ mode, steps, index, modal, rows, onStop, stopping, paused }: { mode: 'check' | 'import' | 'verify'; steps: RunStep[]; index: number; modal?: boolean; rows?: { done: number; total: number }; onStop?: () => void; stopping?: boolean; paused?: Paused }) {
  // A long list scrolls inside the panel: the sheet being worked on is kept in view.
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    list.current?.querySelector('li.now')?.scrollIntoView({ block: 'nearest', behavior: calm() ? 'auto' : 'smooth' });
  }, [index]);
  const importing = mode === 'import';
  if (mode === 'verify') {
    // After an import: the source and Smart are counted again, record by record, before anything is said.
    const verifyCard = (
      <div className={`runpanel simple ${modal ? 'modal-card' : ''}`} role="status" aria-live="polite">
        <span className="bigspin" aria-hidden />
        <h2>Making sure everything reached Smart</h2>
        <span className="muted">Counting again, in the source and in Smart, record by record{steps[index] ? ` · ${steps[index].title.toLowerCase()}` : '…'}</span>
        <span className="muted small">Nothing is changed while we count.</span>
        {paused && <PauseBox paused={paused} importing={false} />}
      </div>
    );
    return modal ? <Overlay>{verifyCard}</Overlay> : verifyCard;
  }
  if (!importing) {
    // The check is quick, so it is one calm line and a spinner, not a list to read.
    const calmCard = (
      <div className={`runpanel simple ${modal ? 'modal-card' : ''}`} role="status" aria-live="polite">
        <span className="bigspin" aria-hidden />
        <h2>Checking your data</h2>
        <span className="muted">{steps[index] ? `Looking at ${steps[index].title.toLowerCase()}${rows && rows.total > 1 ? ` · ${rows.done.toLocaleString('en-IN')} of ${rows.total.toLocaleString('en-IN')}` : '…'}` : 'Almost done…'}</span>
        <span className="muted small">Nothing is saved while we check.</span>
        {paused && <PauseBox paused={paused} importing={false} />}
      </div>
    );
    return modal ? <Overlay>{calmCard}</Overlay> : calmCard;
  }
  const total = Math.max(1, steps.length);
  const part = rows && rows.total > 0 ? Math.min(1, rows.done / rows.total) : 0;
  const pct = Math.round((Math.min(index + (index < total ? part : 0), total) / total) * 100);
  const circ = 2 * Math.PI * 44;
  const body = (
    <div className={`runpanel ${modal ? 'modal-card' : ''}`} role="status" aria-live="polite">
      <div className="runtop">
        <svg className="ring" viewBox="0 0 100 100" aria-hidden>
          <circle cx="50" cy="50" r="44" className="track" />
          <circle cx="50" cy="50" r="44" className="arc" strokeDasharray={circ} strokeDashoffset={circ * (1 - Math.max(0.06, pct / 100))} />
        </svg>
        <span className="pct">{pct}%</span>
        <div className="runtext">
          <h2>{importing ? 'Importing your data' : 'Checking with the server'}</h2>
          <span className="muted small">
            {steps[index]
              ? `${importing ? 'Adding' : 'Checking'} ${steps[index].title.toLowerCase()}${rows && rows.total > 0 ? ` · ${rows.done.toLocaleString('en-IN')} of ${rows.total.toLocaleString('en-IN')}` : ` (${steps[index].count})…`}`
              : 'Finishing up…'}
          </span>
          <span className="muted small">{stopping ? 'Stopping after the rows already on their way…' : importing ? 'Please keep this window open. Nothing is lost if it takes a while.' : 'Nothing is saved while checking.'}</span>
        </div>
      </div>
      <ul className="runsteps" ref={list}>
        {steps.map((s, i) => {
          const state = i < index ? 'done' : i === index ? 'now' : 'wait';
          return (
            <li key={s.id} className={state}>
              <span className="mark">{state === 'done' ? <Icon name="check" size={13} /> : state === 'now' ? <span className="spinner" /> : null}</span>
              <span className="name">{s.title}</span>
              <span className="muted small">{s.count} {s.count === 1 ? 'row' : 'rows'}</span>
            </li>
          );
        })}
      </ul>
      {paused && <PauseBox paused={paused} importing />}
      {importing && onStop && !paused && (
        <div className="runstop">
          <button className="btn" type="button" onClick={onStop} disabled={stopping}>
            {stopping ? 'Stopping…' : 'Stop the import'}
          </button>
          <span className="muted small">What is already in stays in. Import the same file again later and it carries on from there.</span>
        </div>
      )}
    </div>
  );
  return modal ? <Overlay>{body}</Overlay> : body;
}

/** Asks once before something that adds records for real. Escape or the backdrop cancels. */
export function Confirm({ title, children, confirm, onConfirm, onCancel }: { title: string; children: React.ReactNode; confirm: string; onConfirm: () => void; onCancel: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onCancel();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onCancel]);
  return (
    <Overlay onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal-card confirm" role="dialog" aria-modal="true" aria-label={title}>
        <span className="cicon" aria-hidden>
          <Icon name="upload" size={22} />
        </span>
        <h2>{title}</h2>
        <div className="muted">{children}</div>
        <div className="row">
          <button className="btn primary big" autoFocus onClick={onConfirm}>
            <Icon name="upload" size={18} /> {confirm}
          </button>
          <button className="btn big" onClick={onCancel}>
            Not yet
          </button>
        </div>
      </div>
    </Overlay>
  );
}
