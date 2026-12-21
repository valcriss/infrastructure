import { parse } from "yaml";
import { isSensitiveName } from "./secrets.js";

export interface Violation { service: string; rule: string; detail: string }
export interface ComposeReport {
  ok: boolean;
  violations: Violation[];
  warnings: Violation[];
  services: { name: string; image: string | null; ports: string[]; volumes: string[]; networks: string[] }[];
}

const DANGEROUS_CAPS = new Set(["ALL", "SYS_ADMIN", "SYS_PTRACE", "SYS_MODULE", "NET_ADMIN", "NET_RAW", "DAC_READ_SEARCH", "SYS_RAWIO", "SYS_BOOT", "SYS_TIME", "MKNOD", "SYS_CHROOT"]);
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : v && typeof v === "object" ? Object.entries(v as object).map(([k, x]) => `${k}=${x}`) : v === undefined ? [] : [v];
const text = (v: unknown): string => typeof v === "string" ? v : JSON.stringify(v);

/**
 * Contrôle d’un Compose complet pour les outils MCP : privilèges, montages hôte, périphériques,
 * espaces de noms, builds et réseaux. Une violation bloque la création, la modification et le déploiement.
 */
export function checkCompose(source: string): ComposeReport {
  const report: ComposeReport = { ok: true, violations: [], warnings: [], services: [] };
  let doc: unknown;
  try { doc = parse(source); } catch { return { ...report, ok: false, violations: [{ service: "*", rule: "yaml", detail: "YAML invalide" }] }; }
  const services = (doc as { services?: Record<string, Record<string, unknown>> } | null)?.services;
  if (!services || typeof services !== "object") return { ...report, ok: false, violations: [{ service: "*", rule: "services", detail: "Aucun service" }] };
  const bad = (service: string, rule: string, detail: string) => report.violations.push({ service, rule, detail });
  const warn = (service: string, rule: string, detail: string) => report.warnings.push({ service, rule, detail });
  for (const [name, def] of Object.entries(services)) {
    if (!def || typeof def !== "object") { bad(name, "service", "Définition invalide"); continue; }
    if (def.privileged === true || def.privileged === "true") bad(name, "privileged", "Mode privilégié interdit");
    for (const cap of arr(def.cap_add)) if (DANGEROUS_CAPS.has(text(cap).toUpperCase().replace(/^CAP_/, ""))) bad(name, "cap_add", `Capacité ${text(cap)} interdite`);
    for (const key of ["pid", "ipc", "uts", "userns_mode", "cgroup"] as const)
      if (def[key] === "host") bad(name, key, `Espace de noms hôte interdit (${key})`);
    if (typeof def.network_mode === "string" && /^(host|container:.*)$/.test(def.network_mode)) bad(name, "network_mode", `Mode réseau ${def.network_mode} interdit`);
    if (arr(def.devices).length) bad(name, "devices", "Périphériques hôte interdits");
    if (def.build !== undefined) bad(name, "build", "Build interdit : utiliser une image");
    for (const opt of arr(def.security_opt)) if (/unconfined|systempaths/i.test(text(opt))) bad(name, "security_opt", `Option ${text(opt)} interdite`);
    if (arr(def.sysctls).length) warn(name, "sysctls", "Paramètres noyau définis");
    if (def.user === "root" || def.user === "0") warn(name, "user", "Exécution en root");
    const volumes: string[] = [];
    for (const v of arr(def.volumes)) {
      const spec = typeof v === "string" ? v : text(v);
      volumes.push(spec);
      const source = typeof v === "string" ? v.split(":")[0] ?? "" : String((v as { source?: unknown }).source ?? "");
      const type = typeof v === "object" && v ? String((v as { type?: unknown }).type ?? "") : "";
      if (/docker\.sock/.test(spec)) bad(name, "docker_socket", "Socket Docker interdit");
      else if (type === "bind" || source.startsWith("/") || source.startsWith("~") || source.startsWith("..") || source.includes("$"))
        bad(name, "bind_mount", `Montage hôte ${source || spec} interdit : volume nommé ou fichier de la révision`);
    }
    const ports = arr(def.ports).map(text);
    if (ports.some(p => /^(\d+:)?(\d+)(\/\w+)?$/.test(p) && !p.includes("127.0.0.1"))) warn(name, "ports", "Port publié sur toutes les interfaces");
    const nets = Array.isArray(def.networks) ? def.networks.map(text) : Object.keys((def.networks ?? {}) as object);
    const env = def.environment;
    for (const entry of arr(env)) {
      const [k, ...rest] = text(entry).split("=");
      const value = rest.join("=");
      if (k && isSensitiveName(k) && value && !/^\$\{?\w+/.test(value)) warn(name, "inline_secret", `${k} : secret en clair, utiliser une variable sensible`);
    }
    report.services.push({ name, image: typeof def.image === "string" ? def.image : null, ports, volumes, networks: nets });
  }
  const top = (doc as { networks?: Record<string, { external?: unknown } | null> }).networks ?? {};
  for (const [n, d] of Object.entries(top)) if (d && d.external) warn("*", "external_network", `Réseau externe ${n} : dépendance hors de la révision`);
  const topVolumes = (doc as { volumes?: Record<string, { external?: unknown; driver_opts?: unknown } | null> }).volumes ?? {};
  for (const [n, d] of Object.entries(topVolumes)) if (d && d.driver_opts) bad("*", "volume_driver_opts", `Volume ${n} : options de pilote interdites (montage hôte possible)`);
  report.ok = report.violations.length === 0;
  return report;
}
