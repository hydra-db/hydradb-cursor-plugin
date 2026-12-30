import { normalizeText, redactPrivateKeyMaterial, redactSecrets } from "./sanitize.mjs";

const EMPTY_PROMPT = /^(?:# Instructions\n\nThis is the response markdown for the query: [^\n]*\n\n)?No results found for this query\.$/;
const RESULT = /^### (R?)([1-9]\d*)\. [^\n]+\n((?:- \*\*[^\n]+\n?)+)/gm;
const SECTION = /^## ([^\n]+)\n\n(?:The chunks retrieved for this query|The results for this query|Facts from the knowledge graph|Dated facts relevant to this query|Answers from searching the connected|Counts and lists of the collection|The graph queries the search ran|What the knowledge graph records|The documents the results above came from)\b/gm;

export const serverPromptParts = Symbol("serverPromptParts");

export function usesServerPrompt(result) {
  return Boolean(result?.llmPrompt);
}

function unwrapWorkspaceLine(line) {
  try {
    const { id, url, content } = JSON.parse(line);
    if (id?.startsWith("claude-file:") && url?.startsWith("hydradb://workspace/") && content?.text?.trim()) {
      return content.text;
    }
  } catch {
    return line;
  }
  return line;
}

function resultStarts(text, chunks, isStored) {
  const candidates = [...text.matchAll(RESULT)].flatMap((match) => {
    const [, , ordinal, metadata] = match;
    if (isStored(match.index)) return [];
    if (!/^- \*\*(?:Relevance:\*\* \d|Linked from|Collection:|Type:|Category:|Id:)/.test(metadata)) return [];
    const id = /(?:^- | · )\*\*Id:\*\* ([^\n]+?)(?= · |\n|$)/m.exec(metadata)?.[1];
    const chunk = chunks[Number(ordinal) - 1];
    if (!id || ![chunk?.source_id, chunk?.id, chunk?.chunk_uuid, chunk?.chunk_id].includes(id)) return [];
    return [{ index: match.index, key: `${ordinal}:${id}` }];
  });
  const counts = new Map();
  for (const { key } of candidates) counts.set(key, (counts.get(key) ?? 0) + 1);
  return candidates.filter(({ key }) => counts.get(key) === 1).map(({ index }) => index);
}

function presentationParts(text, start, starts, isStored) {
  const end = start + text.length;
  const last = starts.at(-1);
  if (starts.includes(start) && start !== last) {
    return [{ text, kind: "result" }];
  }
  const sections = [...text.matchAll(SECTION)].filter(({ index }) => index > 0 && !isStored(start + index));
  if (last === undefined && /^### R?\d+\./m.test(text)) return [{ text, kind: "other" }];
  const offsets = [start, ...sections.map(({ index }) => start + index), end];
  return offsets.slice(0, -1).map((offset, i) => ({
    text: text.slice(offset - start, offsets[i + 1] - start),
    kind: i === 0
      ? (starts.includes(start) ? "result" : "other")
      : (sections[i - 1][1] === "Sources" ? "sources" : "other")
  }));
}

export function normalizeServerPrompt(prompt, chunks, redactTables) {
  if (typeof prompt !== "string") return [];
  const text = normalizeText(prompt).trim();
  if (!text || (!chunks.length && EMPTY_PROMPT.test(text))) return [];

  const stored = chunks.map((chunk) => normalizeText(chunk?.chunk_content || chunk?.chunk_text || chunk?.text).trim()).filter(Boolean);
  const isStored = (offset) => stored.some((content) => {
    const start = text.lastIndexOf(content, offset);
    return start !== -1 && offset < start + content.length;
  });
  const starts = resultStarts(text, chunks, isStored);
  const offsets = [...new Set([0, ...starts, text.length])];
  const parts = offsets.slice(0, -1).flatMap((start, i) => {
    const span = text.slice(start, offsets[i + 1]);
    const unwrap = (value) => value.replace(/^\{[^\n]*"url"\s*:\s*"hydradb:\/\/workspace\/[^\n]*\}[ \t]*$/gm, unwrapWorkspaceLine);
    const unwrapped = unwrap(span);
    const withoutKeys = redactPrivateKeyMaterial(unwrapped);
    const pieces = withoutKeys !== unwrapped
      ? [{ text: withoutKeys, kind: starts.includes(start) ? "result" : "other" }]
      : presentationParts(span, start, starts, isStored).map((part) => ({ ...part, text: unwrap(part.text) }));
    return pieces.map((part) => ({
      ...part,
      text: redactSecrets(redactTables(part.text))
    }));
  });
  return parts;
}
