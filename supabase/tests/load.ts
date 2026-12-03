// Loads an edge function's source with Deno.serve captured, so tests can call its handler directly.
export type Handler = (req: Request) => Promise<Response> | Response;

export async function loadHandler(name: string): Promise<Handler> {
  let handler!: Handler;
  const realServe = Deno.serve;
  Object.defineProperty(Deno, "serve", { value: (h: Handler) => { handler = h; }, configurable: true, writable: true });
  Deno.env.set("SUPABASE_URL", "http://mock");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role");
  try {
    await import(new URL(`../functions/${name}/index.ts`, import.meta.url).href);
  } finally {
    Object.defineProperty(Deno, "serve", { value: realServe, configurable: true, writable: true });
  }
  return handler;
}

export const makePost = (handler: Handler, url: string) => async (body: unknown, jwt?: string) => {
  const r = await handler(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
    body: JSON.stringify(body),
  }));
  return { status: r.status, body: await r.json() };
};
