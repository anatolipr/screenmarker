import { Signal } from 'avosignals';
import { connectMcpBridge, registerProvider } from 'js-bridge-mcp/client';
import type { AnnotatorStore } from './store.js';
import { makeId } from './store.js';
import { flattenPage, shapeBounds } from './render.js';
import { listDrafts } from './persistence.js';
import { loadSharedMcpTools } from './cloud.js';
import type { Page, Shape, ShapeType } from './types.js';

/**
 * Exposes the open screenmarker document to an LLM through a locally
 * running js-bridge-mcp (`npx js-bridge-mcp`): tools to read pages (as data
 * and as images) and to annotate them. Tools appear in MCP clients as
 * `screenmarker__<tool>`. Edits go through the normal store, so they show
 * up live, autosave, and can be undone.
 *
 * It tries to connect on every load: when no js-bridge-mcp answers on
 * localhost, the button stays ⚪ and a click retries.
 */

export type McpState = 'disconnected' | 'connecting' | 'connected';
export const $mcpState = new Signal<McpState>('disconnected');
export const $mcpChannel = new Signal<string>('screenmarker');

/** What the editor provides to the tools (things that also move the camera, re-render, etc.). */
export interface McpHost {
  store: AnnotatorStore;
  documentName(): string;
  switchPage(id: string): Promise<void>;
  addPage(): Promise<void>;
  openDraft(id: string): Promise<void>;
  newDocument(): void;
  /** Deletes a page (the last one becomes a blank page). Undoable. */
  deletePage(id: string): Promise<void>;
  /** Inserts a copy of a page after it and opens the copy. Undoable. */
  duplicatePage(id: string): Promise<void>;
  /** Repaints the open page after the tools changed it outside the usual input paths. */
  redraw(): Promise<void>;
  /** Opens the full-screen slideshow, from page `id` or the open page. */
  present(id?: string): Promise<void>;
  stopPresenting(): void;
  /** The open document's cloud name, or null when it isn't saved to the cloud. */
  cloudName(): string | null;
  /** Saves to the cloud (under `name` when given); rejects with the reason. Resolves the name saved under. */
  saveToCloud(name: string | undefined, replace: boolean): Promise<string>;
  /** Opens a cloud document; rejects when it can't. */
  openCloudDocument(name: string): Promise<void>;
  /** A view-only presentation link to the saved document (its live link when it has one). */
  presentationLink(): Promise<{ url: string; expiresAt: string }>;
}

const ANNOTATION_TYPES: ShapeType[] = ['rect', 'ellipse', 'arrow', 'line', 'text', 'tag', 'step', 'pen', 'highlight', 'blur', 'magnifier'];
const TWO_POINTS: ShapeType[] = ['rect', 'ellipse', 'arrow', 'line', 'highlight', 'blur', 'magnifier'];
const EDITABLE_FIELDS = ['points', 'label', 'color', 'lineWidth', 'fontSize', 'fill', 'tagArrow', 'stepNumber', 'textStyle', 'width', 'height'] as const;

function pageAt(host: McpHost, page: number | undefined): Page {
  const pages = host.store.pages.value;
  if (page === undefined || page === null) return host.store.activePage;
  const p = pages[page - 1];
  if (!p) throw new Error(`no page ${page}: the document has pages 1–${pages.length}`);
  return p;
}

/** Makes `page` the open one (the store edits the active page). */
async function openPage(host: McpHost, page: number | undefined): Promise<Page> {
  const p = pageAt(host, page);
  if (p.id !== host.store.activePageId.value) await host.switchPage(p.id);
  return host.store.activePage;
}

function pageNumber(host: McpHost, id: string): number {
  return host.store.pages.value.findIndex((p) => p.id === id) + 1;
}

/** A shape as an LLM should see it: no image data, rounded numbers. */
function describeShape(s: Shape): Record<string, unknown> {
  const { src, ends, ...rest } = s;
  const out: Record<string, unknown> = { ...rest, points: s.points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })) };
  if (s.type === 'picture') {
    const b = shapeBounds(s);
    out.image = `${Math.round(b.width)}×${Math.round(b.height)}`;
    void src;
  }
  if (ends) out.attachedTo = ends.map((e) => e?.id ?? null);
  return out;
}

