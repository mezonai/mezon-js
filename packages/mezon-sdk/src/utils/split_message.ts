import type {
  ApiMessageAttachment,
  ApiMessageMention,
  ApiMessageRef,
  StartEndIndex,
} from "../interfaces";

const MAX_PART_CHARS = 4096;
const MAX_TEXT_CHARS = 3 * MAX_PART_CHARS;
const QUOTE_CHARS = 100;
const MENTION_HERE_ID = "1775731111020111321";

export const MAX_PART_BYTES = 3072;
export const MIN_PART_BYTES = 256;

export interface SplittableMessage {
  content: any;
  mentions?: ApiMessageMention[];
  attachments?: ApiMessageAttachment[];
  references?: ApiMessageRef[];
  mention_everyone?: boolean;
}

interface Range {
  start: number;
  end: number;
}

type Positioned = StartEndIndex & { type?: string };

const POSITION_KEYS = ["hg", "ej", "lk", "vk", "mk"];
const UPLOAD_KEYS = ["presign_finish", "presign_ingest"];

function hasPosition(
  item: Positioned,
  text: string
): item is { s: number; e: number } {
  return (
    typeof item.s === "number" &&
    typeof item.e === "number" &&
    item.s >= 0 &&
    item.s < text.length &&
    item.e > item.s
  );
}

function isLinkMarker(item: Positioned): boolean {
  return item.type === "vk" || !!item.type?.startsWith("lk");
}

function pick(content: any, keys: string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (content[key] !== undefined) picked[key] = content[key];
  }
  return picked;
}

export function assertTextLength(content: any): void {
  if (typeof content?.t !== "string") return;
  let chars = 0;
  for (const _char of content.t) chars++;
  if (chars > MAX_TEXT_CHARS) {
    throw new Error(
      `Message text has ${chars} characters, the limit is ${MAX_TEXT_CHARS}. Send it as a file instead.`
    );
  }
}

export function shortenQuote(reference: ApiMessageRef): ApiMessageRef {
  let content: any;
  try {
    content = JSON.parse(reference.content ?? "");
  } catch {
    return reference;
  }
  const chars = Array.from(String(content?.t ?? ""));
  const quote: Record<string, unknown> = {
    t:
      chars.length > QUOTE_CHARS
        ? `${chars.slice(0, QUOTE_CHARS).join("")}…`
        : chars.join(""),
  };
  if (chars.length === 0 && content?.embed) quote.embed = [];
  return { ...reference, content: JSON.stringify(quote) };
}

function reach(text: string, start: number, maxBytes: number): number {
  let index = start;
  let bytes = 0;
  for (let chars = 0; index < text.length && chars < MAX_PART_CHARS; chars++) {
    const code = text.codePointAt(index)!;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes > maxBytes && index > start) break;
    index += code > 0xffff ? 2 : 1;
  }
  return index;
}

function lastBlankLine(text: string, start: number, limit: number) {
  const blankLines = /\n(?:[ \t\r]*\n)+/g;
  blankLines.lastIndex = start + 1;
  let found: { end: number; next: number } | undefined;
  for (
    let match = blankLines.exec(text);
    match && match.index <= limit;
    match = blankLines.exec(text)
  ) {
    found = { end: match.index, next: match.index + match[0].length };
  }
  return found;
}

function characterEdges(text: string): Set<number> {
  const segmenter = new (Intl as any).Segmenter(undefined, {
    granularity: "grapheme",
  });
  const edges = new Set<number>();
  for (const { index } of segmenter.segment(text)) edges.add(index);
  return edges;
}

function lastCharacterEdge(
  edges: Set<number>,
  start: number,
  limit: number
): number {
  let edge = limit;
  while (edge > start && !edges.has(edge)) edge--;
  return edge > start ? edge : limit;
}

function findCut(
  text: string,
  start: number,
  maxBytes: number,
  keepWhole: Range[],
  edges: () => Set<number>
): { end: number; next: number } {
  const limit = reach(text, start, maxBytes);
  if (limit >= text.length) return { end: text.length, next: text.length };

  let cut = lastBlankLine(text, start, limit);
  if (!cut) {
    let at = text.lastIndexOf("\n", limit);
    if (at <= start) {
      at = Math.max(
        text.lastIndexOf(" ", limit),
        text.lastIndexOf("\t", limit)
      );
    }
    if (at > start) {
      cut = { end: at, next: at + 1 };
    } else {
      const edge = lastCharacterEdge(edges(), start, limit);
      cut = { end: edge, next: edge };
    }
  }

  let { end, next } = cut;
  const crossed = keepWhole.find(
    (range) => range.start < end && range.end > end
  );
  if (crossed) {
    end = next = crossed.start > start ? crossed.start : crossed.end;
  } else {
    next =
      keepWhole.find((range) => range.start >= end && range.start < next)
        ?.start ?? next;
  }
  while (text[end] === "\n" && end > start && text[end - 1] === "\r") end--;
  return { end, next };
}

