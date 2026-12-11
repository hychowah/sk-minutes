// The Minutes page: upload recordings, list meetings, read their documents (find in, copy from and download them),
// see each meeting's summary and speakers beside them, name the speakers, play their recordings, and bookmark lines
// and moments into the meeting's highlights. Inside Relay it also reports which meeting is open and opens the one the
// agent presents.

import { createRoot } from 'react-dom/client';
import * as model from './model';
import { connectRelay } from './relay';
import { App } from './views/App';

// A file dropped anywhere but the drop zone, or while an upload runs, would otherwise open in the tab and end the upload.
for (const type of ['dragover', 'drop']) document.addEventListener(type, event => event.preventDefault());

createRoot(document.getElementById('app')!).render(<App />);
model.start();
connectRelay();
