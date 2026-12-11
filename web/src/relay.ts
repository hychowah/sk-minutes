// The page inside Relay (relay/docs/integration.md, "Native presentation"): it reports which meeting and document is
// open and opens the one the agent presents. The summary lives in the overview, so the overview reports itself as the
// summary document and presenting the summary opens the overview.
//
// Relay takes every published context as the user taking over from the agent. So a context is published only after a
// navigation the user started, never while presenting, and never one Relay already has; the poll's reload of the open
// meeting is not published.

import type { DocumentName } from './api';
import { documentLabel } from './format';
import * as model from './model';

interface Context {
  viewId: 'meeting';
  state: { name?: string; document?: DocumentName };
}

interface Intent {
  viewId: string;
  state?: { name?: string; document?: DocumentName };
}

declare global {
  const RelayApp: {
    connect(options: {
      token: string | null;
      parentOrigin: string;
      getContext: () => Context;
      present: (intent: Intent, options: { signal: AbortSignal }) => Promise<Context>;
    }): { updateContext(context: Context): void };
  };
}

let known = ''; // The context Relay has, as JSON.
let presenting = 0;

function context(): Context {
  const { screen, meetings } = model.getState();
  if (screen.view !== 'reader') return { viewId: 'meeting', state: {} };
  const summary = screen.overview && meetings?.find(m => m.name === screen.name)?.documents.includes('summary');
  const document = summary ? 'summary' : screen.document;
  return { viewId: 'meeting', state: { name: screen.name, ...(document && { document }) } };
}

/** Opens what the intent asks for and resolves with the resulting context once it is on screen. Rejects, for Relay
 * to report, when the view, meeting or document does not exist or the meeting fails to load. */
async function present(intent: Intent, { signal }: { signal: AbortSignal }): Promise<Context> {
  if (intent.viewId !== 'meeting') throw new Error(`Unknown view ${intent.viewId}.`);
  presenting++;
  try {
    const unlisted = await model.refresh();
    if (unlisted) throw new Error(unlisted);
    signal.throwIfAborted();
    const name = intent.state?.name;
    if (!name) {
      model.go('library');
      return context();
    }
    const meeting = model.getState().meetings?.find(m => m.name === name);
    if (!meeting) throw new Error(`No meeting named ${name}.`);
    const document = intent.state?.document || 'transcript';
    if (!meeting.documents.includes(document)) throw new Error(`${name} has no ${documentLabel(document)}.`);
    if (document === 'summary') {
      await model.open(name);
      model.showOverview();
    } else {
      await model.open(name, document);
    }
    const { screen } = model.getState();
    if (screen.view === 'reader' && screen.error) throw new Error(screen.error);
    signal.throwIfAborted();
    // The state is rendered by now; wait for it to be painted.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    signal.throwIfAborted();
    return context();
  } finally {
    // Relay takes the context back from a presentation, whether it worked or not.
    known = JSON.stringify(context());
    presenting--;
  }
}

/** Connects to Relay when the page is its view in a Relay frame. */
export function connectRelay() {
  const params = new URLSearchParams(location.search);
  const parentOrigin = params.get('parentOrigin');
  if (location.pathname !== '/_relay/view' || parent === window || !parentOrigin) return;
  const script = document.createElement('script');
  script.src = `${parentOrigin}/app-bridge.js`;
  script.addEventListener('load', () => {
    known = JSON.stringify(context());
    const bridge = RelayApp.connect({ token: params.get('token'), parentOrigin, getContext: context, present });
    model.onNavigated(() => {
      const next = JSON.stringify(context());
      if (presenting || next === known) return;
      known = next;
      bridge.updateContext(context());
    });
  });
  document.head.append(script);
}
