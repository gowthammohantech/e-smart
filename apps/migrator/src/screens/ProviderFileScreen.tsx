import { useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import type { FileProvider, ProviderFile } from '../providers/types';
import type { Business } from '../types';

/**
 * The step for a platform whose data comes as files it exports: the person brings the files, and they are handed to
 * that platform's converter. What was found is then shown on the same screen a connected platform uses.
 */
export function ProviderFileScreen({ provider, business, onBack, onFiles }: { provider: FileProvider; business: Business; onBack: () => void; onFiles: (files: ProviderFile[]) => void }) {
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);

  const take = async (list: FileList) => {
    setError('');
    setBusy(true);
    try {
      const files = await Promise.all(Array.from(list).map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
      onFiles(files);
    } catch (err) {
      setError(`The file could not be read. ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <header className="data-head">
        <div className="stack tight">
          <h1>Bring your {provider.title} data</h1>
          <p className="lead">{provider.fileHint} Nothing is saved until you have reviewed it in {business.name}.</p>
        </div>
      </header>
      <section className="card stack datacard">
        <div
          className={`drop ${over ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (e.dataTransfer.files.length) void take(e.dataTransfer.files);
          }}
        >
          {busy ? (
            <span className="row">
              <span className="spinner" /> Reading your {provider.multiple ? 'files' : 'file'}…
            </span>
          ) : (
            <>
              <span className="mark">
                <Icon name="upload" size={28} />
              </span>
              <strong style={{ fontSize: 17 }}>Drop your {provider.title} {provider.multiple ? 'files' : 'file'} here</strong>
              <button className="btn primary" onClick={() => input.current?.click()}>
                <Icon name="search" size={16} /> Browse
              </button>
            </>
          )}
          <input
            ref={input}
            type="file"
            accept={provider.accept}
            multiple={!!provider.multiple}
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void take(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        {error && (
          <div className="notice bad" role="alert">
            <Icon name="alert" size={18} />
            <span>{error}</span>
          </div>
        )}
      </section>
      <div className="row">
        <button className="btn" onClick={onBack}>
          <Icon name="back" size={16} /> Back
        </button>
      </div>
    </div>
  );
}
