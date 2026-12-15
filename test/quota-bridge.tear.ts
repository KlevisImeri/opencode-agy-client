import http from "node:http";
import net from "node:net";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { startAgyQuotaBridge, type AgyQuotaBridgeHandle } from "../src/quota-bridge.js";

const VALID_TOKEN = "q".repeat(40);
const FAKE_MISSING_AGY_BIN = "__nonexistent_agy_binary_for_tear_test__";

interface App {
  readonly handle: AgyQuotaBridgeHandle;
  readonly sockets: Set<net.Socket>;
  readonly prevAgyBin: string | undefined;
  globalBlocked: boolean;
  pauseThrows: boolean;
  unblockedGrants: number;
  fetchCalledWhileBlocked: number;
  closeStarted: boolean;
  firstCloseDone: boolean;
  closeTimedOut: boolean;
  secondCloseReturnedEarly: boolean;
}

interface Snap {
  readonly globalBlocked: boolean;
  readonly pauseThrows: boolean;
  readonly fetchCalledWhileBlocked: number;
  readonly closeStarted: boolean;
  readonly firstCloseDone: boolean;
  readonly closeTimedOut: boolean;
  readonly secondCloseReturnedEarly: boolean;
  readonly active: boolean;
}

type Act =
  | { readonly op: "openPartialConn" }
  | { readonly op: "reqUnauthorized" }
  | { readonly op: "reqBadOrigin" }
  | { readonly op: "reqBadHost" }
  | { readonly op: "reqWrongMethod" }
  | { readonly op: "toggleGlobalBlock" }
  | { readonly op: "togglePauseThrow" }
  | { readonly op: "reqAuthorized" }
  | { readonly op: "close" };

type Reply =
  | { readonly op: "openPartialConn" }
  | { readonly op: "reqUnauthorized"; readonly status: number | "err" }
  | { readonly op: "reqBadOrigin"; readonly status: number | "err" }
  | { readonly op: "reqBadHost"; readonly status: number | "err" }
  | { readonly op: "reqWrongMethod"; readonly status: number | "err" }
  | { readonly op: "toggleGlobalBlock"; readonly globalBlocked: boolean }
  | { readonly op: "togglePauseThrow"; readonly pauseThrows: boolean }
  | {
      readonly op: "reqAuthorized";
      readonly status: number | "err";
      readonly blockedBefore: boolean;
      readonly blockedAfter: boolean;
      readonly pauseThrowsBefore: boolean;
      readonly pauseThrowsAfter: boolean;
    }
  | { readonly op: "close"; readonly timedOut: boolean };

