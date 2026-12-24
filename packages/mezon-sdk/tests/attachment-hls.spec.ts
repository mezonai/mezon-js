import {
  getHlsIndexPlaylistUrl,
  getHlsMasterPlaylistUrl,
  resolveAttachment,
  resolveMessageAttachments,
} from "../src/utils/attachment";
import type { ApiMessageAttachment } from "../src/interfaces/client";

const VIDEO = "https://cdn.mezon.ai/folder/123_clip.mp4";
const MASTER = "https://cdn.mezon.ai/hls/folder/123_clip.mp4/master.m3u8";
const INDEX = "https://cdn.mezon.ai/hls/folder/123_clip.mp4/index.m3u8";
const PLAYLIST =
  "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nstream_0/playlist.m3u8\n";
const video: ApiMessageAttachment = {
  filename: "clip.mp4",
  filetype: "video/mp4",
  url: VIDEO,
};

describe("video attachment HLS sources", () => {
  const originalEnv = process.env.NX_ENV;
  const originalCdn = process.env.NX_MEZON_CDN_URL;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    process.env.NX_ENV = "production";
    delete process.env.NX_MEZON_CDN_URL;
    fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(PLAYLIST));
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.NX_ENV;
    else process.env.NX_ENV = originalEnv;
    if (originalCdn === undefined) delete process.env.NX_MEZON_CDN_URL;
    else process.env.NX_MEZON_CDN_URL = originalCdn;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("matches the web's master path and preserves the full query string", () => {
    expect(getHlsMasterPlaylistUrl(`${VIDEO}?1791900000-signature&x=1`)).toBe(
      `${MASTER}?1791900000-signature&x=1`,
    );
    expect(getHlsMasterPlaylistUrl("http://cdn.mezon.vn/a/clip.mov")).toBe(
      "http://cdn.mezon.vn/hls/a/clip.mov/master.m3u8",
    );
    expect(getHlsIndexPlaylistUrl(`${VIDEO}?signature`)).toBe(INDEX);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    "",
    "blob:https://mezon.ai/clip.mp4",
    "https://cdn.komu.vn/folder/clip.mp4",
    "https://cdn.mezon.ai.example.com/clip.mp4",
    "https://cdn.mezon.ai/folder/",
    `${VIDEO}#t=3`,
    MASTER,
    "https://cdn.mezon.ai/folder/clip.m3u8",
    "https://cdn.mezon.ai/hls/folder/clip.mp4/stream_0/data000.ts",
  ])("does not derive another playlist from %s", (url) => {
    expect(getHlsMasterPlaylistUrl(url)).toBeUndefined();
    expect(getHlsIndexPlaylistUrl(url)).toBeUndefined();
  });

  it("uses development and configured CDN origins just as the web does", () => {
    const dev = "https://cdn-dev.nccsoft.vn/folder/clip.mp4";
    expect(getHlsMasterPlaylistUrl(dev)).toBeUndefined();
    process.env.NX_ENV = "development";
    expect(getHlsMasterPlaylistUrl(dev)).toBe(
      "https://cdn-dev.nccsoft.vn/hls/folder/clip.mp4/master.m3u8",
    );
    process.env.NX_ENV = "production";
    process.env.NX_MEZON_CDN_URL = "https://custom.example/cdn";
    expect(
      getHlsMasterPlaylistUrl("https://custom.example/folder/clip.mp4"),
    ).toBe("https://custom.example/hls/folder/clip.mp4/master.m3u8");
    process.env.NX_MEZON_CDN_URL = "invalid";
    expect(getHlsMasterPlaylistUrl(VIDEO)).toBe(MASTER);
    expect(getHlsMasterPlaylistUrl(dev)).toBeUndefined();
  });

  it("adds a verified HLS source without replacing or mutating the original attachment", async () => {
    const attachment = Object.freeze({ ...video, size: 512 });
    const result = await resolveAttachment(attachment);
    expect(result).toEqual({ ...attachment, hls_url: MASTER });
    expect(attachment).not.toHaveProperty("hls_url");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(
      /^https:\/\/cdn\.mezon\.ai\/hls\/folder\/123_clip\.mp4\/master\.m3u8\?probe=[0-9a-f]+$/,
    );
  });

  it("returns the signed playback URL while probing the unsigned cache-busted URL", async () => {
    const result = await resolveAttachment({
      ...video,
      url: `${VIDEO}?signature&x=1`,
    });
    expect(result.hls_url).toBe(`${MASTER}?signature&x=1`);
    expect(fetchMock.mock.calls[0][0]).not.toContain("signature");
  });

  it("exposes HLS metadata on inferred attachment types returned by the message resolver", async () => {
    const result = await resolveMessageAttachments({
      content: { t: "video" },
      attachments: [{ url: VIDEO, filetype: "video/mp4" }],
    });
    expect(result.attachments[0].hls_url).toBe(MASTER);
    expect(result.content.t).toBe("video");
  });

  it.each(["avi", "mkv", "mov", "flv", "m4v", "m2ts", "mts", "wmv", "MP4"])(
    "recognizes a converted %s file even with a generic MIME type",
    async (extension) => {
      const url = `https://cdn.mezon.ai/folder/clip.${extension}`;
      const result = await resolveAttachment({
        url,
        filetype: "application/octet-stream",
      });
      expect(result.hls_url).toBe(
        `https://cdn.mezon.ai/hls/folder/clip.${extension}/master.m3u8`,
      );
    },
  );

  it.each([
    {
      url: "https://cdn.mezon.ai/folder/notes.pdf",
      filetype: "application/pdf",
    },
    { url: "https://cdn.mezon.ai/folder/picture.png", filetype: "image/png" },
    { url: "https://cdn.mezon.ai/folder/audio.ogg", filetype: "audio/ogg" },
    { url: "https://cdn.mezon.ai/folder/clip.rmvb", filetype: "video" },
    { url: "https://cdn.mezon.ai/folder/.mp4" },
    { url: "https://cdn.mezon.ai/folder/mp4" },
    {
      url: "https://cdn.mezon.ai/folder/app.ts",
      filetype: "video/vnd.dlna.mpeg-tts",
    },
    {
      url: "https://cdn.mezon.ai/folder/clip.mp4.zip",
      filetype: "application/zip",
    },
    { ...video, url: "https://external.example/clip.mp4" },
    { ...video, url: MASTER },
    { ...video, url: undefined },
  ])(
    "keeps ordinary files, external videos and existing playlists unchanged: $url",
    async (attachment) => {
      expect(await resolveAttachment(attachment)).toBe(attachment);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("never trusts a supplied HLS field on an ordinary file", async () => {
    const file = { url: "https://cdn.mezon.ai/folder/notes.pdf" };
    const result = await resolveAttachment({ ...file, hls_url: MASTER });
    expect(result).toEqual(file);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("matches the web's URL-encoded path when checking the ingest key", async () => {
    const url = "https://cdn.mezon.ai/folder/123_my clip.mp4";
    const result = await resolveAttachment(
      { url },
      {
        presign_ingest: ["123_my%20clip"],
      },
    );
    expect(result.hls_url).toBe(getHlsIndexPlaylistUrl(url));
  });

  it.each(["123_clip", "folder/123_clip.mp4"])(
    "selects the ingest index for the marker %s",
    async (key) => {
      jest.spyOn(Date, "now").mockReturnValue(12000);
      const result = await resolveAttachment(
        { ...video, url: `${VIDEO}?signature` },
        { presign_ingest: [key] },
      );
      expect(result.hls_url).toBe(INDEX);
      expect(fetchMock.mock.calls[0][0]).toBe(`${INDEX}?probe=4`);
    },
  );

  it("matches the ingest marker to each attachment separately", async () => {
    const message = {
      content: { presign_ingest: ["123_clip"] },
      attachments: [
        video,
        { ...video, url: "https://cdn.mezon.ai/folder/456_other.mp4" },
      ],
    };
    const result = await resolveMessageAttachments(message);
    expect(result.attachments?.[0].hls_url).toBe(INDEX);
    expect(result.attachments?.[1].hls_url).toBe(
      "https://cdn.mezon.ai/hls/folder/456_other.mp4/master.m3u8",
    );
  });

  it.each([
    [404, "missing"],
    [503, "unavailable"],
    [200, "<html>login</html>"],
    [200, ""],
  ])(
    "keeps the original source for an invalid playlist response (%s)",
    async (status, body) => {
      fetchMock.mockResolvedValue(new Response(body, { status }));
      expect(await resolveAttachment(video)).toEqual({
        ...video,
        hls_url: undefined,
      });
    },
  );

  it("falls back on a network error and clears an obsolete cached HLS signature", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const result = await resolveAttachment({
      ...video,
      hls_url: `${MASTER}?old-signature`,
    });
    expect(result.hls_url).toBeUndefined();
    expect(result.url).toBe(VIDEO);
  });

  it("can discover a conversion that completed after the first check", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1000);
    fetchMock.mockResolvedValueOnce(new Response("missing", { status: 404 }));
    const initial = await resolveAttachment(video);
    expect(initial.hls_url).toBeUndefined();
    now.mockReturnValue(2000);
    const later = await resolveAttachment(initial);
    expect(later.hls_url).toBe(MASTER);
    expect(fetchMock.mock.calls[0][0]).not.toBe(fetchMock.mock.calls[1][0]);
  });

  it("validates the playlist prefix across response chunks and cancels the body", async () => {
    const cancel = jest.fn();
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("#EX"));
        controller.enqueue(encoder.encode("TM3U\n"));
      },
      cancel,
    });
    fetchMock.mockResolvedValue(new Response(body));
    expect((await resolveAttachment(video)).hls_url).toBe(MASTER);
    expect(cancel).toHaveBeenCalled();
  });

  it("does not leave a message waiting when the CDN request times out", async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const pending = resolveMessageAttachments({ attachments: [video] });
    jest.advanceTimersByTime(5000);
    expect((await pending).attachments?.[0]).toEqual({
      ...video,
      hls_url: undefined,
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it("returns attachment-free messages without a CDN request", async () => {
    const message = { attachments: [] };
    expect(await resolveMessageAttachments(message)).toBe(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("times out while reading a stalled playlist body after receiving its headers", async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(
      async (_url, { signal }) =>
        new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener(
                "abort",
                () => controller.error(new Error("aborted")),
                { once: true },
              );
            },
          }),
        ),
    );
    const pending = resolveAttachment(video);
    // Let fetch resolve and install the body's abort listener before the timeout.
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    expect((await pending).hls_url).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });
});
