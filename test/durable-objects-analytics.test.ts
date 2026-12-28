import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectInstanceUsage,
  collectQuotaUsage,
} from "../src/analytics";
import { detectQuotaRisks, type MonitorState } from "../src/detection";

// Cloudflare bills incoming WebSocket messages at a 20:1 ratio while the
// analytics datasets report them at their raw count, so quota usage must be
// converted before it is compared with the included request allowance.
describe("Durable Objects analytics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("bills hibernation events at 1/20 and other invocations 1:1 [spec: @usage-quota/durable-objects-billed-as-charged]", async () => {
    const fetchMock = vi.fn().mockImplementation(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { query: string };
        const account = request.query.includes(
          "durableObjectsInvocationsAdaptiveGroups",
        )
          ? invocationAccount()
          : { cycle: [], recent: [], hourly: [], daily: [] };
        return graphqlResponse(account);
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const snapshot = await collectQuotaUsage(
      "account",
      "token",
      {
        start: "2026-07-01T00:00:00.000Z",
        end: "2026-08-01T00:00:00.000Z",
      },
      "2026-07-24T12:30:00.000Z",
      {},
      true,
      "durable_objects",
    );

    const requests = snapshot.values.find(
      (value) => value.name === "durable_objects.requests",
    );
    // 20,000 hibernation events -> 1,000 billable, 200 http 1:1, 1,300 jsrpc 1:1.
    expect(requests?.value).toBeCloseTo(2_500);
    // Raw counts rank notify (20,200) first; billed counts rank throttle first.
    expect(requests?.contributors).toEqual([
      expect.objectContaining({ id: "throttle", value: 1_300 }),
      expect.objectContaining({ id: "notify", value: 1_200 }),
    ]);

    const recent = snapshot.recentValues.find(
      (value) => value.name === "durable_objects.requests",
    );
    // 200 hibernation events -> 10 billable, plus 40 http.
    expect(recent?.value).toBeCloseTo(50);

    const hourly = snapshot.hourlySeries.find(
      (series) => series.name === "durable_objects.requests",
    )?.points;
    expect(hourly?.[0]).toEqual({
      timestamp: "2026-07-24T11:00:00.000Z",
      value: 50,
    });
    const daily = snapshot.dailySeries.find(
      (series) => series.name === "durable_objects.requests",
    )?.points;
    expect(daily?.[0]).toEqual({
      timestamp: "2026-07-23T00:00:00.000Z",
      value: 50,
    });

    const query = fetchMock.mock.calls
      .map((call) => JSON.parse(String(call[1]?.body)) as { query: string })
      .find((request) =>
        request.query.includes("durableObjectsInvocationsAdaptiveGroups"),
      )?.query;
    expect(query).toContain("dimensions { namespaceId type }");
    expect(snapshot.failures).toEqual([]);
  });

  it("bills a single namespace's hourly trend at 1/20 [spec: @usage-quota/durable-objects-trends-billed-as-charged]", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      graphqlResponse({
        hourly: [
          {
            dimensions: {
              datetimeHour: "2026-07-24T11:00:00.000Z",
              type: "hibernation",
            },
            sum: { requests: 480 },
          },
          {
            dimensions: {
              datetimeHour: "2026-07-24T11:00:00.000Z",
              type: "http",
            },
            sum: { requests: 12 },
          },
        ],
        daily: [
          {
            dimensions: { date: "2026-07-24", type: "hibernation" },
            sum: { requests: 4_800 },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await collectInstanceUsage(
      "account",
      "token",
      "durable_objects.requests",
      "notify",
      "2026-07-01T00:00:00.000Z",
      "2026-07-24T12:30:00.000Z",
    );

    expect(result.hourly).toEqual([
      { timestamp: "2026-07-24T11:00:00.000Z", value: 36 },
    ]);
    expect(result.daily).toEqual([
      { timestamp: "2026-07-24T00:00:00.000Z", value: 240 },
    ]);
    const request = JSON.parse(
      String(fetchMock.mock.calls[0][1]?.body),
    ) as { query: string };
    expect(request.query).toContain("namespaceId: $instanceId");
    expect(request.query).toContain("dimensions { datetimeHour type }");
  });

  it("bills messages on connections that cannot hibernate at 1/20 [spec: @usage-quota/durable-objects-unhibernated-messages-billed]", async () => {
    stubDurableObjects({
      cycle: [invocationRow("broadcaster", "http", 30)],
      cyclePeriodic: [
        periodicRow("broadcaster", { inboundWebsocketMsgCount: 4_000 }),
      ],
      hourly: [
        {
          dimensions: { datetimeHour: HOUR, type: "http" },
          sum: { requests: 5 },
        },
      ],
      hourlyPeriodic: [
        {
          dimensions: { datetimeHour: HOUR },
          sum: { ...NO_PERIODIC_USAGE, inboundWebsocketMsgCount: 100 },
        },
      ],
    });

    const snapshot = await collectDurableObjects();
    expect(usage(snapshot, "durable_objects.requests")).toEqual({
      name: "durable_objects.requests",
      value: 230,
      contributors: [{ id: "broadcaster", name: "broadcaster", value: 230 }],
    });

    const instance = await collectInstanceUsage(
      "account",
      "token",
      "durable_objects.requests",
      "broadcaster",
      CYCLE.start,
      MEASURED_AT,
    );
    expect(instance.hourly).toEqual([{ timestamp: HOUR, value: 10 }]);
  });

  it("measures duration, rows and storage by namespace [spec: @usage-quota/durable-objects-every-allowance]", async () => {
    stubDurableObjects(
      {
        cycle: [invocationRow("matcher", "http", 1)],
        cyclePeriodic: [
          periodicRow("matcher", {
            duration: 100,
            rowsRead: 5_000,
            rowsWritten: 70,
          }),
          periodicRow("broadcaster", { duration: 300 }),
        ],
        dailyPeriodic: [
          {
            dimensions: { date: "2026-07-23", namespaceId: "matcher" },
            sum: { ...NO_PERIODIC_USAGE, duration: 40 },
          },
        ],
      },
      {
        cycle: [
          storageRow("matcher", "2026-07-22", 30_000_000_000),
          storageRow("matcher", "2026-07-23", 60_000_000_000),
          storageRow("broadcaster", "2026-07-23", 3_000_000_000),
        ],
      },
    );

    const snapshot = await collectDurableObjects();

    expect(snapshot.failures).toEqual([]);
    expect(usage(snapshot, "durable_objects.duration_gb_seconds")).toEqual({
      name: "durable_objects.duration_gb_seconds",
      value: 400,
      contributors: [
        { id: "broadcaster", name: "broadcaster", value: 300 },
        { id: "matcher", name: "ID matcher", value: 100 },
      ],
    });
    expect(usage(snapshot, "durable_objects.rows_read")).toMatchObject({
      value: 5_000,
      contributors: [{ id: "matcher" }],
    });
    expect(usage(snapshot, "durable_objects.rows_written")).toMatchObject({
      value: 70,
      contributors: [{ id: "matcher" }],
    });
    const storage = usage(snapshot, "durable_objects.storage_gb_month");
    // (30 + 60) GB-days and 3 GB-days over a 30-day month.
    expect(storage?.value).toBeCloseTo(3.1);
    expect(storage?.contributors).toEqual([
      { id: "matcher", name: "ID matcher", value: 3 },
      { id: "broadcaster", name: "broadcaster", value: 0.1 },
    ]);
    expect(
      snapshot.dailySeries.find(
        (series) => series.name === "durable_objects.duration_gb_seconds",
      )?.points,
    ).toEqual([{ timestamp: "2026-07-23T00:00:00.000Z", value: 40 }]);
  });

  it("alerts on duration while requests stay within quota [spec: @usage-quota/durable-objects-duration-alerts]", async () => {
    let state: MonitorState = { metrics: {} };
    const alerted: string[] = [];
    // 600 GB-s an hour from 340,000 passes 400,000 within the 180 hours left.
    for (let hour = 0; hour <= 8; hour += 1) {
      stubDurableObjects({
        cycle: [invocationRow("broadcaster", "http", 1_000)],
        cyclePeriodic: [
          periodicRow("broadcaster", { duration: 340_000 + hour * 600 }),
        ],
        recentPeriodic: [periodicRow("broadcaster", { duration: 600 })],
      });
      const measuredAt = new Date(
        Date.parse(MEASURED_AT) + hour * 60 * 60 * 1_000,
      ).toISOString();
      const result = detectQuotaRisks(
        state,
        await collectDurableObjects(measuredAt),
        {
          alertAfterSamples: 2,
          recoverySamples: 3,
          reminderMinutes: 60,
          policies: {},
        },
      );
      state = result.state;
      alerted.push(...result.alerts.map((alert) => alert.metric));
    }

    expect(new Set(alerted)).toEqual(
      new Set(["durable_objects.duration_gb_seconds"]),
    );
  });

  it("keeps the last storage reading when only the storage dataset fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        String(init?.body).includes("durableObjectsSqlStorageGroups")
          ? new Response("unavailable", { status: 503 })
          : graphqlResponse({ cycle: [], recent: [] }),
      ),
    );
    const config = {
      alertAfterSamples: 2,
      recoverySamples: 3,
      reminderMinutes: 60,
      policies: {},
    };
    const incident = {
      startedAt: CYCLE.start,
      lastNotifiedAt: MEASURED_AT,
      notificationCount: 1,
      worstProjectedRatio: 2,
    };
    const previous: MonitorState = {
      metrics: {
        "durable_objects.storage_gb_month": {
          periodStart: CYCLE.start,
          samples: [],
          riskStreak: 2,
          recoveryStreak: 2,
          incident,
        },
      },
    };

    const result = detectQuotaRisks(
      previous,
      await collectDurableObjects(),
      config,
    );

    expect(result.recoveries).toEqual([]);
    expect(
      result.state.metrics["durable_objects.storage_gb_month"]?.incident,
    ).toEqual(incident);
  });
});

