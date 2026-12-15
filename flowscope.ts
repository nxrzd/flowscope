/*
 * flowscope — a live data-flow graph for any browser app (Angular, React, plain JS).
 * Dev only. Zero dependencies. One file.
 *
 *   import { start } from './flowscope';
 *   start();                       // patches fetch/XHR, listens to clicks, opens the panel
 *
 * Optional, to see your own code as nodes:
 *   const api = trace(apiObject, 'BookApi');     // any object or service instance
 *   @Traced('BookService') class BookService     // Angular / class style
 *   state('currentUser', user);                    // when you write shared state
 *   watchSocket(socket);                           // Socket.IO client
 */

export type Kind = 'user' | 'ui' | 'code' | 'state' | 'net' | 'server' | 'data';

export interface Options {
  /** Record clicks, submits and input changes. Default true. */
  dom?: boolean;
  /** Patch fetch and XMLHttpRequest. Default true. */
  http?: boolean;
  /** Record history navigation. Default true. */
  nav?: boolean;
  /** URLs to leave out of the graph. */
  ignore?: RegExp;
  /** Start with the panel open. Default true. */
  open?: boolean;
  /** Start in Predict mode: guess each flow's path before it plays. Default: last choice, else false. */
  predict?: boolean;
}

/** One scored Predict round. Also sent as a `flowscope:predict` event on window. */
export interface PredictResult { flow: string; score: number; guess: string[]; actual: string[]; at: string }

interface N { id: string; kind: Kind; label: string; hits: number; seen: number; x: number; y: number; tx: number; ty: number; w: number }
interface E { a: string; b: string; count: number; last: number }
interface H { n: number; t: number; from: string; to: string; label: string; data?: string; back: boolean; err: boolean; ms?: number }

const KINDS: Kind[] = ['user', 'ui', 'code', 'state', 'net', 'server', 'data'];
const META: Record<Kind, { title: string; color: string }> = {
  user: { title: 'You', color: '#f5c451' },
  ui: { title: 'UI', color: '#6cb6ff' },
  code: { title: 'Code', color: '#b392f0' },
  state: { title: 'State', color: '#56d4bc' },
  net: { title: 'Network', color: '#ff9e64' },
  server: { title: 'Server', color: '#7ee787' },
  data: { title: 'Database', color: '#f778ba' },
};
const SECRET = /pass|token|secret|authoriz|cookie|otp|mfa|api_?key|session|credential/i;
const MAX_PER_KIND = 12;
const BASE_MS = 900; // time for the sphere to cross one hop at 1x
const SERVER_SIDE: Kind[] = ['server', 'data'];

const nodes = new Map<string, N>();
const edges = new Map<string, E>();
const hops: H[] = [];
let queue: H[] = [];                         // hops waiting to be animated
let cur: { h: H; start: number } | null = null; // the hop the sphere is on now
const glow = new Map<string, number>();      // node id -> time it was last touched by the sphere
let glowUntil = 0;
let speed = 1;
let manual = false;                          // step mode: the sphere waits for the Step button
let allow = 0;
const stack: string[] = [];
let cause = { id: '', t: -1e9 };
let seq = 0;
let on = false;
let paused = false;
let ignore = /\/@vite|\/@fs\/|\/@id\/|\/node_modules\/|hot-update|\/socket\.io\/|\/sockjs-node|\/ng-cli-ws/;

const now = (): number => performance.now();

/* ---------- predict mode state ---------- */

let predicting = false;             // Predict mode is on
let pending: number | null = null;  // hop number that started the flow being guessed
let guess: string[] = [];           // node ids the learner clicked, in order
let known = new Set<string>();      // edges that existed before the flow, the only ones drawn while guessing
let verdict: (PredictResult & { hit: boolean[] }) | null = null;

/* ---------- data previews (truncated, secrets redacted) ---------- */

function preview(v: unknown, d = 0): unknown {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 120 ? v.slice(0, 120) + '…' : v;
  if (typeof v === 'function') return 'ƒ ' + (v.name || 'anonymous');
  if (typeof v !== 'object') return String(v);
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (typeof Element !== 'undefined' && v instanceof Element) return `<${v.tagName.toLowerCase()}>`;
  if (typeof Event !== 'undefined' && v instanceof Event) return `Event(${v.type})`;
  if (typeof File !== 'undefined' && v instanceof File) return `File(${v.name}, ${v.size} bytes)`;
  if (typeof Blob !== 'undefined' && v instanceof Blob) return `Blob(${v.size} bytes)`;
  const o = v as Record<string, unknown>;
  if (typeof o.then === 'function') return 'Promise (result arrives later)';
  if (typeof o.subscribe === 'function') return 'Observable (runs when subscribed)';
  if (d >= 3) return Array.isArray(v) ? `[${v.length} items]` : '{…}';
  if (Array.isArray(v)) {
    const a: unknown[] = v.slice(0, 5).map((x) => preview(x, d + 1));
    if (v.length > 5) a.push(`… ${v.length - 5} more`);
    return a;
  }
  const out: Record<string, unknown> = {};
  let i = 0;
  for (const k of Object.keys(o)) {
    if (i++ >= 14) { out['…'] = 'more keys'; break; }
    out[k] = SECRET.test(k) ? '•••' : preview(o[k], d + 1);
  }
  return out;
}

function show(v: unknown): string {
  try {
    const s = JSON.stringify(preview(v), null, 1) ?? String(v);
    return s.length > 1800 ? s.slice(0, 1800) + '\n…' : s;
  } catch {
    return '[could not preview]';
  }
}

/* ---------- graph model ---------- */

