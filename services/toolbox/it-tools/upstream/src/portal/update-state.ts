import { ref } from 'vue';

export const updateRequired = ref(false);
export const failedRoute = ref('');

export function requestManualUpdate() {
  updateRequired.value = true;
}
