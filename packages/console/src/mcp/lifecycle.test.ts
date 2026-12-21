import { expect, it } from "vitest";
import { checkCompose } from "./compose-guard.js";
import { redactText } from "./secrets.js";
import { lineDiff } from "./lifecycle.js";

const svc = (extra: string) => `services:\n  web:\n    image: nginx:1.27\n${extra}`;

it("refuse les Compose à privilèges, montages hôte et espaces de noms hôte", () => {
  expect(checkCompose(svc("")).ok).toBe(true);
  for (const extra of [
    "    privileged: true\n", "    cap_add: [SYS_ADMIN]\n", "    network_mode: host\n", "    pid: host\n",
    "    devices: ['/dev/sda:/dev/sda']\n", "    volumes: ['/var/run/docker.sock:/var/run/docker.sock']\n",
    "    volumes: ['/etc:/data']\n", "    volumes: ['../x:/data']\n", "    build: .\n", "    security_opt: ['seccomp:unconfined']\n",
  ]) expect(checkCompose(svc(extra)).ok, extra).toBe(false);
  expect(checkCompose(svc("    volumes: ['data:/data']\n")).ok).toBe(true);
  expect(checkCompose("services: [").ok).toBe(false);
});

it("signale sans bloquer les secrets en clair et réseaux externes", () => {
  const r = checkCompose(svc("    environment:\n      DB_PASSWORD: hunter2\n") + "networks:\n  ext:\n    external: true\n");
  expect(r.ok).toBe(true);
  expect(r.warnings.map(w => w.rule)).toEqual(expect.arrayContaining(["inline_secret", "external_network"]));
});

it("masque les secrets des textes", () => {
  const out = redactText("DB_PASSWORD=hunter2\napi_key: abc123\nAuthorization: Bearer abcdefghijklmnop\nurl=postgres://u:pw@db/x\nPORT=80\nTOKEN=${TOKEN}");
  expect(out).not.toMatch(/hunter2|abc123|abcdefghijklmnop|:pw@/);
  expect(out).toContain("PORT=80");
  expect(out).toContain("TOKEN=${TOKEN}");
});

it("calcule une différence filtrée", () => {
  const d = lineDiff("a: 1\nSECRET=old\n", "a: 2\nSECRET=new\n");
  expect(d.lines.join("\n")).not.toMatch(/old|new/);
  expect(d.lines).toContain("- a: 1");
  expect(d.lines).toContain("+ a: 2");
});
