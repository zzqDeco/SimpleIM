import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";

const HARNESS_SCRIPT = resolve(import.meta.dirname, "./harness-worker.ts");

function resolveBunExecutable(): string {
  if (process.env.BUN_BIN) {
    return process.env.BUN_BIN;
  }
  const homeBun = join(homedir(), ".bun", "bin", "bun");
  if (existsSync(homeBun)) {
    return homeBun;
  }
  return "bun";
}

function makeDeterministicBuffer(byteLength: number, seedByte: number): Buffer {
  const buf = Buffer.alloc(byteLength);
  let state = (0x85ebca6b ^ (seedByte & 0xff)) >>> 0;
  for (let i = 0; i < byteLength; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    buf[i] = (state + i * 29) & 0xff;
  }
  return buf;
}

function sha256HexNode(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

class BunHarnessClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  constructor() {
    const bunBin = resolveBunExecutable();
    this.proc = spawn(bunBin, ["run", HARNESS_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    const rl = createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id: number; ok: boolean; result?: unknown; error?: string };
      try {
        msg = JSON.parse(trimmed) as {
          id: number;
          ok: boolean;
          result?: unknown;
          error?: string;
        };
      } catch {
        return;
      }
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        waiter.resolve(msg.result);
      } else {
        waiter.reject(new Error(msg.error ?? "Harness RPC error"));
      }
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(`[harness] ${chunk.toString("utf8")}`);
    });

    this.proc.on("exit", (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(
          new Error(`Harness process exited unexpectedly with code ${code}`),
        );
      }
      this.pending.clear();
    });
  }

  call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      this.pending.set(id, {
        resolve: (v) => resolvePromise(v as T),
        reject: rejectPromise,
      });
      this.proc.stdin.write(
        `${JSON.stringify({ id, method, params })}\n`,
        "utf8",
      );
    });
  }

  async close(): Promise<void> {
    try {
      await this.call("shutdown");
    } catch {
      this.proc.kill("SIGTERM");
    }
  }
}

interface CliStateSnapshot {
  centerConnected: boolean;
  verifiedPeers: Array<{
    peerId: string;
    username: string;
    displayName: string;
    clientKind: "web" | "cli";
  }>;
  messages: Array<{
    msgId: string;
    body: string;
    replyToMsgId: string | null;
    authorUsername: string;
    authorClientKind: "web" | "cli";
  }>;
  files: Array<{
    fileId: string;
    fileName: string;
    fileSize: number;
    totalChunks: number;
    fileSha256: string;
  }>;
  completedFileIds: string[];
}

async function registerAndJoinRoomOnWeb(params: {
  page: Page;
  webOrigin: string;
  username: string;
  displayName: string;
  password: string;
  passphrase: string;
}): Promise<void> {
  const { page } = params;
  await page.goto(params.webOrigin);

  await page.getByTestId("auth-tab-register").click();
  await page.getByTestId("auth-username").fill(params.username);
  await page.getByTestId("auth-display-name").fill(params.displayName);
  await page.getByTestId("auth-password").fill(params.password);
  await page.getByTestId("auth-submit").click();

  await expect(page.getByTestId("room-passphrase")).toBeVisible();
  await page.getByTestId("room-passphrase").fill(params.passphrase);
  await page.getByTestId("room-join-submit").click();

  await expect(page.getByTestId("connection-badge")).toHaveAttribute(
    "data-connection-state",
    "connected",
    { timeout: 25_000 },
  );
}

/**
 * Issue #45: Verify coarse-pointer touch targets are >= 44x44 using BOTH
 * actual getComputedStyle(btn, "::after") dimensions AND real document.elementFromPoint
 * outward hit-testing from the button center.
 */
async function auditCoarseTouchTargets(
  page: Page,
  selector: string,
  label: string,
  minCount = 1,
): Promise<void> {
  const result = await page.evaluate((sel) => {
    const parsePx = (v: string): number => {
      const n = Number.parseFloat(v);
      return Number.isFinite(n) ? n : 0;
    };
    const isHit = (el: Element | null, btn: HTMLElement): boolean =>
      el !== null && (el === btn || btn.contains(el));

    const buttons = Array.from(document.querySelectorAll<HTMLElement>(sel)).filter(
      (el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (
          s.display !== "none" &&
          s.visibility !== "hidden" &&
          r.width > 0 &&
          r.height > 0
        );
      },
    );

    const measured = buttons.map((btn) => {
      const r = btn.getBoundingClientRect();
      const after = getComputedStyle(btn, "::after");
      const hasAfter =
        after.content !== "none" && after.position === "absolute";
      const afterW = hasAfter ? parsePx(after.width) : r.width;
      const afterH = hasAfter ? parsePx(after.height) : r.height;

      // Probe real hit area via document.elementFromPoint in 0.5px steps from center
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const step = 0.5;
      const maxSteps = 800;

      const probeAxis = (dx: number, dy: number): number => {
        let count = 0;
        for (let k = 1; k <= maxSteps; k++) {
          const x = cx + dx * k * step;
          const y = cy + dy * k * step;
          if (
            x < 0 ||
            y < 0 ||
            x >= window.innerWidth ||
            y >= window.innerHeight
          ) {
            break;
          }
          if (isHit(document.elementFromPoint(x, y), btn)) {
            count++;
          } else {
            break;
          }
        }
        return count;
      };

      const centerHit = isHit(document.elementFromPoint(cx, cy), btn) ? 1 : 0;
      const probeW =
        (probeAxis(-1, 0) + centerHit + probeAxis(1, 0)) * step;
      const probeH =
        (probeAxis(0, -1) + centerHit + probeAxis(0, 1)) * step;

      return {
        testId: btn.getAttribute("data-testid") ?? btn.className,
        visualW: Math.round(r.width * 10) / 10,
        visualH: Math.round(r.height * 10) / 10,
        afterW: Math.round(afterW * 10) / 10,
        afterH: Math.round(afterH * 10) / 10,
        probeW: Math.round(probeW * 10) / 10,
        probeH: Math.round(probeH * 10) / 10,
      };
    });

    return {
      coarseMatches: window.matchMedia("(pointer: coarse)").matches,
      buttons: measured,
    };
  }, selector);

  expect(result.coarseMatches, `[${label}] pointer: coarse must match`).toBe(
    true,
  );
  expect(
    result.buttons.length,
    `[${label}] expected at least ${minCount} visible buttons for '${selector}'`,
  ).toBeGreaterThanOrEqual(minCount);

  for (const b of result.buttons) {
    expect(
      b.visualW,
      `[${label} ${b.testId}] visualW=${b.visualW} < 40`,
    ).toBeGreaterThanOrEqual(40);
    expect(
      b.visualH,
      `[${label} ${b.testId}] visualH=${b.visualH} < 40`,
    ).toBeGreaterThanOrEqual(40);
    expect(
      b.afterW,
      `[${label} ${b.testId}] ::after width=${b.afterW} < 44`,
    ).toBeGreaterThanOrEqual(44);
    expect(
      b.afterH,
      `[${label} ${b.testId}] ::after height=${b.afterH} < 44`,
    ).toBeGreaterThanOrEqual(44);
    expect(
      b.probeW,
      `[${label} ${b.testId}] elementFromPoint probeW=${b.probeW} < 44`,
    ).toBeGreaterThanOrEqual(44);
    expect(
      b.probeH,
      `[${label} ${b.testId}] elementFromPoint probeH=${b.probeH} < 44`,
    ).toBeGreaterThanOrEqual(44);
  }
}

/**
 * Issue #45: In-browser rendered WCAG 2.1 AA contrast audit (>= 4.5:1)
 * across every visible, non-disabled, non-decorative text element by
 * compositing all translucent ancestor backgrounds up to the document root.
 */
async function auditRenderedContrast(page: Page, label: string): Promise<void> {
  // Wait for any finite CSS transitions (e.g. 120ms theme-switch or hover opacity reveal) to settle
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    if (finite.length > 0) {
      await Promise.all(finite.map((a) => a.finished.catch(() => {})));
    }
  });

  const audit = await page.evaluate(() => {
    type Rgba = [number, number, number, number];
    const parseColor = (css: string): Rgba => {
      const m = css.match(
        /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i,
      );
      if (!m) return [0, 0, 0, 0];
      return [
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        m[4] !== undefined ? Number(m[4]) : 1,
      ];
    };
    const composite = (
      fg: Rgba,
      bg: [number, number, number],
    ): [number, number, number] => {
      const a = fg[3];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
      ];
    };
    const lum = ([r, g, b]: [number, number, number]): number => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const contrast = (
      a: [number, number, number],
      b: [number, number, number],
    ): number => {
      const l1 = lum(a);
      const l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const rootBgRaw = parseColor(getComputedStyle(document.body).backgroundColor);
    const rootBg: [number, number, number] =
      rootBgRaw[3] > 0.99
        ? [rootBgRaw[0], rootBgRaw[1], rootBgRaw[2]]
        : document.documentElement.getAttribute("data-theme") === "light"
          ? [250, 249, 246]
          : [20, 20, 19];

    const getEffectiveBg = (el: HTMLElement): [number, number, number] => {
      const chain: Rgba[] = [];
      let cur: HTMLElement | null = el;
      while (cur) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg[3] > 0) chain.push(bg);
        if (bg[3] >= 0.999) break;
        cur = cur.parentElement;
      }
      let acc: [number, number, number] = rootBg;
      for (let i = chain.length - 1; i >= 0; i--) {
        acc = composite(chain[i]!, acc);
      }
      return acc;
    };

    const getEffectiveOpacity = (el: HTMLElement): number => {
      let op = 1;
      let cur: HTMLElement | null = el;
      while (cur) {
        op *= Number.parseFloat(getComputedStyle(cur).opacity) || 0;
        if (op < 0.05) return op;
        cur = cur.parentElement;
      }
      return op;
    };

    const violations: Array<{
      selector: string;
      text: string;
      ratio: number;
      fg: string;
      bg: string;
    }> = [];
    let checked = 0;

    for (const el of Array.from(document.querySelectorAll<HTMLElement>("*"))) {
      if (el.closest('[aria-hidden="true"], .sr-only, [inert]')) continue;
      if (el.matches(":disabled") || el.closest(':disabled, [aria-disabled="true"]')) {
        continue;
      }
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth
      ) {
        continue;
      }

      const effOpacity = getEffectiveOpacity(el);
      if (effOpacity < 0.05) continue;

      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => (n.textContent ?? "").trim())
        .join(" ")
        .trim();
      const isFormValue =
        (el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement) &&
        el.value.trim().length > 0;
      if (!directText && !isFormValue) continue;

      const bg = getEffectiveBg(el);
      const fgRaw = parseColor(style.color);
      const fg = composite([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity], bg);
      const ratio = contrast(fg, bg);
      checked++;

      if (ratio < 4.5) {
        violations.push({
          selector:
            el.getAttribute("data-testid") ??
            `${el.tagName.toLowerCase()}.${String(el.className).trim().replace(/\s+/g, ".")}`,
          text: (directText || (el as HTMLInputElement).value).slice(0, 40),
          ratio: Math.round(ratio * 100) / 100,
          fg: `rgb(${Math.round(fg[0])},${Math.round(fg[1])},${Math.round(fg[2])})`,
          bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
        });
      }
    }

    return {
      theme: document.documentElement.getAttribute("data-theme"),
      checked,
      violations,
    };
  });

  expect(audit.checked, `[${label}] must audit visible text nodes`).toBeGreaterThan(
    5,
  );
  expect(
    audit.violations,
    `[${label} (${audit.theme})] contrast violations (< 4.5:1): ${JSON.stringify(audit.violations)}`,
  ).toEqual([]);
}

