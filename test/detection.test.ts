import { describe, expect, it } from "vitest";
import {
  detectQuotaRisks,
  evaluateMetric,
  type DetectionConfig,
  type MetricState,
  type MonitorState,
} from "../src/detection";
import {
  METRIC_NAMES,
  type MetricName,
  type UsageSnapshot,
} from "../src/metrics";
import { sumTransitionalDailyForecast } from "../src/forecast";

const config: DetectionConfig = {
  alertAfterSamples: 2,
  recoverySamples: 3,
  reminderMinutes: 60,
  policies: {},
};

describe("quota risk detection", () => {
  it("projects period-end usage from the sustained pace of the monitor's samples", () => {
    const evaluation = evaluateMetric(
      "workers.requests",
      snapshot("2026-07-15T00:00:00.000Z", 4_000_000, 100_000),
      [sample("2026-07-14T12:00:00.000Z", 2_800_000)],
    );

    expect(evaluation.risk).toBe("critical");
    expect(evaluation.usedRatio).toBe(0.4);
    expect(evaluation.projectedUsage).toBeGreaterThan(10_000_000);
    expect(evaluation.exhaustsAt).not.toBeNull();
    expect(evaluation.burnRate).toBeGreaterThan(1);
  });

  it("does not extrapolate a single busy hour while smoothing the dashboard forecast", () => {
    const usage = snapshot(
      "2026-07-15T12:30:00.000Z",
      4_000_000,
      500_000,
    );
    usage.hourlySeries = metricSeries(
      "workers.requests",
      [10, 20, 30, 40, 50, 60, 9_000_000],
      "2026-07-15T06:00:00.000Z",
      60 * 60 * 1_000,
    );
    usage.dailySeries = metricSeries(
      "workers.requests",
      [100, 200, 300, 400, 500, 600, 700],
      "2026-07-08T00:00:00.000Z",
      24 * 60 * 60 * 1_000,
    );

    const evaluation = evaluateMetric("workers.requests", usage);

    expect(evaluation.recentHourlyUsage).toBe(500_000);
    expect(evaluation.risk).toBe("normal");
    expect(evaluation.projectedUsage).toBe(4_000_000);
    expect(evaluation.forecastHourlySamples).toBe(6);
    expect(evaluation.forecastHourlyUsage).toBeCloseTo(910 / 21);
    expect(evaluation.forecastDailySamples).toBe(7);
    expect(evaluation.forecastDailyUsage).toBe(400);
  });

  it("projects R2 storage from future daily peaks without double-counting today", () => {
    const usage = snapshot("2026-07-15T12:00:00.000Z", 0, 0);
    const storage = usage.values.find(
      (value) => value.name === "r2.storage_gb_month",
    );
    const recent = usage.recentValues.find(
      (value) => value.name === "r2.storage_gb_month",
    );
    if (!storage || !recent) {
      throw new Error("R2 storage metric is missing");
    }
    storage.value = 2;
    recent.value = 0.01;
    usage.dailySeries = METRIC_NAMES.map((name) => ({
      name,
      points:
        name === "r2.storage_gb_month"
          ? [
              { timestamp: "2026-07-12T00:00:00.000Z", value: 0.2 },
              { timestamp: "2026-07-13T00:00:00.000Z", value: 0.3 },
              { timestamp: "2026-07-14T00:00:00.000Z", value: 0.4 },
            ]
          : [],
    }));

    const evaluation = evaluateMetric("r2.storage_gb_month", usage, [
      sample("2026-07-15T00:00:00.000Z", 2 - 0.01 * 12),
    ]);

    expect(evaluation.projectedUsage).toBeCloseTo(2 + 0.01 * 24 * 16);
    expect(evaluation.forecastDailyUsage).toBeCloseTo(0.9 / 7);
    expect(evaluation.forecastProjectedUsage).toBeCloseTo(
      2 + sumTransitionalDailyForecast(0, 0.9 / 7, 16),
    );
  });

  it("opens after two risky samples and repeats only when the reminder is due", () => {
    const first = detectQuotaRisks(
      { metrics: {} },
      snapshot("2026-07-15T00:00:00.000Z", 4_000_000, 2_000_000),
      config,
    );
    const second = detectQuotaRisks(
      first.state,
      snapshot("2026-07-15T00:10:00.000Z", 4_020_000, 2_000_000),
      config,
    );
    const early = detectQuotaRisks(
      second.state,
      snapshot("2026-07-15T00:20:00.000Z", 4_040_000, 2_000_000),
      config,
    );
    const reminder = detectQuotaRisks(
      early.state,
      snapshot("2026-07-15T01:10:00.000Z", 4_120_000, 2_000_000),
      config,
    );

    expect(first.alerts).toEqual([]);
    expect(second.alerts[0]).toMatchObject({
      metric: "workers.requests",
      notificationCount: 1,
    });
    expect(early.alerts).toEqual([]);
    expect(reminder.alerts[0]?.notificationCount).toBe(2);
  });

  it("keeps the incident open until three samples stay calm", () => {
    const opened = openIncident();
    const one = detectQuotaRisks(
      opened,
      snapshot("2026-07-15T01:00:00.000Z", 4_100_000, 0),
      config,
    );
    const two = detectQuotaRisks(
      one.state,
      snapshot("2026-07-15T01:10:00.000Z", 4_100_000, 0),
      config,
    );
    const three = detectQuotaRisks(
      two.state,
      snapshot("2026-07-15T01:20:00.000Z", 4_100_000, 0),
      config,
    );

    expect(one.state.metrics["workers.requests"]?.incident).toBeDefined();
    expect(two.recoveries).toEqual([]);
    expect(three.recoveries[0]).toMatchObject({
      metric: "workers.requests",
      notificationCount: 1,
    });
    expect(three.state.metrics["workers.requests"]?.incident).toBeUndefined();
    expect(
      three.state.metrics["workers.requests"]?.recoveredForPeriod,
    ).toBe(true);
  });

  it("does not reopen a historical overage until the hourly pace rises again", () => {
    const exceeded = detectQuotaRisks(
      { metrics: {} },
      snapshot("2026-07-15T00:00:00.000Z", 10_100_000, 0),
      config,
    );
    const one = detectQuotaRisks(
      exceeded.state,
      snapshot("2026-07-15T00:10:00.000Z", 10_100_000, 0),
      config,
    );
    const two = detectQuotaRisks(
      one.state,
      snapshot("2026-07-15T00:20:00.000Z", 10_100_000, 0),
      config,
    );
    const recovered = detectQuotaRisks(
      two.state,
      snapshot("2026-07-15T00:30:00.000Z", 10_100_000, 0),
      config,
    );
    const staysQuiet = detectQuotaRisks(
      recovered.state,
      snapshot("2026-07-15T00:40:00.000Z", 10_100_000, 0),
      config,
    );
    const highOnce = detectQuotaRisks(
      staysQuiet.state,
      snapshot("2026-07-15T00:50:00.000Z", 10_120_000, 20_000),
      config,
    );
    const reopened = detectQuotaRisks(
      highOnce.state,
      snapshot("2026-07-15T01:00:00.000Z", 10_140_000, 20_000),
      config,
    );

    expect(exceeded.alerts).toHaveLength(1);
    expect(recovered.recoveries).toHaveLength(1);
    expect(staysQuiet.alerts).toEqual([]);
    expect(staysQuiet.state.metrics["workers.requests"]?.incident).toBeUndefined();
    expect(highOnce.alerts).toEqual([]);
    expect(reopened.alerts).toHaveLength(1);
  });

  it("tracks usage without opening incidents for track-only metrics", () => {
    const strict = detectQuotaRisks(
      { metrics: {} },
      snapshot("2026-07-15T00:00:00.000Z", 10_100_000, 100_000),
      config,
    );
    const trackOnly = detectQuotaRisks(
      strict.state,
      snapshot("2026-07-15T00:10:00.000Z", 10_200_000, 100_000),
      {
        ...config,
        policies: { "workers.requests": "track_only" },
      },
    );

    expect(strict.alerts).toHaveLength(1);
    expect(trackOnly.alerts).toEqual([]);
    expect(
      trackOnly.state.metrics["workers.requests"]?.incident,
    ).toBeUndefined();
  });

  it("preserves the last trusted state when a collector fails", () => {
    let state = openIncident();
    const trustedUsage = state.latest?.find(
      (metric) => metric.metric === "workers.requests",
    )?.used;

    for (const measuredAt of [
      "2026-07-15T00:20:00.000Z",
      "2026-07-15T00:30:00.000Z",
      "2026-07-15T00:40:00.000Z",
    ]) {
      const failed = snapshot(measuredAt, 0, 0);
      failed.failures.push({
        collector: "workers",
        message: "GraphQL unavailable",
      });
      const result = detectQuotaRisks(state, failed, config);
      expect(result.recoveries).toEqual([]);
      state = result.state;
    }

    expect(state.metrics["workers.requests"]?.incident).toBeDefined();
    expect(
      state.latest?.find((metric) => metric.metric === "workers.requests")?.used,
    ).toBe(trustedUsage);
  });

  describe("production false positives (cycle 2026-11-04 to 2026-12-04)", () => {
    const novemberCycle = {
      start: "2026-11-04T00:00:00.000Z",
      end: "2026-12-04T00:00:00.000Z",
    };

    function seeded(
      metric: MetricName,
      samples: MetricState["samples"],
    ): MonitorState {
      return {
        metrics: {
          [metric]: {
            periodStart: novemberCycle.start,
            samples,
            riskStreak: 0,
            recoveryStreak: 0,
          },
        },
      };
    }

    function run(
      metric: MetricName,
      state: MonitorState,
      ticks: Array<[string, number, number]>,
    ) {
      return ticks.map(([measuredAt, used, recent]) => {
        const result = detectQuotaRisks(
          state,
          metricSnapshot(metric, measuredAt, used, recent, novemberCycle),
          config,
        );
        state = result.state;
        return {
          ...result,
          evaluation: result.state.latest?.find(
            (candidate) => candidate.metric === metric,
          ),
        };
      });
    }

    it("does not alert on the one-hour D1 write burst at 03:10", () => {
      // 0.88% used; one hour at 1.36x the allowed pace used to project 128%.
      const results = run(
        "d1.rows_written",
        seeded("d1.rows_written", [
          sample("2026-11-05T03:20:00.000Z", 142_021),
          sample("2026-11-06T02:50:00.000Z", 347_759),
        ]),
        [
          ["2026-11-06T03:00:00.000Z", 437_566, 94_632],
          ["2026-11-06T03:10:00.000Z", 438_872, 94_776],
        ],
      );

      expect(results.flatMap((result) => result.alerts)).toEqual([]);
      expect(results[1].evaluation?.risk).toBe("normal");
      expect(results[1].evaluation?.projectedRatio).toBeCloseTo(0.175, 3);
    });

    it("does not alert on bursts before the cycle has six hours of samples", () => {
      // Three hours into the cycle, one hour at 5x the allowed pace.
      const results = run("workers.requests", { metrics: {} }, [
        ["2026-11-04T02:50:00.000Z", 60_000, 69_000],
        ["2026-11-04T03:00:00.000Z", 70_000, 69_000],
        ["2026-11-04T03:10:00.000Z", 80_000, 69_000],
      ]);

      expect(results.flatMap((result) => result.alerts)).toEqual([]);
      expect(results[2].evaluation?.risk).toBe("normal");
    });

    it("keeps CPU at its sustained 99% pace as a warning instead of flapping", () => {
      // Production opened 23:50, recovered 01:30 and reopened 03:00.
      const results = run(
        "workers.cpu_milliseconds",
        seeded("workers.cpu_milliseconds", [
          sample("2026-11-05T03:20:00.000Z", 678_200),
        ]),
        [
          ["2026-11-05T23:50:00.000Z", 1_538_347, 61_125],
          ["2026-11-06T00:00:00.000Z", 1_545_816, 65_474],
          ["2026-11-06T00:10:00.000Z", 1_557_063, 72_951],
          ["2026-11-06T01:30:00.000Z", 1_602_680, 26_645],
          ["2026-11-06T03:00:00.000Z", 1_656_325, 42_748],
          ["2026-11-06T03:10:00.000Z", 1_662_227, 45_166],
        ],
      );

      expect(results.flatMap((result) => result.alerts)).toEqual([]);
      expect(results.flatMap((result) => result.recoveries)).toEqual([]);
      expect(results.map((result) => result.evaluation?.risk)).toEqual(
        Array(6).fill("warning"),
      );
    });

    it("still alerts on a sustained pace that will exceed the quota", () => {
      const results = run(
        "workers.cpu_milliseconds",
        seeded("workers.cpu_milliseconds", [
          sample("2026-11-05T04:00:00.000Z", 1_000_000),
        ]),
        [
          ["2026-11-06T03:00:00.000Z", 3_000_000, 80_000],
          ["2026-11-06T03:10:00.000Z", 3_014_000, 80_000],
        ],
      );

      expect(results[1].evaluation?.risk).toBe("critical");
      expect(results[1].alerts).toHaveLength(1);
    });

    it("still alerts early in the cycle when the pace exhausts the quota within six hours", () => {
      const results = run("workers.requests", { metrics: {} }, [
        ["2026-11-04T03:00:00.000Z", 100_000, 2_000_000],
        ["2026-11-04T03:10:00.000Z", 430_000, 2_000_000],
      ]);

      expect(results[1].evaluation?.risk).toBe("critical");
      expect(results[1].alerts).toHaveLength(1);
    });
  });

  it("recovers a projected risk only below 90% of the quota", () => {
    let state: MonitorState = { metrics: {} };
    const used = 6_000_000;
    const step = (time: string, sustainedHourlyUsage: number) => {
      const measuredAt = `2026-07-15T${time}:00.000Z`;
      const twelveHoursEarlier = new Date(
        Date.parse(measuredAt) - 12 * 60 * 60 * 1_000,
      ).toISOString();
      state.metrics["workers.requests"] = {
        periodStart: "2026-07-01T00:00:00.000Z",
        riskStreak: 0,
        recoveryStreak: 0,
        ...state.metrics["workers.requests"],
        samples: [sample(twelveHoursEarlier, used - sustainedHourlyUsage * 12)],
      };
      const result = detectQuotaRisks(state, snapshot(measuredAt, used, 0), config);
      state = result.state;
      return result;
    };

    step("00:00", 12_000);
    const opened = step("00:10", 12_000);
    const nearQuota = ["00:20", "00:30", "00:40", "00:50"].map((time) =>
      step(time, 9_000),
    );
    const calm = ["01:00", "01:10", "01:20"].map((time) => step(time, 7_000));

    expect(opened.alerts).toHaveLength(1);
    expect(nearQuota[0].state.latest?.[0].projectedRatio).toBeCloseTo(0.967, 3);
    expect(nearQuota.flatMap((result) => result.recoveries)).toEqual([]);
    expect(calm[2].state.latest?.[0].projectedRatio).toBeCloseTo(0.885, 3);
    expect(calm[1].recoveries).toEqual([]);
    expect(calm[2].recoveries).toHaveLength(1);
  });

  it("doubles the reminder interval after each notification", () => {
    let state: MonitorState = { metrics: {} };
    const notifiedAt: string[] = [];
    const start = Date.parse("2026-07-15T00:00:00.000Z");
    for (let tick = 0; tick <= 6 * 16; tick += 1) {
      const measuredAt = new Date(start + tick * 10 * 60 * 1_000).toISOString();
      const result = detectQuotaRisks(
        state,
        snapshot(measuredAt, 4_000_000, 2_000_000),
        config,
      );
      state = result.state;
      notifiedAt.push(...result.alerts.map(() => measuredAt.slice(11, 16)));
    }

    expect(notifiedAt).toEqual(["00:10", "01:10", "03:10", "07:10", "15:10"]);
  });
});

