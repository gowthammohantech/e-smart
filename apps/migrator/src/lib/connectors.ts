import type { IconName } from '../components/Icon';

/**
 * How a platform that is read by signing in to it (rather than from a file) is presented. The Connect and
 * "what we found" screens are the same for every one; only these words differ. A new platform is a new entry
 * here, an entry in `sources.ts` marked `kind: 'connector'`, and its connector on the server.
 */
export type ConnectorDef = {
  /** The platform's id, the same in `sources.ts` and in the server's `/migration/{source}` path. */
  source: string;
  /** What to call it in a sentence. */
  title: string;
  heading: string;
  lead: string;
  emailLabel: string;
  passwordLabel: string;
  /** A short reassurance under the form. */
  note: string;
  /** The panel beside the form. */
  side: { title: string; text: string; points: { icon: IconName; text: string }[] };
};

export const CONNECTORS: Record<string, ConnectorDef> = {
  'elixir-books': {
    source: 'elixir-books',
    title: 'Elixir Books',
    heading: 'Connect your Elixir Books account',
    lead: 'Use the email and password you sign in to Elixir Books with. We find your business and show you what can come over.',
    emailLabel: 'Elixir Books email',
    passwordLabel: 'Elixir Books password',
    note: 'We only read your data. Nothing in your Elixir Books account is changed or removed.',
    side: {
      title: 'Your records, moved safely',
      text: 'We read your Elixir Books business and bring over what your plan can use.',
      points: [
        { icon: 'lock', text: 'Read only: your old account is never changed' },
        { icon: 'layers', text: 'You choose what to bring over' },
        { icon: 'checkcircle', text: 'You review everything before it is saved' },
      ],
    },
  },
};
