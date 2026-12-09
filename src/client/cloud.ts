/**
 * folderfoo integration: sign-in, reading/writing documents in the user's
 * folderfoo storage, and public (no-account) links used for presentations.
 *
 * Everything is loaded live from the folderfoo host's own /elements/*
 * modules (per folderfoo's integration guide: never vendored), so the app
 * keeps working offline / when folderfoo is unreachable — only the cloud
 * actions fail, with a message.
 *
 * Auth is an httpOnly cookie on the folderfoo origin. Nothing here reads or
 * stores a token; auth-guard.js's readFile/saveFile open folderfoo's own
 * login modal on a 401 and retry once.
 */

// Same backend the other folderfoo apps use. A developer running a local
// folderfoo can point at it with:
//   localStorage.setItem('screenmarker_folderfoo_host', 'https://localhost:3000')
function resolveHost(): string {
  try {
    const override = localStorage.getItem('screenmarker_folderfoo_host');
    if (override) return override.replace(/\/$/, '');
  } catch {
    // storage blocked: use the default
  }
  return 'https://files.cuul.cc';
}

export const FOLDERFOO_HOST = resolveHost();
/** Identifies screenmarker to folderfoo (X-Tenant-Id), isolating its files from other apps'. */
export const TENANT_ID = 'smkr';

interface AuthGuard {
  saveFile(name: string, data: unknown): Promise<unknown>;
  readFile(name: string, opts?: { openAs?: 'main' | 'secondary' }): Promise<unknown>;
  createPublicLink(path: string, type: 'file' | 'folder', opts?: { reuse?: boolean }): Promise<{ token: string; expiresAt: string }>;
  getPublicLink(token: string): Promise<{ content?: unknown; owner: string; path: string; type: string }>;
  getCurrentUser(): Promise<{ username: string; fullname: string } | null>;
  listRecent(): Promise<{ files: { address: string; openedAt: number }[] }>;
  redeemShareTokenFromUrl(): void;
  checkShareLinkJoins(): void;
}

async function importElement<T>(file: string): Promise<T> {
  return (await import(/* @vite-ignore */ `${FOLDERFOO_HOST}/elements/${file}`)) as T;
}

/**
 * `?publicToken=` marks a folderfoo public link (made by Share, or by
 * folderfoo's own share manager, which builds links off this page's URL).
 * Read once and stripped, so a reload or later save never carries it.
 */
export const publicToken: string | null = (() => {
  const url = new URL(window.location.href);
  const token = url.searchParams.get('publicToken');
  if (token) {
    url.searchParams.delete('publicToken');
    window.history.replaceState(null, '', url.toString());
  }
  return token;
})();

let guardPromise: Promise<AuthGuard> | null = null;

/** Loads auth-guard.js with this app's tenant set. Rejects if folderfoo is unreachable. */
export function authGuard(): Promise<AuthGuard> {
  guardPromise ??= (async () => {
    const [guard, client] = await Promise.all([
      importElement<AuthGuard>('auth-guard.js'),
      importElement<{ setTenantId(id: string): void }>('api-client.js'),
    ]);
    client.setTenantId(TENANT_ID);
    return guard;
  })();
  guardPromise.catch(() => {
    guardPromise = null; // let a later action retry
  });
  return guardPromise;
}

/**
 * Mounts folderfoo's avatar menu (login/register/logout/File Open) and its
 * session keep-alive. Best-effort: if folderfoo is unreachable the editor
 * simply works without it. A public (presentation) view mounts nothing.
 */
export async function mountAccountUi(): Promise<void> {
  if (publicToken) return;
  try {
    const guard = await authGuard();
    guard.redeemShareTokenFromUrl();
    guard.checkShareLinkJoins();
    const [, refresh] = await Promise.all([
      importElement('folderfoo-profile-circle.js'),
      importElement<{ installSessionRefresh(): void }>('session-refresh.js'),
      importElement('folderfoo-share-toast.js'),
    ]);
    refresh.installSessionRefresh();
    const circle = document.createElement('folderfoo-profile-circle');
    circle.setAttribute('app-name', 'Screenmarker');
    circle.setAttribute('tenant-id', TENANT_ID);
    circle.setAttribute('open-shared-folders', '');
    // Save as…, Share… and Copy public link for the open document (see setCurrentCloudFile).
    circle.setAttribute('save-as', '');
    if (currentCloudFile) circle.setAttribute('current-file', currentCloudFile);
    document.body.appendChild(circle);
    document.body.appendChild(document.createElement('folderfoo-share-toast'));
  } catch {
    // folderfoo unreachable: local-only editing still works
  }
}

let currentCloudFile: string | null = null;

/** Tells the account menu which cloud document is open (null: none), for its Share… and Copy public link. */
export function setCurrentCloudFile(name: string | null): void {
  currentCloudFile = name;
  const circle = document.querySelector('folderfoo-profile-circle');
  if (!circle) return;
  if (name) circle.setAttribute('current-file', name);
  else circle.removeAttribute('current-file');
}

/** Whether someone is signed in to folderfoo. False when folderfoo is unreachable; never opens the login modal. */
export async function isSignedIn(): Promise<boolean> {
  try {
    return !!(await (await authGuard()).getCurrentUser());
  } catch {
    return false;
  }
}

/**
 * Opens folderfoo's "Save as" dialog (name + folder). It saves nothing: the
 * choice arrives as a `folderfoo-save-as` event on document, the same event
 * the account menu's own Save as… fires.
 */
