// Strip video packaging only at the edges. Parentheses can belong to a song title.
const videoLabel =
  /^(?:(?:official\s+)?(?:music\s+|lyric\s+)?(?:video|audio|lyrics?|visuali[sz]er)|(?:официальный\s+)?(?:видео)?клип|премьера(?:\s+(?:клипа|песни))?|текст песни|официальное видео|hd|full hd|4k|1080p|720p|(?:19|20)\d{2})(?:[\s,|/•-]+(?:hd|full hd|4k|1080p|720p|(?:19|20)\d{2}))*$/iu;

function cleanTitle(raw: string) {
  let title = raw.normalize().replace(/\s+/gu, " ").trim().replace(/\.+$/u, "").trim();
  while (title) {
    const suffix = title.match(/\s*[([]([^()[\]]+)[)\]]$/u);
    const prefix = title.match(/^[([]([^()[\]]+)[)\]]\s*/u);
    if (suffix?.[1] && videoLabel.test(suffix[1].trim()))
      title = title.slice(0, -suffix[0].length).trim();
    else if (prefix?.[1] && videoLabel.test(prefix[1].trim()))
      title = title.slice(prefix[0].length).trim();
    else break;
  }
  return title.replace(/^[«“"](.+)[»”"]$/u, "$1").trim();
}

export function songCredits(title: string, uploader: string) {
  const cleaned = cleanTitle(title.slice(0, 500));
  const parts = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/u);
  const boundedUploader = uploader.slice(0, 500);
  const channel = boundedUploader.replace(/\s+-\s+Topic$/iu, "").trim();
  const topic = channel !== boundedUploader.trim();
  const normalize = (text: string) => text.normalize().toLowerCase();
  if (parts?.[1] && parts[2]) {
    const first = parts[1].trim(),
      second = parts[2].trim();
    if (channel && normalize(second) === normalize(channel))
      return { artist: channel, track: cleanTitle(first) };
    if (!topic || normalize(first) === normalize(channel))
      return { artist: first, track: cleanTitle(second) };
  }
  return { artist: channel, track: cleaned };
}

export function songSearchTerms(song: unknown) {
  if (
    !song ||
    typeof song !== "object" ||
    !("videoId" in song) ||
    typeof song.videoId !== "string" ||
    !/^[A-Za-z0-9_-]{11}$/.test(song.videoId)
  )
    return { videoId: "", query: "", fallback: "" };
  const title =
    "title" in song && typeof song.title === "string" && song.title !== song.videoId
      ? song.title
      : "";
  const uploader = "uploader" in song && typeof song.uploader === "string" ? song.uploader : "";
  const { artist, track } = songCredits(title, uploader);
  const query = track ? (artist + " " + track).trim().slice(0, 200) : "";
  return {
    videoId: song.videoId,
    query,
    fallback: artist && track !== query ? track.slice(0, 200) : "",
  };
}