const quotaHost = host<App, Act, Reply, Snap>({
  async open() {
    const prevAgyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = FAKE_MISSING_AGY_BIN;
    const app: App = {
      handle: undefined as unknown as AgyQuotaBridgeHandle,
      sockets: new Set(),
      prevAgyBin,
      globalBlocked: false,
      pauseThrows: false,
      unblockedGrants: 0,
      fetchCalledWhileBlocked: 0,
      closeStarted: false,
      firstCloseDone: false,
      closeTimedOut: false,
      secondCloseReturnedEarly: false,
    };
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => {
        if (app.unblockedGrants <= 0) {
          app.fetchCalledWhileBlocked += 1;
        } else {
          app.unblockedGrants -= 1;
        }
        return "1.6.0";
      },
      getQuotaPauseReason: () => {
        if (app.pauseThrows) {
          throw new Error("pause state unavailable");
        }
        if (app.globalBlocked) {
          return "Antigravity global cooldown active (55s remaining) after upstream API error (PERMISSION_DENIED).";
        }
        app.unblockedGrants += 1;
        return undefined;
      },
      token: VALID_TOKEN,
      port: 0,
      timeoutMs: 200,
    });
    (app as { handle: AgyQuotaBridgeHandle }).handle = handle;
    return app;
  },
  async act(app, a): Promise<Reply> {
    if (a.op === "openPartialConn") {
      await new Promise<void>((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: app.handle.port }, () => {
          sock.write(`GET /quota HTTP/1.1\r\nHost: 127.0.0.1:${app.handle.port}\r\n`);
          resolve();
        });
        sock.on("error", () => resolve());
        sock.on("close", () => app.sockets.delete(sock));
        app.sockets.add(sock);
      });
      return { op: "openPartialConn" };
    }
    if (a.op === "reqUnauthorized") {
      try {
        const res = await fetch(app.handle.url, { headers: { Authorization: "Bearer wrong" } });
        await res.text().catch(() => {});
        return { op: "reqUnauthorized", status: res.status };
      } catch {
        return { op: "reqUnauthorized", status: "err" };
      }
    }
    if (a.op === "reqBadOrigin") {
      try {
        const res = await fetch(app.handle.url, {
          headers: { Authorization: `Bearer ${VALID_TOKEN}`, Origin: "https://evil.example" },
        });
        await res.text().catch(() => {});
        return { op: "reqBadOrigin", status: res.status };
      } catch {
        return { op: "reqBadOrigin", status: "err" };
      }
    }
    if (a.op === "reqBadHost") {
      const status = await new Promise<number | "err">((resolve) => {
        try {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: app.handle.port,
              path: "/quota",
              method: "GET",
              headers: { Host: "evil.example", Authorization: `Bearer ${VALID_TOKEN}` },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", () => resolve("err"));
          req.end();
        } catch {
          resolve("err");
        }
      });
      return { op: "reqBadHost", status };
    }
    if (a.op === "reqWrongMethod") {
      try {
        const res = await fetch(app.handle.url, {
          method: "POST",
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        });
        await res.text().catch(() => {});
        return { op: "reqWrongMethod", status: res.status };
      } catch {
        return { op: "reqWrongMethod", status: "err" };
      }
    }
    if (a.op === "toggleGlobalBlock") {
      app.globalBlocked = !app.globalBlocked;
      return { op: "toggleGlobalBlock", globalBlocked: app.globalBlocked };
    }
    if (a.op === "togglePauseThrow") {
      app.pauseThrows = !app.pauseThrows;
      return { op: "togglePauseThrow", pauseThrows: app.pauseThrows };
    }
    if (a.op === "reqAuthorized") {
      const blockedBefore = app.globalBlocked;
      const pauseThrowsBefore = app.pauseThrows;
      try {
        const res = await fetch(app.handle.url, {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        });
        await res.text().catch(() => {});
        return {
          op: "reqAuthorized",
          status: res.status,
          blockedBefore,
          blockedAfter: app.globalBlocked,
          pauseThrowsBefore,
          pauseThrowsAfter: app.pauseThrows,
        };
      } catch {
        return {
          op: "reqAuthorized",
          status: "err",
          blockedBefore,
          blockedAfter: app.globalBlocked,
          pauseThrowsBefore,
          pauseThrowsAfter: app.pauseThrows,
        };
      }
    }
    const isSecond = app.closeStarted;
    app.closeStarted = true;
    const closePromise = app.handle.close().then(() => {
      if (!isSecond) app.firstCloseDone = true;
      return "closed" as const;
    });
    const outcome = await Promise.race([
      closePromise,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_500)),
    ]);
    if (outcome === "timeout") {
      app.closeTimedOut = true;
      for (const s of app.sockets) s.destroy();
      await closePromise;
    } else if (isSecond && !app.firstCloseDone) {
      app.secondCloseReturnedEarly = true;
    }
    return { op: "close", timedOut: outcome === "timeout" };
  },
  observe(app): Snap {
    return {
      globalBlocked: app.globalBlocked,
      pauseThrows: app.pauseThrows,
      fetchCalledWhileBlocked: app.fetchCalledWhileBlocked,
      closeStarted: app.closeStarted,
      firstCloseDone: app.firstCloseDone,
      closeTimedOut: app.closeTimedOut,
      secondCloseReturnedEarly: app.secondCloseReturnedEarly,
      active: app.handle.active,
    };
  },
  async close(app) {
    for (const s of app.sockets) s.destroy();
    await app.handle.close().catch(() => {});
    if (app.prevAgyBin === undefined) {
      delete process.env.AGY_BIN;
    } else {
      process.env.AGY_BIN = app.prevAgyBin;
    }
  },
});

