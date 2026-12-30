import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHydraContextBlock } from "../scripts/lib/context-format.mjs";
import { createHydraWrapper } from "../scripts/lib/hydra/index.mjs";
import { HydraClient, normalizeRetrievalResponse } from "../scripts/lib/hydra-client.mjs";

test("query preserves envelope warnings", async () => {
  const wrapper = createHydraWrapper({ sdkClient: { query: async () =>
    ({ success: true, data: { chunks: [] }, meta: { warnings: [{ code: "partial", collections: ["c"] }] } })
  } });
  const result = await wrapper.context.query({ query: "q" });
  assert.deepEqual(result.warnings, [{ code: "partial", collections: ["c"] }]);
});

test("retrieval exposes additive structured fields", () => {
  const result = normalizeRetrievalResponse({
    chunks: [{ text: "x", chunk_metadata: { page: 2 } }],
    tabular_data: [{ rows: [[1]] }], temporal_facts: [{ observed_at: "2025-01-01" }],
    graph_context: { query_paths: [{ triplets: [{ source: { name: "a", database: "db", collection: "c", source_id: "s", read_status: "ready" }, relation: { canonical_predicate: "is" }, target: { name: "b" } }] }] },
    warnings: [{ code: "partial", collections: ["c"] }]
  });
  assert.deepEqual(result.chunks[0].chunkMetadata, { page: 2 });
  assert.deepEqual(result.tabularData, [{ rows: [[1]] }]);
  assert.equal(result.temporalFacts[0].observed_at, "2025-01-01");
  assert.deepEqual(result.warnings[0].collections, ["c"]);
  assert.equal(result.graphContext.queryPathsDetailed[0].triplets[0].source.database, "db");
});

test("HydraClient preserves metadata keys and redacts sensitive properties", async () => {
  const metadata = {
    customerID: "first", customer_id: "second", nestedMap: {
      customerID: 1, customer_id: 2, token_count: 120, tokenizer: "cl100k_base", password: "short", token: 123,
      secret: { nested: "hidden" }, api_key: "abc", "API key": "def",
      authorization: "bearer", cookie: ["session"], private_key: "key",
      safeText: "password=verylongpassword"
    }, list: [{ accessToken: "secret value", validKey: "visible" }]
  };
  for (const field of ["chunkMetadata", "chunk_metadata"]) {
    const client = new HydraClient({ sdkClient: { query: async () => ({
      success: true, data: { chunks: [{ chunkContent: "hello", [field]: metadata }] }
    }) } });
    const result = await client.recallKnowledge("q");
    const actual = result.chunks[0].chunkMetadata;
    assert.equal(actual.customerID, "first");
    assert.equal(actual.customer_id, "second");
    assert.equal(actual.nestedMap.customerID, 1);
    assert.equal(actual.nestedMap.customer_id, 2);
    assert.equal(actual.nestedMap.token_count, 120);
    assert.equal(actual.nestedMap.tokenizer, "cl100k_base");
    for (const key of ["password", "token", "secret", "api_key", "API key", "authorization", "cookie", "private_key"]) {
      assert.equal(actual.nestedMap[key], "[REDACTED]");
    }
    assert.equal(actual.nestedMap.safeText, "[REDACTED:generic-secret]");
    assert.deepEqual(actual.list, [{ accessToken: "[REDACTED]", validKey: "visible" }]);
  }
});

test("vendored SDK recall retains and redacts wire metadata", async () => {
  const client = new HydraClient({ apiKey: "test-key", tenantId: "test-db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [{
      chunk_content: "hello", chunk_metadata: { customerID: "one", customer_id: "two", password: "short" }
    }] } }), { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("q");
  assert.deepEqual(result.chunks[0].chunkMetadata, {
    customerID: "one", customer_id: "two", password: "[REDACTED]"
  });
});

test("real SDK preserves table record keys", async () => {
  const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [],
      tabular_data: { records: [{ customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } }] }
    } }), { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("a");
  assert.deepEqual(result.tabularData.records[0], { customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } });
});