/** Make sure a node exists and return its id. */
export function node(kind: Kind, label: string): string {
  const id = kind + '|' + label;
  let n = nodes.get(id);
  if (!n) {
    const same = [...nodes.values()].filter((m) => m.kind === kind);
    if (same.length >= MAX_PER_KIND) {
      const old = same.filter((m) => !stack.includes(m.id)).sort((p, q) => p.seen - q.seen)[0];
      if (old) {
        nodes.delete(old.id);
        for (const [k, e] of edges) if (e.a === old.id || e.b === old.id) edges.delete(k);
      }
    }
    n = { id, kind, label, hits: 0, seen: now(), x: -1, y: -1, tx: 0, ty: 0, w: 0 };
    nodes.set(id, n);
  }
  n.seen = now();
  return id;
}

/** Record one step of data moving from one node to another. */
export function hop(from: string, to: string, label: string, data?: unknown, o: { back?: boolean; err?: boolean; ms?: number } = {}): void {
  if (!on || paused) return;
  const a = nodes.get(from), b = nodes.get(to);
  if (!a || !b) return;
  const t = now();
  a.seen = b.seen = t;
  const back = !!o.back;
  if (!back) b.hits++;
  const ea = back ? to : from, eb = back ? from : to;
  let e = edges.get(ea + '>' + eb);
  if (!e) edges.set(ea + '>' + eb, (e = { a: ea, b: eb, count: 0, last: 0 }));
  if (!back) e.count++;
  e.last = t;
  const h: H = { n: ++seq, t, from, to, label, back, err: !!o.err, ms: o.ms, data: data === undefined ? undefined : show(data) };
  hops.push(h);
  if (hops.length > 400) hops.shift();
  if (!back && (b.kind === 'ui' || b.kind === 'code')) cause = { id: to, t };
  if (predicting && !back && a.kind === 'user' && pending == null) {
    pending = h.n; guess = []; verdict = null; selected = null;
    known = new Set([...edges.keys()].filter((k) => k !== ea + '>' + eb || e!.count > 1));
    queue = []; cur = null;
    if (hintEl) hintEl.textContent = 'Predict: click the nodes this flow visits, in order, then press Check';
  }
  if (pending != null) { dirty = true; kick(); return; } // hold playback until the guess is checked
  queue.push(h);
  if (queue.length > 80) queue.splice(0, queue.length - 80); // under heavy traffic, skip ahead
  dirty = true;
  kick();
}

/** Best guess at "who is acting right now": the running traced call, else the last thing touched. */
function origin(): string {
  const top = stack[stack.length - 1];
  if (top && nodes.has(top)) return top;
  if (now() - cause.t < 2500 && nodes.has(cause.id)) return cause.id;
  return node('ui', 'App');
}

/* ---------- tracing your own code ---------- */

const paramCache = new WeakMap<object, string[] | null>();

/** Turn positional arguments into { paramName: value } so they read clearly and secrets can be redacted by name. */
function named(f: (...x: never[]) => unknown, args: unknown[]): unknown {
  if (!args.length) return undefined;
  let names = paramCache.get(f);
  if (names === undefined) {
    const m = /^[^(]*\(([^)]*)\)/.exec(Function.prototype.toString.call(f));
    const list = m ? m[1].split(',').map((x) => x.trim().split(/[=:\s]/)[0]).filter(Boolean) : [];
    names = list.length && list.every((x) => /^[A-Za-z_$][\w$]*$/.test(x)) ? list : null;
    paramCache.set(f, names);
  }
  if (!names || args.length > names.length) return args.map((a) => (typeof a === 'string' ? '(text, hidden: parameter name unknown)' : a));
  const out: Record<string, unknown> = {};
  args.forEach((a, i) => (out[names![i]] = a));
  return out;
}

function call<R>(name: string, method: string, kind: Kind, fn: () => R, args: unknown): R {
  if (!on || paused) return fn();
  const from = origin();
  const to = node(kind, name);
  hop(from, to, `${method}()`, args);
  const t = now();
  const done = (v: unknown, err = false): void =>
    hop(to, from, `${method} ${err ? 'threw' : 'returned'}`, v, { back: true, err, ms: now() - t });
  stack.push(to);
  let r: R;
  try {
    r = fn();
  } catch (e) {
    done(e, true);
    throw e;
  } finally {
    stack.pop();
  }
  const p = r as unknown as { then?: (a: (v: unknown) => void, b: (e: unknown) => void) => unknown };
  if (p && typeof p.then === 'function') p.then((v) => done(v), (e) => done(e, true));
  else if (r !== undefined) done(r);
  return r;
}

/** Wrap an object so every method call on it shows up as a hop. Returns the wrapped object. */
export function trace<T extends object>(target: T, name: string, kind: Kind = 'code'): T {
  const cache = new Map<string, unknown>();
  const proxy: T = new Proxy(target, {
    get(o, k) {
      const v = Reflect.get(o, k, o);
      if (typeof v !== 'function' || typeof k !== 'string' || k === 'constructor') return v;
      let w = cache.get(k);
      if (!w) {
        w = function (this: unknown, ...a: unknown[]) {
          return call(name, k, kind, () => (v as (...x: unknown[]) => unknown).apply(this === proxy ? o : this, a), named(v as (...x: never[]) => unknown, a));
        };
        cache.set(k, w);
      }
      return w;
    },
  });
  return proxy;
}

/** Class decorator: every method of the class shows up as a hop. Use kind 'ui' for components. */
export function Traced(name?: string, kind: Kind = 'code') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (cls: any, _ctx?: unknown): void => {
    const n = name ?? cls.name;
    for (const k of Object.getOwnPropertyNames(cls.prototype)) {
      const d = Object.getOwnPropertyDescriptor(cls.prototype, k);
      if (k === 'constructor' || !d || typeof d.value !== 'function') continue;
      const f = d.value as (...x: unknown[]) => unknown;
      d.value = function (this: unknown, ...a: unknown[]) {
        return call(n, k, kind, () => f.apply(this, a), named(f, a));
      };
      Object.defineProperty(cls.prototype, k, d);
    }
  };
}

/** Call when you write shared state (a store, a signal, a subject, context). */
export function state(name: string, value: unknown): void {
  hop(origin(), node('state', name), 'set', value);
}

