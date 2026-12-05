// A filter between the sandbox and the Mac's Docker, for local runs only.
// The Docker socket gives whoever holds it the whole machine: a container can mount / or run privileged. So the sandbox
// never sees that socket. It sees this proxy's socket, and the proxy passes on only what a target's compose stack needs:
// containers, networks and volumes of a target's compose project (com.docker.compose.project), with no host privileges,
// and host dirs mounted only from inside the run's clone. Image pulls and builds pass. Everything else gets a 403.
// ponytail: a container that passes still has its own network outside the sandbox's allowlist, and may run any image.
import { connect } from "node:net";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { loadTarget, TARGETS_DIR } from "./config";

export const PROJECT_LABEL = "com.docker.compose.project";
// Docker Desktop's socket. /var/run/docker.sock links to it.
export const DOCKER_SOCKET = join(homedir(), ".docker/run/docker.sock");

// The compose project name of a target: its repo's name. undefined: the factory cannot read the target file.
// The clone's dir is always run/target, so compose would name every project "target": startDockerProxy sets this name instead.
export function targetProject(name: string): string | undefined {
  try {
    const t = loadTarget(name);
    return (t.githubRepo ?? t.projectPath).split("/").pop()!.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  } catch {
    return undefined; // a target file the factory cannot read runs nothing either
  }
}

export function targetProjects(dir = TARGETS_DIR): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".yml")).flatMap((f) => targetProject(f.slice(0, -4)) ?? []);
}

// What the rules need to know about Docker objects that already exist. undefined: there is no such object.
export interface Lookup {
  containerProject(id: string): Promise<string | undefined>;
  execContainer(id: string): Promise<string | undefined>;
  networkProject(id: string): Promise<string | undefined>;
  volumeProject(name: string): Promise<string | undefined>;
}

export interface Rules { projects: string[]; clone: string; lookup: Lookup }

// null: pass the request on. A string: the reason it is refused.
export type Verdict = string | null;

const READS = [/^\/_ping$/, /^\/version$/, /^\/info$/, /^\/events$/, /^\/containers\/json$/, /^\/networks$/, /^\/networks\/[^/]+$/,
  /^\/volumes$/, /^\/volumes\/[^/]+$/, /^\/images\/json$/, /^\/images\/.+\/json$/, /^\/distribution\/.+\/json$/];
// Container actions a compose stack uses. No update, export, commit or prune.
const CONTAINER_ACTIONS = new Set(["start", "stop", "restart", "kill", "wait", "attach", "resize", "pause", "unpause", "rename", "json", "logs", "top", "stats", "changes", "archive"]);
const SAFE_NETWORK_MODES = new Set(["", "default", "bridge", "none"]);
const SAFE_NAMESPACE_MODES = new Set(["", "private", "shareable"]);

export async function decide(method: string, url: string, body: any, r: Rules): Promise<Verdict> {
  const { pathname } = new URL(url, "http://docker");
  const path = pathname.replace(/^\/v\d+(\.\d+)?/, "");
  const owned = (project: string | undefined) => project !== undefined && r.projects.includes(project);
  const container = async (id: string) => (owned(await r.lookup.containerProject(id)) ? null : `container ${id} is not in a target's compose project`);

  if ((method === "GET" || method === "HEAD") && READS.some((re) => re.test(path))) return null;
  if (method === "POST" && (path === "/images/create" || path === "/build" || path === "/session" || path === "/grpc")) return null;
  if (method === "POST" && /^\/images\/.+\/tag$/.test(path)) return null;
  if (method === "POST" && path === "/containers/create") return createContainer(body, r);

  let m = path.match(/^\/containers\/([^/]+)(?:\/([^/]+))?$/);
  if (m) {
    const [, id, action] = m;
    if (action === "exec" && method === "POST") return body?.Privileged ? "a privileged exec is not allowed" : container(id);
    if (action === undefined ? method === "DELETE" : CONTAINER_ACTIONS.has(action)) return container(id);
  }
  m = path.match(/^\/exec\/([^/]+)\/(start|resize|json)$/);
  if (m) {
    const c = await r.lookup.execContainer(m[1]);
    return c ? container(c) : `exec ${m[1]} does not exist`;
  }
  if (method === "POST" && path === "/networks/create") {
    if (!owned(body?.Labels?.[PROJECT_LABEL])) return "a network needs the label of a target's compose project";
    return body?.Driver && body.Driver !== "bridge" ? `network driver ${body.Driver} is not allowed` : null;
  }
  m = path.match(/^\/networks\/([^/]+)(?:\/(connect|disconnect))?$/);
  if (m && (m[2] ? method === "POST" : method === "DELETE")) {
    if (!owned(await r.lookup.networkProject(m[1]))) return `network ${m[1]} is not in a target's compose project`;
    return m[2] ? container(String(body?.Container)) : null;
  }
  if (method === "POST" && path === "/volumes/create") {
    if (!owned(body?.Labels?.[PROJECT_LABEL])) return "a volume needs the label of a target's compose project";
    if (body?.Driver && body.Driver !== "local") return `volume driver ${body.Driver} is not allowed`;
    return body?.DriverOpts && Object.keys(body.DriverOpts).length ? "volume driver options are not allowed: they can mount a host dir" : null;
  }
  m = path.match(/^\/volumes\/([^/]+)$/);
  if (m && method === "DELETE") return owned(await r.lookup.volumeProject(m[1])) ? null : `volume ${m[1]} is not in a target's compose project`;
  return `${method} ${path} is not allowed through the factory's Docker proxy`;
}

