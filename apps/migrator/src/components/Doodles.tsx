import { useEffect } from 'react';
import { DOODLES, SCATTER, wallpaperSvg } from '@esmart/ui/illustrations/doodles';

/**
 * The same line-art doodles the Elixir Books Smart web app draws behind its pages: a faint wallpaper
 * that drifts very slowly (the CSS on `.app::before`) and a few larger doodles bobbing around the
 * edges. Decorative only; it sits behind everything and ignores the mouse.
 */
export function DoodleScatter() {
  // The wallpaper tile is drawn in black and used as a CSS mask, so the doodles take the theme's muted ink.
  useEffect(() => {
    document.documentElement.style.setProperty('--doodle-tile', `url("data:image/svg+xml,${encodeURIComponent(wallpaperSvg())}")`);
  }, []);

  return (
    <div className="doodle-scatter" aria-hidden="true">
      {SCATTER.map((it, i) => (
        <svg
          key={i}
          className={it.name === 'sparkle' ? 'spark' : undefined}
          viewBox="0 0 48 48"
          width={it.size}
          height={it.size}
          style={{ left: `${it.x * 100}%`, top: `${it.y * 100}%`, rotate: `${it.rotate}deg`, animationDelay: `${-i * 0.9}s` }}
        >
          <path d={DOODLES[it.name]} />
        </svg>
      ))}
    </div>
  );
}
