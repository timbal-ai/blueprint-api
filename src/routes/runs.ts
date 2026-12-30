import { Elysia, t } from "elysia";
import type { Timbal, TimbalApiError } from "@timbal-ai/timbal-sdk";

/**
 * The conversations a person has had with this project's agents, as the
 * platform stored them: every agent run belongs to a conversation (`group_id`)
 * and carries its trace. `@timbal-ai/timbal-react` reads these two routes
 * (`useConversations`, `useConversation`) to list and reopen them.
 *
 * A person reads their own and nobody else's. The platform shows a project's
 * admins every run in it, so both routes hold to the caller's `user_id`.
 */

interface PlatformRun {
  id: string;
  user?: { id: string | number } | null;
  [key: string]: unknown;
}

interface RunsPage {
  runs: PlatformRun[];
  next_page_token?: string | null;
}

class HistoryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * By shape and not `instanceof`: the client `timbalAuth` injects comes from the
 * SDK's `/elysia` bundle, which carries a `TimbalApiError` class of its own.
 */
function isPlatformError(error: unknown): error is TimbalApiError {
  return error instanceof Error && typeof (error as Partial<TimbalApiError>).statusCode === "number";
}

/**
 * With sign-in off everybody is the project's service identity, so "my
 * conversations" would be everybody's: this is the one route that needs the
 * caller's own session (`timbalAuth` leaves it null then) and not
 * `timbal.getSession()`, which would answer with the service user.
 */
function callerId(session: { user_id: string } | null | undefined): string {
  if (!session) {
    throw new HistoryError(403, "SIGN_IN_REQUIRED", "Conversation history needs a signed-in user.");
  }
  return String(session.user_id);
}

function projectPath(timbal: Timbal): string {
  const { orgId, projectId } = timbal.apiClient.getConfig();
  if (!orgId || !projectId) {
    throw new HistoryError(503, "NO_PROJECT", "Conversation history needs TIMBAL_ORG_ID and TIMBAL_PROJECT_ID.");
  }
  return `orgs/${orgId}/projects/${projectId}`;
}

/**
 * The platform filters runs by a component's numeric id. The browser may hold
 * its manifest id or its name instead (`GET /workforce` lists all three).
 */
async function componentId(timbal: Timbal, project: string, identifier: string): Promise<string> {
  if (/^\d+$/.test(identifier)) return identifier;
  const { rev } = timbal.apiClient.getConfig();
  const { data } = await timbal.apiClient.get<{
    workforce?: { id: string | number; uid?: string | null; name?: string }[];
  }>(`${project}/workforce`, { rev });
  const found = data.workforce?.find((item) => item.uid === identifier || item.name === identifier);
  if (!found) throw new HistoryError(404, "NOT_FOUND", "No such workforce component.");
  return String(found.id);
}

export const runRoutes = new Elysia({ prefix: "/runs" })
  .onError(({ error, set }) => {
    if (error instanceof HistoryError) {
      set.status = error.status;
      return { error: error.message, code: error.code };
    }
    if (isPlatformError(error)) {
      // A real HTTP status passes through; the SDK's own (0: timeout, network) is a 502.
      set.status = error.statusCode >= 400 ? error.statusCode : 502;
      return { error: error.message, code: error.code };
    }
  })
  .onAfterHandle(({ set }) => {
    set.headers["cache-control"] = "private, no-store";
  })
  .get(
    "/",
    async ({ query, timbal, session }: any) => {
      const project = projectPath(timbal);
      const userId = callerId(session);
      const { workforce_id, ...rest } = query as Record<string, string | undefined>;
      const { data } = await (timbal as Timbal).apiClient.get<RunsPage>(`${project}/runs`, {
        ...rest,
        ...(workforce_id && { workforce_id: await componentId(timbal, project, workforce_id) }),
        user_id: userId,
      });
      return { runs: data.runs ?? [], next_page_token: data.next_page_token ?? null };
    },
    {
      // What the platform's list takes and a chat needs. `user_id` is not among them: it is the caller's.
      query: t.Object({
        roots: t.Optional(t.String({ description: "`true` for one row per conversation" })),
        workforce_id: t.Optional(t.String({ description: "Only this component's: its id, manifest id or name" })),
        group_id: t.Optional(t.String({ description: "Every turn of one conversation" })),
        page_token: t.Optional(t.String({ description: "`next_page_token` of the page before" })),
        sort_by: t.Optional(t.String()),
        sort_order: t.Optional(t.String()),
      }),
      detail: {
        summary: "List the caller's conversations",
        description: "The signed-in user's own agent runs, newest first. With `roots=true`, one row per conversation.",
        tags: ["Conversations"],
      },
    },
  )
  .get(
    "/:id",
    async ({ params, timbal, session }: any) => {
      const project = projectPath(timbal);
      const userId = callerId(session);
      const { data } = await (timbal as Timbal).apiClient.get<PlatformRun>(`${project}/runs/${params.id}`);
      if (String(data.user?.id) !== userId) throw new HistoryError(404, "NOT_FOUND", "No such conversation.");
      return data;
    },
    {
      params: t.Object({ id: t.String({ pattern: "^[A-Za-z0-9_-]+$" }) }),
      detail: {
        summary: "Get one turn with its trace",
        description: "One of the caller's own runs, with the trace its messages are rebuilt from.",
        tags: ["Conversations"],
      },
    },
  );