function parseList(value: unknown, what: string): unknown[] {
  const v = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(v)) throw new Error(`${what} must be an array`);
  return v;
}

/** Validates an LLM-authored shape and fills in the editor's defaults. */
function toShape(host: McpHost, raw: unknown): Shape {
  const r = (raw ?? {}) as Partial<Shape>;
  if (!r.type || !ANNOTATION_TYPES.includes(r.type)) throw new Error(`type must be one of ${ANNOTATION_TYPES.join(', ')}`);
  const points = (r.points ?? []).map((p) => ({ x: Number(p.x), y: Number(p.y) }));
  if (points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) throw new Error('points must be {x, y} numbers');
  const need = TWO_POINTS.includes(r.type) ? 2 : r.type === 'pen' ? 2 : 1;
  if (points.length < need) throw new Error(`${r.type} needs ${need} point${need > 1 ? 's' : ''}`);
  const store = host.store;
  const shape: Shape = {
    id: makeId(),
    type: r.type,
    color: typeof r.color === 'string' ? r.color : store.activeColor.value,
    lineWidth: typeof r.lineWidth === 'number' ? r.lineWidth : store.activeLineWidth.value,
    points: r.type === 'pen' ? points : points.slice(0, need),
  };
  if (r.type === 'text' || r.type === 'tag' || r.type === 'step') shape.fontSize = typeof r.fontSize === 'number' ? r.fontSize : store.activeFontSize.value;
  if (r.type === 'text' || r.type === 'tag') {
    if (!r.label) throw new Error(`${r.type} needs a label`);
    shape.label = String(r.label);
    if (r.textStyle) shape.textStyle = r.textStyle;
  }
  if (r.type === 'text' && typeof r.width === 'number') shape.width = r.width;
  if (r.type === 'tag') shape.tagArrow = r.tagArrow ?? 'bottom-center';
  if (r.type === 'step') {
    const steps = store.activePage.shapes.filter((s) => s.type === 'step').map((s) => s.stepNumber ?? 0);
    shape.stepNumber = typeof r.stepNumber === 'number' ? r.stepNumber : steps.length ? Math.max(...steps) + 1 : 1;
  }
  if ((r.type === 'rect' || r.type === 'ellipse' || r.type === 'text') && r.fill !== undefined) shape.fill = !!r.fill;
  if (r.type === 'magnifier') {
    shape.lensRadius = typeof r.lensRadius === 'number' ? r.lensRadius : 80;
    shape.magnify = typeof r.magnify === 'number' ? r.magnify : 2;
  }
  return shape;
}

async function pageImage(page: Page, maxSide: number): Promise<{ data: string; mimeType: string; width: number; height: number; origin: { x: number; y: number } }> {
  const { canvas, origin } = await flattenPage(page.shapes, { background: '#ffffff' });
  const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(canvas.width * scale));
  out.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = out.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, out.width, out.height);
  const url = out.toDataURL('image/png');
  return { data: url.slice(url.indexOf(',') + 1), mimeType: 'image/png', width: canvas.width, height: canvas.height, origin };
}

/** Reads an image given as a URL (http(s) or data:) or as base64 bytes, into a data URL and its natural size. */
async function loadImage(url: string | undefined, data: string | undefined, mimeType: string | undefined): Promise<{ src: string; width: number; height: number }> {
  let src: string;
  if (data) {
    const clean = data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    src = `data:${mimeType || 'image/png'};base64,${clean}`;
  } else if (url?.startsWith('data:')) {
    src = url;
  } else if (url && /^https?:\/\//.test(url)) {
    let blob: Blob;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      blob = await res.blob();
    } catch (err) {
      throw new Error(`could not download ${url} (${(err as Error).message}); the site may block cross-origin requests: pass the image as base64 in data instead`);
    }
    src = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error('could not read the downloaded image'));
      reader.readAsDataURL(blob);
    });
  } else {
    throw new Error('pass url (http(s) or data:) or data (base64)');
  }
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch {
    throw new Error('that is not an image the browser can read (PNG, JPEG, GIF, WebP, SVG)');
  }
  return { src, width: img.naturalWidth, height: img.naturalHeight };
}

