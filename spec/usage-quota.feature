Feature: Usage quota against the billed allowance
  The dashboard compares what an account used with what its plan includes, so a figure must
  be the number Cloudflare charges for. An analytics dataset reports some usage at its raw
  count, which the invoice weights before billing, so each weighted metric is converted the
  way Cloudflare charges it. Today that is Durable Objects: an incoming WebSocket message
  costs a twentieth of a request, while an HTTP, alarm or RPC invocation costs a whole one.

  @usage-quota/durable-objects-billed-as-charged @unit
  Scenario: Durable Objects usage is the number of requests Cloudflare bills
    Given an account that received WebSocket messages and other invocations on its Durable Objects this period
    When its usage is compared with the included allowance
    Then a WebSocket message counts as a twentieth of a request
    And an HTTP, alarm or RPC invocation counts as one request each
    And the namespaces are ranked by the count the invoice uses

  @usage-quota/durable-objects-trends-billed-as-charged @unit
  Scenario: A Durable Objects trend counts what its usage counts
    Given one namespace of Durable Objects and its hourly and daily history
    When a reader opens that instance
    Then its hours and days count a WebSocket message as a twentieth of a request
    And the trend adds up to the usage figure shown for that namespace

  @usage-quota/durable-objects-unhibernated-messages-billed @unit
  Scenario: A WebSocket message is billed whether or not its Durable Object can hibernate
    Given a namespace that receives WebSocket messages on connections that keep it awake
    When its usage is compared with the included allowance
    Then each of those messages counts as a twentieth of a request

  @usage-quota/durable-objects-every-allowance @unit
  Scenario: Every Durable Objects allowance that can run out is measured
    Given an account whose Durable Objects run, read and write rows, and store data
    When its usage is compared with the included allowance
    Then compute duration, rows read, rows written and stored data each have their own usage
    And each names the namespaces that used it

  @usage-quota/durable-objects-duration-alerts @unit
  Scenario: Durable Objects duration on course to pass its allowance raises an alert
    Given Durable Objects whose steady compute duration will exceed the allowance before the period ends
    When the monitor checks usage
    Then it alerts on compute duration even though requests are well within their allowance
