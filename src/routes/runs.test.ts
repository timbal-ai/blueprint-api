import { afterEach, describe, expect, test } from "bun:test";
import { Elysia, type AnyElysia } from "elysia";
import { timbalAuth } from "@timbal-ai/timbal-sdk/elysia";
import { runRoutes } from "./runs";

/**
 * The real SDK and the real auth plugin against a small platform: Ana (7) is
 * an admin, so the platform would show her everybody's runs; Bo (8) is not.
 */
const PEOPLE: Record<string, string> = { "ana-token": "7", "bo-token": "8", service: "1" };
const RUNS = [
  { id: "101", group_id: "101", parent_id: null, idempotency_key: "0abc", user: { id: "7" }, workforce: { id: "55", uid: "desk" }, trace: [{ call_id: "a" }] },
  { id: "102", group_id: "101", parent_id: "101", idempotency_key: "0abd", user: { id: "7" }, workforce: { id: "55", uid: "desk" }, trace: [] },
  { id: "201", group_id: "201", parent_id: null, idempotency_key: "0abe", user: { id: "8" }, workforce: { id: "55", uid: "desk" }, trace: [] },
];

const servers: { stop: (now?: boolean) => unknown }[] = [];
const saved = new Map<string, string | undefined>();
function env(key: string, value: string | undefined) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

async function setup({ signIn = true, listStatus = 200 } = {}) {
  const asked: URL[] = [];
  // The SDK keeps a project's sign-in settings for a while: each kind is a project of its own.
  const id = signIn ? "2" : "3";
  const platform = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const me = PEOPLE[request.headers.get("authorization")?.replace("Bearer ", "") ?? ""];
      if (!me) return Response.json({ message: "Unauthorized" }, { status: 401 });
      const project = { id, name: "Desk", auth_enabled: signIn, auth_providers: ["email"], workforce: [] };
      if (url.pathname === "/me") return Response.json({ session: { user_id: Number(me) }, project });
      if (url.pathname === `/orgs/1/projects/${id}`) return Response.json(project);
      asked.push(url);
      if (url.pathname === `/orgs/1/projects/${id}/workforce`) return Response.json({ workforce: [{ id: 55, uid: "desk", name: "front-desk" }] });
      if (url.pathname === `/orgs/1/projects/${id}/runs`) {
        if (listStatus !== 200) return Response.json({ message: "Insufficient permissions", code: "FORBIDDEN" }, { status: listStatus });
        const query = url.searchParams;
        const runs = RUNS.filter(
          (run) =>
            (!query.has("user_id") || run.user.id === query.get("user_id")) &&
            (!query.has("workforce_id") || run.workforce.id === query.get("workforce_id")) &&
            (!query.has("group_id") || run.group_id === query.get("group_id")) &&
            (query.get("roots") !== "true" || run.parent_id === null),
        ).map(({ trace: _, ...run }) => run);
        return Response.json({ runs, next_page_token: "50" });
      }
      const asks = url.pathname.split("/").pop()!;
      const run = RUNS.find((row) => [row.id, row.idempotency_key].includes(asks));
      return run ? Response.json(run) : Response.json({ message: "Forbidden" }, { status: 403 });
    },
  });
  servers.push(platform);
  env("TIMBAL_BASE_URL", `http://localhost:${platform.port}`);
  env("TIMBAL_ORG_ID", "1");
  env("TIMBAL_PROJECT_ID", id);
  env("TIMBAL_PROJECT_SECRET", "service");
  for (const key of ["TIMBAL_START_WORKFORCE", "TIMBAL_WORKFORCE", "TIMBAL_STUDIO", "TIMBAL_AUTH_MODE"]) env(key, undefined);
  const app: AnyElysia = new Elysia()
    .use(timbalAuth({ configRefresh: false, configRoute: false, cron: false }))
    .group("/api", (api) => api.use(runRoutes));
  app.listen(0);
  servers.push(app);
  const get = (path: string, token: string | null = "ana-token") =>
    fetch(`http://localhost:${app.server!.port}/api${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { get, asked };
}
const ids = async (response: Response) => ((await response.json()) as { runs: { id: string }[] }).runs.map((run) => run.id);

const last = (asked: URL[]) => asked[asked.length - 1]!;

describe("GET /runs", () => {
  test("lists one row per conversation, and an admin still reads only their own", async () => {
    const { get } = await setup();
    const res = await get("/runs?roots=true&workforce_id=55&sort_by=created_at&sort_order=desc");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await res.clone().json()) as { next_page_token: string };
    expect(body.next_page_token).toBe("50");
    expect(await ids(res)).toEqual(["101"]);
    expect(await ids(await get("/runs?roots=true", "bo-token"))).toEqual(["201"]);
  });

  test("the caller cannot ask for somebody else's", async () => {
    const { get, asked } = await setup();
    expect(await ids(await get("/runs?user_id=8&user_id=7"))).toEqual(["101", "102"]);
    expect(last(asked).searchParams.getAll("user_id")).toEqual(["7"]);
  });

  test("gives every turn of one conversation and passes the page on", async () => {
    const { get, asked } = await setup();
    expect(await ids(await get("/runs?group_id=101&page_token=50"))).toEqual(["101", "102"]);
    expect(last(asked).searchParams.get("page_token")).toBe("50");
  });

  test("takes a component by manifest id or name, and says when there is none", async () => {
    const { get, asked } = await setup();
    for (const name of ["desk", "front-desk"]) {
      expect(await ids(await get(`/runs?roots=true&workforce_id=${name}`))).toEqual(["101"]);
      expect(last(asked).searchParams.get("workforce_id")).toBe("55");
    }
    expect((await get("/runs?workforce_id=nobody")).status).toBe(404);
  });

  test("keeps the platform's own refusal", async () => {
    const { get } = await setup({ listStatus: 403 });
    const res = await get("/runs?roots=true");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  test("a project without sign-in has no history: its visitors share one identity", async () => {
    const { get, asked } = await setup({ signIn: false });
    for (const path of ["/runs?roots=true", "/runs/101"]) {
      const res = await get(path, null);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "SIGN_IN_REQUIRED" });
    }
    expect(asked).toEqual([]);
  });

  test("a caller without a session is turned away before the platform is asked", async () => {
    const { get, asked } = await setup();
    expect((await get("/runs", null)).status).toBe(401);
    expect(asked).toEqual([]);
  });
});

describe("GET /runs/:id", () => {
  test("gives a turn with its trace, by either of its ids", async () => {
    const { get } = await setup();
    for (const id of ["101", "0abc"]) {
      const res = await get(`/runs/${id}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: "101", trace: [{ call_id: "a" }] });
    }
  });

  test("somebody else's is not there, even for an admin the platform would show it to", async () => {
    const { get } = await setup();
    const res = await get("/runs/201");
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain("201");
  });

  test("an id cannot climb to another path of the platform", async () => {
    const { get, asked } = await setup();
    expect((await get("/runs/%2e%2e%2fworkforce")).status).toBe(422);
    expect(asked).toEqual([]);
  });
});