export async function showSaveAsDialog(defaults: { filename?: string; folderPath?: string } = {}): Promise<void> {
  await authGuard();
  await importElement('folderfoo-save-as-modal.js');
  let modal = document.querySelector('folderfoo-save-as-modal') as (HTMLElement & { show(d: object): void }) | null;
  if (!modal) {
    modal = document.createElement('folderfoo-save-as-modal') as HTMLElement & { show(d: object): void };
    document.body.appendChild(modal);
  }
  modal.show(defaults);
}

/** Splits a cloud name into the Save as dialog's folder and file name (own documents only). */
export function splitCloudName(name: string): { folderPath: string; filename: string } {
  const parts = name.split(':');
  if (parts.length === 1) return { folderPath: '', filename: name };
  if (parts.length === 2 && parts[0]!.includes('/')) return { folderPath: parts[0]!, filename: parts[1]! };
  if (parts.length === 3 && !parts[0]) return { folderPath: parts[1]!, filename: parts[2]! };
  return { folderPath: '', filename: parts[parts.length - 1]! };
}

/**
 * Adds folderfoo's shared file tools (list/read/write files, folders,
 * sharing, public links) to the page's js-bridge tool bus. Call after the
 * bus is loaded; the module registers itself only when it finds the bus.
 */
export async function loadSharedMcpTools(): Promise<void> {
  await authGuard();
  await importElement('folderfoo-mcp-tools.js');
}

/** Opens folderfoo's file browser. Picking a file fires `folderfoo-file-open` on document. */
export async function showFilePicker(): Promise<void> {
  await authGuard();
  await importElement('folderfoo-file-open-modal.js');
  let picker = document.querySelector('folderfoo-file-open-modal') as (HTMLElement & { show(): void }) | null;
  if (!picker) {
    picker = document.createElement('folderfoo-file-open-modal') as HTMLElement & { show(): void };
    picker.setAttribute('app-name', 'Screenmarker');
    picker.setAttribute('tenant-id', TENANT_ID);
    document.body.appendChild(picker);
  }
  picker.show();
}

/** Stores the document value as-is (folderfoo is format-agnostic); throws with `.conflict` if changed elsewhere since it was read. */
export async function saveCloudDocument(name: string, value: unknown): Promise<void> {
  await (await authGuard()).saveFile(name, value);
}

/** Reads a stored document; throws with `.status === 404` if there is none. */
export async function loadCloudDocument(name: string): Promise<unknown> {
  return (await authGuard()).readFile(name);
}

/** Whether a stored document has this name. Reads it without listing it in Recent Files. */
export async function cloudDocumentExists(name: string): Promise<boolean> {
  try {
    await (await authGuard()).readFile(name, { openAs: 'secondary' });
    return true;
  } catch (err) {
    return (err as { status?: number }).status !== 404;
  }
}

/**
 * Returns the presentation URL of a no-account link to a saved document:
 * its live link when it has one (the same URL as the account menu's Copy
 * public link), else a new one.
 */
export async function createPresentationLink(name: string): Promise<{ url: string; expiresAt: string }> {
  const { token, expiresAt } = await (await authGuard()).createPublicLink(name, 'file', { reuse: true });
  const url = new URL(window.location.origin + window.location.pathname);
  url.searchParams.set('publicToken', token);
  return { url: url.toString(), expiresAt };
}

/** Reads the document behind a public link. Needs no account. */
export async function loadPublicDocument(token: string): Promise<{ content: unknown; owner: string; path: string }> {
  const link = await (await authGuard()).getPublicLink(token);
  return { content: link.content, owner: link.owner, path: link.path };
}

/**
 * The current document's cloud name, from the URL `#hash` (the same
 * convention as folderfoo's other apps, e.g. bulletino). Decoded, so both
 * `#work/q3:plan` and an older `#work%2Fq3%3Aplan` link work.
 */
export function cloudNameFromHash(): string | null {
  const raw = window.location.hash.slice(1);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function setCloudNameInHash(name: string | null): void {
  const url = new URL(window.location.href);
  // Like bulletino: the name as is, readable in the address bar. The URL
  // setter encodes spaces and the like; only '%' needs escaping first so
  // the reader's decodeURIComponent gives the name back unchanged.
  url.hash = name ? name.replace(/%/g, '%25') : '';
  window.history.replaceState(null, '', url.toString());
}

/** Recently opened documents for the signed-in user, newest first; [] when signed out (never opens the login modal). */
export async function listRecentDocuments(): Promise<{ name: string; openedAt: number }[]> {
  const guard = await authGuard();
  if (!(await guard.getCurrentUser().catch(() => null))) return [];
  const { files } = await guard.listRecent();
  return files.map((f) => ({ name: f.address, openedAt: f.openedAt }));
}

export interface LiveChannel {
  on(event: 'file.saved', fn: (e: { fromSelf: boolean; by: { username: string; fullname?: string } }) => void): void;
  on(event: 'presence', fn: (peers: { sessionId: string; username: string; fullname?: string; label?: string }[]) => void): void;
  on(event: 'file.trashed' | 'closed', fn: (arg?: unknown) => void): void;
  close(): void;
}

/** Joins a saved document's live channel (folderfoo's "the channel is the file"); null if unavailable. */
export async function openLiveChannel(name: string): Promise<LiveChannel | null> {
  try {
    await authGuard();
    const { openChannel } = await importElement<{
      openChannel(opts: { tenantId: string; file: string; meta?: object }): LiveChannel;
    }>('channel-client.js');
    return openChannel({ tenantId: TENANT_ID, file: name, meta: {} });
  } catch {
    return null;
  }
}