export default test<Act, Record<string, never>, { quotaHost: typeof quotaHost }>({
  id: "quota-bridge-close",
  maxSteps: 8,
  concurrency: 2,
  hosts: { quotaHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.quotaHost;
    if (snap.firstCloseDone) return [choice({ op: "close" }, 1)];
    return [
      choice({ op: "openPartialConn" }, 2),
      choice({ op: "reqUnauthorized" }, 2),
      choice({ op: "reqBadOrigin" }, 2),
      choice({ op: "reqBadHost" }, 2),
      choice({ op: "reqWrongMethod" }, 2),
      choice({ op: "toggleGlobalBlock" }, 3),
      choice({ op: "togglePauseThrow" }, 3),
      choice({ op: "reqAuthorized" }, 4),
      choice({ op: "close" }, 2),
    ];
  },
  act(w, a) {
    w.hosts.quotaHost.send(a);
  },
  reply(w, sent, reply) {
    const snap = w.snapshots.quotaHost;
    if (sent.action.op === "reqUnauthorized" && reply.op === "reqUnauthorized") {
      const ok = snap.closeStarted ? reply.status === 401 || reply.status === "err" : reply.status === 401;
      assert(ok, "unauthorized-returns-401", `expected 401 (or err during close), got ${reply.status}`);
    }
    if (sent.action.op === "reqBadOrigin" && reply.op === "reqBadOrigin") {
      const ok = snap.closeStarted ? reply.status === 403 || reply.status === "err" : reply.status === 403;
      assert(ok, "bad-origin-returns-403", `expected 403 (or err during close), got ${reply.status}`);
    }
    if (sent.action.op === "reqBadHost" && reply.op === "reqBadHost") {
      const ok = snap.closeStarted ? reply.status === 403 || reply.status === "err" : reply.status === 403;
      assert(ok, "host-header-rejection", `expected 403 for non-loopback Host header (or err during close), got ${reply.status}`);
    }
    if (sent.action.op === "reqWrongMethod" && reply.op === "reqWrongMethod") {
      const ok = snap.closeStarted ? reply.status === 405 || reply.status === "err" : reply.status === 405;
      assert(ok, "wrong-method-returns-405", `expected 405 (or err during close), got ${reply.status}`);
    }
    if (sent.action.op === "reqAuthorized" && reply.op === "reqAuthorized") {
      if (reply.pauseThrowsBefore && reply.pauseThrowsAfter) {
        const ok = snap.closeStarted ? reply.status === 503 || reply.status === "err" : reply.status === 503;
        assert(
          ok,
          "throwing-pause-provider-fails-closed",
          `expected 503 while getQuotaPauseReason threw, got ${reply.status}`,
        );
      } else if (reply.pauseThrowsBefore !== reply.pauseThrowsAfter) {
        const ok = snap.closeStarted
          ? reply.status === 503 || reply.status === 502 || reply.status === "err"
          : reply.status === 503 || reply.status === 502;
        assert(
          ok,
          "pause-provider-toggle-returns-503-or-502",
          `expected 503 or 502 during pause-provider toggle, got ${reply.status}`,
        );
      } else if (reply.blockedBefore && reply.blockedAfter) {
        const ok = snap.closeStarted ? reply.status === 503 || reply.status === "err" : reply.status === 503;
        assert(ok, "global-block-returns-503", `expected 503 while globally blocked, got ${reply.status}`);
      } else if (!reply.blockedBefore && !reply.blockedAfter) {
        const ok = snap.closeStarted ? reply.status === 502 || reply.status === "err" : reply.status === 502;
        assert(ok, "unblocked-recovers-past-pause-gate", `expected 502 (reached fetchQuota) when unblocked, got ${reply.status}`);
      } else {
        const ok = snap.closeStarted
          ? reply.status === 503 || reply.status === 502 || reply.status === "err"
          : reply.status === 503 || reply.status === 502;
        assert(ok, "toggled-block-returns-503-or-502", `expected 503 or 502 during block toggle, got ${reply.status}`);
      }
    }
  },
  check(w) {
    const snap = w.snapshots.quotaHost;
    assert(
      snap.fetchCalledWhileBlocked === 0,
      "no-fetch-quota-while-blocked",
      `fetchAgyQuotaStructured was invoked ${snap.fetchCalledWhileBlocked} time(s) while global block was active`,
    );
    assert(
      !snap.closeTimedOut,
      "close-does-not-hang-on-open-socket",
      "AgyQuotaBridgeHandle.close() hung with an open/partial HTTP connection",
    );
    assert(
      !snap.secondCloseReturnedEarly,
      "concurrent-close-waits",
      "second concurrent close() returned before first close() completed",
    );
    if (snap.firstCloseDone) {
      assert(!snap.active, "active-false-after-close", "handle.active remained true after close()");
    }
  },
});
