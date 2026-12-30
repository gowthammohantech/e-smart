# Elixir Books Smart Migrator

A desktop tool (Tauri) that brings a business's existing data into Elixir Books Smart.

**Sources today:** an Excel or CSV file, from any software, and a person's existing **Elixir Books** account (the older platform), read by signing in to it. The other platforms are shown as "Coming soon".

**What it imports:**

| Group | Kind | How it is saved |
|---|---|---|
| Masters | Customers & suppliers | Server import, checked first (dry run) |
| Masters | Items & services (with opening stock) | Server import, checked first. Opening stock is counted as of a date the person picks |
| Opening balances | Outstanding invoices & bills | Server import under their original numbers and due dates, checked first |
| Opening balances | Journal entries | Server import, checked first. Posted or as drafts |
| Transactions | Sales invoices, Purchase invoices | One document per number, saved as drafts (or issued, if chosen) |
| Transactions | Payments & receipts | Recorded on account, to be matched to invoices in Elixir Books |
| Transactions | Expenses | By category; a category that does not exist is added |

## Flow

1. Pick where the data comes from (`src/lib/sources.ts`).
2. "Do you already have an account?" Sign in, or sign up and set up a business.
3. Choose the business to import into.
4. Bring the data, one of two ways:
   - **A file** (`kind: 'file'`): tick what to bring over and download one template, or choose any Excel / CSV. Columns are matched automatically and can be fixed by hand.
   - **A platform you sign in to** (`kind: 'connector'`, today Elixir Books): a *Connect* step asks for that platform's email and password, then *what we found* lists what the business's plan can hold, with every record to look over. Anything that could be saved in more than one way (an old invoice as a normal invoice or as an opening balance) is the person's choice.
5. Review: rows we could not read are listed. The server checks the rest before anything is saved. This step, the check and the import are the same for every source.
6. Import, in dependency order (contacts, items, opening balances, journals, sales, purchases, payments, expenses). Rows left out are downloadable with the reason beside each.

## How it is built

- **Every source ends in the same thing: sheets.** A file is read into sheets. A connected platform is read by the server (`POST /companies/{id}/migration/{source}/connect`, then `/extract`) into sheets laid out under the templates' own headers. `src/lib/findings.ts` turns what was found into the same `SheetPlan`s a file gives, so the review, the check and the import never learn where the rows came from.
- **Adding a platform is adding code, not changing it.** Every platform is a converter into our template format, and everything after that is shared:
  - *A platform that exports files* (Zoho Books, Tally, Busy…): a converter in a folder of its own under `src/providers/` (read its files, map its columns, convert its dates, amounts and statuses, apply its own checks, list what it leaves out in `skipped`), built on `providers/kit.ts`, plus **one line** in `providers/registry.ts`. The platform's entry in `lib/sources.ts` then opens by itself; its files go through the upload step and the same "what we found", review, import and reconciliation screens as a connected platform.
  - *A platform read by signing in*: a connector folder on the server (`apps/api/src/modules/migration/connectors/`), one line in its registry, and its wording in `lib/connectors.ts`.
  - Excel (any spreadsheet, with column guessing) and Elixir Books keep their own paths, unchanged. `providers/providers.test.ts` builds a test platform this way and runs it through the shared reading and reconciliation.
- **Connected platforms** are read by the API's `migration` module (`apps/api/src/modules/migration`), not by the desktop app: a platform's database address and password live only in the server's environment, and what is read is cut to what the business's plan can hold (on Free: customers, items and sales invoices). The reader only ever reads.
- `src/lib/kit.ts` the shapes every kind of data shares. `entities.ts` (contacts, items and the registry) and `transactions.ts` (the rest) define each kind once: its fields, its template sheet, how rows are read, and how they are sent. The template, the column matching, the review and the report all come from that one definition.
- Reading rows reuses `packages/core`, so the Migrator and the app agree on every rule.
- Everything goes through the API's bulk import endpoints, in batches (contacts and items 200 at a time, journals 500, opening balances 50, documents 250, payments and expenses 100), one batch at a time and in order; drafts, which take no number and move no stock or money, go three batches side by side when no two of them are the same document. Masters go one call each, 8 at a time (4 for accounts, 2 for budgets). A check ("dry run") writes nothing, so contacts, items, opening balances and journals are checked 500 at a time, 4 calls side by side, and documents, payments and expenses are checked against what the business already has, read side by side; the import sends only what the check accepted and leaves anything that came in since to the server's own duplicate check, so it does not list the business's documents, payments and expenses again. Each sheet's import is timed, and the time shows on the reconciliation.
- **One rule for sending, for every sheet** (`inChunks` in `src/lib/kit.ts`): each batch keeps its Idempotency-Key for every try, so a batch the server already saved, sent again, gets the first answer back. A batch the server refuses is split in halves until the bad rows are alone. A server that cannot be reached is waited for (2, 5, 15 seconds) with the same batch and key, never split; then, if `/health` still answers, the batch is split to find a row the server cannot take, and otherwise the run pauses and asks the person to try again or stop.
- A re-run, or a batch that reaches the server twice, does not duplicate, from any computer. The server leaves out what the books already hold: contacts by GSTIN or name, items by SKU, barcode or name, opening balances by number, journals by their lines, documents by party, kind and original number, payments and expenses by day, contact or category, amount and reference. The Migrator also checks before it sends, so the review says what will be skipped.
- A connected platform's documents come a page at a time (5,000 to a page, each with only its own lines), however many there are: the first read returns the first page with everything else, and the Migrator asks for the next pages until there are none, three kinds of document side by side.
- **Reconciliation after every import** (`src/lib/reconcile.ts`, shown on the done screen): the source is counted again (a connected platform is asked again, `countsOnly`; a file is its own records), and Smart is checked again record by record, the same way the check finds what is already there. Every record lands in one place: added now, already in Smart, needs a fix in the source, not in the plan, not sent (try again), not found in Smart though the import said so (try again), or not readable in the source. In the source = in Smart + not in Smart, always, and the difference is the sum of its reasons. "Try again" sends only the records worth another try and reconciles again; the reconciliation downloads as a workbook.