/** Show Socket.IO traffic. Pass the client socket. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function watchSocket(socket: any): void {
  const emit = socket.emit;
  socket.emit = function (ev: string, ...a: unknown[]) {
    hop(origin(), node('net', `ws ${ev}`), 'emit', a.length === 1 ? a[0] : a);
    return emit.call(this, ev, ...a);
  };
  socket.onAny?.((ev: string, ...a: unknown[]) => {
    const n = node('net', `ws ${ev}`);
    hop(node('server', 'socket server'), n, 'push', a.length === 1 ? a[0] : a);
    hop(n, node('ui', 'App'), 'received', a.length === 1 ? a[0] : a);
  });
}

/* ---------- automatic instrumentation ---------- */

function routeOf(url: string): string {
  try {
    const u = new URL(url, location.href);
    const path = u.pathname
      .split('/')
      .map((s) => (/^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) || /^[0-9a-f]{16,}$/i.test(s) ? ':id' : s))
      .join('/');
    return (u.origin === location.origin ? '' : u.host) + path;
  } catch {
    return url;
  }
}

function bodyOf(body: unknown): unknown {
  if (body == null) return undefined;
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return body; }
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) return Object.fromEntries(body.entries());
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return Object.fromEntries(body.entries());
  return preview(body);
}

/** Server hops arrive in the x-flowscope response header (see flowscope.server.ts). */
function serverHops(net: string, header: string | null): void {
  if (!header) return;
  try {
    const s = JSON.parse(decodeURIComponent(header)) as { route: string; ms: number; hops: { k: string; n: string; l: string; ms?: number }[] };
    const srv = node('server', s.route);
    hop(net, srv, 'handled', undefined, { ms: s.ms });
    for (const h of s.hops) hop(srv, node(h.k === 'data' ? 'data' : 'server', h.n), h.l, undefined, { ms: h.ms });
  } catch { /* header was not ours */ }
}

function patchHttp(): void {
  const f = window.fetch;
  if (f) {
    window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!on || paused || ignore.test(url)) return f.call(window, input, init);
      const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      const from = origin();
      const to = node('net', `${method} ${routeOf(url)}`);
      const t = now();
      hop(from, to, 'request', bodyOf(init?.body));
      try {
        const res = await f.call(window, input, init);
        serverHops(to, res.headers.get('x-flowscope'));
        let body: unknown;
        if (/json/.test(res.headers.get('content-type') || '')) {
          try { body = await res.clone().json(); } catch { /* not json after all */ }
        }
        hop(to, from, `${res.status} response`, body, { back: true, err: !res.ok, ms: now() - t });
        return res;
      } catch (e) {
        hop(to, from, 'network error', e, { back: true, err: true, ms: now() - t });
        throw e;
      }
    };
  }
  if (typeof XMLHttpRequest === 'undefined') return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const X = XMLHttpRequest.prototype as any;
  const open = X.open, send = X.send;
  X.open = function (m: string, u: string | URL, ...r: unknown[]) {
    this.__fs = { m: String(m).toUpperCase(), u: String(u) };
    return open.call(this, m, u, ...r);
  };
  X.send = function (body: unknown) {
    const s = this.__fs as { m: string; u: string } | undefined;
    if (s && on && !paused && !ignore.test(s.u)) {
      const from = origin();
      const to = node('net', `${s.m} ${routeOf(s.u)}`);
      const t = now();
      hop(from, to, 'request', bodyOf(body));
      // readystatechange fires before the app's own load handlers, so hops stay in order
      this.addEventListener('readystatechange', () => {
        if (this.readyState !== 4) return;
        let header: string | null = null;
        let data: unknown;
        try {
          if (/x-flowscope/i.test(this.getAllResponseHeaders())) header = this.getResponseHeader('x-flowscope');
          if (this.responseType === 'json') data = this.response;
          else if ((this.responseType === '' || this.responseType === 'text') && /json/.test(this.getResponseHeader('content-type') || '')) data = JSON.parse(this.responseText);
        } catch { /* leave data empty */ }
        serverHops(to, header);
        const ok = this.status >= 200 && this.status < 400;
        hop(to, from, this.status ? `${this.status} response` : 'network error', data, { back: true, err: !ok, ms: now() - t });
      });
    }
    return send.call(this, body);
  };
}

function elLabel(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const text = tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button' ? (el.textContent || '').trim() : '';
  const name = (el.getAttribute('aria-label') || text || el.getAttribute('name') || el.id || el.getAttribute('type') || '').replace(/\s+/g, ' ').slice(0, 22);
  return name ? `${tag} "${name}"` : tag;
}

/** Which component owns this element? Works in dev builds of Angular (window.ng) and React (fiber). */
function ownerOf(el: Element): string | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  try {
    const c = w.ng?.getOwningComponent?.(el) ?? w.ng?.getComponent?.(el);
    const name = c?.constructor?.name as string | undefined;
    if (name && name !== 'Object') return name.replace(/^_+/, '');
  } catch { /* not an Angular dev build */ }
  try {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let f = key ? (el as any)[key] : null;
    while (f) {
      const t = f.type;
      const name = typeof t === 'function' ? t.displayName || t.name : t && typeof t === 'object' ? t.displayName || t.render?.name || t.type?.name : null;
      if (typeof name === 'string' && /^[A-Z]/.test(name)) return name;
      f = f.return;
    }
  } catch { /* not React */ }
  return null;
}

/** A user event lands on the owning component when one is found, otherwise on the element itself. */
function uiHop(el: Element, what: string, data?: unknown): void {
  const comp = ownerOf(el);
  hop(node('user', 'You'), node('ui', comp ?? elLabel(el)), comp ? `${what} ${elLabel(el)}` : what, data);
}

