# flowscope

A live data-flow graph for the app you are running. Click something in your app and watch the data travel: You → UI → your code → state → network → server → database, and back. Every hop is listed with the data it carried and a plain-language note on what that kind of hop means.

Dev only. No dependencies. Two files.


| File | Where it goes | What it does |
|---|---|---|
| `flowscope.ts` (or `flowscope.js`) | frontend `src/` | Records hops and draws the panel |
| `flowscope.server.ts` | Express server | Reports the route, timing and SQL for each request |

## Frontend

**React + Vite** (`main.tsx`):

```ts
if (import.meta.env.DEV) import('./flowscope').then((m) => m.start());
```

**Angular** (`main.ts`):

```ts
import { isDevMode } from '@angular/core';
if (isDevMode()) import('./flowscope').then((m) => m.start());
```

**Plain JS:** `<script type="module">import { start } from './flowscope.js'; start();</script>`

That alone shows clicks, form submits, every `fetch`/XHR request and its response. Angular's `HttpClient` is covered because it uses XHR or fetch underneath.

### Showing your own code as nodes (optional)

```ts
import { trace, Traced, state, watchSocket } from './flowscope';

export const bookApi = trace({ search, getDetails }, 'bookApi');  // any object of functions

@Traced('BookService')            // Angular services; put it above @Injectable
@Injectable({ providedIn: 'root' })
export class BookService {}

@Traced('BookList', 'ui')         // components go in the UI column

state('currentUser', user);         // call where you write a store, signal, subject or context
watchSocket(socket);                // Socket.IO client
```

These calls do nothing until `start()` has run, so they are harmless in production. To keep the file out of the production bundle entirely, remove them before release or keep them on a dev branch.

## Server (Express)

```ts
import { flowscope, traceDb, step } from './flowscope.server';

if (process.env.NODE_ENV !== 'production') {
  app.use(flowscope());   // before your routes
  traceDb(db);            // better-sqlite3 instance
}
// inside a handler, optional:
step('mailer', 'sent welcome email');
```

The server sends what it did in an `x-flowscope` response header. That header contains route names and SQL text, so never enable it in production.

## Using the panel

One sphere travels the graph, one hop at a time, with the hop's name riding above it.

- **Speed slider** sets how fast the sphere moves, from 0.25x to 4x. It is remembered between reloads.
- **Step** moves the sphere exactly one hop and switches to Manual, so nothing plays until you press Step again. **Auto / Manual** switches back.
- **Replay** plays the last flow again (everything since your last click).
- Click a **row** to see its data and explanation, and to send the sphere across that one hop again. Click a **node** to show only the hops that touch it.
- The dashed line down the middle is the browser/server boundary. Dashed edges that cross it are the wire; they flow while the sphere is on them.
- **Pop out** moves the whole panel into its own window, so it can sit beside the app or on a second monitor and resize freely. **Dock**, or closing that window, brings it back. If nothing opens, allow popups for the site. Reloading the app closes the popout; press Pop out again.
- **Predict** turns the panel into a game. When you click something in your app, the flow is recorded but hidden. Click the nodes you think the data will reach, in order, then press **Check**. You get a score (how much of the real path you named, in order), then the real flow plays, with ✗ beside the steps you missed. Start in this mode with `start({ predict: true })`. The choice is remembered. Each round is kept in `localStorage['flowscope.rounds']` and sent as a `flowscope:predict` event on `window` (`{ flow, score, guess, actual, at }`), and **Copy quest command** gives you the line that adds it to your Earendel XP (`quest.py trace <score>`). New nodes still appear while you guess, so it shows *what* was touched but not the order or the edges.
- **Alt+Shift+F** shows or hides the panel. **Pause** stops recording. Hover a node for its full name.

Nodes appear on their own. Every endpoint your app calls becomes a Network node, and a click or submit lands on the component that owns the element (React dev builds via the fiber tree, Angular dev builds via `window.ng`). If no component is found, the node is the element itself.

## What it does not do

- It shows what passes through the things it can see: DOM events, HTTP, sockets, and whatever you wrap. Template bindings, change detection and React renders are not drawn.
- "Who made this request" is a best guess: the traced function currently running, otherwise the last thing touched in the past 2.5 seconds.
- Values are previews: long strings and arrays are cut short. Fields and parameters whose names look secret (password, token, cookie, key, session) are replaced with `•••`. Still, treat the panel as showing real data and keep it to development.
- In React the owning component is the nearest one, so a shared `Button` component will show as `Button`, not the page it sits on.
- If hops arrive faster than the sphere can play them, it keeps the latest 80 and skips the rest. They all stay in the list.
- Each column holds 12 nodes; the least recently used one is dropped after that.


## Live demo

[Try the demo](https://nxrzd.github.io/flowscope/demo.html)
