# Edge function tests

Local only: an in-memory mock replaces supabase-js, so no Supabase project is touched.
Needs Deno 2.x and network access once (to fetch `@std/assert` and `@supabase/functions-js`).

From the repo root:

```
deno test --config supabase/tests/deno.json --allow-net=127.0.0.1 --allow-env --allow-read supabase/tests
deno check supabase/functions/claim-device/index.ts supabase/functions/ingest-telemetry/index.ts supabase/functions/report-event/index.ts
```

`import_map.json` maps the pinned `npm:@supabase/supabase-js@2.120.0` specifier to `mock_supabase.ts`;
update both if you change the version in the functions.
