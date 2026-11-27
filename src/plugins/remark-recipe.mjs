/**
 * Remark plugin for the recipe Markdown files.
 *
 * The Markdown format itself stays untouched (the files come from an external
 * generator); this plugin only changes how a recipe is rendered:
 *  - removes the repeated recipe title (the "## …" heading before "## Zutaten"),
 *  - takes the lines "Quelle:", "Arbeitszeit:", "Ruhezeit:", "Koch-/Backzeit:" and
 *    "Gesamt:" out of the text and stores them in `frontmatter.recipeInfo`, so the
 *    recipe page can show them as fixed fields,
 *  - marks the lists under "Zutaten" and "Zubereitung" with the class "checklist",
 *    so ingredients and steps can be ticked off,
 *  - security: raw HTML in a recipe is shown as plain text instead of being executed,
 *    and links with other protocols than http(s)/mailto/tel (e.g. "javascript:") are disabled.
 */

const BLOCK_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);
const SAFE_PROTOCOLS = ['http', 'https', 'mailto', 'tel'];

/** True for relative links and http(s)/mailto/tel links. */
const isSafeUrl = (url) => {
  // Browsers ignore control characters and spaces inside the protocol ("java script:")
  const compact = [...(url ?? '')].filter((char) => char.charCodeAt(0) > 32).join('');
  const protocol = compact.match(/^([a-z][a-z0-9+.-]*):/i);
  return !protocol || SAFE_PROTOCOLS.includes(protocol[1].toLowerCase());
};

/** Turns raw HTML into visible text and disables unsafe links, in the whole tree. */
function neutralize(node) {
  if (!Array.isArray(node.children)) return;
  node.children = node.children.map((child) => {
    if (child.type === 'html') {
      const text = { type: 'text', value: child.value };
      return BLOCK_PARENTS.has(node.type) ? { type: 'paragraph', children: [text] } : text;
    }
    if (!isSafeUrl(child.url)) {
      // An image with an unsafe address is replaced by its description
      // (Astro would try to load "#" as a local image file)
      if (child.type === 'image') return { type: 'text', value: child.alt ?? '' };
      if (child.type === 'link') child.url = '#';
      if (child.type === 'definition') child.url = 'about:blank';
    }
    neutralize(child);
    return child;
  });
}

const FIELD_LINE = /^(Quelle|Arbeitszeit|Ruhezeit|Koch-\/Backzeit|Gesamt)\s*:\s*(.*)$/i;
const CHECKLIST_SECTION = /^(Zutaten|Zubereitung)/i;
const NOT_A_TITLE = /^(Zutaten|Zubereitung|Hinweise?|Tipps?)\b/i;

const toText = (node) =>
  typeof node.value === 'string' ? node.value : (node.children ?? []).map(toText).join('');

const findLink = (nodes) => {
  for (const node of nodes) {
    if (node.type === 'link') return node;
    const inner = node.children && findLink(node.children);
    if (inner) return inner;
  }
  return undefined;
};

// "-", "0 h", "XX Min." or a template placeholder like "<URL>" mean: no value
const isEmptyValue = (value) =>
  !value ||
  /^[-–—]$/.test(value) ||
  /^0\s*(h|min\.?|minuten|stunden)?$/i.test(value) ||
  /\bXX\b/.test(value) ||
  /^<.*>$/.test(value);

/** Splits the inline children of a paragraph into lines (soft and hard line breaks). */
function splitLines(children) {
  const lines = [{ separator: null, nodes: [] }];
  for (const node of children) {
    if (node.type === 'break') {
      lines.push({ separator: 'break', nodes: [] });
    } else if (node.type === 'text' && /\r?\n/.test(node.value)) {
      node.value.split(/\r?\n/).forEach((part, i) => {
        if (i > 0) lines.push({ separator: 'newline', nodes: [] });
        if (part) lines[lines.length - 1].nodes.push({ type: 'text', value: part });
      });
    } else {
      lines[lines.length - 1].nodes.push(node);
    }
  }
  return lines;
}