## Run it

```
npm run migrator          # the UI in a browser at http://localhost:5175 (API at http://localhost:4000)
npm run migrator:app      # the desktop window (needs Rust)
npm run migrator:build    # a build (needs Rust)
```

For Elixir Books the API needs `LEGACY_BOOKS_DATABASE_URL` (`mysql://user:password@host:3306`, used read-only) in its environment. Without it that source answers "not set up" and nothing else changes. The server's network rules must let the API reach that MySQL server.

The server a build talks to: the live API (`https://api-production-4abd.up.railway.app`) unless `VITE_API_URL` is set when building, and `http://localhost:4000` in `npm run migrator` (development), so trying things out never reaches live data. Anyone can change it on the first screen ("Change server"), with or without `/v1`; that choice is kept on their computer and wins over the default. If the live address ever changes, new builds carry the new default and people with a saved one change it there. The API must list the desktop app's origin in `CORS_ORIGINS` (on Windows `http://tauri.localhost`).

Building needs Rust. On Windows that means the "Desktop development with C++" build tools, or the GNU toolchain with MinGW. A GNU build puts `WebView2Loader.dll` next to the `.exe`: keep them together. The `Migrator installers` workflow builds Windows and macOS installers with no local setup.

## Demo tools

For demos and testing there is "Load sample data" and "Load sample with mistakes" on the *Bring in your data* screen: made-up records for every kind of data, read through the same code as a real file, so nothing has to be prepared in Excel. They are **hidden from ordinary users**: press **Ctrl+Shift+D** to show or hide them (it is remembered), or build with `VITE_DEMO_TOOLS=1` to start with them on (they are on in `npm run migrator`). Each load is a fresh set tagged "(Demo XYZ)", so it can be loaded again into the same business and is easy to find and delete. The review screen says it is sample data. The sample is in `src/lib/demo.ts`.

## Tests

```
npm test -w @esmart/migrator                                    # reading templates and other people's sheets, and a connected platform's findings
E2E_API=http://localhost:4000 DATABASE_URL=postgres://...   npx vitest run e2e                                            # every kind of data against a live local server
E2E_API=http://localhost:4000 E2E_LEGACY_EMAIL=...   npx vitest run elixirBooks.e2e                                # the Elixir Books source: connect, read, import, import again
```

The end-to-end run signs up a throwaway account on that server. `DATABASE_URL` (a local database only) lifts its business off the Free plan so purchases, payments out, expenses and books can be tried. The Elixir Books run keeps the business on Free, needs an API with `LEGACY_BOOKS_DATABASE_URL` set, and an email that has an Elixir Books business.

## Adding a platform

The review, check and import steps are shared, and so are the Connect and *what we found* screens. A new platform only has to produce sheets.

- **It exports a file** (Tally, Busy, Marg, Vyapar...): add an entry to `src/lib/sources.ts` (`kind: 'file'`), write a reader that turns its file into the same sheets the templates have, and flip its status to `available`.
- **It is read by signing in** (Zoho Books, QuickBooks, Xero, or another Elixir product): add an entry to `sources.ts` with `kind: 'connector'`; add its wording to `src/lib/connectors.ts`; add its id to `MigrationSource` in `packages/api-contract/openapi.yaml` and run `npm run generate -w @esmart/api-contract`; write its connector in `apps/api/src/modules/migration/connectors/<name>/` (`connect` finds the account, `extract` returns datasets built from the `Sheet` and `Target` shapes in `types.ts`) and register it in `migration/handlers.ts`. A platform that signs in with OAuth rather than a password needs its own form in `ConnectScreen`, where the email and password are now.

## Adding something to import

Add an entity (see `transactions.ts`): fields, template sheet, how to read rows, how to send them. Register it in `ENTITIES` in `entities.ts`.

## Not yet

Undo of an import; mapping profiles saved for reuse; credit and debit notes, quotes and orders; keychain storage of the sign-in; code signing; Mac testing.
