import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectInstanceUsage,
  collectQuotaUsage,
} from "../src/analytics";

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
});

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