function openIncident(): MonitorState {
  const first = detectQuotaRisks(
    { metrics: {} },
    snapshot("2026-07-15T00:00:00.000Z", 4_000_000, 2_000_000),
    config,
  );
  return detectQuotaRisks(
    first.state,
    snapshot("2026-07-15T00:10:00.000Z", 4_020_000, 2_000_000),
    config,
  ).state;
}

function sample(
  windowEnd: string,
  used: number,
): MetricState["samples"][number] {
  return { windowEnd, used, recentHourlyUsage: 0 };
}

function snapshot(
  measuredAt: string,
  workersUsed: number,
  workersRecent: number,
): UsageSnapshot {
  return metricSnapshot("workers.requests", measuredAt, workersUsed, workersRecent, {
    start: "2026-07-01T00:00:00.000Z",
    end: "2026-08-01T00:00:00.000Z",
  });
}

function metricSnapshot(
  metric: MetricName,
  measuredAt: string,
  used: number,
  recent: number,
  cycle: UsageSnapshot["cycle"],
): UsageSnapshot {
  return {
    measuredAt,
    cycle,
    values: METRIC_NAMES.map((name) => ({
      name,
      value: name === metric ? used : 0,
      contributors:
        name === metric ? [{ id: "api", name: "api-worker", value: used }] : [],
    })),
    recentValues: METRIC_NAMES.map((name) => ({
      name,
      value: name === metric ? recent : 0,
      contributors:
        name === metric
          ? [{ id: "api", name: "api-worker", value: recent }]
          : [],
    })),
    hourlySeries: METRIC_NAMES.map((name) => ({ name, points: [] })),
    dailySeries: METRIC_NAMES.map((name) => ({ name, points: [] })),
    failures: [],
  };
}

function metricSeries(
  metric: "workers.requests",
  values: number[],
  start: string,
  intervalMs: number,
): UsageSnapshot["hourlySeries"] {
  const startMs = Date.parse(start);
  return METRIC_NAMES.map((name) => ({
    name,
    points:
      name === metric
        ? values.map((value, index) => ({
            timestamp: new Date(startMs + intervalMs * index).toISOString(),
            value,
          }))
        : [],
  }));
}