function mergeOverlaps(ranges: Range[]): Range[] {
  const merged: Range[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && range.start < last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function itemsInside<T extends Positioned>(
  items: T[] | undefined,
  text: string,
  { start, end }: Range,
  first: boolean,
  canClip: (item: T) => boolean = () => false
): T[] {
  const inside: T[] = [];
  for (const item of items ?? []) {
    if (!hasPosition(item, text)) {
      if (first) inside.push(item);
      continue;
    }
    const s = canClip(item) ? Math.max(item.s, start) : item.s;
    const e = Math.min(item.e, end);
    if (s >= start && s < e) {
      inside.push({ ...(item as T), s: s - start, e: e - start });
    }
  }
  return inside;
}

function cutOut(message: SplittableMessage, range: Range, first: boolean) {
  const text: string = message.content.t;
  const content: Record<string, unknown> = {
    t: text.slice(range.start, range.end),
  };
  for (const key of POSITION_KEYS) {
    const items = itemsInside<Positioned>(
      message.content[key],
      text,
      range,
      first,
      (item) => key === "mk" && !isLinkMarker(item)
    );
    if (items.length > 0) content[key] = items;
  }
  return {
    content,
    mentions: itemsInside(message.mentions, text, range, first),
  };
}

export function splitMessage<T extends SplittableMessage>(
  message: T,
  maxPartBytes = MAX_PART_BYTES
): T[] {
  const text = message.content?.t;
  if (typeof text !== "string") return [message];
  assertTextLength(message.content);

  const whole: Range[] = [];
  for (const items of [
    message.mentions,
    ...POSITION_KEYS.map((key) => message.content[key]),
  ]) {
    for (const item of (items ?? []) as Positioned[]) {
      const clipped = items === message.content.mk && !isLinkMarker(item);
      if (hasPosition(item, text) && !clipped) {
        whole.push({ start: item.s, end: Math.min(item.e, text.length) });
      }
    }
  }
  const keepWhole = mergeOverlaps(whole);

  const fits = (start: number, end: number) => {
    const { content, mentions } = cutOut(message, { start, end }, start === 0);
    return (
      Buffer.byteLength(JSON.stringify({ ...content, mentions })) <=
      maxPartBytes
    );
  };

  let edges: Set<number> | undefined;
  const cutWithin = (start: number, maxBytes: number) =>
    findCut(
      text,
      start,
      maxBytes,
      keepWhole,
      () => (edges = edges ?? characterEdges(text))
    );

  const ranges: Range[] = [];
  let start = 0;
  while (start < text.length) {
    let cut = cutWithin(start, maxPartBytes);
    if (!fits(start, cut.end)) {
      let low = Math.min(MIN_PART_BYTES, maxPartBytes);
      let high = maxPartBytes;
      cut = cutWithin(start, low);
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        const longer = cutWithin(start, middle);
        if (fits(start, longer.end)) {
          low = middle;
          cut = longer;
        } else {
          high = middle;
        }
      }
    }
    if (text.slice(start, cut.end).trim()) ranges.push({ start, end: cut.end });
    start = cut.next;
  }
  if (ranges.length < 2) return [message];

  const uploads = pick(message.content, UPLOAD_KEYS);
  const extras = pick(
    message.content,
    Object.keys(message.content).filter(
      (key) => ![...POSITION_KEYS, ...UPLOAD_KEYS, "t"].includes(key)
    )
  );
  const parts = ranges.map((range, index) =>
    cutOut(message, range, index === 0)
  );
  const holdsHere = parts.map((part) =>
    part.mentions.some((mention) => mention.user_id === MENTION_HERE_ID)
  );

  return parts.map(({ content, mentions }, index) => {
    const first = index === 0;
    const last = index === parts.length - 1;
    return {
      ...message,
      content: {
        ...(first ? extras : {}),
        ...content,
        ...(last ? uploads : {}),
      },
      mentions,
      attachments: last ? message.attachments : [],
      references: first ? message.references : [],
      mention_everyone:
        message.mention_everyone &&
        (holdsHere.includes(true) ? holdsHere[index] : first),
    };
  });
}