async function createContainer(body: any, r: Rules): Promise<Verdict> {
  const project = body?.Labels?.[PROJECT_LABEL];
  if (!r.projects.includes(project)) return `a container needs the label of a target's compose project (${r.projects.join(", ")}); run it with docker compose`;
  const h = body?.HostConfig ?? {};
  if (h.Privileged) return "a privileged container is not allowed";
  if (h.CapAdd?.length) return "added capabilities are not allowed";
  if (h.Devices?.length || h.DeviceRequests?.length || h.DeviceCgroupRules?.length) return "host devices are not allowed";
  if ((h.SecurityOpt ?? []).some((o: string) => /unconfined|disable/.test(o))) return "turning off the container's security profile is not allowed";
  if (h.VolumesFrom?.length || h.Links?.length) return "volumes-from and links are not allowed";
  if (h.Runtime && h.Runtime !== "runc") return `runtime ${h.Runtime} is not allowed`;
  if (h.CgroupnsMode === "host" || h.UsernsMode === "host" || h.UTSMode === "host") return "host namespaces are not allowed";
  for (const [what, mode] of [["pid", h.PidMode], ["ipc", h.IpcMode]] as const) {
    const v = mode ?? "";
    if (!SAFE_NAMESPACE_MODES.has(v) && !(await sharedWithOwned(v, r))) return `${what} mode ${v} is not allowed`;
  }
  const net = h.NetworkMode ?? "";
  if (!SAFE_NETWORK_MODES.has(net) && !(await sharedWithOwned(net, r)) && !(await ownedNetwork(net, r))) return `network ${net} is not allowed`;
  for (const n of Object.keys(body?.NetworkingConfig?.EndpointsConfig ?? {})) {
    if (!SAFE_NETWORK_MODES.has(n) && !(await ownedNetwork(n, r))) return `network ${n} is not in a target's compose project`;
  }
  for (const b of h.Binds ?? []) {
    const [source] = String(b).split(":");
    const why = source.startsWith("/") ? hostDir(source, r.clone) : await volume(source, r);
    if (why) return why;
  }
  for (const mt of h.Mounts ?? []) {
    const why = mt.Type === "bind" ? hostDir(String(mt.Source), r.clone) : mt.Type === "volume" ? (mt.Source ? await volume(String(mt.Source), r) : null) : mt.Type === "tmpfs" ? null : `mount type ${mt.Type} is not allowed`;
    if (why) return why;
  }
  return null;
}

// container:<id> shares that container's namespace: only a container of a target's project.
async function sharedWithOwned(mode: string, r: Rules) {
  return mode.startsWith("container:") && r.projects.includes((await r.lookup.containerProject(mode.slice("container:".length))) ?? "");
}
const ownedNetwork = async (name: string, r: Rules) => r.projects.includes((await r.lookup.networkProject(name)) ?? "");

// A named volume of another project holds its data. A volume that does not exist yet gets created empty.
async function volume(name: string, r: Rules): Promise<Verdict> {
  const p = await r.lookup.volumeProject(name);
  return p === undefined || r.projects.includes(p) ? null : `volume ${name} belongs to compose project ${p || "(none)"}`;
}

// A host dir passes only inside the clone, after links are followed: a link in the clone can point anywhere.
export function hostDir(source: string, clone: string): Verdict {
  if (source.split("/").includes("..")) return `host path ${source} has ..`;
  let real: string;
  try {
    let existing = source;
    while (!existsSync(existing)) existing = dirname(existing);
    real = join(realpathSync(existing), source.slice(existing.length));
  } catch {
    return `host path ${source} cannot be read`;
  }
  const root = realpathSync(clone);
  return real === root || real.startsWith(root + sep) ? null : `host path ${source} is outside the run's clone`;
}

// One request to the real socket. The body is JSON text, or none.
function dockerCall(socket: string, method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: socket, method, path }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }));
    });
    req.on("error", fail);
    req.end();
  });
}

