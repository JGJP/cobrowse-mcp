import { z } from 'zod'

const tabId = z.number().int().optional().describe('Tab to act on. Defaults to the tab you used last; always pass it when several agents share this server.')
const ref = z.string().optional().describe('Element ref from snapshot or find, e.g. "kq12" (or "f3kq12" inside a frame). Refs die with the page they came from')
const selector = z.string().optional().describe('CSS selector, as an alternative to ref (pierces shadow DOM)')
const frameId = z.number().int().optional().describe('Frame to look in when using a selector — the number from [frame=fN] in a snapshot. Default: top frame')
const snapshot = z.boolean().optional().describe('Append a fresh snapshot of the page to the result, saving a round trip')
const target = { tabId, ref, selector, frameId }
const value = z.union([z.string(), z.boolean(), z.array(z.string())])
const modifier = z.enum(['Alt', 'Control', 'Meta', 'Shift'])

export interface Tool {
  description: string
  schema: z.ZodRawShape
  readOnly?: boolean
}

export const tools: Record<string, Tool> = {
  status: {
    description: 'What this connection can do: the browser, which capabilities the user allowed, which tabs are reachable, and your current tab.',
    schema: {},
    readOnly: true,
  },
  list_tabs: {
    description: 'List the tabs you may use: ones the user shared, ones matching their allow list, and ones agents opened. Other tabs are invisible to you.',
    schema: {
      query: z.string().optional().describe('Only tabs whose title or URL contains this'),
      limit: z.number().int().optional().describe('Default 50'),
      offset: z.number().int().optional(),
    },
    readOnly: true,
  },
  open_tab: {
    description: 'Open a new tab (in the background unless active is set) and make it your current tab. Prefer working in your own tab over taking over one of the user\'s.',
    schema: {
      url: z.string().optional().describe('Default about:blank'),
      active: z.boolean().optional().describe('Bring the tab to the foreground. Default false, so the user is not interrupted'),
      snapshot,
    },
  },
  close_tab: { description: 'Close a tab. Close the tabs you opened when you are done with them.', schema: { tabId } },
  focus_tab: { description: 'Bring a tab and its window to the foreground. Only needed to show the user something.', schema: { tabId } },

  navigate: { description: 'Load a URL in the tab and wait for it to finish loading.', schema: { url: z.string(), tabId, snapshot } },
  go_back: { description: 'Go back in the tab\'s history.', schema: { tabId, snapshot } },
  go_forward: { description: 'Go forward in the tab\'s history.', schema: { tabId, snapshot } },
  reload: { description: 'Reload the tab.', schema: { tabId, bypassCache: z.boolean().optional(), snapshot } },

  snapshot: {
    description:
      'Read the page as an indented tree of its visible content: text, headings, links, form controls with their current values, and iframes inline. Anything you can act on carries [ref=…]; pass that ref to click, fill, type, etc. Refs stay valid until the element is removed or the page navigates. This is the main way to look at a page — use screenshot only when layout or imagery matters.',
    schema: {
      tabId,
      selector: z.string().optional().describe('Only the subtree under this CSS selector'),
      interactiveOnly: z.boolean().optional().describe('Only actionable elements, as a flat list — much shorter'),
      viewportOnly: z.boolean().optional().describe('Only what is currently scrolled into view'),
      maxChars: z.number().int().optional().describe('Cut the snapshot off after this many characters. Default 40000'),
    },
    readOnly: true,
  },
  get_text: {
    description: 'The rendered text of the page or one element, for reading articles and long content. Paginated with offset.',
    schema: { ...target, offset: z.number().int().optional(), maxChars: z.number().int().optional().describe('Default 20000') },
    readOnly: true,
  },
  get_html: {
    description: 'The HTML source of the page or one element. Paginated with offset.',
    schema: { ...target, offset: z.number().int().optional(), maxChars: z.number().int().optional().describe('Default 20000') },
    readOnly: true,
  },
  find: {
    description: 'Find elements by their text, label, placeholder or value (case-insensitive substring) and get refs for them. Works for any element, not just interactive ones.',
    schema: { text: z.string(), tabId, frameId, limit: z.number().int().optional().describe('Default 30') },
    readOnly: true,
  },
  screenshot: {
    description: 'Capture the tab as an image — works for background tabs too. By default the viewport at 1 image pixel per CSS pixel, so coordinates in the image can be passed to click as x/y.',
    schema: {
      tabId,
      fullPage: z.boolean().optional().describe('Capture the whole scrollable page (up to 16000px tall)'),
      ref: ref.describe('Capture just this element (top frame only)'),
      selector,
      format: z.enum(['png', 'jpeg']).optional().describe('Default png'),
      quality: z.number().int().min(1).max(100).optional().describe('JPEG quality'),
      scale: z.number().optional().describe('Default 1; pass 2 for sharper text'),
      path: z.string().optional().describe('Save the image to this file instead of returning it'),
    },
    readOnly: true,
  },

  click: {
    description:
      'Click an element (by ref or selector) or a point (x/y in viewport CSS pixels). Scrolls it into view first. Links that open a new tab are opened as a background tab and reported in the result. For <select> use fill instead.',
    schema: {
      ...target,
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(['left', 'middle', 'right']).optional(),
      doubleClick: z.boolean().optional(),
      modifiers: z.array(modifier).optional(),
      snapshot,
    },
  },
  hover: { description: 'Move the pointer over an element, to reveal menus and tooltips driven by mouse events.', schema: { ...target, snapshot } },
  fill: {
    description:
      'Set the value of a form control in one step, replacing what is there: text for inputs, textareas and rich-text editors; true/false for checkboxes and radios; an option label or value for <select> (an array for multi-selects); ISO strings for date/time inputs.',
    schema: { ...target, value, submit: z.boolean().optional().describe('Press Enter afterwards'), snapshot },
  },
  fill_form: {
    description: 'Fill several form controls at once. Same value rules as fill.',
    schema: {
      tabId,
      fields: z.array(z.object({ ref, selector, frameId, value })).min(1),
      submit: z.boolean().optional().describe('Press Enter in the last field afterwards'),
      snapshot,
    },
  },
  type: {
    description:
      'Type text key by key at the caret, firing real key events — for autocompletes, search-as-you-type and editors that ignore fill. Types into the given element (appending to its content), or the focused one.',
    schema: {
      text: z.string(),
      ...target,
      delay: z.number().int().optional().describe('Milliseconds between keys, for widgets that debounce'),
      submit: z.boolean().optional().describe('Press Enter afterwards'),
      snapshot,
    },
  },
  press_key: {
    description: 'Press a key or combination on the focused element (or the given one): Enter, Tab, Escape, Backspace, ArrowDown, PageDown, "a", "Control+a", "Shift+Tab"…',
    schema: { key: z.string(), ...target, snapshot },
  },
  scroll: {
    description: 'Scroll the page, or the scrollable area around an element. With only a ref/selector, scrolls that element into view.',
    schema: {
      ...target,
      direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional(),
      amount: z.number().int().optional().describe('Pixels. Default: 80% of the visible area'),
      snapshot,
    },
  },
  drag: {
    description: 'Drag one element onto another (HTML5 drag-and-drop or pointer-based, whichever the source uses).',
    schema: { tabId, fromRef: ref, fromSelector: selector, toRef: ref, toSelector: selector, frameId, snapshot },
  },
  upload_file: {
    description: 'Attach local files to a file input, or drop them on a drop zone.',
    schema: { ...target, paths: z.array(z.string()).min(1).describe('Absolute paths of the files'), snapshot },
  },
  wait_for: {
    description: 'Wait until text appears or disappears, a selector becomes visible, the URL matches, or simply for some seconds.',
    schema: {
      tabId,
      text: z.string().optional(),
      textGone: z.string().optional(),
      selector: z.string().optional(),
      url: z.string().optional().describe('Substring of the tab URL'),
      time: z.number().optional().describe('Seconds to wait unconditionally first'),
      timeout: z.number().optional().describe('Seconds before giving up. Default 15, at most 120'),
    },
    readOnly: true,
  },
  evaluate: {
    description:
      'Run JavaScript in the page, as the page itself would, and get the result (JSON-serialised; DOM nodes as HTML). Pass an expression, or statements with a return; await works. Works on pages whose CSP forbids eval.',
    schema: { code: z.string(), tabId, frameId },
  },
  console_messages: {
    description: 'Console output, uncaught errors, navigations and auto-answered dialogs of the tab since an agent first used it.',
    schema: {
      tabId,
      level: z.enum(['log', 'info', 'warn', 'error', 'debug', 'dialog', 'navigation']).optional(),
      limit: z.number().int().optional().describe('Most recent N. Default 50'),
      clear: z.boolean().optional(),
    },
    readOnly: true,
  },
  network_requests: {
    description: 'Requests the tab made since an agent first used it: status, method, URL, type, timing.',
    schema: {
      tabId,
      filter: z.string().optional().describe('Only URLs containing this'),
      limit: z.number().int().optional().describe('Most recent N. Default 50'),
      headers: z.boolean().optional().describe('Include request/response headers and request bodies'),
      clear: z.boolean().optional(),
    },
    readOnly: true,
  },
  handle_dialog: {
    description: 'Choose how alert/confirm/prompt dialogs caused by your actions are answered from now on in this tab. Default: accepted.',
    schema: { tabId, accept: z.boolean().optional(), promptText: z.string().optional() },
  },

  get_cookies: { description: 'Cookies visible to the tab\'s current URL.', schema: { tabId, name: z.string().optional() }, readOnly: true },
  set_cookie: {
    description: 'Set a cookie for the tab\'s current URL.',
    schema: {
      tabId,
      name: z.string(),
      value: z.string(),
      domain: z.string().optional(),
      path: z.string().optional(),
      secure: z.boolean().optional(),
      httpOnly: z.boolean().optional(),
      sameSite: z.enum(['no_restriction', 'lax', 'strict']).optional(),
      expirationDate: z.number().optional().describe('Unix time in seconds; omit for a session cookie'),
    },
  },
  delete_cookie: { description: 'Delete a cookie of the tab\'s current URL.', schema: { tabId, name: z.string() } },
  search_history: { description: 'Search the user\'s browsing history.', schema: { query: z.string().optional(), limit: z.number().int().optional() }, readOnly: true },
  search_bookmarks: { description: 'Search the user\'s bookmarks.', schema: { query: z.string(), limit: z.number().int().optional() }, readOnly: true },
  list_downloads: { description: 'Recent downloads.', schema: { query: z.string().optional(), limit: z.number().int().optional() }, readOnly: true },
  download: { description: 'Download a URL to the browser\'s downloads folder.', schema: { url: z.string(), filename: z.string().optional() } },
}
