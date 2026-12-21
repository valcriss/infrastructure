<script setup lang="ts">
import { ref } from "vue";
import { api, describeError } from "../api";

const props = defineProps<{ base: string; revision: number; returning: boolean }>();
const emit = defineEmits<{ started: [] }>();
const reference = ref("");
const backup = ref("");
const restored = ref("");
const compatible = ref(false);
const busy = ref(false);
const error = ref("");

async function submit() {
  if (busy.value || !compatible.value) return;
  busy.value = true;
  error.value = "";
  try {
    await api(props.base + (props.returning ? "/restore" : "/launch"), {
      method: "POST",
      body: JSON.stringify({ revision: props.revision, reference: reference.value.trim(),
        backupAt: new Date(backup.value).toISOString(), restoredAt: new Date(restored.value).toISOString(), compatible: true }),
    });
    emit("started");
  } catch (e) {
    error.value = describeError(e);
    busy.value = false;
  }
}
</script>

<template>
  <details class="mt-3 rounded border border-amber-300 bg-amber-50 p-3 text-slate-900">
    <summary class="cursor-pointer font-semibold">{{ returning ? "Retour aux images précédentes" : "Déploiement supervisé" }} · Révision {{ revision }}</summary>
    <form class="mt-3 space-y-3" @submit.prevent="submit">
      <p v-if="returning">Cette action crée une nouvelle révision avec les images source puis la déploie. Les données restent en place. Vérifiez la compatibilité des schémas avant de continuer.</p>
      <p v-else>Cette action déploie réellement la révision préparée. Tous les services doivent disposer d’images vérifiées et de contrôles de santé actifs. La surveillance dure au moins cinq minutes.</p>
      <p>La console enregistre votre attestation. Elle ne vérifie pas les volumes et ne restaure aucune donnée. Utilisez une sauvegarde de moins de 24 heures testée sur un environnement isolé.</p>
      <div class="flex flex-wrap gap-3">
        <label>Référence de sauvegarde sans secret
          <input v-model.trim="reference" required maxlength="120" pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" class="block rounded border bg-white p-2" />
        </label>
        <label>Sauvegarde (heure locale)
          <input v-model="backup" type="datetime-local" required class="block rounded border bg-white p-2" />
        </label>
        <label>Restauration testée (heure locale)
          <input v-model="restored" type="datetime-local" required :min="backup" class="block rounded border bg-white p-2" />
        </label>
      </div>
      <label class="block"><input v-model="compatible" type="checkbox" required /> J’ai testé cette restauration et vérifié que les données restent compatibles avec les deux versions.</label>
      <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
      <button class="rounded bg-slate-900 px-3 py-2 text-white disabled:opacity-50" :disabled="busy || !compatible">
        {{ returning ? "Redéployer les images précédentes" : "Déployer maintenant" }}
      </button>
    </form>
  </details>
</template>
