import { expect, it } from "vitest";

import { songSearchTerms } from "../apps/desktop/src/song-metadata.ts";
function terms(title: string, uploader: string) {
  return songSearchTerms({ title, uploader, videoId: "kRQ97zD8xHU" });
}
it("drops localized video credits before lyrics lookup", () => {
  expect(terms("Олег Газманов - Россия (Клип, 2015)", "тв песни, передачи, концерты").query).toBe(
    "Олег Газманов Россия",
  );
});
it.each([
  ["[4K] Artist — Track (Official Music Video) [HD]", "Videos", "Artist Track"],
  ["Artist - Track (Part II)", "Artist - Topic", "Artist Track (Part II)"],
  ["«Россия» — Олег Газманов (Премьера клипа 2015)", "Олег Газманов", "Олег Газманов Россия"],
  ["Track - Part II", "Artist - Topic", "Artist Track - Part II"],
  ["Song.", "Artist - Topic", "Artist Song"],
])("prepares %s for discovery", (title, channel, query) =>
  expect(terms(title, channel).query).toBe(query),
);
it("can retry without the uploader", () =>
  expect(terms("Track (Lyrics)", "Video archive").fallback).toBe("Track"));