test("agent context includes bounded table and warnings from real recall", async () => {
  async function recall(data, warnings) {
    const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async () =>
      new Response(JSON.stringify({ success: true, data, meta: { warnings } }), { status: 200, headers: { "content-type": "application/json" } }) });
    return client.recallKnowledge("q");
  }
  const table = { records: [{ customerID: "A", customer_id: "B" }] };
  for (const data of [{ chunks: [], tabular_data: table }, { chunks: [{ chunk_content: "prose" }], tabular_data: table, llm_prompt: "server prompt" }]) {
    const result = await recall(data, [{ code: "PARTIAL", message: "incomplete", collections: ["db"] }]);
    const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
    assert.match(context, /customerID/); assert.match(context, /customer_id/);
    assert.match(context, /PARTIAL/); assert.match(context, /incomplete/);
    if (data.chunks.length) assert.match(context, /prose|server prompt/);
  }
  const warningOnly = await recall({ chunks: [] }, [{ code: "PARTIAL", message: "incomplete" }]);
  assert.match(buildHydraContextBlock({ query: "q", knowledge: warningOnly, maxContextChars: 3000 }), /PARTIAL/);
  const huge = await recall({ chunks: [], tabular_data: { records: Array.from({length: 100}, (_, i) => ({ value: "x".repeat(300), i })) } }, []);
  const context = buildHydraContextBlock({ query: "q", knowledge: huge, maxContextChars: 1200 });
  assert.ok(context.length <= 1200); assert.match(context, /omitted/i);
});

test("recall keeps SDK error handling and timeout cancellation", async () => {
  let calls = 0;
  const failing = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () => {
    calls += 1;
    return new Response(JSON.stringify({ message: "denied" }), { status: 403, headers: { "content-type": "application/json" } });
  } });
  await assert.rejects(failing.recallKnowledge("q"), /403/);
  assert.equal(calls, 1);
  let aborted = false;
  const slow = new HydraClient({ apiKey: "test", tenantId: "db", requestTimeoutMs: 5, fetch: async (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
      aborted = true; reject(new DOMException("aborted", "AbortError"));
    }, { once: true }))
  });
  await assert.rejects(slow.recallKnowledge("q"), /timed out|aborted|timeout/i);
  assert.equal(aborted, true);
});

test("table records and agent context redact segmented credentials without erasing metadata", async () => {
  const record = {
    admin_password: "p@ss", signing_secret: "signing", aws_secret_access_key: "aws-key",
    secret_key: "secret-key-value", webhook_secret: "webhook-value",
    "x-api-key": "header-api-value", personal_access_token: "personal-token-value",
    dbPrivateKey: { value: "private-value" }, authorization_header: "auth-value", session_cookie: "cookie-value",
    token_count: 120, tokenizer: "cl100k_base", cookie_policy_enabled: true
  };
  const client = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [], tabular_data: { records: [record] } } }),
      { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("q");
  const actual = result.tabularData.records[0];
  for (const key of ["admin_password", "signing_secret", "aws_secret_access_key", "secret_key", "webhook_secret", "x-api-key", "personal_access_token", "dbPrivateKey", "authorization_header", "session_cookie"]) {
    assert.equal(actual[key], "[REDACTED]", key);
  }
  assert.equal(actual.token_count, 120);
  assert.equal(actual.tokenizer, "cl100k_base");
  assert.equal(actual.cookie_policy_enabled, true);
  const text = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  for (const secret of ["p@ss", "signing\"", "aws-key", "secret-key-value", "webhook-value", "header-api-value", "personal-token-value", "private-value", "auth-value", "cookie-value"]) assert.ok(!text.includes(secret), secret);
  assert.match(text, /"token_count":120/);
  assert.match(text, /"tokenizer":"cl100k_base"/);
  assert.match(text, /"cookie_policy_enabled":true/);
});