function patchDom(): void {
  const mine = (e: Event): boolean => !!host && e.composedPath().includes(host);
  document.addEventListener('click', (e) => {
    if (mine(e)) return;
    const el = (e.target as Element | null)?.closest?.('button,a,[role=button],input[type=submit],input[type=button],summary');
    if (el) uiHop(el, 'click');
  }, true);
  document.addEventListener('submit', (e) => {
    if (mine(e)) return;
    const form = e.target as HTMLFormElement;
    uiHop(form, 'submit', Object.fromEntries(new FormData(form).entries()));
  }, true);
  document.addEventListener('change', (e) => {
    if (mine(e)) return;
    const el = e.target as HTMLInputElement;
    if (!el?.tagName) return;
    const hidden = el.type === 'password' || SECRET.test(el.name || el.id || '');
    uiHop(el, 'change', hidden ? '•••' : el.type === 'checkbox' ? el.checked : el.value);
  }, true);
}

function patchNav(): void {
  const go = (how: string) => (): void => hop(origin(), node('ui', 'Router'), how, location.pathname + location.search);
  const push = history.pushState;
  history.pushState = function (...a: Parameters<History['pushState']>) {
    const r = push.apply(this, a);
    go('navigate')();
    return r;
  };
  window.addEventListener('popstate', go('back/forward'));
}

/* ---------- explanations ---------- */

function explain(h: H): string {
  const a = nodes.get(h.from)?.kind, b = nodes.get(h.to)?.kind;
  if (h.back) {
    if (a === 'net') return 'The response arrived in the browser. Code that was awaiting this request (await, .then, subscribe) resumes here with the data shown below.';
    return h.err
      ? 'The function threw, or its Promise rejected. The error travels back to whoever called it.'
      : 'The function finished and handed this value back to its caller. If it was async, this is the moment its Promise resolved.';
  }
  if (a === 'user') return 'A browser event. You did something on the page, and everything that follows in this flow started here.';
  if (a === 'server' && b === 'data') return 'The server handler ran this database query. It happened on the server, before the response was sent back.';
  if (a === 'server') return 'A step inside the server handler, reported by the server middleware.';
  if (a === 'net' && b === 'server') return 'The server matched the request to this route and ran its handler. The time shown is how long the server spent on it.';
  if (a === 'net') return 'A message pushed from the server over the socket arrived in the browser. Nobody asked for it; the server sent it.';
  if (b === 'net') return h.label === 'emit'
    ? 'Data leaves the browser over the WebSocket. There is no response to wait for; any reply comes later as its own event.'
    : 'Data leaves the browser as an HTTP request. This is asynchronous: the code that sent it carries on, and the result comes back later as a response.';
  if (b === 'state') return 'A value was written to shared state. Anything that reads this state (components, templates, subscribers) will update from it.';
  if (b === 'code') return 'A function call. The data is passed as arguments, in memory, in the same tick. Nothing has left the browser yet.';
  if (b === 'ui') return 'The UI was updated or navigated.';
  return 'Data moved between these two nodes.';
}

/* ---------- predict mode ---------- */

/** The nodes a flow visits, in order: every forward hop's destination, without repeats in a row. */
function pathOf(from: number): string[] {
  const out: string[] = [];
  for (const h of hops) {
    if (h.n < from || h.back) continue;
    if (h.n > from && nodes.get(h.from)?.kind === 'user') break; // the next flow started
    if (out[out.length - 1] !== h.to) out.push(h.to);
  }
  return out;
}

/** Longest common subsequence, with which items of b were matched. */
function lcs(a: string[], b: string[]): { len: number; hit: boolean[] } {
  const m = a.length, n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
    d[i][j] = a[i] === b[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]);
  const hit = new Array<boolean>(n).fill(false);
  for (let i = 0, j = 0; i < m && j < n;) {
    if (a[i] === b[j]) { hit[j] = true; i++; j++; } else if (d[i + 1][j] >= d[i][j + 1]) i++; else j++;
  }
  return { len: d[0][0], hit };
}

function flowName(from: number): string {
  const h = hops.find((x) => x.n === from);
  return h ? `${h.label} @ ${short(h.to)}` : 'flow';
}

/** Score the guess against what really happened, then play the flow. */
function check(): void {
  if (pending == null) return;
  const actual = pathOf(pending);
  const { len, hit } = lcs(guess, actual);
  const score = actual.length ? Math.round((100 * len) / Math.max(actual.length, guess.length)) : 0;
  verdict = { flow: flowName(pending), score, guess: guess.map(short), actual: actual.map(short), at: new Date().toISOString(), hit };
  try {
    const all = JSON.parse(localStorage.getItem('flowscope.rounds') || '[]') as PredictResult[];
    all.push({ flow: verdict.flow, score, guess: verdict.guess, actual: verdict.actual, at: verdict.at });
    localStorage.setItem('flowscope.rounds', JSON.stringify(all.slice(-200)));
  } catch { /* storage blocked */ }
  try { window.dispatchEvent(new CustomEvent('flowscope:predict', { detail: { flow: verdict.flow, score, guess: verdict.guess, actual: verdict.actual, at: verdict.at } })); } catch { /* old browser */ }
  const first = pending;
  pending = null;
  guess = [];
  selected = null;
  cur = null;
  queue = hops.filter((h) => h.n >= first && nodes.has(h.from) && nodes.has(h.to));
  if (manual) allow = 1;
  if (hintEl) hintEl.textContent = `Predict score ${score}%. Watch the real flow play.`;
  dirty = true;
  kick();
}

function setPredict(v: boolean): void {
  predicting = v;
  try { localStorage.setItem('flowscope.predict', v ? '1' : '0'); } catch { /* storage blocked */ }
  if (!v && pending != null) { const p = pending; pending = null; queue = hops.filter((h) => h.n >= p); }
  guess = []; verdict = null;
  if (hintEl) hintEl.textContent = v ? 'Predict on: click something in your app, then guess where its data goes' : 'click a node to filter, a row for details';
  dirty = true;
  kick();
}

/* ---------- panel ---------- */

