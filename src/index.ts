import { join } from "node:path";
import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { swagger } from "@elysiajs/swagger";
import logixlysia from "logixlysia";
import { TimbalApiError } from "@timbal-ai/timbal-sdk";
import {
  CHANNELS_PUBLIC_PATHS,
  timbalAuth,
  timbalChannels,
  timbalMcp,
} from "@timbal-ai/timbal-sdk/elysia";
import { healthcheckRoutes } from "./routes/healthcheck";
import { sessionRoutes } from "./routes/session";
import { workforceRoutes } from "./routes/workforce";
import { fileRoutes } from "./routes/files";
import { runRoutes } from "./routes/runs";

const DOCS_PAGE_PATH = join(import.meta.dir, "pages", "docs.html");

const coreApp = new Elysia()
  .use(timbalAuth({ publicPaths: [...CHANNELS_PUBLIC_PATHS] }))
  .use(timbalChannels())
  .use(timbalMcp())
  .use(
    swagger({
      path: "/api-spec",
      documentation: {
        info: {
          title: "Blueprint API",
          version: "1.0.0",
          description: "A production-ready Timbal API",
        },
        tags: [
          { name: "Health", description: "Health check endpoints" },
          { name: "Session", description: "Current user session" },
          { name: "Workforce", description: "Workforce component endpoints" },
          { name: "Files", description: "File upload for chat attachments" },
          { name: "Conversations", description: "The signed-in user's past conversations with the agents" },
        ],
        components: {
          securitySchemes: {
            bearerAuth: {
              type: "http",
              scheme: "bearer",
              description:
                "Auth is pre-configured to directly use your Timbal access token. You can also use your API key.",
            },
          },
        },
        security: [{ bearerAuth: [] }],
      },
    }),
  )
  .get(
    "/docs",
    async ({ path }) => {
      const prefix = path.startsWith("/api") ? "/api" : "";
      const html = await Bun.file(DOCS_PAGE_PATH).text();
      return new Response(html.replaceAll("{{PREFIX}}", prefix), {
        headers: { "Content-Type": "text/html" },
      });
    },
    { detail: { hide: true } },
  )
  .get(
    "/favicon.png",
    ({ redirect }) => redirect("https://content.timbal.ai/assets/favicon.png"),
    { detail: { hide: true } },
  )
  .get(
    "/",
    ({ redirect, path }) => {
      const prefix = path.startsWith("/api") ? "/api" : "";
      return redirect(`${prefix}/docs`);
    },
    { detail: { hide: true } },
  )
  .use(healthcheckRoutes)
  .use(sessionRoutes)
  .use(workforceRoutes)
  .use(fileRoutes)
  .use(runRoutes);

const app = new Elysia()
  .use(cors())
  .use(
    logixlysia({
      config: {
        showStartupMessage: false,
        customLogFormat: "{now} {level} {duration} {method} {pathname} {status}",
      },
    }),
  )
  .onError({ as: "global" }, ({ error, request, set }) => {
    const isNotFound = (error as { code?: string }).code === "NOT_FOUND";
    if (!isNotFound) {
      console.error(`[${request.method}] ${new URL(request.url).pathname}`, error);
    }
    if (error instanceof TimbalApiError) {
      // Pass through real HTTP statuses; map SDK-internal preconditions
      // (timeout / network / missing auth → statusCode 0) to 502.
      set.status =
        error.isClientError() || error.isServerError() ? error.statusCode : 502;
      return { error: error.message };
    }
  })
  .use(coreApp)
  .group("/api", (app) => app.use(coreApp))
  // Bun drops a connection after `idleTimeout` seconds with no bytes sent, and
  // Elysia's default is 30: a slower route (a long tool call, an LLM-backed
  // handler) gets an empty reply. 255 is Bun's maximum.
  .listen({ port: Number(process.env.PORT) || 3000, idleTimeout: 255 });

console.log(
  `Timbal API is running at http://${app.server?.hostname}:${app.server?.port}`,
);
console.log(
  `API Documentation available at http://${app.server?.hostname}:${app.server?.port}/docs`,
);
