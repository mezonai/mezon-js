import type {
  ApiMessageAttachment,
  ChannelMessageContent,
} from "../interfaces/client";

const TRANSCODING_ORIGINS = [
  "https://cdn.mezon.ai",
  "http://cdn.mezon.ai",
  "https://cdn.mezon.vn",
  "http://cdn.mezon.vn",
];
const VIDEO_EXTENSIONS = new Set([
  "mp4",
  "webm",
  "ogg",
  "mov",
  "avi",
  "flv",
  "mkv",
  "m4v",
  "m2ts",
  "mts",
  "wmv",
]);
const PLAYLIST_TAG = "#EXTM3U";
const PROBE_TIMEOUT_MS = 5000;

function readHlsSource(url?: string) {
  if (typeof url !== "string" || !url || url.includes("#")) return undefined;

  const origins = [...TRANSCODING_ORIGINS];
  if (process.env.NX_ENV === "development") {
    origins.push("https://cdn-dev.nccsoft.vn", "http://cdn-dev.nccsoft.vn");
  }
  const cdn = process.env.NX_MEZON_CDN_URL;
  if (cdn) {
    try {
      origins.push(new URL(cdn).origin);
    } catch {
      // Keep the built-in origins if the configured URL is invalid.
    }
  }

  const queryIndex = url.indexOf("?");
  const path = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const origin = origins.find((candidate) => path.startsWith(`${candidate}/`));
  if (!origin) return undefined;

  const key = path.slice(origin.length + 1);
  const file = path.slice(path.lastIndexOf("/") + 1);
  if (!file || key.startsWith("hls/") || file.toLowerCase().endsWith(".m3u8")) {
    return undefined;
  }

  return {
    url,
    origin,
    key,
    file,
    query: queryIndex === -1 ? "" : url.slice(queryIndex + 1),
  };
}

/** Build the same signed master-playlist URL as the web client; this does not probe it. */
export function getHlsMasterPlaylistUrl(url?: string): string | undefined {
  const source = readHlsSource(url);
  if (!source) return undefined;
  return `${source.origin}/hls/${source.key}/master.m3u8${source.query ? `?${source.query}` : ""}`;
}

/** File-ingest playlists are served without the original file's CDN signature. */
export function getHlsIndexPlaylistUrl(url?: string): string | undefined {
  const source = readHlsSource(url);
  return source && `${source.origin}/hls/${source.key}/index.m3u8`;
}

function isVideo(file: string, filetype?: string): boolean {
  const dot = file.lastIndexOf(".");
  const extension = dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
  // A TypeScript attachment can be sent with a video transport-stream MIME type.
  if (extension === "ts" || extension === "rmvb") return false;
  const type = typeof filetype === "string" ? filetype.toLowerCase() : "";
  if (type === "audio" || type.startsWith("audio/")) return false;
  return (
    VIDEO_EXTENSIONS.has(extension) ||
    type === "video" ||
    (type.startsWith("video/") && !type.endsWith("vnd.dlna.mpeg-tts"))
  );
}

function isIngestUpload(url: string, markers?: string[]): boolean {
  if (!Array.isArray(markers) || !markers.length) return false;
  // The web client compares the encoded pathname with normalized upload keys.
  const file = new URL(url).pathname.split("/").pop();
  const key = file?.split(".")[0];
  return markers.some((value) => {
    if (typeof value !== "string") return false;
    const segment =
      value.split("?")[0].split("/").filter(Boolean).pop() || value;
    return segment.replace(/\.[^/.]+$/, "") === key;
  });
}

async function probePlaylist(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      return false;
    }

    const reader = response.body.getReader();
    let prefix = "";
    try {
      while (prefix.length < PLAYLIST_TAG.length) {
        const { done, value } = await reader.read();
        if (done) break;
        prefix += String.fromCharCode(
          ...value.subarray(0, PLAYLIST_TAG.length - prefix.length),
        );
      }
      return prefix === PLAYLIST_TAG;
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Check the CDN for a video's HLS source on demand without changing its original `url`.
 * Call again to check a video that was still uploading or converting when received.
 */
export async function resolveAttachment<T extends ApiMessageAttachment>(
  attachment: T,
  content?: ChannelMessageContent,
): Promise<T & ApiMessageAttachment> {
  const source = readHlsSource(attachment.url);
  if (!source || !isVideo(source.file, attachment.filetype)) {
    // Legacy JSON and old cache entries may contain unverified metadata.
    if (attachment.hls_url === undefined) return attachment;
    const original = { ...attachment };
    delete original.hls_url;
    return original;
  }

  const ingest = isIngestUpload(source.url, content?.presign_ingest);
  const playlist = ingest
    ? getHlsIndexPlaylistUrl(source.url)!
    : getHlsMasterPlaylistUrl(source.url)!;
  // Match the web probes, avoiding cached misses while an upload is converting.
  const probe = ingest
    ? `${playlist}?probe=${Math.floor(Date.now() / 3000)}`
    : `${playlist.split("?")[0]}?probe=${Date.now().toString(16)}`;
  const hlsUrl = (await probePlaylist(probe)) ? playlist : undefined;
  return { ...attachment, hls_url: hlsUrl };
}

/** Check a received or cached message's attachments on demand without mutating it. */
export async function resolveMessageAttachments<
  T extends {
    attachments?: ApiMessageAttachment[];
    content?: ChannelMessageContent;
  },
>(message: T): Promise<T & { attachments?: ApiMessageAttachment[] }> {
  if (!message.attachments?.length) return message;
  const attachments = await Promise.all(
    message.attachments.map((attachment) =>
      resolveAttachment(attachment, message.content),
    ),
  );
  // Cached Message instances expose message_id, reply(), etc. on their prototype.
  return Object.setPrototypeOf(
    { ...message, attachments },
    Object.getPrototypeOf(message),
  );
}