export function socketLookup(socket: string): Lookup {
  const get = async (path: string) => {
    const r = await dockerCall(socket, "GET", path);
    return r.status === 200 ? r.body : undefined;
  };
  const label = (o: any) => (o ? (o.Labels ?? o.Config?.Labels ?? {})[PROJECT_LABEL] ?? "" : undefined);
  return {
    containerProject: async (id) => label(await get(`/containers/${encodeURIComponent(id)}/json`)),
    execContainer: async (id) => (await get(`/exec/${encodeURIComponent(id)}/json`))?.ContainerID,
    networkProject: async (id) => label(await get(`/networks/${encodeURIComponent(id)}`)),
    volumeProject: async (name) => label(await get(`/volumes/${encodeURIComponent(name)}`)),
  };
}

const readBody = (req: IncomingMessage) => new Promise<Buffer>((done, fail) => {
  const parts: Buffer[] = [];
  req.on("data", (d) => parts.push(d));
  req.on("end", () => done(Buffer.concat(parts)));
  req.on("error", fail);
});

// The proxy itself. Requests with a JSON body are read whole, checked, and sent on as they came. attach, exec and BuildKit
// switch the connection to a raw stream (Upgrade): those are checked by their request line, then piped both ways.
export function proxyServer(rules: Rules, socket = DOCKER_SOCKET): Server {
  const refuse = (why: string) => JSON.stringify({ message: `factory: ${why}` });
  const server = createServer(async (req, res) => {
    try {
      const raw = await readBody(req);
      const json = raw.length && /json/.test(req.headers["content-type"] ?? "") ? JSON.parse(raw.toString()) : undefined;
      const why = await decide(req.method!, req.url!, json, rules);
      if (why) return void res.writeHead(403, { "content-type": "application/json" }).end(refuse(why));
      const up = request({ socketPath: socket, method: req.method, path: req.url, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", (e) => res.headersSent ? res.destroy() : res.writeHead(502).end(refuse(e.message)));
      up.end(raw);
    } catch (e) {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" }).end(refuse(e instanceof Error ? e.message : String(e)));
    }
  });
  server.on("upgrade", async (req, client, head) => {
    const why = await decide(req.method!, req.url!, undefined, rules).catch((e) => String(e));
    if (why) return void client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${refuse(why)}`);
    const up = connect(socket, () => {
      const headers = Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`));
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
      up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  return server;
}

export interface DockerProxy {
  dir: string; // the sandbox must allow unix sockets under it
  vars: Record<string, string>; // DOCKER_HOST, DOCKER_CONFIG and COMPOSE_PROJECT_NAME for the sandboxed command
  stop(): Promise<void>;
}

// Starts the proxy for one sandboxed command or agent run. undefined: no proxy, so no Docker in the sandbox.
// ponytail: local runs on macOS only (FACTORY_PNPM_STORE is set by local-run.sh). A CI job has no Docker to reach.
export async function startDockerProxy(clone: string, env: NodeJS.ProcessEnv, platform = process.platform): Promise<DockerProxy | undefined> {
  if (!clone || !env.FACTORY_PNPM_STORE || platform !== "darwin" || !existsSync(DOCKER_SOCKET)) return undefined;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "docker-proxy-")));
  const sock = join(dir, "docker.sock");
  // The docker CLI finds its compose plugin through its config dir. The sandbox hides the real one in HOME.
  const config = join(dir, "config");
  mkdirSync(config);
  const plugins = [join(homedir(), ".docker/cli-plugins/docker-compose"), "/Applications/Docker.app/Contents/Resources/cli-plugins/docker-compose"].find((p) => existsSync(p));
  writeFileSync(join(config, "config.json"), JSON.stringify(plugins ? { cliPluginsExtraDirs: [dirname(realpathSync(plugins))] } : {}));
  const server = proxyServer({ projects: targetProjects(), clone, lookup: socketLookup(DOCKER_SOCKET) });
  // A stream such as docker events or an attach stays open after the command ends: stop cuts it.
  const open = new Set<import("node:net").Socket>();
  server.on("connection", (s) => (open.add(s), s.on("close", () => open.delete(s))));
  await new Promise<void>((done, fail) => server.once("error", fail).listen(sock, done));
  const project = env.FACTORY_TARGET ? targetProject(env.FACTORY_TARGET) : undefined;
  return {
    dir,
    vars: { DOCKER_HOST: `unix://${sock}`, DOCKER_CONFIG: config, ...(project && { COMPOSE_PROJECT_NAME: project }) },
    stop: () => new Promise((done) => {
      server.close(() => (rmSync(dir, { recursive: true, force: true }), done()));
      for (const s of open) s.destroy();
    }),
  };
}
