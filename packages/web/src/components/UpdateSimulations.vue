<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from "vue";
import { api, describeError, fmtDate } from "../api";
import RolloutApproval from "./RolloutApproval.vue";
import { useSession } from "../stores/session";

const props = defineProps<{ stackId: string; revision: number }>();
const emit = defineEmits<{ changed: [] }>();
const session = useSession();
const url = `/api/v1/stacks/${props.stackId}/simulations`;
interface Change {
  service: string;
  currentTag: string | null;
  targetTag: string | null;
  targetDigest: string | null;
  targetRef?: string;
  comparison?: { introduced?: { total: number }; resolved?: { total: number }; fixable?: { total: number } };
}
interface Simulation {
  rollout: string | null;
  target_revision: number | null;
  return_revision: number | null;
  return_operation_id: string | null;
  stable_since: string | null;
  reason: string | null;
  id: string;
  status: "pending" | "cancelled" | "skipped" | "failed" | "completed";
  created_at: string;
  report: null | { revision?: number; decision?: string; skipped?: string; blockers?: string[]; changes?: Change[] };
}
const states = { pending: "En attente", cancelled: "Annulée", skipped: "Ignorée", failed: "Échec", completed: "Terminée" };
const decisions: Record<string, string> = { blocked: "Bloquée", no_change: "Aucune mise à jour", requires_approval: "À valider" };
const rolloutLabels: Record<string, string> = {
  prepared: "Révision préparée", deploying: "Déploiement en cours", observing: "Surveillance en cours",
  succeeded: "Déploiement stable", attention: "Intervention requise", returning: "Retour en cours",
  checking_return: "Vérification du retour", restored: "Retour stable",
};
const monitoring = ["deploying", "returning", "observing", "checking_return"];
const reasons: Record<string, string> = {
  unhealthy: "Service en échec", operation_failed: "Commande Docker en échec", image_mismatch: "Image exécutée inattendue",
  offline: "Agent hors ligne", revision_changed: "Révision modifiée", observation_timeout: "Stabilité non confirmée dans le délai prévu",
  unknown: "Résultat inconnu. Vérifiez l’état réel sur l’hôte avant toute intervention.",
  superseded: "Une commande plus récente a remplacé cette opération.",
  rollback_image_unavailable: "Impossible de retrouver l’image de retour exacte dans le registre",
  operation_pending: "Opération déjà en cours", inventory_changed: "Inventaire modifié", unsupported: "Image non prise en charge",
  unsupported_image: "Image non vérifiable", manual_or_outside_window: "Mode manuel ou fenêtre terminée",
  ineligible: "Application exclue",
  candidate_pulling: "Téléchargement en cours", candidate_scanning: "Scan en cours", candidate_failed: "Échec du scan candidat",
  candidate_scan_stale: "Scan candidat périmé", current_scan_stale: "Scan actuel périmé",
  current_database_stale: "Base Trivy actuelle périmée ou inconnue", candidate_database_stale: "Base Trivy du candidat périmée ou inconnue",
  current_scan_truncated: "Scan actuel tronqué", candidate_scan_truncated: "Scan candidat tronqué",
  incomplete_findings: "Liste des vulnérabilités incomplète", platform_changed: "Plateforme modifiée",
  end_of_life: "Système en fin de vie",
  missing_check: "Vérifier les versions", check_stale: "Actualiser les versions", registry_error: "Erreur du registre",
  registry_unavailable: "Registre ou plateforme indisponible", check_in_progress: "Vérification en cours",
  missing_digest: "Digest manquant", tag_moved: "Tag republié", policy_changed: "Règle modifiée",
  candidate_changed: "Candidat modifié, relancer le scan", current_scan_missing: "Scanner l’image en service",
  candidate_scan_missing: "Scanner la version proposée", different_databases: "Bases Trivy différentes",
  critical_increase: "Hausse des vulnérabilités critiques", image_age_unverified: "Ancienneté de 48 h non confirmée",
  configuration_backup_required: "Synchroniser la sauvegarde Git", approval_required: "Validation manuelle requise",
  paused: "Mises à jour suspendues", migration_review: "Migration à examiner", rebuild: "Reconstruction nécessaire",
  uncertain: "Version incertaine", not_healthy: "Santé de l’application à vérifier", host_offline: "Hôte hors ligne",
  pending_revision: "Révision en attente", unsupported_compose: "Compose à modifier manuellement",
  managed_application: "Application gérée par la console", pinned: "Image épinglée", self_project: "Composant de la console",
  incomplete_inventory: "Inventaire incomplet", application_changed: "Application modifiée depuis la vérification",
};
function reason(code: string) {
  const pos = code.lastIndexOf(":");
  return (pos < 0 ? "" : code.slice(0, pos) + " · ") + (reasons[code.slice(pos + 1)] ?? code.slice(pos + 1));
}
const history = ref<Simulation[]>([]);
const busy = ref(false);
const error = ref("");
const message = ref("");
let timer: ReturnType<typeof setTimeout>;
let closed = false;
async function refresh(action?: string, service?: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  clearTimeout(timer);
  try {
    if (action) {
      message.value = "";
      const suffix = service ? "/scan/" + encodeURIComponent(service) : "/prepare";
      const result = await api<{ revision?: number }>(url + (action === "simulate" ? "" : "/" + action + suffix), { method: "POST" });
      if (service) message.value = "Scan demandé pour " + service + ". Relancez la simulation après réception du résultat Trivy.";
      if (result.revision) {
        message.value = "Révision " + result.revision + " créée. Aucun déploiement lancé.";
        emit("changed");
      }
    }
    history.value = await api<Simulation[]>(url);
    if (!closed && history.value.some(h => h.status === "pending" || monitoring.includes(h.rollout ?? ""))) timer = setTimeout(() => refresh(), 5000);
  } catch (e) { error.value = describeError(e); }
  finally { busy.value = false; }
}
function started() {
  message.value = "Commande envoyée. Suivi en cours.";
  emit("changed");
  void refresh();
}
onMounted(() => refresh());
onBeforeUnmount(() => { closed = true; clearTimeout(timer); });
</script>

