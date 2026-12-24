// Test fakes for the news digest: an in-memory repo and a scripted AI.

import type { NewsEngine } from "./engine";
import type { NewsStore } from "./job";
import type { ResearchNotes } from "./research";

export function memoryStore(files: Record<string, string> = {}) {
  const writes: string[] = [];
  const store: NewsStore & { files: Record<string, string>; writes: string[] } = {
    files,
    writes,
    read: async (p) => files[p] ?? null,
    write: async (p, text) => {
      writes.push(p);
      files[p] = text;
    },
  };
  return store;
}

export function fakeEngine(answers: unknown[]): NewsEngine & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    name: "fake",
    model: "teszt",
    prompts,
    run: async (p) => {
      prompts.push(p);
      if (!answers.length) throw new Error("no more answers");
      return { output: answers.shift(), costUsd: 0.1 };
    },
  };
}

const FIXTURE_URLS = [
  "https://example.com/Consensus_20260803.pdf",
  "https://example.com/a?b=1&c=2",
  "https://example.com/akk",
  "https://example.com/btc",
  "https://example.com/c_20260803.pdf",
  "https://example.com/cpi",
  "https://example.com/forint",
  "https://example.com/hatter",
  "https://example.com/hicp",
  "https://example.com/indexek",
  "https://example.com/mnb",
  "https://example.com/ubs",
  "https://example.com/vcmm",
];

/** The links the fixtures' answers use: what the web step "found". */
export const NOTES: ResearchNotes = {
  items: [{ title: "Híranyag", facts: "Tények.", sources: FIXTURE_URLS.map((url) => ({ title: "Forrás", url })) }],
};

/** The web step: always the same notes, at no cost. */
export function fakeResearch(): NewsEngine & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    name: "fake-research",
    model: "teszt",
    prompts,
    run: async (p) => {
      prompts.push(p);
      return { output: { items: NOTES.items } };
    },
  };
}
