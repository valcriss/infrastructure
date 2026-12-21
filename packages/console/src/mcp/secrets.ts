// Filtrage des secrets avant toute sortie MCP (configuration, révisions, différences, journaux, erreurs).
const SENSITIVE = /(pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential|auth|cert|signing|salt|dsn)/i;
export const MASK = "***";

/** Remplace les valeurs de clés sensibles (KEY=valeur, clé: valeur), les jetons Bearer et les identifiants d’URL. */
export function redactText(text: string): string {
  return text
    .replace(/^([ \t]*(?:-[ \t]*)?["']?)([A-Za-z0-9_.-]*)(["']?[ \t]*[:=][ \t]*)(.*)$/gm, (line, pre: string, key: string, sep: string, value: string) =>
      SENSITIVE.test(key) && value.trim() !== "" && !/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(value.trim())
        ? pre + key + sep + MASK : line)
    .replace(/\b([A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|credential)[A-Za-z0-9_.-]*)=(?!\$|\*\*\*)([^\s,;'"]+)/gi, "$1=" + MASK)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 " + MASK)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1" + MASK + "@")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, MASK)
    .replace(/\b(?:ghp|gho|ghs|github_pat|glpat|sk|xox[abp])[-_][A-Za-z0-9_-]{16,}/g, MASK);
}

export const redactLines = (lines: string[]) => lines.map(redactText);
export const isSensitiveName = (name: string) => SENSITIVE.test(name);