const CYCLE = {
  start: "2026-07-01T00:00:00.000Z",
  end: "2026-08-01T00:00:00.000Z",
};
const MEASURED_AT = "2026-07-24T12:00:00.000Z";
const HOUR = "2026-07-24T11:00:00.000Z";
const NO_PERIODIC_USAGE = {
  duration: 0,
  rowsRead: 0,
  rowsWritten: 0,
  inboundWebsocketMsgCount: 0,
};

function collectDurableObjects(measuredAt = MEASURED_AT) {
  return collectQuotaUsage(
    "account",
    "token",
    CYCLE,
    measuredAt,
    { durable_objects: { matcher: "ID matcher" } },
    true,
    "durable_objects",
  );
}

function usage(
  snapshot: Awaited<ReturnType<typeof collectQuotaUsage>>,
  name: string,
) {
  return snapshot.values.find((value) => value.name === name);
}

function stubDurableObjects(
  compute: Record<string, unknown>,
  storage: Record<string, unknown> = {},
): void {
  const empty = { cycle: [], recent: [], hourly: [], daily: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      graphqlResponse({
        ...empty,
        ...(String(init?.body).includes("durableObjectsSqlStorageGroups")
          ? storage
          : compute),
      }),
    ),
  );
}

function periodicRow(
  namespaceId: string,
  sum: Partial<typeof NO_PERIODIC_USAGE>,
): Record<string, unknown> {
  return {
    dimensions: { namespaceId },
    sum: { ...NO_PERIODIC_USAGE, ...sum },
  };
}