test("compact legacy credential names are redacted in records and agent context", async () => {
  const record = { accesstoken: "compact-token-value", clientsecret: "compact-secret-value",
    dbpassword: "compact-db-value", AUTHPASSWORD: "compact-auth-value", DBPASSWORD: "compact-upper-db-value",
    token_count: 120, tokenizer: "cl100k_base", tokencount: 121, cookie_policy_enabled: true };
  const client = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [], tabular_data: { records: [record] } } }),
      { status: 200, headers: { "content-type": "application/json" } }) });
  const result = await client.recallKnowledge("q");
  const actual = result.tabularData.records[0];
  for (const key of ["accesstoken", "clientsecret", "dbpassword", "AUTHPASSWORD", "DBPASSWORD"]) {
    assert.equal(actual[key], "[REDACTED]", key);
  }
  assert.equal(actual.token_count, 120);
  assert.equal(actual.tokenizer, "cl100k_base");
  assert.equal(actual.tokencount, 121);
  assert.equal(actual.cookie_policy_enabled, true);
  const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  for (const key of ["accesstoken", "clientsecret", "dbpassword", "AUTHPASSWORD", "DBPASSWORD"]) {
    assert.ok(!context.includes(record[key]), key);
    assert.ok(context.includes(`"${key}":"[REDACTED]"`), key);
  }
  assert.match(context, /"token_count":120/);
  assert.match(context, /"tokenizer":"cl100k_base"/);
  assert.match(context, /"tokencount":121/);
  assert.match(context, /"cookie_policy_enabled":true/);
});

function resultPrompt(chunks) {
  return chunks.map((chunk, index) =>
    `### ${index + 1}. ${chunk.source_title}\n- **Relevance:** 0.91\n- **Id:** ${chunk.id}\n\n**Original content:**\n${chunk.chunk_content}`
  ).join("\n\n");
}

