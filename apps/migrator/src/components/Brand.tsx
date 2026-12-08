// The Elixir Books marks come straight from packages/ui, so there is one source for every app.
import mark from '../../../../packages/ui/assets/brand/elixir-mark.png';
import markDark from '../../../../packages/ui/assets/brand/elixir-mark-dark.png';
import words from '../../../../packages/ui/assets/brand/elixir-books.png';
import wordsDark from '../../../../packages/ui/assets/brand/elixir-books-dark.png';

/** The Elixir Books symbol. `tile` sets it on a white rounded square, for coloured backgrounds. */
export function BrandMark({ size = 40, tile = false, className = '' }: { size?: number; tile?: boolean; className?: string }) {
  const img = (
    <>
      <img className="only-light" src={mark} alt="" height={size} style={{ height: size, width: 'auto' }} />
      <img className="only-dark" src={tile ? mark : markDark} alt="" height={size} style={{ height: size, width: 'auto' }} />
    </>
  );
  return (
    <span className={`brandmark ${tile ? 'tile' : ''} ${className}`} role="img" aria-label="Elixir Books">
      {img}
    </span>
  );
}

/** The full "Elixir Books" logo, switching to its dark-theme version with the app. */
export function BrandWordmark({ height = 32 }: { height?: number }) {
  return (
    <span className="wordmark" role="img" aria-label="Elixir Books">
      <img className="only-light" src={words} alt="" style={{ height, width: 'auto' }} />
      <img className="only-dark" src={wordsDark} alt="" style={{ height, width: 'auto' }} />
    </span>
  );
}
