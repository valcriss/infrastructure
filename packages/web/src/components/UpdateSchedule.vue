<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, describeError, fmtDate } from "../api";
import PanelCard from "./PanelCard.vue";

// Prochain passage du planificateur de mises à jour (lecture seule : la configuration vient de l'environnement de la console).
interface Schedule { enabled: boolean; timezone: string | null; window: { start: number; end: number }; publicationDelayHours: number; active: boolean; next: string | null }
const schedule = ref<Schedule | null>(null);
const error = ref("");
onMounted(async () => {
  try {
    schedule.value = await api<Schedule>("/api/v1/updates/schedule");
  } catch (err) {
    error.value = describeError(err);
  }
});
</script>

<template>
  <PanelCard title="Prochain passage des mises à jour" icon="clock" subtitle="Planificateur des simulations et campagnes (désactivé tant qu'aucun fuseau n'est configuré).">
    <p v-if="error" role="alert" class="text-sm text-red-700">{{ error }}</p>
    <p v-else-if="schedule && !schedule.enabled" class="text-sm text-slate-700">Planificateur désactivé : aucune exécution automatique.</p>
    <dl v-else-if="schedule" class="grid gap-1 text-sm md:grid-cols-[14rem_1fr]">
      <dt class="font-medium">Fenêtre ({{ schedule.timezone }})</dt><dd>{{ schedule.window.start }} h – {{ schedule.window.end }} h</dd>
      <dt class="font-medium">Délai de publication</dt><dd>{{ schedule.publicationDelayHours }} h</dd>
      <dt class="font-medium">Prochain passage</dt>
      <dd>{{ schedule.active ? "Fenêtre ouverte : passage en cours" : schedule.next ? fmtDate(schedule.next) : "Aucun dans les 48 h" }}</dd>
    </dl>
  </PanelCard>
</template>
