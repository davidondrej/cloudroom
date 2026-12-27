import type { Context, Hono } from "hono";
import type { ZodOptional, ZodType, z } from "zod";

type Method = "get" | "post" | "patch" | "put" | "delete";

/** What one call takes and gives, in the shape Hono's client reads. */
export type Endpoint<I = {}, T = unknown, Code = 200, Format = "json"> = {
  input: I;
  output: T;
  status: Code;
  outputFormat: Format;
};

export interface Route<
  P extends string = string,
  M extends Method = Method,
  E = any,
  In = any,
> {
  path: P;
  method: M;
  sends: Sends;
  /** Types only: Hono's view of the call, and the input its handler gets. */
  endpoint: E;
  input: In;
}

/** What a call sends besides its path. A `.optional()` query may be left out. */
type Sends = {
  query?: ZodType;
  json?: ZodType;
  /** Types only: what callers may send when defaults fill in the rest of `json`. */
  body?: unknown;
  form?: unknown;
};
type Sent<P, S> = ([ParamNames<P>] extends [never]
  ? {}
  : { param: { [Name in ParamNames<P>]: string } }) &
  (S extends { body: infer B }
    ? { json: B }
    : S extends { json: infer J extends ZodType }
      ? { json: z.output<J> }
      : {}) &
  (S extends { form: infer F } ? { form: F } : {}) &
  (S extends { query: infer Q extends ZodType }
    ? Q extends ZodOptional<infer Inner extends ZodType>
      ? { query?: z.output<Inner> | undefined }
      : { query: z.output<Q> }
    : {});
type Checked<S> = S extends
  | { json: infer X extends ZodType }
  | { query: infer X extends ZodType }
  ? NonNullable<z.output<X>>
  : never;

/** "/threads/:id/files/:filePath{.+}" has "id" and "filePath". */
type ParamNames<P> = P extends `${string}:${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}`
    ? WithoutPattern<Name> | ParamNames<`/${Tail}`>
    : WithoutPattern<Rest>
  : never;
type WithoutPattern<Name> = Name extends `${infer Plain}{${string}`
  ? Plain
  : Name;

type Answering<P extends string, M extends Method, S, A> = Route<
  P,
  M,
  A extends [infer T, infer Code, infer Format]
    ? Endpoint<Sent<P, S>, T, Code, Format>
    : never,
  Checked<S>
>;
const verb =
  <M extends Method>(method: M) =>
  <const P extends string, const S extends Sends = {}>(path: P, sends?: S) => {
    const route = { path, method, sends: sends ?? {} } as Route<any, any>;
    return {
      reply: <T, Code = 200, Format = "json">(): Answering<
        P,
        M,
        S,
        [T, Code, Format]
      > => route,
      /** For a call with several answers: a union of [body, status, "json"]. */
      replies: <A extends [unknown, number, "json"]>(): Answering<P, M, S, A> =>
        route,
    };
  };
export const get = verb("get");
export const post = verb("post");
export const patch = verb("patch");
export const put = verb("put");
export const del = verb("delete");

type RoutesIn<T> = T extends Route
  ? T
  : T extends object
    ? { [K in keyof T]: RoutesIn<T[K]> }[keyof T]
    : never;
/** The schema Hono's client wants, read from (nested) routes. */
export type ApiSchema<T, R extends Route = Extract<RoutesIn<T>, Route>> = {
  [P in R["path"]]: {
    [One in Extract<R, { path: P }> as `$${One["method"]}`]: One["endpoint"];
  };
};

type Handler<P extends string, E, In> = (
  c: Omit<Context<{}, P>, "json"> & { json: (...reply: Reply<E>) => Response },
  ...input: [In] extends [never] ? [] : [In]
) => Response | Promise<Response>;
type Reply<E> =
  E extends Endpoint<any, infer T, infer Code, any>
    ? 200 extends Code
      ? [body: T, status?: Code]
      : [body: T, status: Code]
    : never;

type At<Schema, P extends keyof Schema, M extends Method> = Schema[P][`$${M}` &
  keyof Schema[P]];
type Reads<E> =
  E extends Endpoint<infer I, any, any, any>
    ? "json" extends keyof I
      ? I["json"]
      : "query" extends keyof I
        ? NonNullable<I["query"]>
        : never
    : never;
/** Takes a route, or for a plain schema: a path, its input schema if it has input, and the handler. */
interface Register<Schema, M extends Method> {
  <R extends Route<string, M>>(
    route: R,
    handler: Handler<R["path"], R["endpoint"], R["input"]>,
  ): void;
  <P extends string & keyof Schema, In extends Reads<At<Schema, P, M>>>(
    path: P,
    input: ZodType<In>,
    handler: Handler<P, At<Schema, P, M>, In>,
  ): void;
  <P extends string & keyof Schema>(
    path: [Reads<At<Schema, P, M>>] extends [never] ? P : never,
    handler: Handler<P, At<Schema, P, M>, never>,
  ): void;
}

/** Registers handlers that get their input already read and checked. */
export function typedRoutes<Schema>(
  app: Hono<any, any, any>,
  { onValidationError: fail = (message: string) => new Error(message) } = {},
) {
  const register = <M extends Method>(method: M) =>
    ((at: string | Route, ...rest: [ZodType, Function] | [Function]) => {
      const handler = rest.at(-1) as Function;
      const schema = rest.length > 1 ? rest[0] : undefined;
      const { path, sends } =
        typeof at === "object"
          ? at
          : {
              path: at,
              sends: { [method === "get" ? "query" : "json"]: schema } as Sends,
            };
      app.on(method.toUpperCase(), path, async (c: Context) => {
        const input = sends.json ?? sends.query;
        if (!input) return handler(c);
        const sent = sends.json ? await readJson(c, fail) : c.req.query();
        const { data, error } = input.safeParse(sent);
        if (error) throw fail(explain(error));
        return handler(c, data);
      });
    }) as Register<Schema, M>;
  return {
    get: register("get"),
    post: register("post"),
    patch: register("patch"),
    put: register("put"),
    del: register("delete"),
  };
}

/** An empty body reads as missing, so a schema with a default makes the body optional. */
async function readJson(c: Context, fail: (message: string) => Error) {
  try {
    const body = await c.req.text();
    return body === "" ? undefined : JSON.parse(body);
  } catch {
    throw fail("Invalid JSON request body");
  }
}

function explain({ issues: [issue] }: z.ZodError) {
  if (!issue) return "Invalid request";
  const missing = /^Invalid input: expected .*, received undefined$/;
  return missing.test(issue.message) ? "Required" : issue.message;
}
