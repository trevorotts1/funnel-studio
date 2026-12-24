// The unit suite has no DOM package, so this small DOM lets react-dom/client
// mount a component and run its effects in Node.

export type FakeDocument = FakeNode & {
  defaultView: Record<string, unknown> | null;
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  activeElement: FakeElement | null;
  createElement(tag: string): FakeElement;
  createElementNS(namespace: string, tag: string): FakeElement;
  createTextNode(text: string): FakeNode;
  createComment(text: string): FakeNode;
  createDocumentFragment(): FakeNode;
};

function makeFakeStyle(): Record<string, unknown> {
  const style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      style[name] = value;
    },
    removeProperty(name: string) {
      const old = style[name];
      delete style[name];
      return old;
    },
    getPropertyValue(name: string) {
      return style[name] ?? '';
    },
    cssText: '',
  };
  return style;
}

// Only what the app asks for: a tag name, #id, [name], [name="value"] and :not([name]), with a space for "inside".
function matchesPart(node: FakeNode, part: string): boolean {
  if (!(node instanceof FakeElement)) return false;
  const tag = /^[a-z]+/.exec(part)?.[0];
  if (tag && node.nodeName.toLowerCase() !== tag) return false;
  const rest = part.slice(tag?.length ?? 0).replace(/#([\w-]+)|:not\(\[([\w-]+)\]\)|\[([\w-]+)(?:="([^"]*)")?\]/g, (_all, id, not, name, value) => {
    const ok = id ? node.id === id : not ? !node.hasAttribute(not) : value === undefined ? node.hasAttribute(name) : node.getAttribute(name) === value;
    return ok ? '' : '!';
  });
  if (/[^!]/.test(rest)) throw new Error(`the fake page cannot read the selector ${part}`);
  return rest === '';
}

export class FakeNode {
  ownerDocument: FakeNode | null;
  nodeType: number;
  nodeName: string;
  nodeValue: string | null = null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];

  constructor(ownerDocument: FakeNode | null, nodeType: number, nodeName: string) {
    this.ownerDocument = ownerDocument;
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    const parent = this.parentNode;
    if (!parent) return null;
    return parent.childNodes[parent.childNodes.indexOf(this) + 1] ?? null;
  }

  get previousSibling(): FakeNode | null {
    const parent = this.parentNode;
    if (!parent) return null;
    const index = parent.childNodes.indexOf(this);
    return index > 0 ? parent.childNodes[index - 1] : null;
  }

  get firstElementChild(): FakeNode | null {
    return this.childNodes.find((child) => child.nodeType === 1) ?? null;
  }

  get children(): FakeNode[] {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string | number | null) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const text = value === null || value === undefined ? '' : String(value);
    if (text.length > 0) {
      const node = new FakeNode(this.ownerDocument, 3, '#text');
      node.nodeValue = text;
      this.appendChild(node);
    }
  }

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node) {
      if (node === this.ownerDocument) return true;
      node = node.parentNode;
    }
    return false;
  }

  appendChild<T extends FakeNode>(child: T): T {
    this.insertBefore(child, null);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (child.nodeType === 11) {
      for (const part of [...child.childNodes]) this.insertBefore(part, before);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = before ? this.childNodes.indexOf(before) : -1;
    if (index === -1) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  replaceChild<T extends FakeNode>(next: T, previous: FakeNode): T {
    this.insertBefore(next, previous);
    this.removeChild(previous);
    return next;
  }

  contains(node: FakeNode | null): boolean {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  closest(selector: string): FakeNode | null {
    if (selector.split(', ').some((part) => matchesPart(this, part))) return this;
    return this.parentNode?.closest(selector) ?? null;
  }

  querySelector(selector: string): FakeNode | null {
    const [first, ...inside] = selector.split(' ');
    for (const child of this.childNodes) {
      const found = matchesPart(child, first)
        ? inside.length ? child.querySelector(inside.join(' ')) : child
        : null;
      const answer = found ?? child.querySelector(selector);
      if (answer) return answer;
    }
    return null;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }
}

export class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, unknown> = makeFakeStyle();
  private valueField: string | null = null;
  private checkedField = false;

  constructor(ownerDocument: FakeNode | null, tagName: string) {
    super(ownerDocument, 1, tagName.toUpperCase());
    this.tagName = this.nodeName;
    this.localName = tagName.toLowerCase();
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  setAttributeNS(_namespace: string, name: string, value: unknown): void {
    this.setAttribute(name, value);
  }

  removeAttributeNS(_namespace: string, name: string): void {
    this.removeAttribute(name);
  }

  get className(): string {
    return this.getAttribute('class') ?? '';
  }

  set className(value: string) {
    this.setAttribute('class', value);
  }

  get id(): string {
    return this.getAttribute('id') ?? '';
  }

  set id(value: string) {
    this.setAttribute('id', value);
  }

  get value(): string {
    return this.valueField ?? this.getAttribute('value') ?? '';
  }

  set value(value: string) {
    this.valueField = String(value);
  }

  get checked(): boolean {
    return this.checkedField;
  }

  set checked(value: boolean) {
    this.checkedField = Boolean(value);
  }

  get disabled(): boolean {
    return this.attributes.has('disabled');
  }

  set disabled(value: boolean) {
    if (value) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }

  get type(): string {
    return this.getAttribute('type') ?? '';
  }

  set type(value: string) {
    this.setAttribute('type', value);
  }

  get href(): string {
    return this.getAttribute('href') ?? '';
  }

  set href(value: string) {
    this.setAttribute('href', value);
  }

  get src(): string {
    return this.getAttribute('src') ?? '';
  }

  set src(value: string) {
    this.setAttribute('src', value);
  }

  get srcDoc(): string {
    return this.getAttribute('srcdoc') ?? '';
  }

  set srcDoc(value: string) {
    this.setAttribute('srcdoc', value);
  }

  get srcdoc(): string {
    return this.getAttribute('srcdoc') ?? '';
  }

  set srcdoc(value: string) {
    this.setAttribute('srcdoc', value);
  }

  // React fills a select through its options.
  get options(): FakeNode[] {
    return this.children;
  }

  get title(): string {
    return this.getAttribute('title') ?? '';
  }

  set title(value: string) {
    this.setAttribute('title', value);
  }

  get contentWindow(): null {
    return null;
  }

  focus(): void {}
  blur(): void {}
  click(): void {}
}

export function installFakeDom(): { document: FakeDocument; window: Record<string, unknown> } {
  const document = new FakeNode(null, 9, '#document') as FakeDocument;
  document.ownerDocument = document;
  document.documentElement = new FakeElement(document, 'html');
  document.body = new FakeElement(document, 'body');
  document.head = new FakeElement(document, 'head');
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  document.appendChild(document.documentElement);
  document.activeElement = document.body;
  document.createElement = (tag) => new FakeElement(document, tag);
  document.createElementNS = (_namespace, tag) => new FakeElement(document, tag);
  document.createTextNode = (text) => {
    const node = new FakeNode(document, 3, '#text');
    node.nodeValue = String(text);
    return node;
  };
  document.createComment = (text) => {
    const node = new FakeNode(document, 8, '#comment');
    node.nodeValue = String(text);
    return node;
  };
  document.createDocumentFragment = () => new FakeNode(document, 11, '#document-fragment');
  const window: Record<string, unknown> = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    getComputedStyle: () => makeFakeStyle(),
    navigator: { userAgent: 'node' },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    HTMLIFrameElement: class {},
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    HTMLSelectElement: class {},
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    Document: class {},
  };
  document.defaultView = window;
  return { document, window };
}
