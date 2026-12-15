/** Where Elixir Books Smart runs in a browser. A build can point elsewhere with VITE_WEB_APP_URL. */
export const WEB_APP_URL = (import.meta.env.VITE_WEB_APP_URL?.trim() || 'https://smart.elixir-books.com').replace(/\/+$/, '');

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * Opens a web page in the person's own browser. The desktop app's window can't follow an ordinary
 * link out, so there it asks the app to hand the address to the system; in a browser it opens a tab.
 */
export async function openExternal(url: string): Promise<void> {
  if (inTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_url', { url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