let view: Window = window;          // the window the panel lives in: the app's, or the popout
let pop: Window | null = null;
let hintEl: HTMLElement | null = null;
let keyBound = false;
let host: HTMLElement | null = null;
let root: ShadowRoot | null = null;
let canvas: HTMLCanvasElement | null = null;
let visible = false;
let dirty = false;
let raf = 0;
let filter: string | null = null;
let selected: H | null = null;
let active = 0;

const CSS = `
:host{all:initial}
*{box-sizing:border-box;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.p{position:fixed;right:12px;bottom:12px;width:min(1000px,calc(100vw - 24px));height:min(480px,calc(100vh - 24px));z-index:2147483646;
  display:flex;flex-direction:column;background:#0f1419;color:#d7dde5;border:1px solid #2b3440;border-radius:8px;overflow:hidden;box-shadow:0 8px 30px #0008}
.p.max{inset:12px;width:auto;height:auto}
.p.off{display:none}
header{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid #2b3440;background:#151b23}
header b{font-weight:700;color:#fff}
header span{flex:1;color:#8b98a8;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
button{background:#222b36;color:#d7dde5;border:1px solid #33404f;border-radius:4px;padding:2px 8px;cursor:pointer}
button:hover{background:#2c3846}
button.on{background:#f5c451;color:#0f1419;border-color:#f5c451}
input[type=range]{width:84px;accent-color:#f5c451;margin:0}
label{color:#f5c451;min-width:38px}
main{flex:1;display:flex;min-height:0}
canvas{flex:1;min-width:0;height:100%;display:block;cursor:pointer}
aside{width:270px;display:flex;flex-direction:column;border-left:1px solid #2b3440}
ol{flex:1;margin:0;padding:0;list-style:none;overflow:auto}
li{padding:3px 8px;border-bottom:1px solid #1c232c;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
li:hover{background:#18202a}
li.sel{background:#22303f}
li.act{box-shadow:inset 3px 0 #f5c451}
li.err{color:#ff7b72}
li i{font-style:normal;color:#6f7c8c}
section{height:45%;overflow:auto;padding:8px;border-top:1px solid #2b3440;background:#0b0f14}
section h4{margin:0 0 4px;color:#fff;font-weight:700;white-space:normal}
section p{margin:0 0 6px;color:#a9b4c2;font-family:system-ui,sans-serif;font-size:12.5px;line-height:1.45}
pre{margin:0;white-space:pre-wrap;word-break:break-word;color:#9ecbff}
.p.pop{inset:0;width:auto;height:auto;border:0;border-radius:0}
.chip{position:fixed;right:12px;bottom:12px;z-index:2147483646;padding:5px 10px;border-radius:14px}
.chip.off{display:none}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const e = view.document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function buildPanel(open: boolean): void {
  host = el('div');
  host.id = 'flowscope';
  root = host.attachShadow({ mode: 'open' });
  const style = el('style', CSS);
  const panel = el('div', undefined, pop ? 'p pop' : 'p');
  const head = el('header');
  const hint = (hintEl = el('span', 'click a node to filter, a row for details'));
  head.append(el('b', 'flowscope'), hint);
  const chip = el('button', 'flow', 'chip off');
  const btn = (label: string, title: string, fn: () => void): HTMLButtonElement => {
    const b = el('button', label);
    b.title = title;
    b.onclick = fn;
    return b;
  };
  try { speed = +(localStorage.getItem('flowscope.speed') || 1) || 1; } catch { /* storage blocked */ }
  const slider = el('input');
  slider.type = 'range'; slider.min = '0.25'; slider.max = '4'; slider.step = '0.25'; slider.value = String(speed);
  slider.title = 'Sphere speed';
  const speedLabel = el('label', speed + 'x');
  slider.oninput = () => {
    speed = +slider.value;
    speedLabel.textContent = speed + 'x';
    try { localStorage.setItem('flowscope.speed', String(speed)); } catch { /* storage blocked */ }
  };
  const mode = btn('Auto', 'Auto: the sphere plays every hop. Manual: it waits for Step.', () => {
    manual = !manual; allow = 0;
    mode.textContent = manual ? 'Manual' : 'Auto';
    mode.classList.toggle('on', manual);
    kick();
  });
  const rec = btn('Pause', 'Stop or resume recording', () => { paused = !paused; rec.textContent = paused ? 'Resume' : 'Pause'; });
  const size = btn('Expand', 'Fill the window', () => { size.textContent = panel.classList.toggle('max') ? 'Shrink' : 'Expand'; kick(); });
  const pred = btn('Predict', 'Guess the path of each flow before it plays, and get a score', () => {
    setPredict(!predicting);
    pred.classList.toggle('on', predicting);
    chk.style.display = predicting ? '' : 'none';
  });
  pred.classList.toggle('on', predicting);
  const chk = btn('Check', 'Score your guess and play the real flow', check);
  chk.style.display = predicting ? '' : 'none';
  head.append(
    pred, chk,
    btn('Replay', 'Play the last flow again from your last click', replay),
    btn('Step', 'Move the sphere one hop (switches to Manual)', () => {
      if (!manual) mode.click();
      allow++;
      kick();
    }),
    mode, slider, speedLabel, rec,
    btn('Clear', 'Forget everything recorded', clear),
    ...(pop
      ? [btn('Dock', 'Put the panel back inside the app window', dock)]
      : [btn('Pop out', 'Move the panel to its own window', popOut), size, btn('Hide', 'Alt+Shift+F brings it back', () => toggle(false))]),
  );
  canvas = el('canvas');
  const main = el('main'), aside = el('aside'), log = el('ol'), det = el('section');
  log.id = 'log';
  det.id = 'det';
  aside.append(log, det);
  main.append(canvas, aside);
  panel.append(head, main);
  root.append(style, panel, chip);
  chip.onclick = () => toggle(true);
  canvas.onclick = (e) => {
    const r = canvas!.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const hit = [...nodes.values()].find((n) => Math.abs(x - n.x) < n.w / 2 && Math.abs(y - n.y) < 14);
    if (pending != null) {
      if (hit && hit.kind !== 'user') guess.push(hit.id);
      dirty = true;
      kick();
      return;
    }
    filter = hit && filter !== hit.id ? hit.id : null;
    hint.textContent = filter ? `showing only: ${nodes.get(filter)!.label} (click it again to clear)` : 'click a node to filter, a row for details';
    dirty = true;
    kick();
  };
  canvas.onmousemove = (e) => {
    const r = canvas!.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const hit = [...nodes.values()].find((n) => Math.abs(x - n.x) < n.w / 2 && Math.abs(y - n.y) < 14);
    canvas!.title = hit ? `${META[hit.kind].title}: ${hit.label}` + (pending == null ? ` (${hit.hits} hits)` : '') : '';
  };
  if (!keyBound) {
    keyBound = true;
    window.addEventListener('keydown', (e) => {
      if (e.altKey && e.shiftKey && e.code === 'KeyF' && !pop) toggle(!visible);
    });
    window.addEventListener('pagehide', () => pop?.close());
  }
  view.addEventListener('resize', kick);
  (view.document.body || view.document.documentElement).append(host);
  toggle(open);
}

/** Move the whole panel into its own browser window (second monitor, or beside the app). */
function popOut(): void {
  const w = window.open('', 'flowscope', 'popup,width=1100,height=640');
  if (!w) {
    if (hintEl) hintEl.textContent = 'The browser blocked the popup. Allow popups for this site, then press Pop out again.';
    return;
  }
  w.document.title = 'flowscope';
  w.document.body.replaceChildren();
  w.document.body.style.cssText = 'margin:0;background:#0f1419';
  view.cancelAnimationFrame(raf);
  raf = 0;
  host?.remove();
  pop = view = w;
  buildPanel(true);
  w.addEventListener('pagehide', dock);
  const watch = setInterval(() => {
    if (pop !== w) clearInterval(watch);
    else if (w.closed) dock();
  }, 800);
}

/** Bring the panel back into the app window. Also runs when the popout is closed. */
function dock(): void {
  if (!pop) return;
  const w = pop;
  pop = null;
  view = window;
  raf = 0;
  host?.remove();
  buildPanel(true);
  try { w.close(); } catch { /* already closed */ }
}

function toggle(show: boolean): void {
  visible = show;
  root?.querySelector('.p')?.classList.toggle('off', !show);
  root?.querySelector('.chip')?.classList.toggle('off', show);
  dirty = true;
  kick();
}

function clear(): void {
  nodes.clear(); edges.clear(); hops.length = 0; queue = []; cur = null; glow.clear();
  filter = null; selected = null; active = 0; dirty = true;
  pending = null; guess = []; verdict = null;
  kick();
}

/** Play the most recent flow again, slowly: every hop since your last click. */
function replay(): void {
  let i = hops.length - 1;
  while (i > 0 && nodes.get(hops[i].from)?.kind !== 'user') i--;
  cur = null;
  queue = hops.slice(Math.max(i, 0)).filter((h) => nodes.has(h.from) && nodes.has(h.to));
  if (manual) allow = 1;
  kick();
}

function kick(): void {
  if (!raf && visible && canvas) raf = view.requestAnimationFrame(frame);
}

function frame(): void {
  raf = 0;
  if (!visible || !canvas) return;
  const t = now();
  const moving = layout();
  draw(t);
  if (dirty) renderLog();
  if (cur || (queue.length && (!manual || allow > 0)) || moving || t < glowUntil) raf = view.requestAnimationFrame(frame);
}

function layout(): boolean {
  const c = canvas!;
  const w = c.clientWidth, h = c.clientHeight;
  const dpr = view.devicePixelRatio || 1;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const cols = KINDS.filter((k) => [...nodes.values()].some((n) => n.kind === k));
  let moving = false;
  cols.forEach((k, i) => {
    const list = [...nodes.values()].filter((n) => n.kind === k);
    const cw = w / cols.length;
    list.forEach((n, j) => {
      n.tx = cw * (i + 0.5);
      n.ty = 30 + (h - 40) * ((j + 0.5) / list.length);
      n.w = Math.max(60, Math.min(190, cw - 10));
      if (n.x < 0) { n.x = n.tx; n.y = n.ty; }
      n.x += (n.tx - n.x) * 0.2;
      n.y += (n.ty - n.y) * 0.2;
      if (Math.abs(n.tx - n.x) + Math.abs(n.ty - n.y) > 0.5) moving = true;
    });
  });
  return moving;
}

/** Point along the curved edge a→b at t in 0..1. */
function along(a: N, b: N, t: number): [number, number] {
  const cx = (a.x + b.x) / 2 + (a.y - b.y) * 0.12 + (Math.abs(a.x - b.x) < 2 ? 70 : 0);
  const cy = (a.y + b.y) / 2 + (b.x - a.x) * 0.06;
  const u = 1 - t;
  return [u * u * a.x + 2 * u * t * cx + t * t * b.x, u * u * a.y + 2 * u * t * cy + t * t * b.y];
}

function fit(g: CanvasRenderingContext2D, s: string, w: number): string {
  if (g.measureText(s).width <= w) return s;
  // routes: keep the method and the end of the path, which is the part that differs
  const sp = s.indexOf(' /');
  if (sp > 0) {
    const head = s.slice(0, sp + 1);
    let tail = s.slice(sp + 1);
    while (tail.indexOf('/', 1) > 0 && g.measureText(head + '…' + tail).width > w) tail = tail.slice(tail.indexOf('/', 1));
    while (tail.length > 1 && g.measureText(head + '…' + tail).width > w) tail = tail.slice(1);
    return head + '…' + tail;
  }
  while (s.length > 1 && g.measureText(s + '…').width > w) s = s.slice(0, -1);
  return s + '…';
}

function draw(t: number): void {
  const c = canvas!;
  const g = c.getContext('2d')!;
  const dpr = view.devicePixelRatio || 1;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, c.clientWidth, c.clientHeight);
  g.textBaseline = 'middle';
  g.textAlign = 'center';

  if (!nodes.size) {
    g.fillStyle = '#6f7c8c';
    g.font = '13px system-ui, sans-serif';
    g.fillText('Waiting for activity. Click something in your app.', c.clientWidth / 2, c.clientHeight / 2);
    return;
  }

  g.font = '700 11px system-ui, sans-serif';
  const seen = new Set<Kind>();
  for (const n of nodes.values()) {
    if (seen.has(n.kind)) continue;
    seen.add(n.kind);
    g.fillStyle = META[n.kind].color;
    g.fillText(META[n.kind].title.toUpperCase(), n.tx, 12);
  }

  for (const [key, e] of edges) {
    const a = nodes.get(e.a), b = nodes.get(e.b);
    if (!a || !b || (pending != null && !known.has(key))) continue;
    const dim = filter && e.a !== filter && e.b !== filter;
    const live = !!cur && ((cur.h.from === e.a && cur.h.to === e.b) || (cur.h.from === e.b && cur.h.to === e.a));
    // an edge that crosses from the browser to the server is the wire: drawn dashed, and it flows while in use
    const wire = SERVER_SIDE.includes(a.kind) !== SERVER_SIDE.includes(b.kind);
    g.setLineDash(wire ? [7, 5] : []);
    g.lineDashOffset = wire && live ? (cur!.h.back ? 1 : -1) * (t / 30) : 0;
    g.strokeStyle = dim ? '#222a34' : live ? '#e6edf3' : wire ? '#8a6f3a' : '#3a4654';
    g.lineWidth = 1 + Math.min(3, Math.log2(1 + e.count) * 0.6);
    g.beginPath();
    for (let i = 0; i <= 16; i++) {
      const [x, y] = along(a, b, i / 16);
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    }
    g.stroke();
  }
  g.setLineDash([]);

  // the browser | server boundary
  const all = [...nodes.values()];
  const bx = Math.max(-1, ...all.filter((n) => !SERVER_SIDE.includes(n.kind)).map((n) => n.tx + n.w / 2));
  const sx = Math.min(1e9, ...all.filter((n) => SERVER_SIDE.includes(n.kind)).map((n) => n.tx - n.w / 2));
  if (bx > 0 && sx < 1e9) {
    const x = (bx + sx) / 2, hgt = c.clientHeight;
    g.strokeStyle = '#4a3f28';
    g.lineWidth = 1;
    g.setLineDash([2, 4]);
    g.beginPath(); g.moveTo(x, 24); g.lineTo(x, hgt - 18); g.stroke();
    g.setLineDash([]);
    g.font = '700 9.5px system-ui, sans-serif';
    g.fillStyle = '#8a6f3a';
    g.textAlign = 'right'; g.fillText('BROWSER  ◂', x - 4, hgt - 9);
    g.textAlign = 'left'; g.fillText('▸  SERVER', x + 4, hgt - 9);
    g.textAlign = 'center';
  }

  // playback: one sphere, one hop at a time
  if (!cur && queue.length && (!manual || allow > 0)) {
    if (manual) allow--;
    cur = { h: queue.shift()!, start: t };
    active = cur.h.n;
    dirty = true;
  }
  let ball: { x: number; y: number; trail: [number, number][]; color: string; label: string } | null = null;
  if (cur) {
    const from = nodes.get(cur.h.from), to = nodes.get(cur.h.to);
    const k = (t - cur.start) / (BASE_MS / speed);
    if (!from || !to || k >= 1) {
      if (to) { glow.set(to.id, t); glowUntil = t + 700; }
      cur = null;
    } else {
      const ease = (v: number): number => (v < 0.5 ? 2 * v * v : 1 - (-2 * v + 2) ** 2 / 2);
      // back hops travel the same curve in reverse
      const at = (v: number): [number, number] => {
        const q = ease(Math.max(0, v));
        return cur!.h.back ? along(to, from, 1 - q) : along(from, to, q);
      };
      const [x, y] = at(k);
      ball = { x, y, trail: [at(k - 0.03), at(k - 0.06), at(k - 0.09), at(k - 0.12)], color: cur.h.err ? '#ff7b72' : META[from.kind].color, label: cur.h.label };
      glow.set(from.id, t);
      glowUntil = t + 700;
    }
  }
  const hot = (id: string): boolean => t - (glow.get(id) ?? -1e9) < 600;

  g.font = '10.5px ui-monospace, Menlo, Consolas, monospace';
  for (const n of nodes.values()) {
    const col = META[n.kind].color;
    const dim = filter && filter !== n.id && ![...edges.values()].some((e) => (e.a === filter && e.b === n.id) || (e.b === filter && e.a === n.id));
    g.globalAlpha = dim ? 0.3 : 1;
    g.fillStyle = hot(n.id) ? col : '#18202a';
    g.strokeStyle = col;
    g.lineWidth = n.id === filter ? 2.5 : 1.2;
    g.beginPath();
    g.roundRect(n.x - n.w / 2, n.y - 12, n.w, 24, 6);
    g.fill();
    g.stroke();
    g.fillStyle = hot(n.id) ? '#0f1419' : '#e6edf3';
    g.fillText(fit(g, n.label, n.w - 8), n.x, n.y + 0.5);
    g.globalAlpha = 1;
  }

  // predict mode: number the nodes in the order they were guessed
  if (pending != null || verdict) {
    const order = pending != null ? guess : [];
    g.font = '700 10px system-ui, sans-serif';
    order.forEach((id, i) => {
      const n = nodes.get(id);
      if (!n) return;
      const bx = n.x + n.w / 2 - 4 - 9 * (order.slice(0, i).filter((x) => x === id).length), by = n.y - 12;
      g.fillStyle = '#f5c451';
      g.beginPath(); g.arc(bx, by, 7, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#0f1419';
      g.fillText(String(i + 1), bx, by + 0.5);
    });
    if (pending != null) {
      g.font = '11px system-ui, sans-serif';
      g.textAlign = 'left';
      g.fillStyle = '#f5c451';
      g.fillText(`Guess ${guess.length} step${guess.length === 1 ? '' : 's'}. Click nodes in order, then press Check.`, 8, c.clientHeight - 9);
      g.textAlign = 'center';
    }
  }

  if (ball) {
    ball.trail.forEach(([x, y], i) => {
      g.globalAlpha = 0.28 - i * 0.06;
      g.fillStyle = ball!.color;
      g.beginPath(); g.arc(x, y, 6 - i, 0, Math.PI * 2); g.fill();
    });
    g.globalAlpha = 1;
    const shade = g.createRadialGradient(ball.x - 3, ball.y - 3, 1, ball.x, ball.y, 9);
    shade.addColorStop(0, '#ffffff');
    shade.addColorStop(0.35, ball.color);
    shade.addColorStop(1, '#0f1419');
    g.shadowColor = ball.color;
    g.shadowBlur = 14;
    g.fillStyle = shade;
    g.beginPath(); g.arc(ball.x, ball.y, 8, 0, Math.PI * 2); g.fill();
    g.shadowBlur = 0;
    g.font = '10.5px ui-monospace, Menlo, Consolas, monospace';
    const text = ball.label.length > 30 ? ball.label.slice(0, 29) + '…' : ball.label;
    const tw = g.measureText(text).width + 8;
    g.fillStyle = '#0f1419d0';
    g.fillRect(ball.x - tw / 2, ball.y - 27, tw, 14);
    g.fillStyle = '#ffffff';
    g.fillText(text, ball.x, ball.y - 20);
  }
  if (manual && queue.length && !cur) {
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'left';
    g.fillStyle = '#f5c451';
    g.fillText(`${queue.length} hop${queue.length > 1 ? 's' : ''} waiting. Press Step.`, 8, c.clientHeight - 9);
  }
}

function short(id: string): string {
  const label = id.slice(id.indexOf('|') + 1);
  return id.startsWith('server|') && /^[A-Z]+ \//.test(label) ? `[server] ${label}` : label;
}

function renderLog(): void {
  dirty = false;
  const log = root!.getElementById('log')!, det = root!.getElementById('det')!;
  const list = hops.filter((h) => (pending == null || h.n < pending) && (!filter || h.from === filter || h.to === filter)).slice(-80).reverse();
  log.replaceChildren(
    ...list.map((h) => {
      const li = el('li', undefined, (h.err ? 'err ' : '') + (h === selected ? 'sel ' : '') + (h.n === active ? 'act' : ''));
      li.append(el('i', `${h.n} `), `${short(h.from)} ${h.back ? '↩' : '→'} ${short(h.to)}  `, el('i', h.label + (h.ms != null ? ` ${Math.round(h.ms)}ms` : '')));
      li.onclick = () => {
        selected = h;
        if (!cur && !queue.length && nodes.has(h.from) && nodes.has(h.to)) { queue.push(h); if (manual) allow++; }
        dirty = true;
        kick();
      };
      return li;
    }),
  );
  if (pending != null) {
    const undo = el('button', 'Undo');
    undo.onclick = () => { guess.pop(); dirty = true; kick(); };
    const reset = el('button', 'Start over');
    reset.onclick = () => { guess = []; dirty = true; kick(); };
    const ol = el('ol');
    guess.forEach((id, i) => ol.append(el('li', `${i + 1}. ${short(id)}`)));
    det.replaceChildren(
      el('h4', `Predict: ${flowName(pending)}`),
      el('p', 'The flow is recorded but hidden. Click the nodes its data will reach, in order (code, state, network, server, database). Then press Check in the header.'),
      ol, undo, reset,
    );
    return;
  }
  if (verdict && !selected) {
    const v = verdict;
    const rows = el('ol');
    v.actual.forEach((a, i) => {
      const li = el('li', `${v.hit[i] ? '✓' : '✗'} ${i + 1}. ${a}`);
      if (!v.hit[i]) li.className = 'err';
      rows.append(li);
    });
    const cmd = `quest.py trace ${v.score} --flow "${v.flow.replace(/"/g, "'")}"`;
    const copy = el('button', 'Copy quest command');
    copy.title = cmd;
    copy.onclick = () => { navigator.clipboard?.writeText(cmd).then(() => (copy.textContent = 'Copied'), () => (copy.textContent = cmd)); };
    det.replaceChildren(
      el('h4', `Score ${v.score}%  ·  ${v.flow}`),
      el('p', `You guessed ${v.guess.length} step${v.guess.length === 1 ? '' : 's'}; the real flow had ${v.actual.length}. ✗ marks the steps you missed. Click a row in the list to study a hop.`),
      rows, copy,
    );
    return;
  }
  const h = selected ?? list.find((x) => x.n === active) ?? list[0];
  if (!h) { det.replaceChildren(el('p', 'Each row is one hop of data. Select one to see what moved and why.')); return; }
  det.replaceChildren(
    el('h4', `#${h.n}  ${short(h.from)} ${h.back ? '↩' : '→'} ${short(h.to)}`),
    el('p', explain(h)),
    el('pre', h.data ?? '(no data carried on this hop)'),
  );
}

/* ---------- start ---------- */

/** Turn flowscope on. Safe to call more than once. Call it only in development. */
export function start(opts: Options = {}): void {
  if (on || typeof window === 'undefined') return;
  on = true;
  if (opts.ignore) ignore = opts.ignore;
  if (opts.http !== false) patchHttp();
  if (opts.dom !== false) patchDom();
  if (opts.nav !== false) patchNav();
  let saved: string | null = null;
  try { saved = localStorage.getItem('flowscope.predict'); } catch { /* storage blocked */ }
  predicting = opts.predict ?? saved === '1';
  const go = (): void => buildPanel(opts.open !== false);
  if (document.body) go(); else document.addEventListener('DOMContentLoaded', go);
}