<template>
  <section class="space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm">
    <header class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="font-semibold">Simulations de mise à jour</h3>
      <div class="flex gap-2">
        <button class="rounded border px-3 py-1.5" :disabled="busy" @click="refresh()">Actualiser</button>
        <button v-if="session.canOperate" class="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-50" :disabled="busy || history.some(h => h.status === 'pending')" @click="refresh('simulate')">Simuler</button>
      </div>
    </header>
    <p class="text-slate-600">La simulation utilise les versions et scans disponibles. Elle ne modifie aucun conteneur.</p>
    <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
    <p v-if="message" role="status" class="text-green-700">{{ message }}</p>
    <p v-if="!busy && !history.length && !error" class="text-slate-500">Aucune simulation enregistrée.</p>
    <details v-for="(job,index) in history" :key="job.id" :open="index === 0" class="border-t pt-2">
      <summary class="cursor-pointer font-medium">{{ fmtDate(job.created_at) }} · {{ rolloutLabels[job.rollout ?? ''] ?? decisions[job.report?.decision ?? ''] ?? states[job.status] }}</summary>
      <p v-if="job.rollout === 'attention' && job.reason" role="alert" class="mt-2 text-red-700">{{ reason(job.reason) }}</p>
      <p v-if="job.stable_since" class="mt-2">Contrôles sains depuis le {{ fmtDate(job.stable_since) }}</p>
      <p v-if="job.report?.skipped" class="mt-2">{{ reason(job.report.skipped) }}</p>
      <ul class="mt-2 space-y-2">
        <li v-for="change in job.report?.changes" :key="change.service">
          <strong>{{ change.service }}</strong> · {{ change.currentTag }} → {{ change.targetTag }}
          <button v-if="session.canOperate && index === 0 && change.targetRef && !change.comparison?.introduced" class="ml-2 text-blue-700 underline" :disabled="busy" @click="refresh(job.id, change.service)">Scanner ce candidat</button>
          <code v-if="change.targetDigest" class="block break-all text-xs text-slate-600">{{ change.targetDigest }}</code>
          <span v-if="change.comparison?.introduced">CVE par paquet · {{ change.comparison.introduced.total }} introduites, {{ change.comparison.resolved?.total }} résolues, {{ change.comparison.fixable?.total }} corrigeables</span>
        </li>
        <li v-for="code in job.report?.blockers" :key="code" class="text-amber-800">{{ reason(code) }}</li>
      </ul>
      <RolloutApproval
        v-if="session.isAdmin && ((job.target_revision === revision && job.rollout === 'prepared' && index === 0) || (job.rollout === 'attention' && !['unknown','superseded','revision_changed'].includes(job.reason ?? '') && !job.return_operation_id && (job.return_revision ?? job.target_revision) === revision))"
        :key="job.id + job.rollout" :base="url + '/' + job.id" :revision="job.target_revision ?? revision" :returning="job.rollout === 'attention'" @started="started" />
      <div v-if="!job.rollout && index === 0 && session.canOperate && job.report?.decision === 'requires_approval' && job.report.revision === revision" class="mt-3 space-y-2">
        <p>La validation crée une révision avec les images épinglées par digest. Vérifiez la sauvegarde des données avant tout déploiement. Le plan expire après 15 minutes.</p>
        <button class="rounded border px-3 py-2 font-medium" :disabled="busy" @click="refresh(job.id)">Valider et préparer la révision</button>
      </div>
    </details>
  </section>
</template>