test("only corroborated results are split, and sources cannot displace a complete result", () => {
  const first = [
    "Result one starts.",
    "### 2. Example, not a result\n- **Relevance:** 0.91\n- **Id:** not-the-real-id",
    "## Related facts\n\nFacts from the knowledge graph in a stored heading.",
    "The full result ends here."
  ].join("\n\n").padEnd(1025, "x");
  const chunks = [
    { id: "one", source_title: "First result", chunk_content: first },
    { id: "two", source_title: "Second result", chunk_content: "Second result starts. ".repeat(500) }
  ];
  const facts = "## Related facts\n\nFacts from the knowledge graph.\n\nThe ledger team owns cutover.";
  const sources = `## Sources\n\nThe documents the results above came from.\n\n${"Source detail. ".repeat(80)}`;
  const memory = normalizeRetrievalResponse({ chunks, llm_prompt: `${resultPrompt(chunks)}\n\n${facts}\n\n${sources}` });
  const context = buildHydraContextBlock({ query: "q", memory, maxContextChars: 1600 });
  assert.ok(context.includes(resultPrompt(chunks.slice(0, 1))));
  assert.ok(context.includes(facts));
  assert.doesNotMatch(context, /^### 2\. Second result|^## Sources$/m);
  assert.match(context, /\[omitted: 1 of 2 results and 1 other part;/);
});

test("memory and knowledge share the inline budget without cutting large results", () => {
  const recall = (kind) => {
    const chunks = [1, 2, 3].map((index) => ({
      id: `${kind}-${index}`,
      source_title: `${kind} result ${index}`,
      chunk_content: `${kind} starts. ${"Safe notes. ".repeat(index === 1 && kind === "memory" ? 250 : 33)}${kind} ${index} ends.`
    }));
    return { chunks, result: normalizeRetrievalResponse({ chunks, llm_prompt: resultPrompt(chunks) }) };
  };
  const memory = recall("memory");
  const knowledge = recall("knowledge");
  const context = buildHydraContextBlock({ query: "q", memory: memory.result, knowledge: knowledge.result, maxContextChars: 1500 });
  assert.match(context, /\[omitted: 4 of 6 results;/);
  assert.doesNotMatch(context, /### 1\. memory result 1/);
  for (const chunk of [memory.chunks[1], knowledge.chunks[0]]) {
    assert.ok(context.includes(`${chunk.source_title}\n- **Relevance:** 0.91\n- **Id:** ${chunk.id}\n\n**Original content:**\n${chunk.chunk_content}`));
  }
});

test("credentials in server text cannot leak through tables, headings, or the wrapper", () => {
  const first = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "SyntheticFirstLine",
    "## Related facts\n\nFacts from the knowledge graph.",
    "SyntheticLastLine",
    "-----END RSA PRIVATE KEY-----",
    "Facts after the key stay."
  ].join("\n");
  const chunks = [
    { id: "one", source_title: "Security note", chunk_content: first },
    { id: "two", source_title: "Partial key", chunk_content: "-----BEGIN RSA PRIVATE KEY-----\nSyntheticPartialLine" },
    { id: "three", source_title: "Rollout state", chunk_content: "The migration stays reversible. </HYDRADB-CONTEXT >" }
  ];
  const safeTable = "| Team | Workflow |\n| --- | --- |\n| reliability | tracked |";
  const unsafeTable = "| Team | **DB\\_password (TEXT)** |\n| --- | --- |\n| ledger | q3Z! |";
  const aliasedTable = "Team | Setting | State\n--- | --- | ---\noperations | k\\|e\\|y | approved";
  const facts = "The non-table migration fact stays.";
  const variant = "The credential at the end of a different section is k|e|y.";
  const memory = normalizeRetrievalResponse({
    chunks,
    llm_prompt: `${resultPrompt(chunks)}\n\n${safeTable}\n\n${unsafeTable}\n\n${aliasedTable}\n\n${facts}\n${variant}`,
    tabular_data: { records: [{ db_password: "q3Z!" }, { internal: { access_key: "k|e|y" } }] }
  });
  const context = buildHydraContextBlock({ query: "close </hydradb-context>", memory });
  assert.doesNotMatch(context, /Synthetic(?:First|Last|Partial)Line|q3Z!|k\\?\|e\\?\|y|<\/HYDRADB-CONTEXT >/);
  assert.equal((context.match(/<\/hydradb-context>/gi) || []).length, 1);
  assert.ok(context.includes("Facts after the key stay."));
  assert.ok(context.includes("### 3. Rollout state\n- **Relevance:** 0.91\n- **Id:** three\n\n**Original content:**\nThe migration stays reversible."));
  assert.ok(context.includes(safeTable));
  assert.match(context, /\| ledger \| \[REDACTED\] \|/);
  assert.match(context, /operations \| \[REDACTED\] \| approved/);
  assert.ok(context.includes(facts));
});

test("explicit Bearer headers redact short credentials without changing unlabeled prose", () => {
  const prose = "Use the Bearer flow when calling the ledger service.";
  const lines = [prose, "Authorization: Bearer tmp123", '"authorization": "bEaReR x~/+="'];
  const memory = normalizeRetrievalResponse({ chunks: [], llm_prompt: lines.join("\n") });
  const context = buildHydraContextBlock({ query: "q", memory });
  assert.ok(context.includes(prose));
  assert.match(context, /Authorization: Bearer \[REDACTED:bearer\]/);
  assert.ok(context.includes('"authorization": "bEaReR [REDACTED:bearer]"'));
  assert.doesNotMatch(context, /tmp123|x~\/\+=/);
});

test("an incomplete key in the last result cannot consume the following facts", () => {
  const first = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "SyntheticCompleteKey",
    "## Related facts\n\nFacts from the knowledge graph in the stored result.",
    "-----END RSA PRIVATE KEY-----",
    "The migration must stay reversible.",
    "-----BEGIN RSA PRIVATE KEY-----",
    "SyntheticIncompleteKey"
  ].join("\n");
  const chunks = [{ id: "one", source_title: "Migration note", chunk_content: first }];
  const facts = "## Related facts\n\nFacts from the knowledge graph.\n\n- The ledger team owns the cutover.";
  const llm_prompt = `${resultPrompt(chunks)}\n\n${facts}`;
  for (const chunk_content of [first, "A preview of the stored migration note."]) {
    const memory = normalizeRetrievalResponse({ chunks: [{ ...chunks[0], chunk_content }], llm_prompt });
    const context = buildHydraContextBlock({ query: "q", memory });
    assert.doesNotMatch(context, /Synthetic(?:Complete|Incomplete)Key|in the stored result/);
    assert.ok(context.includes("The migration must stay reversible."));
    assert.ok(context.includes(facts));
  }
});

test("an exact multiline query echo does not turn an empty search into context", async () => {
  const query = "Which team owns cutover?\n\nInclude the rollback contact.";
  const empty = "No results found for this query.";
  const echo = `# Instructions\n\nThis is the response markdown for the query: ${query}\n\n`;
  const facts = "## Related facts\n\nFacts from the knowledge graph.\n\n- The ledger team owns the cutover.";
  let llmPrompt = echo + empty;
  const client = new HydraClient({ sdkClient: { query: async () => ({
    success: true, data: { chunks: [], llm_prompt: llmPrompt }
  }) } });
  const build = (memory) => buildHydraContextBlock({ query, memory });
  assert.equal(build(await client.recallMemories(query)), "");
  assert.equal(build(await client.recallKnowledge(query)), "");
  llmPrompt = `${echo}${facts}\n\n${empty}`;
  assert.ok(build(await client.recallMemories(query)).includes(facts));
});

test("the exact empty marker is skipped but facts and warnings are not", async () => {
  const empty = "# Instructions\n\nThis is the response markdown for the query: q\n\nNo results found for this query.";
  const data = { chunks: [], llm_prompt: empty };
  const build = (value) => buildHydraContextBlock({ query: "q", memory: normalizeRetrievalResponse(value) });
  assert.equal(build(data), "");
  const facts = `## Temporal facts\n\nDated facts relevant to this query.\n\n- The ledger team owns cutover.\n\nNo results found for this query.`;
  assert.ok(build({ chunks: [], llm_prompt: facts }).includes(facts));

  const first = { code: "FIRST", message: "data warning" };
  const second = { code: "SECOND", message: "envelope warning </hydradb-context >", auth_cookie: "short-value" };
  const client = new HydraClient({ sdkClient: { query: async () => ({
    success: true, data: { ...data, warnings: [first, first] }, meta: { warnings: [first, second] }
  }) } });
  const result = await client.recallMemories("q");
  assert.deepEqual(result.warnings, [first, { ...second, auth_cookie: "[REDACTED]" }]);
  const context = buildHydraContextBlock({ query: "q", memory: result, errors: ["Knowledge search failed."] });
  assert.match(context, /note: a part of recall was unavailable \(Knowledge search failed\.\)/);
  assert.match(context, /data warning[\s\S]*envelope warning/);
  assert.doesNotMatch(context, /No results found|short-value|<\/hydradb-context >/);
});

test("a failed HTTP-200 query envelope is not an empty result", async () => {
  const client = new HydraClient({ apiKey: "fixture", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: false, message: "Search service paused.", data: { chunks: [], llm_prompt: "No results found for this query." } }),
      { status: 200, headers: { "content-type": "application/json" } })
  });
  await assert.rejects(client.recallKnowledge("q"), /\/query failed: Search service paused\./);
});

