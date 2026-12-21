<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, describeError, fmtDate } from "../../api";
import PanelCard from "../../components/PanelCard.vue";

// Écran « MCP & IA » (administrateurs) : état du serveur MCP, accès accordés, validations et audit. Aucun secret n'est affiché.
interface Grant {
  client: string; subject: string; subjectKey: string;
  user: { email: string; role: string; active: boolean } | null;
  hosts: string[] | "*"; stacks: string[] | "*"; create: boolean; updates: boolean; destroy: boolean;
  revoked: { by: string; at: string } | null;
}
interface Status {
  enabled: boolean; url?: string; discovery?: string[]; issuer?: string; jwksHost?: string; scopes: string[];
  last24h?: { success: number; failure: number }; grants: Grant[];
  managedIn?: { local: string; authentik: string; file: string };
}
interface AuditEvent { id: number; at: string; actor: string; action: string; target: string | null; result: string }

const status = ref<Status | null>(null);
const events = ref<AuditEvent[]>([]);
const error = ref("");
const ok = ref("");
const ghost = "rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100 disabled:opacity-50";

async function load() {
  error.value = "";
  try {
    status.value = await api<Status>("/api/v1/mcp/status");
    events.value = (await api<{ events: AuditEvent[] }>("/api/v1/mcp/audit?limit=50")).events;
  } catch (err) {
    error.value = describeError(err);
  }
}
onMounted(load);

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    ok.value = "URL copiée.";
  } catch {
    ok.value = "";
    error.value = "Copie impossible : sélectionnez l'URL manuellement.";
  }
}
async function toggle(g: Grant) {
  const action = g.revoked ? "restore" : "revoke";
  const question = g.revoked ? `Rétablir l'accès « ${g.client} » ?` : `Révoquer immédiatement l'accès « ${g.client} » ? Les jetons Authentik ne sont pas révoqués ici.`;
  if (!window.confirm(question)) return;
  error.value = ok.value = "";
  try {
    await api(`/api/v1/mcp/grants/${action}`, { method: "POST", body: JSON.stringify({ client: g.client, subject: g.subjectKey }) });
    ok.value = g.revoked ? "Accès rétabli." : "Accès révoqué.";
    await load();
  } catch (err) {
    error.value = describeError(err);
  }
}
const scope = (v: string[] | "*") => (v === "*" ? "tous" : `${v.length} sélectionné(s)`);
</script>

<template>
  <div class="space-y-4">
    <PanelCard title="MCP & IA" icon="plug" subtitle="Accès des assistants (Claude, ChatGPT) à l'infrastructure via le protocole MCP. Désactivé par défaut.">
      <p v-if="error" role="alert" class="text-sm text-red-700">{{ error }}</p>
      <p v-if="ok" role="status" class="text-sm text-green-700">{{ ok }}</p>
      <p v-if="status && !status.enabled" class="text-sm text-slate-700">
        Le MCP est désactivé. Pour l'activer, un exploitant définit la variable MCP_CONFIG (voir docs/mcp.md) puis redémarre la console.
      </p>
      <dl v-else-if="status" class="grid gap-2 text-sm md:grid-cols-[12rem_1fr]">
        <dt class="font-medium">Statut</dt><dd>Activé</dd>
        <dt class="font-medium">URL du connecteur</dt>
        <dd class="flex flex-wrap items-center gap-2"><code>{{ status.url }}</code><button :class="ghost" @click="copy(status.url!)">Copier</button></dd>
        <dt class="font-medium">Découverte OAuth</dt>
        <dd><ul><li v-for="d in status.discovery" :key="d"><code>{{ d }}</code></li></ul></dd>
        <dt class="font-medium">Émetteur OAuth</dt><dd><code>{{ status.issuer }}</code> (clés : {{ status.jwksHost }})</dd>
        <dt class="font-medium">Périmètres</dt><dd>{{ status.scopes.join(", ") }}</dd>
        <dt class="font-medium">Validations 24 h</dt><dd>{{ status.last24h?.success }} réussies, {{ status.last24h?.failure }} refusées ou en échec</dd>
      </dl>
    </PanelCard>

    <PanelCard v-if="status?.enabled" title="Accès accordés" icon="key" subtitle="Droits par client et compte. La suppression n'est jamais accordée par MCP : elle reste réservée à l'interface Web.">
      <div class="overflow-x-auto">
        <table class="w-full text-left text-sm">
          <thead><tr class="text-xs uppercase text-slate-500"><th class="py-1">Client</th><th>Compte console</th><th>Hôtes</th><th>Stacks</th><th>Création</th><th>Mises à jour</th><th>Suppression</th><th>État</th><th></th></tr></thead>
          <tbody>
            <tr v-for="g in status.grants" :key="g.client + g.subjectKey" class="border-t border-slate-100">
              <td class="py-1">{{ g.client }}<div class="text-xs text-slate-500">{{ g.subject }}</div></td>
              <td>{{ g.user ? g.user.email + " (" + g.user.role + ")" : "compte introuvable" }}</td>
              <td>{{ scope(g.hosts) }}</td><td>{{ scope(g.stacks) }}</td>
              <td>{{ g.create ? "oui" : "non" }}</td><td>{{ g.updates ? "oui" : "non" }}</td><td>non (Web)</td>
              <td>
                <span v-if="g.revoked" class="text-red-700">Révoqué ({{ g.revoked.by }}, {{ fmtDate(g.revoked.at) }})</span>
                <span v-else-if="g.user && !g.user.active" class="text-amber-700">Compte inactif</span>
                <span v-else class="text-green-700">Actif</span>
              </td>
              <td><button :class="ghost" @click="toggle(g)">{{ g.revoked ? "Rétablir" : "Révoquer" }}</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <ul v-if="status.managedIn" class="mt-3 list-disc pl-5 text-xs text-slate-600">
        <li>Dans la console : {{ status.managedIn.local }}.</li>
        <li>Dans Authentik : {{ status.managedIn.authentik }}.</li>
        <li>Dans la configuration : {{ status.managedIn.file }}.</li>
      </ul>
    </PanelCard>

    <PanelCard v-if="status?.enabled" title="Audit MCP" icon="key" subtitle="50 derniers événements (outil, acteur, résultat). Les arguments et résultats ne sont pas journalisés.">
      <table class="w-full text-left text-sm">
        <thead><tr class="text-xs uppercase text-slate-500"><th class="py-1">Date</th><th>Acteur</th><th>Action</th><th>Cible</th><th>Résultat</th></tr></thead>
        <tbody>
          <tr v-for="e in events" :key="e.id" class="border-t border-slate-100">
            <td class="py-1">{{ fmtDate(e.at) }}</td><td class="break-all">{{ e.actor }}</td><td>{{ e.action }}</td><td class="break-all">{{ e.target }}</td>
            <td :class="e.result === 'success' ? 'text-green-700' : 'text-red-700'">{{ e.result === "success" ? "succès" : "échec" }}</td>
          </tr>
          <tr v-if="!events.length"><td colspan="5" class="py-2 text-slate-500">Aucun événement.</td></tr>
        </tbody>
      </table>
    </PanelCard>
  </div>
</template>
