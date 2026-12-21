<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { AUTOMATION_MODES, effectiveMode, type AutomationMode, type AutomationPolicy } from "@infra/shared";
import { api, describeError } from "../api";
import { useSession } from "../stores/session";

const props = defineProps<{ stackId?: string }>();
const session = useSession();
const path = props.stackId ? `/api/v1/stacks/${props.stackId}/automation` : "/api/v1/settings/automation";
const labels = { manual: "Manuel", assisted: "Assisté", semi: "Semi-automatique", automatic: "Automatique" };
const policy = ref<AutomationPolicy>();
const exceptions = ref<{ stackId: string; name: string; effective: AutomationMode; paused: boolean }[]>([]);
const mode = ref<AutomationMode | null>(null);
const paused = ref(false);
const reason = ref("");
const until = ref("");
const busy = ref(false);
const error = ref("");
const saved = ref(false);
const editable = computed(() => props.stackId ? session.canOperate : session.isAdmin);
async function sync(save = false) {
  busy.value = true;
  error.value = "";
  saved.value = false;
  try {
    const data = await api<AutomationPolicy>(path, save ? {
      method: "PUT", body: JSON.stringify({ mode: mode.value, pause: paused.value ? {
        reason: reason.value, until: until.value ? new Date(until.value).toISOString() : null,
      } : null }),
    } : {});
    policy.value = data;
    mode.value = props.stackId ? data.override : data.global;
    const pause = props.stackId ? data.localPause : data.globalPause;
    paused.value = !!pause;
    reason.value = pause?.reason ?? "";
    until.value = "";
    if (pause?.until) {
      const d = new Date(pause.until);
      until.value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    saved.value = save;
    if (!props.stackId) exceptions.value = await api<typeof exceptions.value>(path + "/exceptions");
  } catch (e) { error.value = describeError(e); }
  finally { busy.value = false; }
}
onMounted(() => sync());
</script>

<template>
  <section class="space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm">
    <h3 class="font-semibold">Mises à jour {{ stackId ? "de l’application" : "automatiques du parc" }}</h3>
    <p class="text-slate-600">La planification concerne les simulations. Le déploiement supervisé demande une validation administrateur.</p>
    <template v-if="policy">
      <p>
Mode effectif <strong>{{ labels[policy.effective] }}</strong>
        <span v-if="stackId"> · {{ policy.override ? "Exception locale" : "Hérité" }} · Plafond global {{ labels[policy.global] }}</span>
        <span v-if="policy.globalPause"> · Pause globale</span>
        <span v-if="policy.localPause"> · Pause locale</span>
      </p>
      <details v-if="!stackId" class="border-t pt-2">
        <summary class="cursor-pointer">Exceptions et pauses locales ({{ exceptions.length }})</summary>
        <ul class="mt-2 space-y-1">
          <li v-for="item in exceptions" :key="item.stackId">
            <strong>{{ item.name }}</strong> · {{ labels[item.effective] }}<span v-if="item.paused"> · Pause locale</span>
          </li>
        </ul>
      </details>
      <form v-if="editable" @submit.prevent="sync(true)" @input="saved = false">
        <fieldset :disabled="busy" class="flex flex-wrap items-center gap-3">
          <label>Mode
            <select v-model="mode" class="ml-1 rounded border p-2">
              <option v-if="stackId" :value="null">Hériter du mode global</option>
              <option
v-for="m in AUTOMATION_MODES" :key="m" :value="m"
                :disabled="!!stackId && effectiveMode(policy.global, m) !== m">{{ labels[m] }}</option>
            </select>
          </label>
          <label><input v-model="paused" type="checkbox" /> Suspendre {{ stackId ? "cette application" : "tout le parc" }}</label>
          <template v-if="paused">
            <label>Motif <input v-model.trim="reason" required maxlength="250" class="rounded border p-2" /></label>
            <label>Fin facultative (heure locale) <input v-model="until" type="datetime-local" class="rounded border p-2" /></label>
          </template>
          <button class="rounded bg-blue-600 px-3 py-2 text-white">Enregistrer</button>
          <span v-if="saved" role="status" class="text-green-700">Enregistré</span>
        </fieldset>
      </form>
    </template>
    <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
  </section>
</template>