/** Where page number `position` (1-based) puts a page: clamps to the document. */
function moveToPosition(host: McpHost, id: string, position: number): void {
  const store = host.store;
  const others = store.pages.value.filter((p) => p.id !== id);
  const index = Math.max(0, Math.min(others.length, Math.round(position) - 1));
  if (index >= others.length) store.reorderPageToEnd(id);
  else store.reorderPage(id, others[index]!.id);
}

const PAGE = { type: 'number', optional: true, description: 'Page number (1-based); default: the open page' } as const;

function tools(host: McpHost) {
  const store = host.store;
  return [
    {
      name: 'get_document',
      description:
        'Outline of the open screenmarker document: name, open page, and per page its number, title, speaker notes, shape counts, and the text of its labels/tags. ' +
        'Pages are screenshots (pictures) with annotations, or blank slides. Start here.',
      params: {},
      annotations: { readOnlyHint: true },
      fn: () => {
        const pages = store.pages.value;
        return {
          name: host.documentName(),
          openPage: pageNumber(host, store.activePageId.value),
          pages: pages.map((p, i) => {
            const counts: Record<string, number> = {};
            for (const s of p.shapes) counts[s.type] = (counts[s.type] ?? 0) + 1;
            return {
              page: i + 1,
              title: p.title ?? '',
              notes: p.notes ?? '',
              shapes: counts,
              text: p.shapes.filter((s) => s.label?.trim()).map((s) => s.label!.trim()),
            };
          }),
        };
      },
    },
    {
      name: 'get_page_image',
      description:
        'The page rendered as a PNG (pictures and annotations), to see what it shows. The text part gives the image size and the page coordinate of its top-left, for placing annotations.',
      params: { page: PAGE, maxSide: { type: 'number', optional: true, description: 'Longest side in pixels; default 1600' } },
      annotations: { readOnlyHint: true },
      fn: async ({ page, maxSide }: { page?: number; maxSide?: number }) => {
        const p = pageAt(host, page);
        if (!p.shapes.length) return `Page ${pageNumber(host, p.id)} is empty.`;
        const side = Math.max(200, Math.min(4000, maxSide ?? 1600));
        const img = await pageImage(p, side);
        const scale = Math.round(Math.min(1, side / Math.max(img.width, img.height)) * 1000) / 1000;
        return {
          content: [
            { type: 'image', data: img.data, mimeType: img.mimeType },
            {
              type: 'text',
              text: `Page ${pageNumber(host, p.id)}: ${img.width}×${img.height} page pixels, top-left at page (${-img.origin.x}, ${-img.origin.y}), shown at ${scale}× scale.`,
            },
          ],
        };
      },
    },
    {
      name: 'get_page_shapes',
      description: 'Every shape on a page with its id, type and page coordinates (pictures report their size, not their image data). Use the ids with update_shapes / delete_shapes.',
      params: { page: PAGE },
      annotations: { readOnlyHint: true },
      fn: ({ page }: { page?: number }) => {
        const p = pageAt(host, page);
        return { page: pageNumber(host, p.id), shapes: p.shapes.map(describeShape) };
      },
    },
    {
      name: 'add_shapes',
      description:
        'Adds annotations to a page (opens it). Coordinates are page pixels; a screenshot usually spans (0,0) to its size (see get_page_shapes). Each shape: ' +
        '{type, points:[{x,y}], color?:"#rrggbb", lineWidth?, label?, fontSize?, fill?, textStyle?, width?, tagArrow?, stepNumber?}. ' +
        'Types: rect/ellipse/highlight/blur (2 corners), arrow/line (from, to), magnifier (spot, lens center), pen (2+ points), ' +
        'text (top-left; label may be multi-line Markdown: **bold**, *italic*, # heading, - bullets; width wraps), ' +
        'tag (speech bubble; points[0] is the pointer tip; tagArrow: which side the pointer leaves, e.g. "bottom-center", "left-top", or "none"), step (numbered circle at the point). ' +
        'textStyle: {bold?, italic?, underline?, align?: left|center|right, font?: sans|serif|mono|hand}. Returns the new ids. One undo step.',
      params: { page: PAGE, shapes: { type: 'any', description: 'Array of shapes as above' } },
      fn: async ({ page, shapes }: { page?: number; shapes: unknown }) => {
        await openPage(host, page);
        const list = parseList(shapes, 'shapes').map((s) => toShape(host, s));
        store.addShapes(list);
        return { page: pageNumber(host, store.activePageId.value), ids: list.map((s) => s.id) };
      },
    },
    {
      name: 'update_shapes',
      description: `Changes shapes by id (opens the page): each item {id, ...fields} with fields from ${EDITABLE_FIELDS.join(', ')} (same meaning as in add_shapes). One undo step.`,
      params: { page: PAGE, updates: { type: 'any', description: 'Array of {id, ...fields}' } },
      fn: async ({ page, updates }: { page?: number; updates: unknown }) => {
        const p = await openPage(host, page);
        const byId = new Map(p.shapes.map((s) => [s.id, s]));
        const next = parseList(updates, 'updates').map((u) => {
          const { id, ...fields } = (u ?? {}) as Record<string, unknown>;
          const s = byId.get(String(id));
          if (!s) throw new Error(`no shape "${id}" on page ${pageNumber(host, p.id)}`);
          const merged: Shape = { ...s };
          for (const k of EDITABLE_FIELDS) if (k in fields) (merged as unknown as Record<string, unknown>)[k] = fields[k];
          return merged;
        });
        store.replaceShapes(next);
        return `updated ${next.length} shape(s)`;
      },
    },
    {
      name: 'delete_shapes',
      description: 'Deletes shapes by id (opens the page). Pictures (images) are shapes too: this removes them. One undo step.',
      params: { page: PAGE, ids: { type: 'array', items: { type: 'string' } } },
      annotations: { destructiveHint: true },
      fn: async ({ page, ids }: { page?: number; ids: string[] }) => {
        await openPage(host, page);
        store.deleteShapes(ids);
        return `deleted ${ids.length} shape(s)`;
      },
    },
    {
      name: 'set_page',
      description: 'Sets a page\'s slide title and/or speaker notes.',
      params: {
        page: PAGE,
        title: { type: 'string', optional: true },
        notes: { type: 'string', optional: true },
      },
      fn: ({ page, title, notes }: { page?: number; title?: string; notes?: string }) => {
        const p = pageAt(host, page);
        store.updatePageMeta(p.id, { ...(title !== undefined ? { title } : {}), ...(notes !== undefined ? { notes } : {}) });
        return 'ok';
      },
    },
    {
      name: 'add_page',
      description:
        'Adds a blank page (a slide) and opens it; at the end unless position is given. Returns its number. ' +
        'A slide shows the area its content covers, so for same-size slides start each with a background: ' +
        'a filled rect from (0,0) to (1920,1080) (add_shapes), then put text, shapes and images inside it.',
      params: {
        title: { type: 'string', optional: true },
        notes: { type: 'string', optional: true, description: 'Speaker notes' },
        position: { type: 'number', optional: true, description: 'Page number the new page gets (1 = first); default: last' },
      },
      fn: async ({ title, notes, position }: { title?: string; notes?: string; position?: number }) => {
        await host.addPage();
        const id = store.activePageId.value;
        if (title || notes) store.updatePageMeta(id, { ...(title ? { title } : {}), ...(notes ? { notes } : {}) });
        if (typeof position === 'number') moveToPosition(host, id, position);
        return { page: pageNumber(host, id), pages: store.pages.value.length };
      },
    },
    {
      name: 'delete_page',
      description: 'Deletes a page with everything on it (deleting the only page leaves one blank page). Undoable by the user.',
      params: { page: { type: 'number', description: 'Page number (1-based)' } },
      annotations: { destructiveHint: true },
      fn: async ({ page }: { page: number }) => {
        const p = pageAt(host, page);
        await host.deletePage(p.id);
        return { pages: store.pages.value.length, openPage: pageNumber(host, store.activePageId.value) };
      },
    },
    {
      name: 'duplicate_page',
      description: 'Copies a page (images, shapes, title, notes) right after it and opens the copy. Returns the copy\'s number.',
      params: { page: PAGE },
      fn: async ({ page }: { page?: number }) => {
        const p = pageAt(host, page);
        await host.duplicatePage(p.id);
        return { page: pageNumber(host, store.activePageId.value), pages: store.pages.value.length };
      },
    },
    {
      name: 'move_page',
      description: 'Moves a page to another position in the document (reorders the slides).',
      params: {
        page: { type: 'number', description: 'Page number to move (1-based)' },
        to: { type: 'number', description: 'Page number it gets (1 = first)' },
      },
      fn: ({ page, to }: { page: number; to: number }) => {
        const p = pageAt(host, page);
        moveToPosition(host, p.id, to);
        return { page: pageNumber(host, p.id), order: store.pages.value.map((x, i) => `${i + 1}: ${x.title || '(untitled)'}`) };
      },
    },
    {
      name: 'set_reveal',
      description: 'While presenting, show a page\'s tags and step markers one per click (in the order added) instead of all at once.',
      params: { page: PAGE, reveal: { type: 'boolean' } },
      fn: ({ page, reveal }: { page?: number; reveal: boolean }) => {
        const p = pageAt(host, page);
        store.updatePageMeta(p.id, { reveal: !!reveal });
        return 'ok';
      },
    },
    {
      name: 'add_image',
      description:
        'Puts an image on a page (opens it) as a picture shape: a screenshot, photo, logo or diagram. ' +
        'Give url (http(s), or a data: URL) or data (base64 bytes) with mimeType. ' +
        'Placement in page pixels: x, y = top-left (default 0, 0); width and/or height scale it (one alone keeps the aspect ratio; default: natural size). ' +
        'newPage: true adds a new page for it first (a screenshot slide). Returns the shape id and its box; move, resize or remove it with update_shapes (points) / delete_shapes.',
      params: {
        page: PAGE,
        url: { type: 'string', optional: true, description: 'Image URL: https://… (the site must allow cross-origin downloads) or data:image/…;base64,…' },
        data: { type: 'string', optional: true, description: 'Base64 image bytes (instead of url)' },
        mimeType: { type: 'string', optional: true, description: 'With data: image/png (default), image/jpeg, image/webp, image/gif, image/svg+xml' },
        x: { type: 'number', optional: true },
        y: { type: 'number', optional: true },
        width: { type: 'number', optional: true },
        height: { type: 'number', optional: true },
        newPage: { type: 'boolean', optional: true },
        title: { type: 'string', optional: true, description: 'With newPage: the new page\'s title' },
      },
      fn: async (a: { page?: number; url?: string; data?: string; mimeType?: string; x?: number; y?: number; width?: number; height?: number; newPage?: boolean; title?: string }) => {
        const img = await loadImage(a.url, a.data, a.mimeType);
        if (a.newPage) {
          await host.addPage();
          if (a.title) store.updatePageMeta(store.activePageId.value, { title: a.title });
        } else {
          await openPage(host, a.page);
        }
        let w = img.width;
        let h = img.height;
        if (typeof a.width === 'number' && typeof a.height === 'number') [w, h] = [a.width, a.height];
        else if (typeof a.width === 'number') [w, h] = [a.width, (img.height * a.width) / img.width];
        else if (typeof a.height === 'number') [w, h] = [(img.width * a.height) / img.height, a.height];
        if (!(w > 0 && h > 0)) throw new Error('width and height must be positive');
        const x = Math.round(a.x ?? 0);
        const y = Math.round(a.y ?? 0);
        const shape: Shape = {
          id: makeId(),
          type: 'picture',
          color: store.activeColor.value,
          lineWidth: 0,
          points: [
            { x, y },
            { x: Math.round(x + w), y: Math.round(y + h) },
          ],
          src: img.src,
        };
        store.addShapes([shape]);
        await host.redraw();
        return { page: pageNumber(host, store.activePageId.value), id: shape.id, x, y, width: Math.round(w), height: Math.round(h), natural: `${img.width}×${img.height}` };
      },
    },
    {
      name: 'present',
      description: 'Starts the full-screen slideshow in the editor (empty pages are skipped), from the given page or the open one. The user moves through it with the arrow keys.',
      params: { page: PAGE },
      fn: async ({ page }: { page?: number }) => {
        await host.present(page === undefined ? undefined : pageAt(host, page).id);
        return 'presenting';
      },
    },
    {
      name: 'stop_presenting',
      description: 'Closes the slideshow and returns to the editor.',
      params: {},
      fn: () => {
        host.stopPresenting();
        return 'ok';
      },
    },
    {
      name: 'go_to_page',
      description: 'Opens a page in the editor, so the user sees it.',
      params: { page: { type: 'number' } },
      fn: async ({ page }: { page: number }) => {
        await openPage(host, page);
        return 'ok';
      },
    },
    {
      name: 'list_drafts',
      description: 'Documents kept in this browser (drafts), most recent first: id, title, page count, last edit, and where else each is saved.',
      params: {},
      annotations: { readOnlyHint: true },
      fn: async () =>
        (await listDrafts()).map((d) => ({
          id: d.id,
          title: d.title,
          pages: d.pageCount,
          updated: new Date(d.updatedAt).toISOString(),
          open: d.id === store.draftId,
          cloud: d.cloudName ?? undefined,
          file: d.fileName ?? undefined,
        })),
    },
    {
      name: 'open_draft',
      description: 'Opens a draft from list_drafts in the editor (the current document stays in the drafts).',
      params: { id: { type: 'string' } },
      fn: async ({ id }: { id: string }) => {
        await host.openDraft(id);
        return get(host);
      },
    },
    {
      name: 'save_to_cloud',
      description:
        'Saves the open document to the signed-in user\'s cloud storage. Without name: saves under its current cloud name. ' +
        'With name: saves a copy under that name and opens it (Save as); "folder:name" or "a/b:name" saves into a folder. ' +
        'Later edits then autosave there.',
      params: {
        name: { type: 'string', optional: true, description: 'Cloud name to save as (optional; required when the document has no cloud name yet)' },
        replace: { type: 'boolean', optional: true, description: 'Overwrite an existing document with that name (optional, default false)' },
      },
      fn: async ({ name, replace }: { name?: string; replace?: boolean }) => {
        const saved = await host.saveToCloud(name || undefined, !!replace);
        return { saved, ...get(host) };
      },
    },
    {
      name: 'open_cloud_document',
      description: 'Opens a document from the signed-in user\'s cloud storage by name (as the list_files tool gives it). The current document stays in the drafts.',
      params: { name: { type: 'string', description: 'Cloud document name' } },
      fn: async ({ name }: { name: string }) => {
        await host.openCloudDocument(name);
        return get(host);
      },
    },
    {
      name: 'get_presentation_link',
      description:
        'A view-only link to the saved document that anyone can open without an account; it opens as full-screen slides. ' +
        'Reuses the document\'s live link when it has one. The document must be saved to the cloud first (save_to_cloud).',
      params: {},
      fn: async () => host.presentationLink(),
    },
    {
      name: 'new_document',
      description: 'Starts a blank document (the current one stays in the drafts).',
      params: {},
      fn: () => {
        host.newDocument();
        return 'ok';
      },
    },
  ];
}

function get(host: McpHost) {
  return { name: host.documentName(), cloud: host.cloudName() ?? undefined, pages: host.store.pages.value.length };
}

let connector: ReturnType<typeof connectMcpBridge> | null = null;

/** Sets up the tools and connects (see the module comment). */
export function setUpMcp(host: McpHost): void {
  connector = connectMcpBridge({
    appName: 'screenmarker',
    beforeConnect: async () => {
      await registerProvider('screenmarker', tools(host));
      // Files, folders, sharing and public links in the user's cloud storage.
      await loadSharedMcpTools().catch(() => {
        // folderfoo unreachable: the document tools still work
      });
    },
    onStateChange: (state, channel) => {
      $mcpState.set(state);
      $mcpChannel.set(channel);
    },
  });
  void connector.init();
}

/** The 🔌 MCP button: connect, or (when connected) rename the connection. */
export function mcpConnectClick(): void {
  void connector?.handleConnectClick();
}