function joinLines(lines) {
  return lines.flatMap((line, i) => {
    if (i === 0) return line.nodes;
    const separator = line.separator === 'break' ? { type: 'break' } : { type: 'text', value: '\n' };
    return [separator, ...line.nodes];
  });
}

function sourceFromLine(value, nodes) {
  const link = findLink(nodes);
  const candidate = link?.url ?? (/^https?:\/\//.test(value) ? value : undefined);
  const url = candidate && candidate !== '#' && isSafeUrl(candidate) ? candidate : undefined;
  let label = value;
  if (url && value === url) {
    try {
      label = new URL(url).hostname.replace(/^www\./, '');
    } catch {
      // keep the raw value as label
    }
  }
  return { label, url };
}

/**
 * Removes the info lines from a paragraph and collects them in `fields`.
 * Returns the remaining paragraph, or null if nothing is left.
 */
function extractFields(paragraph, fields) {
  const lines = splitLines(paragraph.children);
  const kept = [];
  for (const line of lines) {
    const match = toText({ children: line.nodes }).trim().match(FIELD_LINE);
    if (match) {
      fields[match[1].toLowerCase()] = { value: match[2].trim(), nodes: line.nodes };
    } else {
      kept.push(line);
    }
  }
  if (kept.length === lines.length) return paragraph;
  if (!kept.some((line) => toText({ children: line.nodes }).trim())) return null;
  return { ...paragraph, children: joinLines(kept) };
}

function buildRecipeInfo(fields) {
  const times = [];
  const add = (label, value) => {
    if (!isEmptyValue(value)) times.push({ label, value });
  };

  add('Arbeitszeit', fields['arbeitszeit']?.value);
  add('Ruhezeit', fields['ruhezeit']?.value);

  // "35 Min. bei 180 °C Ober-/Unterhitze" -> Koch-/Backzeit "35 Min." + Ofen "180 °C Ober-/Unterhitze"
  const cooking = fields['koch-/backzeit']?.value;
  const oven = cooking?.match(/^(.*?)\s+bei\s+(\d.*°\s*C.*)$/i);
  if (oven) {
    add('Koch-/Backzeit', oven[1]);
    add('Ofen', oven[2]);
  } else {
    add('Koch-/Backzeit', cooking);
  }

  add('Gesamt', fields['gesamt']?.value);

  const source = fields['quelle'];
  return {
    times,
    source: source && !isEmptyValue(source.value) ? sourceFromLine(source.value, source.nodes) : undefined,
  };
}

export default function remarkRecipe() {
  return (tree, file) => {
    neutralize(tree);

    const children = tree.children;
    const isHeading = (node, depth) => node.type === 'heading' && node.depth === depth;
    let ingredientsIndex = children.findIndex(
      (node) => isHeading(node, 2) && /^Zutaten/i.test(toText(node).trim())
    );
    if (ingredientsIndex === -1) ingredientsIndex = children.length;

    // 1. Repeated title: first "## …" heading before "## Zutaten"
    const titleIndex = children.findIndex(
      (node, i) => i < ingredientsIndex && isHeading(node, 2) && !NOT_A_TITLE.test(toText(node).trim())
    );
    if (titleIndex !== -1) {
      children.splice(titleIndex, 1);
      ingredientsIndex--;
    }

    // 2. Info lines (Quelle, Zeiten) before "## Zutaten"
    const fields = {};
    for (let i = ingredientsIndex - 1; i >= 0; i--) {
      if (children[i].type !== 'paragraph') continue;
      const rest = extractFields(children[i], fields);
      if (rest === null) children.splice(i, 1);
      else children[i] = rest;
    }
    if (file.data.astro?.frontmatter) {
      file.data.astro.frontmatter.recipeInfo = buildRecipeInfo(fields);
    }

    // 3. Lists under "## Zutaten" and "## Zubereitung" become checklists
    let section = '';
    for (const node of children) {
      if (isHeading(node, 2)) section = toText(node).trim();
      if (node.type === 'list' && CHECKLIST_SECTION.test(section)) {
        node.data = node.data ?? {};
        node.data.hProperties = { ...node.data.hProperties, className: ['checklist'] };
      }
    }
  };
}