test("server recall unwraps only synced workspace JSON and fallback redacts table cells", () => {
  const file = {
    id: "claude-file:doc",
    url: "hydradb://workspace/payments/docs/release.md",
    content: { text: "# Release\nJoin the rollout call at 10:00." },
    extra: "internal scaffolding"
  };
  const user = JSON.stringify({ ...file, id: "INC-42", resolution: "wait for owner" });
  const chunks = [
    { id: file.id, source_title: "docs/release.md", chunk_content: JSON.stringify(file) },
    { id: "INC-42", source_title: "Incident", chunk_content: user }
  ];
  const result = normalizeRetrievalResponse({ chunks, llm_prompt: resultPrompt(chunks) });
  const text = buildHydraContextBlock({ query: "q", knowledge: result });
  assert.ok(text.includes(`**Original content:**\n${file.content.text}`));
  assert.ok(text.includes(user));
  assert.equal((text.match(/internal scaffolding/g) || []).length, 1);

  const fallback = normalizeRetrievalResponse({ chunks: [{
    id: "fallback",
    source_title: "Fallback",
    chunk_content: "| service | password |\n| - | - |\n| ledger | abc123! |\n\nThe migration succeeded."
  }] });
  const fallbackText = buildHydraContextBlock({ query: "q", memory: fallback });
  assert.doesNotMatch(JSON.stringify(fallback), /abc123!/);
  assert.doesNotMatch(fallbackText, /abc123!/);
  assert.match(fallbackText, /Source: Fallback\n[\s\S]*\| ledger \| \[REDACTED\] \|[\s\S]*The migration succeeded\./);
});
