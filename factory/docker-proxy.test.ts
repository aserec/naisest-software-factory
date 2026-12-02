import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { decide, targetProjects, type Lookup, type Rules } from "./docker-proxy";

// Docker objects that exist: their compose project, "" for none.
const containers: Record<string, string> = { "web-1": "shop", "other-1": "secret-app", plain: "" };
const execs: Record<string, string> = { e1: "web-1", e2: "other-1" };
const volumes: Record<string, string> = { shop_data: "shop", "secret-app_db": "secret-app" };
const networks: Record<string, string> = { shop_default: "shop", "secret-app_default": "secret-app" };
const lookup: Lookup = {
  containerProject: async (id) => containers[id],
  execContainer: async (id) => execs[id],
  networkProject: async (id) => networks[id],
  volumeProject: async (n) => volumes[n],
};
const clone = mkdtempSync(join(tmpdir(), "proxy-clone-"));
mkdirSync(join(clone, "data"));
const rules: Rules = { projects: ["shop"], clone, lookup };
const create = (HostConfig: object = {}, project = "shop", extra: object = {}) =>
  decide("POST", "/v1.47/containers/create?name=shop-web-1", { Labels: { "com.docker.compose.project": project }, HostConfig, ...extra }, rules);

test("a target project's compose container passes, with its network, named volume and a dir of the clone", async () => {
  const body = { NetworkMode: "shop_default", Binds: ["shop_data:/var/lib/data", `${clone}/data:/app/data:ro`], Mounts: [{ Type: "tmpfs", Target: "/tmp" }] };
  expect(await create(body)).toBeNull();
});

test("a container of a project that is not a target, or with no project, is refused", async () => {
  expect(await create({}, "secret-app")).toMatch(/target's compose project/);
  expect(await decide("POST", "/containers/create", { HostConfig: {} }, rules)).toMatch(/target's compose project/);
});

test("a container that asks for host power is refused", async () => {
  expect(await create({ Privileged: true })).toMatch(/privileged/);
  expect(await create({ CapAdd: ["SYS_ADMIN"] })).toMatch(/capabilities/);
  expect(await create({ NetworkMode: "host" })).toMatch(/network host/);
  expect(await create({ PidMode: "host" })).toMatch(/pid mode host/);
  expect(await create({ Devices: [{ PathOnHost: "/dev/sda" }] })).toMatch(/devices/);
  expect(await create({ SecurityOpt: ["seccomp=unconfined"] })).toMatch(/security profile/);
});

test("a host dir outside the clone is refused, also through a link inside the clone", async () => {
  expect(await create({ Binds: ["/etc:/x"] })).toMatch(/outside the run's clone/);
  expect(await create({ Mounts: [{ Type: "bind", Source: "/", Target: "/host" }] })).toMatch(/outside the run's clone/);
  symlinkSync("/etc", join(clone, "escape"));
  expect(await create({ Binds: [`${clone}/escape:/x`] })).toMatch(/outside the run's clone/);
  expect(await create({ Binds: [`${clone}/../x:/x`] })).toMatch(/has \.\./);
});

test("another project's volume or network is refused", async () => {
  expect(await create({ Binds: ["secret-app_db:/db"] })).toMatch(/belongs to compose project secret-app/);
  expect(await create({ NetworkMode: "secret-app_default" })).toMatch(/not allowed/);
  expect(await create({}, "shop", { NetworkingConfig: { EndpointsConfig: { "secret-app_default": {} } } })).toMatch(/not in a target's/);
  expect(await decide("POST", "/volumes/create", { Name: "x", Labels: { "com.docker.compose.project": "shop" }, DriverOpts: { type: "none", o: "bind", device: "/etc" } }, rules)).toMatch(/driver options/);
});

test("actions on a container act only on a target project's container", async () => {
  expect(await decide("POST", "/v1.47/containers/web-1/stop", undefined, rules)).toBeNull();
  expect(await decide("POST", "/containers/other-1/stop", undefined, rules)).toMatch(/not in a target's/);
  expect(await decide("DELETE", "/containers/plain", undefined, rules)).toMatch(/not in a target's/);
  expect(await decide("POST", "/exec/e1/start", undefined, rules)).toBeNull();
  expect(await decide("POST", "/exec/e2/start", undefined, rules)).toMatch(/not in a target's/);
  expect(await decide("POST", "/containers/web-1/exec", { Privileged: true }, rules)).toMatch(/privileged exec/);
});

test("reads, pulls and builds pass, and calls a compose stack never makes are refused", async () => {
  expect(await decide("GET", "/v1.47/containers/json?all=1", undefined, rules)).toBeNull();
  expect(await decide("POST", "/images/create?fromImage=redis", undefined, rules)).toBeNull();
  expect(await decide("POST", "/build", undefined, rules)).toBeNull();
  expect(await decide("POST", "/containers/prune", undefined, rules)).toMatch(/not allowed through/);
  expect(await decide("POST", "/swarm/init", {}, rules)).toMatch(/not allowed through/);
  expect(await decide("POST", "/containers/web-1/update", {}, rules)).toMatch(/not allowed through/);
});

test("the allowed projects are the targets' repo names, as compose names a clone's project", () => {
  expect(targetProjects().sort()).toEqual(["github-sample", "github-user-sample", "gitlab_sample"]);
});