function storageRow(
  namespaceId: string,
  date: string,
  storedBytes: number,
): Record<string, unknown> {
  return { dimensions: { namespaceId, date }, max: { storedBytes } };
}

function invocationAccount(): Record<string, unknown> {
  return {
    cycle: [
      invocationRow("notify", "hibernation", 20_000),
      invocationRow("notify", "http", 200),
      invocationRow("throttle", "jsrpc", 1_300),
    ],
    recent: [
      invocationRow("notify", "hibernation", 200),
      invocationRow("notify", "http", 40),
    ],
    hourly: [
      {
        dimensions: {
          datetimeHour: "2026-07-24T11:00:00.000Z",
          namespaceId: "notify",
          type: "hibernation",
        },
        sum: { requests: 200 },
      },
      {
        dimensions: {
          datetimeHour: "2026-07-24T11:00:00.000Z",
          namespaceId: "notify",
          type: "http",
        },
        sum: { requests: 40 },
      },
    ],
    daily: [
      {
        dimensions: { date: "2026-07-23", namespaceId: "notify", type: "http" },
        sum: { requests: 50 },
      },
    ],
  };
}

function invocationRow(
  namespaceId: string,
  type: string,
  requests: number,
): Record<string, unknown> {
  return {
    dimensions: { namespaceId, type },
    sum: { requests },
  };
}

function graphqlResponse(account: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      data: { viewer: { accounts: [account] } },
      errors: null,
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}
