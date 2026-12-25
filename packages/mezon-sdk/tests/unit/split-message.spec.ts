import { EMarkdownType } from "../../src/interfaces";
import { splitMessage } from "../../src/utils/split_message";

const HERE = "1775731111020111321";
const VIETNAMESE =
  "Tiếng Việt có dấu ở nhiều chữ, đặt lịch họp ngày mười hai. ";
const vietnamese = (length: number) =>
  VIETNAMESE.repeat(Math.ceil(length / VIETNAMESE.length)).slice(0, length);

const flat = (lists: string[][]) => ([] as string[]).concat(...lists);
const texts = (parts: Array<{ content: any }>) =>
  parts.map((part) => part.content.t);
const partBytes = (part: { content: any; mentions?: any }) =>
  Buffer.byteLength(
    JSON.stringify({ ...part.content, mentions: part.mentions ?? [] })
  );

describe("splitMessage", () => {
  describe("where it cuts", () => {
    it("returns the same message when the text is short enough", () => {
      const message = {
        content: { t: "a".repeat(2900), mk: [{ s: 0, e: 5 }] },
        mentions: [{ user_id: "1", s: 0, e: 4 }],
      };

      const parts = splitMessage(message);

      expect(parts).toHaveLength(1);
      expect(parts[0]).toBe(message);
    });

    it.each([
      ["no content", { content: undefined }],
      ["no text", { content: { embed: [{ title: "x".repeat(9000) }] } }],
      ["a plain string as content", { content: "x".repeat(9000) }],
      ["only white space", { content: { t: " \n".repeat(3000) } }],
    ])("does not split a message with %s", (_, message) => {
      const parts = splitMessage(message);

      expect(parts).toHaveLength(1);
      expect(parts[0]).toBe(message);
    });

    it("cuts at the last blank line", () => {
      const [first, second, third] = ["a", "b", "c"].map((c) => c.repeat(1400));

      const parts = splitMessage({
        content: { t: `${first}\n\n${second}\n  \n\t\n\r\n${third}` },
      });

      expect(texts(parts)).toEqual([`${first}\n\n${second}`, third]);
    });

    it("cuts at the last line break when there is no blank line, without the carriage return", () => {
      const parts = splitMessage({
        content: { t: `${"a".repeat(2000)}\r\n${"b".repeat(2000)}` },
      });

      expect(texts(parts)).toEqual(["a".repeat(2000), "b".repeat(2000)]);
    });

    it("cuts at the last space or tab when there is no line break", () => {
      const words = `${"a".repeat(1500)} ${"b".repeat(1000)}`;

      const parts = splitMessage({
        content: { t: `${words}\t${"c".repeat(1500)}` },
      });

      expect(texts(parts)).toEqual([words, "c".repeat(1500)]);
    });

    it("cuts between whole characters when there is no white space", () => {
      const family = "👨‍👩‍👧";
      const text = family.repeat(400);

      const parts = splitMessage({ content: { t: text } });

      expect(parts.length).toBeGreaterThan(1);
      expect(texts(parts).join("")).toBe(text);
      for (const part of parts) {
        expect(part.content.t.length % family.length).toBe(0);
      }
    });

    it("keeps every part of a Vietnamese text within 3,072 bytes and loses no word", () => {
      const text = vietnamese(4000).trim();

      const parts = splitMessage({ content: { t: text } });

      expect(parts).toHaveLength(2);
      expect(texts(parts).join(" ")).toBe(text);
      for (const part of parts) {
        expect(partBytes(part)).toBeLessThanOrEqual(3072);
      }
    });

    it("keeps every part within 4,096 characters when the caller allows more bytes", () => {
      const parts = splitMessage({ content: { t: "a".repeat(5000) } }, 100000);

      expect(texts(parts).map((text) => text.length)).toEqual([4096, 904]);
    });

    it("accepts 12,288 characters and refuses one more", () => {
      const text = "đ".repeat(12288);

      expect(texts(splitMessage({ content: { t: text } })).join("")).toBe(text);
      expect(() => splitMessage({ content: { t: `${text}đ` } })).toThrow(
        "Message text has 12289 characters, the limit is 12288."
      );
    });

    it("counts an emoji as one character", () => {
      expect(() =>
        splitMessage({ content: { t: "😀".repeat(12288) } })
      ).not.toThrow();
    });
  });

  describe("positions", () => {
    const filler = "a".repeat(3000);

    it("moves a mention at the cut to the next part and shifts its position", () => {
      const name = `@${"alice".repeat(20)}`;
      const start = filler.length + 1;
      const mention = { user_id: "1", s: start, e: start + name.length };

      const parts = splitMessage({
        content: { t: `${filler} ${name} ok` },
        mentions: [mention],
      });

      expect(texts(parts)).toEqual([filler, `${name} ok`]);
      expect(parts.map((part) => part.mentions)).toEqual([
        [],
        [{ user_id: "1", s: 0, e: name.length }],
      ]);
    });

    it("does not cut inside a mention that contains spaces", () => {
      const name = "@Nguyễn Văn An Nguyễn Văn An Nguyễn Văn An Nguyễn Văn An";
      const text = `${filler} ${name} ok`;
      const start = filler.length + 1;

      const parts = splitMessage({
        content: { t: text },
        mentions: [{ user_id: "1", s: start, e: start + name.length }],
      });

      const holder = parts.find((part) => part.mentions?.length)!;
      const { s, e } = holder.mentions![0];
      expect(holder.content.t.slice(s, e)).toBe(name);
    });

    it("keeps a mention whose range starts with the space before the cut", () => {
      const name = `@${"b".repeat(200)}`;
      const start = filler.length;

      const parts = splitMessage({
        content: { t: `${filler} ${name}` },
        mentions: [{ user_id: "1", s: start, e: start + 1 + name.length }],
      });

      expect(parts).toHaveLength(2);
      expect(parts[1].mentions).toEqual([
        { user_id: "1", s: 0, e: 1 + name.length },
      ]);
      expect(parts[1].content.t).toBe(` ${name}`);
    });

    it("keeps one link longer than a part in one piece", () => {
      const link = `https://example.com/${"x".repeat(4000)}`;

      const parts = splitMessage({
        content: { t: `see ${link} end`, lk: [{ s: 4, e: 4 + link.length }] },
      });

      const holder = parts.find((part) => part.content.lk)!;
      const { s, e } = holder.content.lk[0];
      expect(holder.content.t.slice(s, e)).toBe(link);
    });

    it("keeps hashtags, emojis and links whole and shifts them", () => {
      const items: Array<[string, string, object]> = [
        ["hg", "#general", { channelId: "9" }],
        ["ej", ":party:", { emojiid: "8" }],
        ["lk", "https://example.com/path", {}],
        ["vk", "https://mezon.ai/voice", {}],
      ];
      let text = "";
      const content: any = {};
      const expected: string[] = [];
      for (let round = 0; round < 60; round++) {
        for (const [key, value, extra] of items) {
          text += `${"w".repeat(20)} `;
          (content[key] ??= []).push({
            ...extra,
            s: text.length,
            e: text.length + value.length,
          });
          text += `${value} `;
          expected.push(`${key}:${value}`);
        }
      }

      const parts = splitMessage({ content: { ...content, t: text } });

      expect(parts.length).toBeGreaterThan(1);
      const found = flat(
        parts.map((part) =>
          flat(
            items.map(([key]) =>
              (part.content[key] ?? []).map(
                (item: any) => `${key}:${part.content.t.slice(item.s, item.e)}`
              )
            )
          )
        )
      );
      expect(found.sort()).toEqual(expected.sort());
      for (const part of parts) {
        expect(partBytes(part)).toBeLessThanOrEqual(3072);
      }
    });

    it("clips bold and code to each part and keeps link markers whole", () => {
      const link = "https://example.com/a";
      const code = "a".repeat(2800);
      const text = `${code}\n${link} ${"b".repeat(1000)}`;
      const at = code.length + 1;

      const parts = splitMessage({
        content: {
          t: text,
          mk: [
            { type: EMarkdownType.PRE, s: 0, e: text.length },
            { type: EMarkdownType.BOLD, s: 0, e: 10 },
            { type: EMarkdownType.LINK, s: at, e: at + link.length },
          ],
        },
      });

      expect(parts).toHaveLength(2);
      expect(parts[0].content.mk).toEqual([
        { type: EMarkdownType.PRE, s: 0, e: code.length },
        { type: EMarkdownType.BOLD, s: 0, e: 10 },
      ]);
      expect(parts[1].content.mk).toEqual([
        { type: EMarkdownType.PRE, s: 0, e: parts[1].content.t.length },
        { type: EMarkdownType.LINK, s: 0, e: link.length },
      ]);
    });

    it("makes parts smaller only where many mentions stand together", () => {
      const names = Array.from({ length: 80 }, (_, i) => `@user_${100 + i}`);
      const text = `${names.join(" ")}\n${"a ".repeat(2400)}`;
      const mentions = names.map((name, i) => ({
        user_id: `21285266126631116${100 + i}`,
        username: `user_${100 + i}`,
        s: text.indexOf(name),
        e: text.indexOf(name) + name.length,
      }));

      const parts = splitMessage({ content: { t: text }, mentions });

      for (const part of parts) {
        expect(partBytes(part)).toBeLessThanOrEqual(3072);
      }
      expect(parts.reduce((sum, part) => sum + part.mentions!.length, 0)).toBe(
        80
      );
      expect(parts.length).toBeLessThanOrEqual(6);
      expect(parts[parts.length - 2].content.t.length).toBeGreaterThan(2500);
    });

    it("keeps mentions without a position, or behind the end of the text, instead of dropping them", () => {
      const text = vietnamese(4000).trim();

      const parts = splitMessage({
        content: { t: text },
        mentions: [
          { user_id: "1" },
          { user_id: "2", s: 0, e: 0 },
          { user_id: "3", s: text.length - 3, e: text.length + 5 },
          { user_id: "4", s: text.length + 9, e: text.length + 15 },
        ],
      });

      expect(parts[0].mentions).toEqual([
        { user_id: "1" },
        { user_id: "2", s: 0, e: 0 },
        { user_id: "4", s: text.length + 9, e: text.length + 15 },
      ]);
      const last = parts[parts.length - 1];
      expect(last.mentions).toEqual([
        {
          user_id: "3",
          s: last.content.t.length - 3,
          e: last.content.t.length,
        },
      ]);
    });
  });

  describe("everything that is not text", () => {
    const long = vietnamese(5000);

    it("sends the quote, the embed and the buttons with the first part, attachments with the last", () => {
      const parts = splitMessage({
        channel_id: "7",
        topic_id: "5",
        content: {
          t: long,
          embed: [{ title: "Report" }],
          components: [{ components: [] }],
          presign_finish: ["key"],
        },
        references: [{ message_ref_id: "1", message_sender_id: "2" }],
        attachments: [{ url: "https://example.com/a.png" }],
      });

      expect(parts).toHaveLength(3);
      expect(parts.map((part) => part.references?.length)).toEqual([1, 0, 0]);
      expect(parts.map((part) => part.attachments?.length)).toEqual([0, 0, 1]);
      expect(parts.map((part) => Object.keys(part.content).sort())).toEqual([
        ["components", "embed", "t"],
        ["t"],
        ["presign_finish", "t"],
      ]);
      expect(
        parts.map((part: any) => [part.channel_id, part.topic_id])
      ).toEqual([
        ["7", "5"],
        ["7", "5"],
        ["7", "5"],
      ]);
    });

    it("does not make text parts smaller because of a big embed", () => {
      const embed = [{ description: vietnamese(3000) }];

      const plain = splitMessage({ content: { t: long } });
      const withEmbed = splitMessage({ content: { t: long, embed } });

      expect(texts(withEmbed)).toEqual(texts(plain));
      expect(
        splitMessage({ content: { t: vietnamese(300), embed } })
      ).toHaveLength(1);
    });

    it("sets mention_everyone on the part that holds @here, otherwise on the first part", () => {
      const text = `${long.slice(0, 2500)} @here ${long.slice(0, 1000)}`;
      const s = text.indexOf("@here");

      const withHere = splitMessage({
        content: { t: text },
        mentions: [{ user_id: HERE, s, e: s + 5 }],
        mention_everyone: true,
      });
      const without = splitMessage({
        content: { t: text },
        mention_everyone: true,
      });

      expect(withHere.map((part) => !!part.mention_everyone)).toEqual(
        withHere.map((part) => part.content.t.includes("@here"))
      );
      expect(without.map((part) => !!part.mention_everyone)).toEqual([
        true,
        false,
      ]);
    });

    it("does not change the message it was given", () => {
      const message = {
        content: { t: long, mk: [{ type: EMarkdownType.PRE, s: 0, e: 5000 }] },
        mentions: [{ user_id: "1", s: 4000, e: 4010 }],
        attachments: [{ url: "u" }],
      };
      const before = JSON.stringify(message);

      splitMessage(message);

      expect(JSON.stringify(message)).toBe(before);
    });
  });

  it("keeps all text and every mention for 300 random messages", () => {
    let seed = 7;
    const random = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    const pieces = [
      "a",
      "đặt lịch",
      "họp",
      "😀",
      "👨‍👩‍👧",
      "x".repeat(700),
      '\\"',
      "日本",
    ];
    const gaps = [" ", " ", " ", "\n", "\n\n", "\r\n", "\t", " \n \n"];

    for (let round = 0; round < 300; round++) {
      let text = "";
      const mentions: any[] = [];
      const target = 200 + random(9000);
      while (text.length < target) {
        if (random(6) === 0) {
          const name = `@u${mentions.length} ${"n".repeat(random(40))}z`;
          mentions.push({
            user_id: String(mentions.length + 1),
            s: text.length,
            e: text.length + name.length,
          });
          text += name;
        } else {
          text += pieces[random(pieces.length)];
        }
        text += gaps[random(gaps.length)];
      }

      const parts = splitMessage({ content: { t: text }, mentions });

      const squeeze = (value: string) => value.replace(/\s+/g, "");
      expect(squeeze(texts(parts).join(""))).toBe(squeeze(text));
      const names = flat(
        parts.map((part) =>
          part.mentions!.map((m: any) => part.content.t.slice(m.s, m.e))
        )
      );
      expect(names).toEqual(mentions.map((m) => text.slice(m.s, m.e)));
      if (parts.length > 1) {
        for (const part of parts) {
          expect(partBytes(part)).toBeLessThanOrEqual(3072);
        }
      }
    }
  });

  it("keeps overlapping tokens together, also when they are longer than a part", () => {
    const url = `https://example.com/${"x".repeat(3500)}`;
    const text = `${url} label and the rest. ${"word ".repeat(200)}`.trim();
    const link = { s: 0, e: url.length };
    const label = { s: url.length - 10, e: url.length + 6 };

    const parts = splitMessage({
      content: { t: text, lk: [link], vk: [label] },
    });

    expect(parts.map((part) => part.content.t).join("")).toBe(text);
    expect(parts[0].content).toEqual({
      t: text.slice(0, label.e),
      lk: [link],
      vk: [label],
    });
  });
});
