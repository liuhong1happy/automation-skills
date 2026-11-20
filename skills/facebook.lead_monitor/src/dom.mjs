// 极小的确定性 HTML 解析器，仅供纯函数单测使用。
//
// 生产路径在 page.evaluate 里直接操作真实 DOM；这里解析的是测试夹具，
// 所以只需要支持普通标签、属性、文本和实体，不做容错纠错。
// 不依赖任何第三方库，`node --test` 可直接跑。

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

/** 解码常见 HTML 实体；无法识别的保持原样。 */
export function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
    const key = code.toLowerCase();
    try {
      if (key.startsWith('#x')) return String.fromCodePoint(parseInt(key.slice(2), 16));
      if (key.startsWith('#')) return String.fromCodePoint(parseInt(key.slice(1), 10));
    } catch {
      return whole;
    }
    return NAMED_ENTITIES[key] ?? whole;
  });
}

function parseAttributes(source) {
  const attrs = {};
  const pattern = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1].toLowerCase();
    attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

/**
 * 解析 HTML 为 `{ tag, attrs, children, parent }` 树；文本节点 `tag === '#text'`。
 * 只处理本仓库夹具会用到的结构，遇到异常标签会尽量跳过而不是抛错。
 */
export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  let current = root;
  const source = String(html ?? '');
  const tokens = source.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/g) ?? [];

  for (const token of tokens) {
    if (token.startsWith('<!--') || token.startsWith('<!')) continue;

    if (token.startsWith('</')) {
      const name = token.slice(2).replace(/[\s>].*$/, '').toLowerCase();
      let node = current;
      while (node && node.tag !== name) node = node.parent;
      if (node && node.parent) current = node.parent;
      continue;
    }

    if (token.startsWith('<')) {
      const selfClosing = /\/\s*>$/.test(token);
      const inner = token.slice(1, -1).replace(/\/\s*$/, '');
      const nameMatch = inner.match(/^([a-zA-Z][\w:-]*)/);
      if (!nameMatch) continue;
      const tag = nameMatch[1].toLowerCase();
      const node = {
        tag,
        attrs: parseAttributes(inner.slice(nameMatch[0].length)),
        children: [],
        parent: current,
      };
      current.children.push(node);
      if (!selfClosing && !VOID_TAGS.has(tag)) current = node;
      continue;
    }

    if (token === '') continue;
    current.children.push({
      tag: '#text',
      text: decodeEntities(token),
      attrs: {},
      children: [],
      parent: current,
    });
  }

  return root;
}

/** 读取属性（属性名大小写不敏感）；不存在时返回 null。 */
export function attr(node, name) {
  if (!node || node.tag === '#text' || !node.attrs) return null;
  const value = node.attrs[String(name).toLowerCase()];
  return value === undefined ? null : value;
}

/** 深度优先收集满足 predicate 的元素节点（不含文本节点）。 */
export function findAll(node, predicate, out = []) {
  for (const child of node?.children ?? []) {
    if (child.tag === '#text') continue;
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}

/** 从父节点向上查找第一个满足 predicate 的祖先。 */
export function closest(node, predicate) {
  let cursor = node?.parent ?? null;
  while (cursor) {
    if (cursor.tag !== '#text' && predicate(cursor)) return cursor;
    cursor = cursor.parent;
  }
  return null;
}

/** 汇总节点内文本，块/行内标签之间补空格，便于后续按空白归一。 */
export function textContent(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text ?? '';
  return (node.children ?? []).map(textContent).join(' ');
}