test.describe("Web (Chromium WebRTC + OPFS) <-> CLI (werift + Disk) Full-Stack E2E", () => {
  let harness: BunHarnessClient;

  test.beforeEach(() => {
    harness = new BunHarnessClient();
  });

  test.afterEach(async () => {
    await harness.close();
  });

  test("establishes Web<->Web & Web<->CLI HELLO_AUTH mesh, syncs signed chat & multi-chunk OPFS/Disk Swarm files, and survives center server shutdown", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const sharedPassphrase = "跨端验收-Web与CLI同群密码-2026";

    const contextAlice = await browser.newContext({ acceptDownloads: true });
    const contextCarol = await browser.newContext({ acceptDownloads: true });
    const pageAlice = await contextAlice.newPage();
    const pageCarol = await contextCarol.newPage();

    try {
      // 1. Register & join room from two isolated browser contexts + one real CLI (werift) peer
      await Promise.all([
        registerAndJoinRoomOnWeb({
          page: pageAlice,
          webOrigin: cluster.webOrigin,
          username: "web_alice",
          displayName: "Alice Web",
          password: "Password-WebAlice-123!",
          passphrase: sharedPassphrase,
        }),
        registerAndJoinRoomOnWeb({
          page: pageCarol,
          webOrigin: cluster.webOrigin,
          username: "web_carol",
          displayName: "Carol Web",
          password: "Password-WebCarol-123!",
          passphrase: sharedPassphrase,
        }),
      ]);

      const cliBob = await harness.call<{ peerId: string; username: string }>(
        "spawnCliPeer",
        {
          username: "cli_bob",
          displayName: "Bob CLI",
          password: "Password-CliBob-123!",
          passphrase: sharedPassphrase,
        },
      );

      // 2. Verify all 3 peers pass DTLS-bound HELLO_AUTH across Browser <-> Browser and Browser <-> CLI
      const alicePeerList = pageAlice.getByTestId("peer-list");
      await expect(alicePeerList).toContainText("@web_carol", {
        timeout: 20_000,
      });
      await expect(alicePeerList).toContainText("@cli_bob", {
        timeout: 20_000,
      });
      await expect(alicePeerList).toContainText("CLI");
      await expect(alicePeerList).toContainText("WEB");

      await expect
        .poll(
          async () => {
            const st = await harness.call<CliStateSnapshot>("getCliState", {
              peerId: cliBob.peerId,
            });
            return st.verifiedPeers.map((p) => p.username).sort();
          },
          { timeout: 20_000 },
        )
        .toEqual(["web_alice", "web_carol"]);

      // 3. Bidirectional signed Markdown chat (Web -> CLI/Web and CLI -> Web)
      await pageAlice
        .getByTestId("chat-input")
        .fill("Hello from **Alice Browser** over E2EE `RTCDataChannel`!");
      await pageAlice.getByTestId("chat-send").click();

      await expect(pageCarol.locator(".message-stream")).toContainText(
        "Hello from Alice Browser over E2EE RTCDataChannel!",
      );

      await expect
        .poll(async () => {
          const st = await harness.call<CliStateSnapshot>("getCliState", {
            peerId: cliBob.peerId,
          });
          return st.messages.some((m) =>
            m.body.includes("Alice Browser"),
          );
        })
        .toBe(true);

      await harness.call("cliSendChat", {
        peerId: cliBob.peerId,
        body: "Signed reply from **Bob CLI** (`werift` UDP/SCTP)!",
      });

      await expect(pageAlice.locator(".message-stream")).toContainText(
        "Signed reply from Bob CLI (werift UDP/SCTP)!",
      );
      await expect(pageCarol.locator(".message-stream")).toContainText(
        "Signed reply from Bob CLI (werift UDP/SCTP)!",
      );

      // 4. CLI -> Web multi-chunk Swarm file transfer (210 KiB = 4 chunks of 64 KiB) into Worker OPFS
      const cliShared = await harness.call<{
        fileId: string;
        fileName: string;
        fileSize: number;
        totalChunks: number;
        sha256: string;
      }>("cliShareFile", {
        peerId: cliBob.peerId,
        fileName: "cli-telemetry.bin",
        sizeBytes: 210 * 1024 + 137,
        seedByte: 0x5a,
      });
      expect(cliShared.totalChunks).toBe(4);

      // Verify CLI-shared file appears INLINE inside the chat transcript AND in sidebar file index!
      const aliceInlineCliCard = pageAlice
        .locator(".message-stream")
        .locator('[data-testid="msg-file-card"]', {
          hasText: "cli-telemetry.bin",
        });
      await expect(aliceInlineCliCard).toBeVisible();
      await aliceInlineCliCard.getByTestId("msg-file-download-button").click();

      await expect(aliceInlineCliCard).toHaveAttribute(
        "data-transfer-status",
        "seeding",
        { timeout: 25_000 },
      );

      const aliceCliFileCard = pageAlice
        .getByTestId("file-list")
        .locator(".file-card", { hasText: "cli-telemetry.bin" });
      await expect(aliceCliFileCard).toHaveAttribute(
        "data-transfer-status",
        "seeding",
      );

      // Clicking "Locate" in right sidebar highlights the inline file card in the transcript
      await aliceCliFileCard.getByTestId("file-locate-button").click();
      await expect(
        pageAlice.locator(`.msg-entry-file[data-file-id="${cliShared.fileId}"]`),
      ).toHaveAttribute("data-highlighted", "true");

      const downloadPromise = pageAlice.waitForEvent("download");
      await aliceInlineCliCard.getByTestId("msg-file-save-button").click();
      const browserDownload = await downloadPromise;
      expect(browserDownload.suggestedFilename()).toBe("cli-telemetry.bin");
      const downloadedPath = await browserDownload.path();
      expect(downloadedPath).toBeTruthy();
      const savedBytes = await readFile(downloadedPath!);
      expect(savedBytes.byteLength).toBe(cliShared.fileSize);
      expect(sha256HexNode(savedBytes)).toBe(cliShared.sha256);

      // 5. Web -> CLI multi-chunk Swarm file transfer (200 KiB = 4 chunks of 64 KiB) via staging queue + caption
      const webPayload = makeDeterministicBuffer(200 * 1024 + 509, 0xa7);
      const expectedWebSha = sha256HexNode(webPayload);

      await pageAlice.getByTestId("file-input").setInputFiles({
        name: "browser-capture.bin",
        mimeType: "application/octet-stream",
        buffer: webPayload,
      });
      await expect(pageAlice.getByTestId("staged-attachments")).toContainText(
        "browser-capture.bin",
      );
      await pageAlice
        .getByTestId("chat-input")
        .fill("Sending browser capture with inline caption");
      await pageAlice.getByTestId("chat-send").click();

      await expect(pageAlice.getByTestId("staged-attachments")).toHaveCount(0);
      await expect(pageAlice.locator(".message-stream")).toContainText(
        "Sending browser capture with inline caption",
      );
      await expect(
        pageAlice
          .locator(".message-stream")
          .locator('[data-testid="msg-file-card"]', {
            hasText: "browser-capture.bin",
          }),
      ).toHaveAttribute("data-transfer-status", "seeding");
      await expect(
        pageAlice
          .getByTestId("file-list")
          .locator(".file-card", { hasText: "browser-capture.bin" }),
      ).toHaveAttribute("data-transfer-status", "seeding");

      // 5b. Inline raster image preview + Lightbox (valid 1x1 PNG staged & sent via composer)
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8N8AAAAASUVORK5CYII=",
        "base64",
      );
      await pageAlice.getByTestId("file-input").setInputFiles({
        name: "inline-preview.png",
        mimeType: "image/png",
        buffer: tinyPng,
      });
      await expect(pageAlice.getByTestId("staged-attachments")).toContainText(
        "inline-preview.png",
      );
      await pageAlice.getByTestId("chat-send").click();

      const inlineImageCard = pageAlice
        .locator(".message-stream")
        .locator('[data-testid="msg-file-card"]', {
          hasText: "inline-preview.png",
        });
      await expect(inlineImageCard.getByTestId("msg-file-preview")).toBeVisible({
        timeout: 10_000,
      });
      await inlineImageCard.getByTestId("msg-file-preview").click();
      await expect(pageAlice.getByTestId("image-lightbox")).toBeVisible();
      await pageAlice.getByTestId("lightbox-close-button").click();
      await expect(pageAlice.getByTestId("image-lightbox")).toHaveCount(0);

      let webAnnouncedFileId = "";
      await expect
        .poll(async () => {
          const st = await harness.call<CliStateSnapshot>("getCliState", {
            peerId: cliBob.peerId,
          });
          const found = st.files.find(
            (f) => f.fileName === "browser-capture.bin",
          );
          if (found) {
            webAnnouncedFileId = found.fileId;
          }
          return Boolean(found);
        })
        .toBe(true);

      const cliDownloaded = await harness.call<{
        finalPath: string;
        byteLength: number;
        diskSha256: string;
      }>("cliDownloadFile", {
        peerId: cliBob.peerId,
        fileId: webAnnouncedFileId,
      });
      expect(cliDownloaded.byteLength).toBe(webPayload.byteLength);
      expect(cliDownloaded.diskSha256).toBe(expectedWebSha);

      // 6. Stop central server completely -> verify P2P Direct survival across Web & CLI!
      await harness.call("stopCenterServer");

      await expect(pageAlice.getByTestId("connection-badge")).toHaveAttribute(
        "data-connection-state",
        "detached",
      );
      await expect(pageCarol.getByTestId("connection-badge")).toHaveAttribute(
        "data-connection-state",
        "detached",
      );

      await pageAlice
        .getByTestId("chat-input")
        .fill("Post-shutdown P2P message from Browser!");
      await pageAlice.getByTestId("chat-send").click();

      await expect(pageCarol.locator(".message-stream")).toContainText(
        "Post-shutdown P2P message from Browser!",
      );
      await expect
        .poll(async () => {
          const st = await harness.call<CliStateSnapshot>("getCliState", {
            peerId: cliBob.peerId,
          });
          return st.messages.some((m) =>
            m.body.includes("Post-shutdown P2P message from Browser!"),
          );
        })
        .toBe(true);

      await harness.call("cliSendChat", {
        peerId: cliBob.peerId,
        body: "Post-shutdown P2P reply from CLI while server is offline!",
      });

      await expect(pageAlice.locator(".message-stream")).toContainText(
        "Post-shutdown P2P reply from CLI while server is offline!",
      );

      // 7. Verify zero secrets in browser URL / localStorage & server SQLite / logs
      const browserStorageAudit = await pageAlice.evaluate(() => ({
        href: window.location.href,
        search: window.location.search,
        hash: window.location.hash,
        localStorageKeys: Object.keys(window.localStorage),
        sessionStorageKeys: Object.keys(window.sessionStorage),
      }));
      expect(browserStorageAudit.search).toBe("");
      expect(browserStorageAudit.hash).toBe("");
      expect(browserStorageAudit.localStorageKeys).toEqual([]);
      expect(browserStorageAudit.sessionStorageKeys).toEqual([]);

      const sqliteAudit = await harness.call<{
        tables: string[];
        leaked: string[];
      }>("auditSqlite", {
        forbiddenStrings: [
          sharedPassphrase,
          "cli-telemetry.bin",
          "browser-capture.bin",
          "Hello from **Alice Browser**",
          "Post-shutdown P2P message from Browser!",
          "Post-shutdown P2P reply from CLI",
          "Password-WebAlice-123!",
          "Password-CliBob-123!",
        ],
      });
      expect(sqliteAudit.tables).toEqual([
        "schema_migrations",
        "sessions",
        "users",
      ]);
      expect(sqliteAudit.leaked).toEqual([]);
    } finally {
      await contextAlice.close();
      await contextCarol.close();
    }
  });

  test("isolates distinct passphrases into orthogonal rooms and wipes room state on Leave Room", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      await Promise.all([
        registerAndJoinRoomOnWeb({
          page: pageA,
          webOrigin: cluster.webOrigin,
          username: "room_a_user",
          displayName: "Room A User",
          password: "Password-RoomA-123!",
          passphrase: "alpha-secret-passphrase",
        }),
        registerAndJoinRoomOnWeb({
          page: pageB,
          webOrigin: cluster.webOrigin,
          username: "room_b_user",
          displayName: "Room B User",
          password: "Password-RoomB-123!",
          passphrase: "beta-secret-passphrase",
        }),
      ]);

      await pageA.getByTestId("chat-input").fill("Confidential Alpha message");
      await pageA.getByTestId("chat-send").click();

      // Wait briefly and verify Room B has zero peers and never sees Alpha's message
      await pageB.waitForTimeout(800);
      await expect(pageB.getByTestId("peer-list-empty")).toBeVisible();
      await expect(pageB.locator(".message-stream")).not.toContainText(
        "Confidential Alpha message",
      );

      // Leave Room inside More menu requires 2-step confirmation with message count warning
      await pageA.getByTestId("room-more-menu-toggle").click();
      await pageA.getByTestId("leave-room-button").click();
      await expect(pageA.getByTestId("leave-room-confirm-panel")).toBeVisible();
      // Canceling leave confirmation keeps user in the room
      await pageA.getByTestId("leave-room-cancel-button").click();
      await expect(pageA.getByTestId("leave-room-confirm-panel")).toHaveCount(0);
      await expect(pageA.locator(".message-stream")).toContainText(
        "Confidential Alpha message",
      );

      // Confirming leave wipes active room session and returns cleanly to JoinRoomView
      await pageA.getByTestId("leave-room-button").click();
      await pageA.getByTestId("leave-room-confirm-button").click();
      await expect(pageA.getByTestId("room-passphrase")).toBeVisible();
      await expect(pageA.getByTestId("room-passphrase")).toHaveValue("");

      // Lobby screen "Wipe & Sign Out" inside unified AccountMenu requires 2-step confirmation
      await pageA.getByTestId("account-menu-toggle").click();
      await pageA.getByTestId("wipe-vault-button").click();
      await expect(pageA.getByTestId("wipe-vault-confirm-panel")).toBeVisible();
      await pageA.getByTestId("wipe-vault-cancel-button").click();
      await expect(pageA.getByTestId("wipe-vault-confirm-panel")).toHaveCount(0);
      await expect(pageA.getByTestId("room-passphrase")).toBeVisible();

      // Audit Lobby topbar single-row & <= 10% viewport height across key viewports,
      // plus 844x390 landscape card fit and zero color emojis in DOM.
      await pageA.keyboard.press("Escape");
      for (const vp of [
        { name: "320x568", width: 320, height: 568 },
        { name: "390x844", width: 390, height: 844 },
        { name: "844x390", width: 844, height: 390 },
        { name: "1280x720", width: 1280, height: 720 },
      ]) {
        await pageA.setViewportSize({ width: vp.width, height: vp.height });
        await pageA.waitForTimeout(120);
        const lobbyAudit = await pageA.evaluate(() => {
          const topBar = document.querySelector(".top-bar") as HTMLElement;
          const topBarRect = topBar.getBoundingClientRect();
          const controls = Array.from(
            topBar.querySelectorAll<HTMLElement>("button, .brand-prompt"),
          ).filter((el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== "none" && r.width > 0 && r.height > 0;
          });
          const centers = controls.map(
            (el) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2,
          );
          const centerSpread =
            centers.length > 1 ? Math.max(...centers) - Math.min(...centers) : 0;
          const box = document.querySelector(".ds-terminal-box") as HTMLElement;
          const boxRect = box.getBoundingClientRect();
          const emojiMatches =
            (document.body.innerText ?? "").match(/\p{Extended_Pictographic}/gu) ??
            [];
          return {
            topBarHeight: Math.round(topBarRect.height),
            centerSpread: Math.round(centerSpread),
            boxBottomOverflow: Math.round(boxRect.bottom - window.innerHeight),
            emojiMatches,
          };
        });
        expect(
          lobbyAudit.topBarHeight,
          `[Lobby ${vp.name}] topBarHeight=${lobbyAudit.topBarHeight} > 10% of ${vp.height}`,
        ).toBeLessThanOrEqual(vp.height * 0.1);
        expect(
          lobbyAudit.centerSpread,
          `[Lobby ${vp.name}] topbar controls wrapped`,
        ).toBeLessThanOrEqual(6);
        expect(lobbyAudit.emojiMatches).toEqual([]);
        if (vp.name === "844x390") {
          expect(
            lobbyAudit.boxBottomOverflow,
            `[Lobby 844x390] card bottom overflowed by ${lobbyAudit.boxBottomOverflow}px`,
          ).toBeLessThanOrEqual(0);
        }
      }
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("auto-detects browser locale, switches 6 languages and system/dark/light theme live, and stores only non-sensitive preference keys", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const context = await browser.newContext({
      locale: "zh-CN",
      colorScheme: "light",
    });
    const page = await context.newPage();

    try {
      await page.goto(cluster.webOrigin);

      // 1. Auto-detected zh-CN language and system light color-scheme without writing localStorage
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await expect(page.locator("#auth-heading")).toHaveText("登录账号");

      const initialKeys = await page.evaluate(() =>
        Object.keys(window.localStorage),
      );
      expect(initialKeys).toEqual([]);

      // 1b. Auth topbar stays single-row and <= 10% viewport height across narrow & landscape viewports, with zero color emojis
      for (const vp of [
        { name: "320x568", width: 320, height: 568 },
        { name: "390x844", width: 390, height: 844 },
        { name: "844x390", width: 844, height: 390 },
        { name: "1280x720", width: 1280, height: 720 },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.waitForTimeout(80);
        const authTopBar = await page.evaluate(() => {
          const topBar = document.querySelector(".top-bar") as HTMLElement;
          const rect = topBar.getBoundingClientRect();
          const controls = Array.from(
            topBar.querySelectorAll<HTMLElement>("button, .brand-prompt"),
          ).filter((el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== "none" && r.width > 0 && r.height > 0;
          });
          const centers = controls.map(
            (el) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2,
          );
          const centerSpread =
            centers.length > 1 ? Math.max(...centers) - Math.min(...centers) : 0;
          const emojiMatches =
            (document.body.innerText ?? "").match(/\p{Extended_Pictographic}/gu) ??
            [];
          return {
            topBarHeight: Math.round(rect.height),
            centerSpread: Math.round(centerSpread),
            emojiMatches,
          };
        });
        expect(
          authTopBar.topBarHeight,
          `[Auth ${vp.name}] topBarHeight=${authTopBar.topBarHeight} > 10% of ${vp.height}`,
        ).toBeLessThanOrEqual(vp.height * 0.1);
        expect(
          authTopBar.centerSpread,
          `[Auth ${vp.name}] topbar wrapped`,
        ).toBeLessThanOrEqual(6);
        expect(authTopBar.emojiMatches).toEqual([]);
      }

      // 2. Open unified AccountMenu and switch theme: dark -> light -> system (plus live OS media query reaction)
      await page.getByTestId("account-menu-toggle").click();
      await expect(page.getByTestId("account-menu")).toBeVisible();

      await page.getByTestId("theme-mode-dark").click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

      await page.getByTestId("theme-mode-light").click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

      await page.getByTestId("theme-mode-system").click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

      // 3. Live 6-locale switching without reload
      const localeSelect = page.getByTestId("locale-select");

      await localeSelect.selectOption("ja");
      await expect(page.locator("html")).toHaveAttribute("lang", "ja");
      await expect(page.locator("#auth-heading")).toHaveText("ログイン");

      await localeSelect.selectOption("ko");
      await expect(page.locator("html")).toHaveAttribute("lang", "ko");
      await expect(page.locator("#auth-heading")).toHaveText("로그인");

      await localeSelect.selectOption("es");
      await expect(page.locator("html")).toHaveAttribute("lang", "es");
      await expect(page.locator("#auth-heading")).toHaveText("Iniciar sesión");

      await localeSelect.selectOption("zh-TW");
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
      await expect(page.locator("#auth-heading")).toHaveText("登入帳號");

      await localeSelect.selectOption("en");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.locator("#auth-heading")).toHaveText("Sign in");

      // 4. Verify localStorage holds exclusively non-sensitive UI preference enums
      const finalStorage = await page.evaluate(() => ({
        keys: Object.keys(window.localStorage).sort(),
        locale: window.localStorage.getItem("simpleim.locale"),
        theme: window.localStorage.getItem("simpleim.theme"),
      }));
      expect(finalStorage).toEqual({
        keys: ["simpleim.locale", "simpleim.theme"],
        locale: "en",
        theme: "system",
      });

      // 5. Verify dev-only preview page is strictly excluded from production apps/web/dist/
      const webDistDir = resolve(import.meta.dirname, "../apps/web/dist");
      const collectDistFiles = (dir: string): string[] => {
        const files: string[] = [];
        for (const entry of readdirSync(dir)) {
          const full = resolve(dir, entry);
          if (statSync(full).isDirectory()) {
            files.push(...collectDistFiles(full));
          } else {
            files.push(full);
          }
        }
        return files;
      };
      const distFiles = collectDistFiles(webDistDir);
      expect(
        distFiles.filter((f) => /preview/i.test(f)),
        "Production dist/ must not include dev-only preview artifacts",
      ).toEqual([]);
      for (const f of distFiles) {
        if (/\.(html|js|css)$/.test(f)) {
          const content = readFileSync(f, "utf8");
          expect(content).not.toContain("preview-section-palette");
        }
      }
    } finally {
      await context.close();
    }
  });

  test("persists encrypted room vault across page reload & default sign-out, tracks multi-room unread badges, and wipes cache on Wipe & Sign Out", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const alphaPassphrase = "persistent-alpha-group-2026";
    const betaPassphrase = "persistent-beta-group-2026";

    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      // 1. Register & join Alpha room with a local alias, paired with a live CLI peer
      await page.goto(cluster.webOrigin);
      await page.getByTestId("auth-tab-register").click();
      await page.getByTestId("auth-username").fill("persist_alice");
      await page.getByTestId("auth-display-name").fill("Persist Alice");
      await page.getByTestId("auth-password").fill("Password-Persist-123!");
      await page.getByTestId("auth-submit").click();

      await expect(page.getByTestId("room-passphrase")).toBeVisible();
      await page.getByTestId("room-passphrase").fill(alphaPassphrase);
      await page.getByTestId("room-alias").fill("研发核心群");
      await page.getByTestId("room-join-submit").click();

      await expect(page.getByTestId("connection-badge")).toHaveAttribute(
        "data-connection-state",
        "connected",
        { timeout: 25_000 },
      );

      const cliBob = await harness.call<{ peerId: string; username: string }>(
        "spawnCliPeer",
        {
          username: "cli_persist_bob",
          displayName: "Persist Bob CLI",
          password: "Password-PersistBob-123!",
          passphrase: alphaPassphrase,
        },
      );

      await expect(page.getByTestId("peer-list")).toContainText(
        "@cli_persist_bob",
        { timeout: 20_000 },
      );

      await page
        .getByTestId("chat-input")
        .fill("History message #1 from Alice before reload");
      await page.getByTestId("chat-send").click();

      await harness.call("cliSendChat", {
        peerId: cliBob.peerId,
        body: "History message #2 from CLI Bob before reload",
      });
      await expect(page.locator(".message-stream")).toContainText(
        "History message #2 from CLI Bob before reload",
      );

      // 2. Reload browser page -> auto-restores room & history WITHOUT re-entering passphrase, and reconnects P2P mesh!
      await page.reload();

      await expect(page.getByTestId("room-list-rail")).toContainText(
        "研发核心群",
        { timeout: 15_000 },
      );
      await expect(page.getByTestId("room-passphrase")).toHaveCount(0);
      await expect(page.locator(".message-stream")).toContainText(
        "History message #1 from Alice before reload",
      );
      await expect(page.locator(".message-stream")).toContainText(
        "History message #2 from CLI Bob before reload",
      );

      await expect(page.getByTestId("connection-badge")).toHaveAttribute(
        "data-connection-state",
        "connected",
        { timeout: 20_000 },
      );
      await expect(page.getByTestId("peer-list")).toContainText(
        "@cli_persist_bob",
        { timeout: 20_000 },
      );

      await harness.call("cliSendChat", {
        peerId: cliBob.peerId,
        body: "Post-reload live message #3 from CLI Bob",
      });
      await expect(page.locator(".message-stream")).toContainText(
        "Post-reload live message #3 from CLI Bob",
      );

      // 3. Join second room (Beta) from RoomListRail -> receive background message in Alpha -> unread badge increments
      await page.getByTestId("open-join-room-drawer").click();
      await page.getByTestId("rail-join-passphrase").fill(betaPassphrase);
      await page.getByTestId("rail-join-alias").fill("运维告警群");
      await page.getByTestId("rail-join-submit").click();

      await expect(page.getByTestId("room-list-rail")).toContainText(
        "运维告警群",
      );
      await expect(page.locator(".message-stream")).not.toContainText(
        "History message #1 from Alice before reload",
      );

      // CLI Bob sends message in Alpha while Alice is viewing Beta
      await harness.call("cliSendChat", {
        peerId: cliBob.peerId,
        body: "Background unread ping in Alpha room!",
      });

      await expect(page.getByTestId("room-unread-badge")).toHaveText("1", {
        timeout: 15_000,
      });

      // Click Alpha room in RoomListRail -> switches back, clears unread badge, displays new message
      await page
        .getByTestId("room-list-rail")
        .locator(".room-item-select", { hasText: "研发核心群" })
        .click();
      await expect(page.getByTestId("room-unread-badge")).toHaveCount(0);
      await expect(page.locator(".message-stream")).toContainText(
        "Background unread ping in Alpha room!",
      );

      // 4. Default Sign Out (inside More menu) preserves encrypted local RoomVault -> signing back in restores both rooms + history!
      await page.getByTestId("room-more-menu-toggle").click();
      await page.getByTestId("sign-out-button").click();
      await expect(page.getByTestId("auth-username")).toBeVisible();

      await page.getByTestId("auth-username").fill("persist_alice");
      await page.getByTestId("auth-password").fill("Password-Persist-123!");
      await page.getByTestId("auth-submit").click();

      await expect(page.getByTestId("room-list-rail")).toContainText(
        "研发核心群",
        { timeout: 15_000 },
      );
      await expect(page.getByTestId("room-list-rail")).toContainText(
        "运维告警群",
      );
      await expect(page.locator(".message-stream")).toContainText(
        "Background unread ping in Alpha room!",
      );

      // Zero secrets in localStorage / sessionStorage while vault is populated
      const storageAudit = await page.evaluate(() => ({
        localStorageKeys: Object.keys(window.localStorage),
        sessionStorageKeys: Object.keys(window.sessionStorage),
      }));
      expect(storageAudit.localStorageKeys).toEqual([]);
      expect(storageAudit.sessionStorageKeys).toEqual([]);

      // 5. Explicit "Wipe & Sign Out" requires 2-step confirmation inside More menu
      await page.getByTestId("room-more-menu-toggle").click();
      await page.getByTestId("wipe-vault-button").click();
      await expect(page.getByTestId("wipe-vault-confirm-panel")).toBeVisible();
      // Canceling confirmation keeps session & local vault intact
      await page.getByTestId("wipe-vault-cancel-button").click();
      await expect(page.getByTestId("wipe-vault-confirm-panel")).toHaveCount(0);
      await expect(page.getByTestId("room-list-rail")).toBeVisible();

      // Confirming wipe clears RoomVault -> next login starts fresh on JoinRoomScreen
      await page.getByTestId("wipe-vault-button").click();
      await page.getByTestId("wipe-vault-confirm-button").click();
      await expect(page.getByTestId("auth-username")).toBeVisible();

      await page.getByTestId("auth-username").fill("persist_alice");
      await page.getByTestId("auth-password").fill("Password-Persist-123!");
      await page.getByTestId("auth-submit").click();

      await expect(page.getByTestId("room-passphrase")).toBeVisible();
      await expect(page.getByTestId("room-list-rail")).toHaveCount(0);

      // 6. Final server SQLite & log zero-knowledge audit
      const sqliteAudit = await harness.call<{
        tables: string[];
        leaked: string[];
      }>("auditSqlite", {
        forbiddenStrings: [
          alphaPassphrase,
          betaPassphrase,
          "研发核心群",
          "运维告警群",
          "Background unread ping in Alpha room!",
        ],
      });
      expect(sqliteAudit.tables).toEqual([
        "schema_migrations",
        "sessions",
        "users",
      ]);
      expect(sqliteAudit.leaked).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("delivers E2EE offline chat messages and multi-chunk files asynchronously via Blind Ephemeral Relay when peers are never online simultaneously", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const offlinePassphrase = "async-blind-ephemeral-relay-2026-发完即走";
    const offlineMessage =
      "Offline E2EE handover: sender closed browser before receiver joined!";
    const retriedOfflineMessage =
      "Outbox retry E2EE memo: recovered after transient relay outage!";
    // 3 chunks (2 * 64 KiB + tail = 160 KiB + 333 B)
    const offlineFileBuffer = makeDeterministicBuffer(160 * 1024 + 333, 0x3c);
    const expectedOfflineSha = sha256HexNode(offlineFileBuffer);

    // Phase 1: Sender joins alone, sends chat + multi-chunk file, waits for encrypted relay cache, then closes browser completely!
    const contextSender = await browser.newContext({ acceptDownloads: true });
    const pageSender = await contextSender.newPage();
    try {
      await registerAndJoinRoomOnWeb({
        page: pageSender,
        webOrigin: cluster.webOrigin,
        username: "offline_sender",
        displayName: "Offline Sender",
        password: "Password-OfflineSender-123!",
        passphrase: offlinePassphrase,
      });

      await expect(pageSender.getByTestId("peer-list-empty")).toBeVisible();

      await pageSender.getByTestId("chat-input").fill(offlineMessage);
      await pageSender.getByTestId("chat-send").click();
      const firstSentEntry = pageSender
        .locator(".msg-entry-self", { hasText: offlineMessage });
      await expect(firstSentEntry).toBeVisible();
      await expect(firstSentEntry).toHaveAttribute(
        "data-delivery-status",
        "relayed",
        { timeout: 15_000 },
      );

      // Simulate transient relay outage -> send a second message -> verify failed state + manual Retry button -> recover to relayed!
      await pageSender.route("**/api/v1/relay/*/envelopes/*", async (route) => {
        if (route.request().method() === "PUT") {
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: { code: "internal_error", message: "Simulated relay outage" },
            }),
          });
          return;
        }
        await route.continue();
      });

      await pageSender.getByTestId("chat-input").fill(retriedOfflineMessage);
      await pageSender.getByTestId("chat-send").click();
      const retriedEntry = pageSender
        .locator(".msg-entry-self", { hasText: retriedOfflineMessage });
      await expect(retriedEntry).toBeVisible();
      await expect(retriedEntry).toHaveAttribute(
        "data-delivery-status",
        "failed",
        { timeout: 15_000 },
      );
      await expect(retriedEntry.getByTestId("msg-retry-button")).toBeVisible();

      // Restore relay reachability and click Retry button -> transitions atomically to relayed!
      await pageSender.unroute("**/api/v1/relay/*/envelopes/*");
      await retriedEntry.getByTestId("msg-retry-button").click();
      await expect(retriedEntry).toHaveAttribute(
        "data-delivery-status",
        "relayed",
        { timeout: 15_000 },
      );

      await pageSender.getByTestId("file-input").setInputFiles({
        name: "offline-handover.bin",
        mimeType: "application/octet-stream",
        buffer: offlineFileBuffer,
      });
      await expect(pageSender.getByTestId("staged-attachments")).toContainText(
        "offline-handover.bin",
      );
      await pageSender.getByTestId("chat-send").click();

      const senderInlineFileCard = pageSender
        .locator(".message-stream")
        .locator('[data-testid="msg-file-card"]', {
          hasText: "offline-handover.bin",
        });
      await expect(senderInlineFileCard).toHaveAttribute(
        "data-transfer-status",
        "seeding",
      );

      const senderFileCard = pageSender
        .getByTestId("file-list")
        .locator(".file-card", { hasText: "offline-handover.bin" });
      await expect(senderFileCard).toHaveAttribute(
        "data-transfer-status",
        "seeding",
      );
      await expect(senderFileCard).toHaveAttribute(
        "data-relay-state",
        "cached",
        { timeout: 25_000 },
      );
      await expect(senderFileCard.getByTestId("file-relay-badge")).toBeVisible();
    } finally {
      // Completely close Sender's browser context so 0 peers remain online in the room!
      await contextSender.close();
    }

    // Phase 2: Late Web Receiver joins with 0 online peers, automatically receives offline chat & file manifest, and downloads verified file!
    const contextReceiver = await browser.newContext({ acceptDownloads: true });
    const pageReceiver = await contextReceiver.newPage();
    try {
      await registerAndJoinRoomOnWeb({
        page: pageReceiver,
        webOrigin: cluster.webOrigin,
        username: "offline_receiver",
        displayName: "Offline Receiver",
        password: "Password-OfflineReceiver-123!",
        passphrase: offlinePassphrase,
      });

      await expect(pageReceiver.getByTestId("peer-list-empty")).toBeVisible();

      await expect(pageReceiver.locator(".message-stream")).toContainText(
        offlineMessage,
        { timeout: 20_000 },
      );
      await expect(pageReceiver.locator(".message-stream")).toContainText(
        retriedOfflineMessage,
        { timeout: 20_000 },
      );

      const receiverFileCard = pageReceiver
        .getByTestId("file-list")
        .locator(".file-card", { hasText: "offline-handover.bin" });
      await expect(receiverFileCard).toBeVisible({ timeout: 20_000 });
      await expect(receiverFileCard).toHaveAttribute(
        "data-relay-state",
        "cached",
      );

      await receiverFileCard.getByTestId("file-download-button").click();
      await expect(receiverFileCard).toHaveAttribute(
        "data-transfer-status",
        "seeding",
        { timeout: 25_000 },
      );

      const downloadPromise = pageReceiver.waitForEvent("download");
      await receiverFileCard.getByTestId("file-save-button").click();
      const browserDownload = await downloadPromise;
      expect(browserDownload.suggestedFilename()).toBe("offline-handover.bin");
      const downloadedPath = await browserDownload.path();
      expect(downloadedPath).toBeTruthy();
      const downloadedBytes = await readFile(downloadedPath!);
      expect(downloadedBytes.byteLength).toBe(offlineFileBuffer.byteLength);
      expect(sha256HexNode(downloadedBytes)).toBe(expectedOfflineSha);
    } finally {
      // Close Web Receiver too before testing late CLI joiner!
      await contextReceiver.close();
    }

    // Phase 3: Late CLI peer joins with 0 online peers and also pulls offline chat + verified multi-chunk file from Blind Relay!
    const cliLate = await harness.call<{ peerId: string; username: string }>(
      "spawnCliPeer",
      {
        username: "cli_late_reader",
        displayName: "Late CLI Reader",
        password: "Password-LateCli-123!",
        passphrase: offlinePassphrase,
      },
    );

    let lateFileId = "";
    await expect
      .poll(
        async () => {
          const st = await harness.call<CliStateSnapshot>("getCliState", {
            peerId: cliLate.peerId,
          });
          const hasMsg = st.messages.some((m) =>
            m.body.includes(offlineMessage),
          );
          const fileEntry = st.files.find(
            (f) => f.fileName === "offline-handover.bin",
          );
          if (fileEntry) {
            lateFileId = fileEntry.fileId;
          }
          return hasMsg && Boolean(fileEntry) && st.verifiedPeers.length === 0;
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    const cliLateDownloaded = await harness.call<{
      finalPath: string;
      byteLength: number;
      diskSha256: string;
    }>("cliDownloadFile", {
      peerId: cliLate.peerId,
      fileId: lateFileId,
    });
    expect(cliLateDownloaded.byteLength).toBe(offlineFileBuffer.byteLength);
    expect(cliLateDownloaded.diskSha256).toBe(expectedOfflineSha);

    // Phase 4: Verify SQLite still holds strictly 3 tables and zero secrets / filenames / chat text!
    const sqliteAudit = await harness.call<{
      tables: string[];
      leaked: string[];
    }>("auditSqlite", {
      forbiddenStrings: [
        offlinePassphrase,
        offlineMessage,
        retriedOfflineMessage,
        "offline-handover.bin",
        "Password-OfflineSender-123!",
        "Password-OfflineReceiver-123!",
      ],
    });
    expect(sqliteAudit.tables).toEqual([
      "schema_migrations",
      "sessions",
      "users",
    ]);
    expect(sqliteAudit.leaked).toEqual([]);
  });

  test("mobile iOS-sized viewport scrolls smoothly to earliest messages, prevents input auto-zoom, and keeps scroll position when remote messages arrive", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const passphrase = "mobile-ios-scroll-regression-2026";
    const cliPeer = await harness.call<{ peerId: string; username: string }>(
      "spawnCliPeer",
      {
        username: "mobile_cli_peer",
        displayName: "MobileCLILongDisplayNameThirty2!",
        password: "Password-MobileCli-123!",
        passphrase,
      },
    );

    // Pre-populate 32 messages from CLI peer so the transcript overflows mobile viewport substantially
    for (let i = 1; i <= 32; i++) {
      await harness.call("cliSendChat", {
        peerId: cliPeer.peerId,
        body: `History entry #${i}: checking mobile upward scroll reachability`,
      });
    }

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();

    try {
      // Issue #45: audit real >= 44x44 touch hit targets on Auth topbar, Lobby topbar,
      // Room topbar, composer dock, and open More menu (.ds-menu-item) under pointer: coarse
      await page.goto(cluster.webOrigin);
      await expect(page.getByTestId("auth-tab-register")).toBeVisible();
      await auditCoarseTouchTargets(page, ".top-bar button", "Auth topbar", 1);

      await page.getByTestId("auth-tab-register").click();
      await page.getByTestId("auth-username").fill("mobile_ios_user");
      await page.getByTestId("auth-display-name").fill("iOS Tester");
      await page.getByTestId("auth-password").fill("Password-IosTester-123!");
      await page.getByTestId("auth-submit").click();

      await expect(page.getByTestId("room-passphrase")).toBeVisible();
      await auditCoarseTouchTargets(page, ".top-bar button", "Lobby topbar", 1);

      await page.getByTestId("room-passphrase").fill(passphrase);
      await page.getByTestId("room-join-submit").click();
      await expect(page.getByTestId("connection-badge")).toHaveAttribute(
        "data-connection-state",
        "connected",
        { timeout: 25_000 },
      );

      await expect(page.locator(".message-stream")).toContainText(
        "History entry #32:",
        { timeout: 25_000 },
      );

      // Verify mobile layout constraints:
      // 1) .room-shell stays locked at scrollTop 0 and does not overflow viewport
      // 2) .message-stream has real vertical overflow and starts scrolled to bottom
      // 3) textarea font-size is 16px to prevent iOS Safari focus auto-zoom
      // 4) top-bar is compact on mobile (< 150px)
      const initialLayout = await page.evaluate(() => {
        const shell = document.querySelector(".room-shell") as HTMLElement;
        const stream = document.querySelector(".message-stream") as HTMLElement;
        const topBar = document.querySelector(".top-bar") as HTMLElement;
        const input = document.querySelector(
          "[data-testid='chat-input']",
        ) as HTMLElement;
        return {
          shellScrollTop: shell.scrollTop,
          shellHeight: Math.round(shell.getBoundingClientRect().height),
          topBarHeight: Math.round(topBar.getBoundingClientRect().height),
          streamClientH: stream.clientHeight,
          streamScrollH: stream.scrollHeight,
          streamScrollTop: stream.scrollTop,
          streamMinHeight: getComputedStyle(stream).minHeight,
          inputFontSize: getComputedStyle(input).fontSize,
        };
      });
      expect(initialLayout.shellScrollTop).toBe(0);
      expect(initialLayout.shellHeight).toBeLessThanOrEqual(844);
      expect(initialLayout.topBarHeight).toBeLessThanOrEqual(52);
      expect(initialLayout.streamScrollH).toBeGreaterThan(
        initialLayout.streamClientH + 400,
      );
      expect(initialLayout.streamScrollTop).toBeGreaterThan(200);
      expect(initialLayout.streamMinHeight).toBe("0px");
      expect(initialLayout.inputFontSize).toBe("16px");

      // Issue #41 + #45: real ::after + elementFromPoint >= 44x44 touch hit-target audit
      await auditCoarseTouchTargets(
        page,
        ".top-bar button, .composer-dock button",
        "Room topbar & composer",
        5,
      );

      // Open More menu and audit .ds-menu-item real hit targets >= 44x44
      await page.getByTestId("room-more-menu-toggle").click();
      await expect(page.getByTestId("room-more-menu")).toBeVisible();
      await auditCoarseTouchTargets(
        page,
        '[data-testid="room-more-menu"] .ds-menu-item',
        "Room More menu items",
        3,
      );
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("room-more-menu")).toHaveCount(0);

      // Audit long 32-char peer header row alignment, hidden runtime tag on <= 480px, and zero emojis
      const headerAudit = await page.evaluate(() => {
        const msgHeader = document.querySelector(
          ".msg-entry:not(.msg-entry-compact) .msg-header",
        ) as HTMLElement | null;
        let replyOnSameRow = true;
        let runtimeTagHidden = true;
        if (msgHeader) {
          const author = msgHeader.querySelector(
            ".msg-author-line",
          ) as HTMLElement | null;
          const reply = msgHeader.querySelector(
            ".msg-reply-trigger",
          ) as HTMLElement | null;
          const runtimeTag = msgHeader.querySelector(
            ".msg-runtime-tag",
          ) as HTMLElement | null;
          if (author && reply) {
            const ar = author.getBoundingClientRect();
            const rr = reply.getBoundingClientRect();
            replyOnSameRow =
              Math.abs(ar.top + ar.height / 2 - (rr.top + rr.height / 2)) <= 8;
          }
          if (runtimeTag) {
            runtimeTagHidden = getComputedStyle(runtimeTag).display === "none";
          }
        }
        const emojiMatches =
          (document.body.innerText ?? "").match(/\p{Extended_Pictographic}/gu) ??
          [];
        return { replyOnSameRow, runtimeTagHidden, emojiMatches };
      });
      expect(headerAudit.replyOnSameRow).toBe(true);
      expect(headerAudit.runtimeTagHidden).toBe(true);
      expect(headerAudit.emojiMatches).toEqual([]);

      // Scroll all the way up to message #1 inside .message-stream
      await page.evaluate(() => {
        const stream = document.querySelector(".message-stream") as HTMLElement;
        stream.scrollTop = 0;
        stream.dispatchEvent(new Event("scroll"));
      });

      await expect(page.getByTestId("jump-to-latest-button")).toBeVisible();

      // Verify IM timeline dividers, floating scroll date pill, compact short-burst grouping,
      // and tap-to-reveal full YYYY-MM-DD HH:MM:SS timestamp drawer on mobile!
      const floatingPill = page.getByTestId("floating-date-pill");
      await expect(floatingPill).toHaveAttribute("data-visible", "true");
      await expect(floatingPill).toContainText(/\d{2}-\d{2}/);

      const firstDivider = page.getByTestId("msg-time-divider").first();
      await expect(firstDivider).toBeVisible();
      await expect(firstDivider).toHaveAttribute("data-divider-kind", "day");
      await expect(firstDivider).toContainText(/\d{2}:\d{2}/);

      // Compact burst message #2 has no permanent timestamp drawer at rest
      const secondEntry = page.locator(".msg-entry").nth(1);
      await expect(secondEntry).toHaveAttribute("data-compact", "true");
      await expect(secondEntry).toHaveAttribute("data-time-expanded", "false");
      await expect(page.getByTestId("msg-time-drawer")).toHaveCount(0);

      // Tapping message #2 expands full YYYY-MM-DD HH:MM:SS timestamp drawer; tapping again collapses
      await secondEntry.click();
      await expect(secondEntry).toHaveAttribute("data-time-expanded", "true");
      const timeDrawer = secondEntry.getByTestId("msg-time-drawer");
      await expect(timeDrawer).toBeVisible();
      await expect(timeDrawer).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
      await expect(timeDrawer.locator(".msg-reply-trigger")).toBeVisible();

      await secondEntry.click();
      await expect(secondEntry).toHaveAttribute("data-time-expanded", "false");
      await expect(page.getByTestId("msg-time-drawer")).toHaveCount(0);

      // Floating scroll date pill auto-fades out after scrolling stops
      await expect(floatingPill).toHaveAttribute("data-visible", "false", {
        timeout: 4_000,
      });

      const topVisibility = await page.evaluate(() => {
        const stream = document.querySelector(".message-stream") as HTMLElement;
        const shell = document.querySelector(".room-shell") as HTMLElement;
        const firstEntry = document.querySelector(".msg-entry") as HTMLElement;
        const streamRect = stream.getBoundingClientRect();
        const firstRect = firstEntry.getBoundingClientRect();
        return {
          shellScrollTop: shell.scrollTop,
          streamScrollTop: stream.scrollTop,
          firstText: firstEntry.textContent ?? "",
          firstVisibleInStream:
            firstRect.top >= streamRect.top - 2 &&
            firstRect.bottom <= streamRect.bottom + 2,
        };
      });
      expect(topVisibility.shellScrollTop).toBe(0);
      expect(topVisibility.streamScrollTop).toBe(0);
      expect(topVisibility.firstText).toContain("History entry #1:");
      expect(topVisibility.firstVisibleInStream).toBe(true);

      // While user is reading message #1 at the top, CLI sends a new remote message #33 ->
      // transcript MUST NOT yank scrollTop back to bottom!
      await harness.call("cliSendChat", {
        peerId: cliPeer.peerId,
        body: "Live remote entry #33 while reading top!",
      });
      await expect(page.locator(".message-stream")).toContainText(
        "Live remote entry #33 while reading top!",
        { timeout: 15_000 },
      );

      const afterRemoteScrollTop = await page.evaluate(
        () => (document.querySelector(".message-stream") as HTMLElement).scrollTop,
      );
      expect(afterRemoteScrollTop).toBe(0);
      await expect(page.getByTestId("jump-to-latest-button")).toBeVisible();

      // Mobile drawer backdrop closes left room drawer on tap, and Escape closes right side drawer
      await page.getByTestId("rooms-drawer-toggle").click();
      await expect(page.getByTestId("drawer-backdrop")).toBeVisible();
      await page.getByTestId("drawer-backdrop").click({ position: { x: 360, y: 400 } });
      await expect(page.getByTestId("drawer-backdrop")).toHaveCount(0);

      await page.getByTestId("sidebar-drawer-toggle").click();
      await expect(page.getByTestId("drawer-backdrop")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("drawer-backdrop")).toHaveCount(0);

      // Reply to message #1, verify right-aligned self bubble vs left-aligned peer bubble,
      // and click quote jump button to scroll back to & highlight message #1!
      await page.locator(".msg-entry").first().locator(".msg-reply-trigger").click();
      // On coarse-pointer touch devices, pressing Enter inserts a newline instead of sending!
      await page.getByTestId("chat-input").focus();
      await page.keyboard.type("Jumping back");
      await page.keyboard.press("Enter");
      await page.keyboard.type("to entry #1!");
      await expect(page.getByTestId("chat-input")).toHaveValue(
        "Jumping back\nto entry #1!",
      );
      await page.getByTestId("chat-send").click();

      const selfReplyEntry = page.locator(".msg-entry-self", {
        hasText: "Jumping back",
      });
      await expect(selfReplyEntry).toBeVisible();

      const bubbleAlignment = await page.evaluate(() => {
        const peer = document.querySelector(".msg-entry-peer") as HTMLElement;
        const self = document.querySelector(".msg-entry-self") as HTMLElement;
        const selfName = self.querySelector(".msg-author-name") as HTMLElement;
        return {
          peerLeft: Math.round(peer.getBoundingClientRect().left),
          selfRight: Math.round(self.getBoundingClientRect().right),
          peerRight: Math.round(peer.getBoundingClientRect().right),
          selfNameTruncated: selfName.scrollWidth > selfName.clientWidth + 1,
        };
      });
      expect(bubbleAlignment.selfRight).toBeGreaterThan(bubbleAlignment.peerRight);
      expect(
        bubbleAlignment.selfNameTruncated,
        "Self author name ('you') must never truncate on 390px viewport",
      ).toBe(false);

      // Briefly verify > 480px viewport (520x844): even with a 32-char peer display name,
      // runtime tag ('CLI') renders completely unclipped (never sliced in half)
      await page.setViewportSize({ width: 520, height: 844 });
      await page.waitForTimeout(100);
      const midWidthTagAudit = await page.evaluate(() => {
        const headers = Array.from(
          document.querySelectorAll<HTMLElement>(
            ".msg-entry:not(.msg-entry-compact) .msg-header",
          ),
        );
        return headers.map((h) => {
          const hr = h.getBoundingClientRect();
          const tag = h.querySelector(".msg-runtime-tag") as HTMLElement | null;
          if (!tag) return { visible: false, clipped: false };
          const tr = tag.getBoundingClientRect();
          return {
            visible: tr.width > 0 && getComputedStyle(tag).display !== "none",
            clipped:
              tag.scrollWidth > tag.clientWidth + 1 ||
              tr.right > hr.right + 1 ||
              tr.left < hr.left - 1,
          };
        });
      });
      expect(midWidthTagAudit.length).toBeGreaterThan(0);
      expect(midWidthTagAudit.every((t) => t.visible && !t.clipped)).toBe(true);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);

      await selfReplyEntry.getByTestId("msg-quote-jump").click();
      await expect(page.locator(".msg-entry").first()).toHaveAttribute(
        "data-highlighted",
        "true",
      );

      // Clicking "Latest" jumps cleanly to the bottom and hides the button
      await page.getByTestId("jump-to-latest-button").click();
      await expect(page.getByTestId("jump-to-latest-button")).toHaveCount(0);

      const bottomMetrics = await page.evaluate(() => {
        const stream = document.querySelector(".message-stream") as HTMLElement;
        return {
          distanceFromBottom:
            stream.scrollHeight - stream.scrollTop - stream.clientHeight,
          shellScrollTop: (document.querySelector(".room-shell") as HTMLElement)
            .scrollTop,
        };
      });
      expect(bottomMetrics.shellScrollTop).toBe(0);
      expect(bottomMetrics.distanceFromBottom).toBeLessThanOrEqual(4);
    } finally {
      await context.close();
    }
  });

  test("enforces 6-viewport responsive constraints, inert closed drawers with focus management, ultrawide alignment, and document title unread count", async ({
    browser,
  }) => {
    const cluster = await harness.call<{
      webOrigin: string;
      apiUrl: string;
      sqlitePath: string;
    }>("startCluster");

    const room1Passphrase = "responsive-audit-room-one-2026";
    const room2Passphrase = "responsive-audit-room-two-2026";

    const contextAlice = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });
    const contextBob = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });
    const pageAlice = await contextAlice.newPage();
    const pageBob = await contextBob.newPage();

    try {
      // Verify AuthScreen & JoinRoomScreen headers wrap cleanly without horizontal overflow at 320x568
      await pageAlice.setViewportSize({ width: 320, height: 568 });
      await pageAlice.goto(cluster.webOrigin);
      await expect(pageAlice.getByTestId("auth-tab-register")).toBeVisible();
      expect(
        await pageAlice.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(320);

      await pageAlice.getByTestId("auth-tab-register").click();
      await pageAlice.getByTestId("auth-username").fill("resp_alice");
      await pageAlice.getByTestId("auth-display-name").fill("Resp Alice");
      await pageAlice.getByTestId("auth-password").fill("Password-RespAlice-123!");
      await pageAlice.getByTestId("auth-submit").click();
      await expect(pageAlice.getByTestId("room-passphrase")).toBeVisible();
      expect(
        await pageAlice.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(320);

      // Return Alice to 1280x720 and join Room 1 alongside Bob
      await pageAlice.setViewportSize({ width: 1280, height: 720 });
      await pageAlice.getByTestId("room-passphrase").fill(room1Passphrase);
      await pageAlice.getByTestId("room-join-submit").click();
      await expect(pageAlice.getByTestId("connection-badge")).toHaveAttribute(
        "data-connection-state",
        "connected",
        { timeout: 25_000 },
      );

      await registerAndJoinRoomOnWeb({
        page: pageBob,
        webOrigin: cluster.webOrigin,
        username: "resp_bob_wonderland",
        displayName: "Bob 研发负责人",
        password: "Password-RespBob-123!",
        passphrase: room1Passphrase,
      });

      await expect(pageAlice.getByTestId("peer-list")).toContainText(
        "@resp_bob",
        { timeout: 20_000 },
      );

      // First incoming remote message in an empty room must trigger the dedicated polite SR announcer
      await pageBob
        .getByTestId("chat-input")
        .fill("First live arrival in empty room");
      await pageBob.getByTestId("chat-send").click();
      await expect(
        pageAlice.locator('.transcript-scroll-host .sr-only[aria-live="polite"]'),
      ).toContainText("First live arrival in empty room", { timeout: 15_000 });

      // Give Room 1 a long alias to stress narrow-viewport topbar truncation, and verify Rename Cancel + Escape
      const renameBtn = pageAlice
        .locator('[data-testid^="room-rename-"]')
        .first();
      await renameBtn.click();
      await expect(pageAlice.getByTestId("room-alias-input")).toBeVisible();
      await pageAlice.getByTestId("room-alias-input").fill("Temporary Cancelled");
      await pageAlice.getByTestId("room-alias-cancel").click();
      await expect(pageAlice.getByTestId("room-alias-input")).toHaveCount(0);

      await renameBtn.click();
      await pageAlice.getByTestId("room-alias-input").fill("Escape Cancelled");
      await pageAlice.getByTestId("room-alias-input").press("Escape");
      await expect(pageAlice.getByTestId("room-alias-input")).toHaveCount(0);

      await renameBtn.click();
      await pageAlice
        .getByTestId("room-alias-input")
        .fill("Production Incident War Room");
      await pageAlice.getByTestId("room-alias-save").click();
      await expect(pageAlice.locator(".room-chip-title")).toContainText(
        "Production Incident War Room",
      );

      // Join Room 2 so Alice has multiple rooms + unread badge + background document.title update
      await pageAlice.getByTestId("open-join-room-drawer").click();
      await pageAlice.getByTestId("rail-join-passphrase").fill(room2Passphrase);
      await pageAlice.getByTestId("rail-join-alias").fill("Secondary Ops");
      await pageAlice.getByTestId("rail-join-submit").click();
      await expect(pageAlice.locator(".room-chip-title")).toContainText(
        "Secondary Ops",
      );

      // Issue #45: In Room 2 (zero verified peers), Alice sends a self message so the
      // relayed ("Cached" / "已暂存") semantic Tag renders directly inside .msg-entry-self,
      // then audit real rendered WCAG AA contrast (>= 4.5:1) in BOTH dark & light themes
      // including hovered interactive states.
      await pageAlice
        .getByTestId("chat-input")
        .fill("Offline cached self message for contrast audit");
      await pageAlice.getByTestId("chat-send").click();
      await expect(
        pageAlice.locator('.msg-entry-self[data-delivery-status="relayed"]'),
      ).toBeVisible({ timeout: 15_000 });

      await auditRenderedContrast(pageAlice, "Room 2 self-relayed (dark)");
      // Open More menu & hover a menu item in dark theme
      await pageAlice.getByTestId("room-more-menu-toggle").click();
      await expect(pageAlice.getByTestId("room-more-menu")).toBeVisible();
      await pageAlice.getByTestId("leave-room-button").hover();
      await auditRenderedContrast(pageAlice, "Room 2 menu hovered (dark)");

      // Switch to Light theme and re-audit rendered contrast + hovered states
      await pageAlice.getByTestId("theme-mode-light").click();
      await expect(pageAlice.locator("html")).toHaveAttribute("data-theme", "light");
      await pageAlice.getByTestId("leave-room-button").hover();
      await auditRenderedContrast(pageAlice, "Room 2 menu hovered (light)");
      await pageAlice.keyboard.press("Escape");
      await expect(pageAlice.getByTestId("room-more-menu")).toHaveCount(0);
      await pageAlice
        .getByTestId("room-list-rail")
        .locator(".room-item", { hasText: "Production Incident War Room" })
        .hover();
      await auditRenderedContrast(pageAlice, "Room 2 self-relayed + hover (light)");

      // Restore Dark theme for the remaining responsive assertions
      await pageAlice.getByTestId("room-more-menu-toggle").click();
      await pageAlice.getByTestId("theme-mode-dark").click();
      await expect(pageAlice.locator("html")).toHaveAttribute("data-theme", "dark");
      await pageAlice.keyboard.press("Escape");
      await expect(pageAlice.getByTestId("room-more-menu")).toHaveCount(0);

      const room1Item = pageAlice
        .getByTestId("room-list-rail")
        .locator(".room-item", { hasText: "Production Incident War Room" });

      // Bob sends a Markdown message in Room 1 while Alice is viewing Room 2
      await pageBob
        .getByTestId("chat-input")
        .fill(
          "**Alert**: inspect `deploy.sh` and [runbook](https://example.com/ops)",
        );
      await pageBob.getByTestId("chat-send").click();

      // Verify Markdown syntax is stripped in room-list preview AND unread updates document.title
      await expect(room1Item.locator(".room-item-preview")).toContainText(
        "Alert: inspect deploy.sh and runbook",
        { timeout: 15_000 },
      );
      const room1Preview =
        (await room1Item.locator(".room-item-preview").textContent()) ?? "";
      expect(room1Preview).not.toContain("**");
      expect(room1Preview).not.toContain("`");
      await expect
        .poll(async () => pageAlice.title(), { timeout: 10_000 })
        .toMatch(/^\(1\) /);

      // Bob also shares a file -> unread increments to (2)
      const auditFile = makeDeterministicBuffer(12_345, 0x42);
      await pageBob.getByTestId("file-input").setInputFiles({
        name: "audit-bundle.bin",
        mimeType: "application/octet-stream",
        buffer: auditFile,
      });
      await pageBob.getByTestId("chat-send").click();

      await expect
        .poll(async () => pageAlice.title(), { timeout: 15_000 })
        .toMatch(/^\(2\) /);

      // Switch to Room 1 -> clears unread badge & restores clean document.title
      await room1Item.locator(".room-item-select").click();

      await expect(pageAlice.locator(".message-stream")).toContainText(
        "Alert: inspect deploy.sh and runbook",
      );
      await expect
        .poll(async () => pageAlice.title(), { timeout: 5_000 })
        .not.toMatch(/^\(\d+\)/);

      // Alice sends a message in Room 1 so both peer (left) and self (right) bubbles are present
      await pageAlice
        .getByTestId("chat-input")
        .fill("Acknowledged from Alice on responsive audit!");
      await pageAlice.getByTestId("chat-send").click();
      await expect(pageAlice.locator(".msg-entry-self")).toContainText(
        "Acknowledged from Alice on responsive audit!",
      );

      // Issue #45: audit rendered contrast on Room 1 (with peer + self bubbles, hovered message
      // revealing Reply button, and file card) in BOTH dark and light themes
      await pageAlice.locator(".msg-entry-peer").first().hover();
      await auditRenderedContrast(pageAlice, "Room 1 peer+self hovered (dark)");
      await pageAlice.getByTestId("room-more-menu-toggle").click();
      await pageAlice.getByTestId("theme-mode-light").click();
      await pageAlice.keyboard.press("Escape");
      await pageAlice.locator(".msg-entry-self").first().hover();
      await auditRenderedContrast(pageAlice, "Room 1 peer+self hovered (light)");
      await pageAlice.getByTestId("room-more-menu-toggle").click();
      await pageAlice.getByTestId("theme-mode-dark").click();
      await pageAlice.keyboard.press("Escape");

      // Audit all 6 target viewports required by Issue #37
      const viewports = [
        {
          name: "320x568",
          width: 320,
          height: 568,
          railOverlay: true,
          sidebarOverlay: true,
          expectCompactFooterHidden: true,
        },
        {
          name: "390x844",
          width: 390,
          height: 844,
          railOverlay: true,
          sidebarOverlay: true,
          expectCompactFooterHidden: true,
        },
        {
          name: "844x390",
          width: 844,
          height: 390,
          railOverlay: true,
          sidebarOverlay: true,
          expectCompactFooterHidden: true,
        },
        {
          name: "1024x768",
          width: 1024,
          height: 768,
          railOverlay: false,
          sidebarOverlay: true,
          expectCompactFooterHidden: false,
        },
        {
          name: "1280x720",
          width: 1280,
          height: 720,
          railOverlay: false,
          sidebarOverlay: false,
          expectCompactFooterHidden: false,
        },
        {
          name: "2560x1080",
          width: 2560,
          height: 1080,
          railOverlay: false,
          sidebarOverlay: false,
          expectCompactFooterHidden: false,
        },
      ] as const;

      for (const vp of viewports) {
        await pageAlice.setViewportSize({ width: vp.width, height: vp.height });
        // Allow media-query change listeners & CSS transitions to settle
        await pageAlice.waitForTimeout(260);

        const metrics = await pageAlice.evaluate(() => {
          const topBar = document.querySelector(".top-bar") as HTMLElement;
          const topBarRect = topBar.getBoundingClientRect();
          const visibleTopControls = Array.from(
            topBar.querySelectorAll<HTMLElement>("button, .room-chip"),
          ).filter((el) => {
            const style = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              r.width > 0 &&
              r.height > 0
            );
          });
          const controlCenters = visibleTopControls.map((el) => {
            const r = el.getBoundingClientRect();
            return r.top + r.height / 2;
          });
          const centerSpread =
            controlCenters.length > 1
              ? Math.max(...controlCenters) - Math.min(...controlCenters)
              : 0;

          const countFocusableInside = (root: HTMLElement): number => {
            if (root.inert || getComputedStyle(root).visibility === "hidden") {
              return 0;
            }
            const candidates = root.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            return Array.from(candidates).filter((el) => {
              const s = getComputedStyle(el);
              return s.display !== "none" && s.visibility !== "hidden";
            }).length;
          };

          const rail = document.getElementById("room-list-rail") as HTMLElement;
          const sidebar = document.getElementById("room-sidebar") as HTMLElement;
          const railStyle = getComputedStyle(rail);
          const sidebarStyle = getComputedStyle(sidebar);

          const streamInner = document.querySelector(
            '[data-testid="message-stream-inner"]',
          ) as HTMLElement;
          const composerInner = document.querySelector(
            '[data-testid="composer-dock-inner"]',
          ) as HTMLElement;
          const streamRect = streamInner.getBoundingClientRect();
          const composerRect = composerInner.getBoundingClientRect();

          const footer = document.querySelector(
            ".composer-footer",
          ) as HTMLElement | null;

          // Issue #45: audit author name truncation priority & runtime-tag integrity
          const authorHeaders = Array.from(
            document.querySelectorAll<HTMLElement>(
              ".msg-entry:not(.msg-entry-compact) .msg-header",
            ),
          ).map((header) => {
            const entry = header.closest(".msg-entry") as HTMLElement;
            const isSelf = entry.classList.contains("msg-entry-self");
            const nameEl = header.querySelector(".msg-author-name") as HTMLElement;
            const authorLine = header.querySelector(
              ".msg-author-line",
            ) as HTMLElement;
            const replyEl = header.querySelector(
              ".msg-reply-trigger",
            ) as HTMLElement | null;
            const tagEl = header.querySelector(
              ".msg-runtime-tag",
            ) as HTMLElement | null;
            const hr = header.getBoundingClientRect();
            const ar = authorLine.getBoundingClientRect();
            const rr = replyEl?.getBoundingClientRect();
            const replyOnSameRow =
              !rr ||
              Math.abs(ar.top + ar.height / 2 - (rr.top + rr.height / 2)) <= 8;
            let tagVisible = false;
            let tagClipped = false;
            if (tagEl) {
              const ts = getComputedStyle(tagEl);
              const tr = tagEl.getBoundingClientRect();
              tagVisible = ts.display !== "none" && tr.width > 0;
              if (tagVisible) {
                tagClipped =
                  tagEl.scrollWidth > tagEl.clientWidth + 1 ||
                  tr.right > hr.right + 1 ||
                  tr.left < hr.left - 1;
              }
            }
            return {
              isSelf,
              nameText: nameEl.textContent?.trim() ?? "",
              nameTruncated: nameEl.scrollWidth > nameEl.clientWidth + 1,
              replyOnSameRow,
              tagVisible,
              tagClipped,
            };
          });

          return {
            viewportW: window.innerWidth,
            viewportH: window.innerHeight,
            docScrollWidth: document.documentElement.scrollWidth,
            topBarHeight: Math.round(topBarRect.height),
            topBarControlCount: visibleTopControls.length,
            topBarCenterSpread: Math.round(centerSpread),
            railInert: rail.inert,
            railVisibility: railStyle.visibility,
            railBoxShadow: railStyle.boxShadow,
            railFocusableCount: countFocusableInside(rail),
            sidebarInert: sidebar.inert,
            sidebarVisibility: sidebarStyle.visibility,
            sidebarBoxShadow: sidebarStyle.boxShadow,
            sidebarFocusableCount: countFocusableInside(sidebar),
            streamInnerLeft: streamRect.left,
            streamInnerRight: streamRect.right,
            streamInnerWidth: streamRect.width,
            composerInnerLeft: composerRect.left,
            composerInnerRight: composerRect.right,
            composerInnerWidth: composerRect.width,
            footerDisplay: footer ? getComputedStyle(footer).display : "none",
            authorHeaders,
          };
        });

        // 1. Topbar height <= 10% of viewport height AND strictly single-row
        expect(
          metrics.topBarHeight,
          `[${vp.name}] topBarHeight=${metrics.topBarHeight}px exceeds 10% of ${vp.height}px`,
        ).toBeLessThanOrEqual(vp.height * 0.1);
        expect(
          metrics.topBarCenterSpread,
          `[${vp.name}] topbar controls wrapped across rows`,
        ).toBeLessThanOrEqual(6);

        // 2. Zero horizontal overflow
        expect(
          metrics.docScrollWidth,
          `[${vp.name}] horizontal overflow detected`,
        ).toBeLessThanOrEqual(vp.width);

        // 3. Closed overlay drawers must be inert, hidden, shadowless, and have 0 focusable elements
        if (vp.railOverlay) {
          expect(metrics.railInert, `[${vp.name}] rail should be inert`).toBe(true);
          expect(metrics.railVisibility, `[${vp.name}] rail should be hidden`).toBe(
            "hidden",
          );
          expect(metrics.railBoxShadow, `[${vp.name}] rail boxShadow leak`).toBe(
            "none",
          );
          expect(metrics.railFocusableCount, `[${vp.name}] rail focusables`).toBe(0);
        } else {
          expect(metrics.railInert, `[${vp.name}] inline rail should not be inert`).toBe(
            false,
          );
          expect(metrics.railFocusableCount).toBeGreaterThan(0);
        }

        if (vp.sidebarOverlay) {
          expect(metrics.sidebarInert, `[${vp.name}] sidebar should be inert`).toBe(
            true,
          );
          expect(
            metrics.sidebarVisibility,
            `[${vp.name}] sidebar should be hidden`,
          ).toBe("hidden");
          expect(
            metrics.sidebarBoxShadow,
            `[${vp.name}] sidebar boxShadow leak`,
          ).toBe("none");
          expect(
            metrics.sidebarFocusableCount,
            `[${vp.name}] sidebar focusables`,
          ).toBe(0);
        } else {
          expect(
            metrics.sidebarInert,
            `[${vp.name}] inline sidebar should not be inert`,
          ).toBe(false);
        }

        // 4. Compact footer hidden on mobile portrait & short landscape (844x390)
        if (vp.expectCompactFooterHidden) {
          expect(metrics.footerDisplay, `[${vp.name}] footer should be hidden`).toBe(
            "none",
          );
        }

        // 5. Ultrawide (2560x1080): message stream and composer share centered max-width column
        if (vp.width === 2560) {
          expect(metrics.streamInnerWidth).toBeLessThanOrEqual(1041);
          expect(metrics.composerInnerWidth).toBeLessThanOrEqual(1041);
          expect(
            Math.abs(metrics.streamInnerLeft - metrics.composerInnerLeft),
          ).toBeLessThanOrEqual(2);
          expect(
            Math.abs(metrics.streamInnerRight - metrics.composerInnerRight),
          ).toBeLessThanOrEqual(2);
        }

        // 5b. Issue #45: author name truncation priority & runtime-tag integrity across viewports
        expect(metrics.authorHeaders.length).toBeGreaterThanOrEqual(2);
        for (const h of metrics.authorHeaders) {
          expect(
            h.nameTruncated,
            `[${vp.name}] author name '${h.nameText}' must not truncate before @username yields`,
          ).toBe(false);
          expect(
            h.replyOnSameRow,
            `[${vp.name}] Reply wrapped off author header row for '${h.nameText}'`,
          ).toBe(true);
          if (vp.width <= 480) {
            expect(
              h.tagVisible,
              `[${vp.name}] runtime tag should be hidden at <= 480px`,
            ).toBe(false);
          } else {
            expect(
              h.tagVisible,
              `[${vp.name}] runtime tag should be visible at > 480px`,
            ).toBe(true);
            expect(
              h.tagClipped,
              `[${vp.name}] runtime tag was clipped for '${h.nameText}'`,
            ).toBe(false);
          }
        }
      }

      // 6. Overlay drawer focus transfer & restoration on 390x844
      await pageAlice.setViewportSize({ width: 390, height: 844 });
      await pageAlice.waitForTimeout(260);

      await pageAlice.getByTestId("rooms-drawer-toggle").click();
      await expect
        .poll(() =>
          pageAlice.evaluate(() => ({
            activeId: document.activeElement?.id ?? null,
            inert: (document.getElementById("room-list-rail") as HTMLElement).inert,
          })),
        )
        .toEqual({ activeId: "room-list-rail", inert: false });

      await pageAlice.keyboard.press("Escape");
      await expect
        .poll(() =>
          pageAlice.evaluate(() => ({
            activeTestId:
              document.activeElement?.getAttribute("data-testid") ?? null,
            inert: (document.getElementById("room-list-rail") as HTMLElement).inert,
          })),
        )
        .toEqual({ activeTestId: "rooms-drawer-toggle", inert: true });

      await pageAlice.getByTestId("sidebar-drawer-toggle").click();
      await expect
        .poll(() =>
          pageAlice.evaluate(() => ({
            activeId: document.activeElement?.id ?? null,
            inert: (document.getElementById("room-sidebar") as HTMLElement).inert,
          })),
        )
        .toEqual({ activeId: "room-sidebar", inert: false });

      await pageAlice.keyboard.press("Escape");
      await expect
        .poll(() =>
          pageAlice.evaluate(() => ({
            activeTestId:
              document.activeElement?.getAttribute("data-testid") ?? null,
            inert: (document.getElementById("room-sidebar") as HTMLElement).inert,
          })),
        )
        .toEqual({ activeTestId: "sidebar-drawer-toggle", inert: true });
    } finally {
      await contextAlice.close();
      await contextBob.close();
    }
  });
});
